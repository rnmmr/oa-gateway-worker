import { decryptFeishuEvent, verifyFeishuSignature, type FeishuCryptoConfig } from "./feishu-crypto.js";
import type { OaService } from "./service.js";
import { validatePartialResponse, validateResponse } from "./validate.js";

export interface CallbackHeaders {
  timestamp?: string;
  nonce?: string;
  signature?: string;
}

export interface CallbackResult {
  /** 应原样返回给平台的 HTTP 状态 */
  status: number;
  /** 应返回给平台的 JSON 响应体 */
  body: Record<string, unknown>;
  /** 可选：延时卡片更新（skipUpdate 场景）。由调度方在 ACK/响应之后调用，确保"先响应用户再更新卡片" */
  update?: () => Promise<void>;
}

/**
 * 处理飞书事件/卡片回调（验证签名 → 解密 → url_verification 应答 → 按 event_type 分发）。
 * Node 版和 Worker 版共用。
 *
 * 支持：
 * - 事件订阅：im.message.receive_v1（自动登记 sender）
 * - 卡片回传交互：card.action.trigger（新版 schema 2.0）/ 旧版
 * - 其余事件：ack
 */
export async function handleFeishuCallback(
  service: OaService,
  cfg: FeishuCryptoConfig,
  headers: CallbackHeaders,
  rawBody: string,
  skipUpdate?: boolean,
): Promise<CallbackResult> {
  let bodyText = rawBody;
  try {
    const outer = JSON.parse(rawBody) as unknown;
    const outerObj = outer as Record<string, unknown>;
    if (typeof outerObj?.encrypt === "string") {
      if (!cfg.encryptKey) {
        return { status: 400, body: { message: "encrypt_key 未配置，无法解密" } };
      }
      bodyText = await decryptFeishuEvent(cfg, outerObj.encrypt);
    }
  } catch (err) {
    return {
      status: 400,
      body: { message: `解密失败: ${err instanceof Error ? err.message : String(err)}` },
    };
  }

  // url_verification 应答
  const parsed0 = JSON.parse(bodyText) as Record<string, unknown>;
  if (parsed0.type === "url_verification") {
    if (cfg.verificationToken && parsed0.token !== cfg.verificationToken) {
      return { status: 403, body: { message: "verification_token 不匹配" } };
    }
    return { status: 200, body: { challenge: String(parsed0.challenge) } };
  }

  const ok = await verifyFeishuSignature(cfg, headers, bodyText);
  if (!ok) {
    return { status: 401, body: { message: "签名校验失败" } };
  }

  return dispatchFeishuPayload(service, bodyText, skipUpdate);
}

/**
 * 飞书事件分发内核：按 body 内容处理消息/卡片回调。
 * 供长连接复用（长连接已鉴权、明文，无需经过验签/解密）。
 *
 * skipUpdate=true（长连接场景）：状态落库后不在回调内更新卡片，
 * 返回 { update: Promise } 由调度方在 ACK 之后 await（避免"更新后立即复原"）。
 */
export async function dispatchFeishuPayload(
  service: OaService,
  bodyText: string,
  skipUpdate?: boolean,
): Promise<CallbackResult> {
  const parsed = JSON.parse(bodyText) as Record<string, unknown>;

  // schema 2.0 标准回调：以 header.event_type 分发
  const header = parsed.header as Record<string, unknown> | undefined;
  const eventType = typeof header?.event_type === "string" ? header.event_type : undefined;
  if (eventType) {
    if (eventType === "im.message.receive_v1") {
      await registerMessageSender(service, parsed.event as Record<string, unknown> | undefined);
      return { status: 200, body: {} }; // 消息事件 ack
    }
    if (eventType === "card.action.trigger" || eventType === "card.action.trigger_v1") {
      return handleCardAction(service, parsed.event as Record<string, unknown> | undefined, eventType, skipUpdate);
    }
    // 其余事件（群成员变更、审批等）：ack
    return { status: 200, body: {} };
  }

  if (parsed.type === "event_callback") {
    // 旧版事件订阅回调：尝试登记消息 sender（老结构 event.sender.sender_id.open_id）
    await registerMessageSender(service, parsed.event as Record<string, unknown> | undefined);
    return { status: 200, body: {} };
  }

  // 旧版卡片回调：直接带 action.value 的裸对象
    return handleCardAction(service, parsed, undefined, skipUpdate);
}

/** im.message.receive_v1 的 event（schema 2.0） */
function extractSender(event: Record<string, unknown> | undefined): { openId?: string; name?: string } | undefined {
  const sender = event?.sender as Record<string, unknown> | undefined;
  const senderId = sender?.sender_id as Record<string, unknown> | undefined;
  const openId = typeof senderId?.open_id === "string" ? senderId.open_id : undefined;
  // 旧版 event_callback 结构可能是 sender.open_id 直接挂
  const legacyOpenId =
    openId ?? (typeof sender?.open_id === "string" ? (sender.open_id as string) : undefined);
  if (!legacyOpenId) return undefined;
    return { openId: legacyOpenId, name: undefined };
}

