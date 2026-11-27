/**
 * 企业微信回调处理：验签 → 解密 → template_card_event 按钮回执。
 * Node 版和 Worker 版共用。
 */

import { OaService } from "./service.js";
import { parseWecomEvent, verifyWecomSignature, type WecomCryptoConfig } from "./wecom-crypto.js";
import { validateResponse } from "./validate.js";

export interface WecomCallbackResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * 处理企微应用回调。
 * @param cfg 企微加密配置（token / aesKey / corpId）
 * @param searchParams URL 查询参数（msg_signature / timestamp / nonce / echostr）
 * @param rawBody POST 原始 body 字符串
 */
export async function handleWecomCallback(
  service: OaService,
  cfg: WecomCryptoConfig,
  searchParams: URLSearchParams,
  rawBody: string,
): Promise<WecomCallbackResult> {
  const query = {
    msgSignature: searchParams.get("msg_signature") ?? undefined,
    timestamp: searchParams.get("timestamp") ?? undefined,
    nonce: searchParams.get("nonce") ?? undefined,
  };

  // GET：URL 验证（企微要求返回解密后的 echostr 明文）
  if (searchParams.get("method") === "GET") {
    const echostr = searchParams.get("echostr") ?? "";
    const ok = await verifyWecomSignature(cfg, query, echostr);
    if (!ok) return { status: 403, body: { message: "签名校验失败" } };
    try {
      const ev = await parseWecomEvent(cfg, echostr);
      return { status: 200, body: { message: "ok", echo: ev.raw } };
    } catch (err) {
      return { status: 400, body: { message: `解密失败: ${(err as Error).message}` } };
    }
  }

  // POST：事件通知
  let encrypt = "";
  try {
    const outer = JSON.parse(rawBody) as { encrypt?: string };
    encrypt = outer.encrypt ?? "";
  } catch {
    return { status: 400, body: { message: "body 不是合法 JSON" } };
  }
  if (!encrypt) return { status: 400, body: { message: "缺少 encrypt 字段" } };

  const ok = await verifyWecomSignature(cfg, query, encrypt);
  if (!ok) return { status: 403, body: { message: "签名校验失败" } };

  try {
    const ev = await parseWecomEvent(cfg, encrypt);
    if (ev.event === "template_card_event") {
      const v = ev.cardAction?.value ? parseActionValue(ev.cardAction.value) : undefined;
      if (v && v.oa_id && v.component) {
        const rec = await service.get(v.oa_id);
        if (rec) {
          const response = validateResponse(rec.components, { [v.component]: v.value });
          await service.respond(v.oa_id, response);
        }
      }
      return { status: 200, body: { errcode: 0, errmsg: "ok" } };
    }
    // 其他事件（subscribe / enter_agent / 文本消息），MVP 直接 ack
    return { status: 200, body: { errcode: 0, errmsg: "ok" } };
  } catch (err) {
    return { status: 400, body: { message: `处理失败: ${(err as Error).message}` } };
  }
}

/** cardAction.value 为 JSON 字符串，解析失败返回 undefined */
function parseActionValue(raw: string): { oa_id?: string; component?: string; value?: string } | undefined {
  try {
    return JSON.parse(raw) as { oa_id?: string; component?: string; value?: string };
  } catch {
    return undefined;
  }
}