async function registerMessageSender(
  service: OaService,
  event: Record<string, unknown> | undefined,
): Promise<void> {
  const sender = extractSender(event);
  if (!sender?.openId) return;
  // 安全模型：白名单授权制。任意用户发消息只在控制台显示 ID 和内容，
  // 不自动登记（登记 = 授权推送）。用户把 open_id 加进 OA_FEISHU_ALLOWED_IDS 才可推。
  const msg = event?.message as Record<string, unknown> | undefined;
  const text =
    typeof msg?.content === "string"
      ? (() => {
          try {
            const c = JSON.parse(msg.content) as { text?: string };
            return c.text ?? msg.content;
          } catch {
            return msg.content;
          }
        })()
      : "";
  const chatType = (event?.message as Record<string, unknown> | undefined)?.chat_type as string | undefined;
  console.log(
    `[feishu] 收到消息 sender_id=${sender.openId} chat_type=${chatType ?? "?"} content=${text || "(非文本)"}`,
  );
  void service;
}

function handleCardAction(
  service: OaService,
  event: Record<string, unknown> | undefined,
  _eventType: string | undefined,
  skipUpdate?: boolean,
): Promise<CallbackResult> {
  // 卡片回调: { schema: 2.0, header: {...}, event: { action: { value }, context, operator } }
  const action = event?.action as Record<string, unknown> | undefined;
  const value = (action?.value ?? {}) as Record<string, unknown>;
  const oaId = String(value.oa_id ?? "");
  const component = String(value.component ?? "");
  const compValue = value.value;

  // 2.0 表单提交（text 输入 / multi 多选）：值在 form_value[组件name]
  const formValue = (action?.form_value ?? {}) as Record<string, unknown>;
  const fromForm = Object.keys(formValue).length > 0;

  // 触发卡片的 message_id → 定位 component 下标（拆卡场景）
  const context = event?.context as Record<string, unknown> | undefined;
  const openMessageId =
    typeof context?.open_message_id === "string" ? String(context.open_message_id) : undefined;

  const operator = event?.operator as Record<string, unknown> | undefined;
    // 卡片更新凭证（飞书：回调 event.token，用于交互后更新卡片）
    const cardToken =
      typeof event?.token === "string" && event.token.startsWith("c-")
        ? String(event.token)
        : undefined;
    // 触发者 open_id（V1 独享卡片 card/update 必填 open_ids）
    const operatorId =
      typeof operator?.open_id === "string" ? String(operator.open_id) : undefined;
  if (!oaId) {
    return Promise.resolve({ status: 400, body: { code: 400, message: "缺少 oa_id" } });
  }
  return (async () => {
    try {
      const rec = await service.get(oaId);
      if (!rec) {
        return { status: 404, body: { code: 404, message: `OA 不存在: ${oaId}` } };
      }

      // 确定本次提交的字段与值
      let partial: Record<string, unknown>;
      let msgIndex: number | undefined;
      if (fromForm) {
        // 表单提交：可能在 form_value 里带一个或多个组件（web 回复页入口也走这）
        const fields = Object.keys(formValue).filter((k) => formValue[k] !== undefined);
        if (fields.length === 0) {
          return { status: 400, body: { code: 400, message: "表单未提交任何字段" } };
        }
        const raw: Record<string, unknown> = {};
        for (const f of fields) raw[f] = formValue[f];
        partial = validatePartialResponse(rec.components, rec.response, raw);
      } else {
        if (!component) {
          return { status: 400, body: { code: 400, message: "缺少 oa_id 或 component" } };
        }
        partial = validatePartialResponse(rec.components, rec.response, {
          [component]: compValue,
        });
      }

      // 用 open_message_id 定位组件下标（用于精确 PATCH 那张卡）
      if (openMessageId && rec.platform_msg_ids) {
        msgIndex = rec.platform_msg_ids.indexOf(openMessageId);
        if (msgIndex < 0) msgIndex = undefined;
      }

      const updated =
        typeof service.respondPartial === "function"
                ? await service.respondPartial(oaId, partial, msgIndex, cardToken, operatorId, skipUpdate)
                : await service.respond(oaId, partial, msgIndex, cardToken, operatorId, skipUpdate);
      void operatorAttr(operator);
      const done = Boolean(
        updated && updated.status === "RESPONDED" && updated.response,
      );
            // 卡片更新已由 service.respond/respondPartial 内完成，
            // 回调响应只回 toast，不再带 card（避免飞书用响应体整卡替换覆盖更新结果）
            const result: CallbackResult = {
        status: 200,
        body: {
          toast: {
            type: "success",
            content: done ? "已收到，全部完成" : "已记录",
          },
        },
      };
            // skipUpdate 场景：状态已落库，卡片更新作为延时动作返回，
            // 由调度方在 ACK 之后再调用（飞书要求先响应回调再更新，否则更新后立即复原）
      if (skipUpdate) {
        result.update = () => service.updateCard(oaId, msgIndex, cardToken, operatorId);
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: 400, body: { code: 400, message: msg } };
    }
  })();
}

function operatorAttr(op: Record<string, unknown> | undefined): string {
  return op ? String(op.open_id ?? "") : "";
}