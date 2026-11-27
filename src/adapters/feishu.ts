import type { Adapter, SendContext, SendResult } from "../core/adapter.js";
import { buildActionElements, buildAnsweredCard, buildProgressCard, buildResultCard, renderCard, renderResultText } from "../core/card-render.js";
import { FeishuApi } from "../core/feishu-api.js";
import type { OaRecord } from "../core/models.js";

/**
 * 飞书 Adapter：把统一组件协议渲染为飞书交互卡片（V2 消息卡）。
 *
 * 依赖：
 * - OA_FEISHU_APP_ID / OA_FEISHU_APP_SECRET：应用凭证，用于获取 tenant_access_token
 * - OA_FEISHU_ENCRYPT_KEY / OA_FEISHU_VERIFICATION_TOKEN：回调验签/解密（可选）
 * - OA_APP_BASE_URL：部署公网地址，用于生成卡片回调链接
 *
 * 回调事件由 HTTP 层转发给 handleFeishuCallback。
 */
export class FeishuAdapter implements Adapter {
  readonly platform = "feishu";
  private appId: string;
  private appSecret: string;
  private allowedIds: Set<string>;
  private msgUrl = "https://open.feishu.cn/open-apis/im/v1/messages";

  constructor(appId: string, appSecret: string, allowedIds: string[] = []) {
    this.appId = appId;
    this.appSecret = appSecret;
    // 去重 + 去空
    this.allowedIds = new Set(allowedIds.map((s) => s.trim()).filter(Boolean));
  }

  async send(rec: OaRecord, ctx: SendContext): Promise<SendResult> {
    const targetId = rec.target.user_id ?? rec.target.gateway_user_id;
    if (!targetId) {
      throw new Error("飞书发送缺少目标用户 ID（user_id / gateway_user_id）");
    }
    // 白名单授权：配置了白名单才拦截；未配置视为放行（dev 兜底）
    if (this.allowedIds.size > 0 && !this.allowedIds.has(targetId)) {
      throw new Error(`用户 ${targetId} 不在飞书白名单（OA_FEISHU_ALLOWED_IDS），已拒绝发送`);
    }
      const api = new FeishuApi({ appId: this.appId, appSecret: this.appSecret });
      const token = await api.getTenantToken();
      // 拆卡：每个组件一张卡，独立回执
      const ids: string[] = [];
      for (let i = 0; i < rec.components.length; i++) {
        const card = this.buildCardForComponent(rec, i, ctx);
        const body = {
          receive_id: targetId,
          msg_type: "interactive",
          content: JSON.stringify(card),
        };
        const url = new URL(this.msgUrl);
        url.searchParams.set("receive_id_type", "open_id");
        const res = await fetch(url.toString(), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        const json = (await res.json()) as {
          code?: number;
          msg?: string;
          data?: { message_id?: string };
        };
        if (json.code !== 0) {
          throw new Error(`飞书发送消息失败（第 ${i + 1}/${rec.components.length} 张）: ${json.code} ${json.msg}`);
        }
        if (json.data?.message_id) ids.push(json.data.message_id);
      }
      return {
        platform: "feishu",
        platform_msg_id: ids[0],
        platform_msg_ids: ids,
      };
    }

    /**
     * 按组件构建一张卡：
     * - choice/confirm/multi → 按钮组（JSON 1.0 结构，标签 + 选项按钮，value 回传）
     * - text → 输入框 + 表单容器 + 提交按钮（JSON 2.0 结构）
     * 卡片头部始终带总进度（第 n/N 题）与 OA 标题。
     */
    private buildCardForComponent(rec: OaRecord, index: number, ctx: SendContext): Record<string, unknown> {
      const comp = rec.components[index];
          // V1 卡 header 只放 OA 标题（去掉【n/N】前缀）；V2 卡无 header，标题在 markdown 首行加粗
          const title = rec.title;
      const description = rec.description ? `${rec.description}\n` : "";
          // V2（text/multi）没有 header，需在正文首行加粗标题；V1 由 header 承载标题
          const titleLine = `**${rec.title}**\n`;
          const questionText = `${description}**${comp.label ?? comp.name}**`;
          const v2QuestionText = `${titleLine}${description}**${comp.label ?? comp.name}**`;

      if (comp.type === "text" || comp.type === "multi") {
        const isMulti = comp.type === "multi";
        return {
          schema: "2.0",
          body: {
          elements: [
                    { tag: "markdown", content: v2QuestionText },
              {
                tag: "form",
                elements: [
                  ...(isMulti
                    ? [
                        {
                          tag: "multi_select_static",
                          element_id: `multi_${rec.oa_id.replace(/\W/g, "_")}`,
                          name: comp.name,
                          required: comp.required !== false,
                          placeholder: {
                            tag: "plain_text",
                            content: comp.placeholder ?? "请选择（可多选）",
                          },
                          options: (comp.options ?? []).map((o) => ({
                            text: { tag: "plain_text", content: o.label },
                            value: o.value,
                          })),
                        },
                      ]
                    : [
                        {
                          tag: "input",
                          element_id: `input_${rec.oa_id.replace(/\W/g, "_")}`,
                          name: comp.name,
                          required: comp.required !== false,
                          placeholder: comp.placeholder
                            ? { tag: "plain_text", content: comp.placeholder }
                            : undefined,
                          label: { tag: "plain_text", content: comp.label ?? comp.name },
                        },
                      ]),
                  {
                    tag: "button",
                    text: { tag: "plain_text", content: "提交" },
                    type: "primary",
                    action_type: "form_submit",
                    value: { oa_id: rec.oa_id, component: comp.name },
                  },
                ],
                name: `form_${comp.name}`,
              },
          ],
          },
        };
      }

      // choice/confirm/multi：按钮组卡（JSON 1.0）
      const ownActions = buildActionElements(rec, undefined).filter((e: Record<string, unknown>) => {
        if (e.tag !== "action") return false;
        const acts = (e.actions as { value?: { component?: string } }[]) ?? [];
        return acts.some((a) => a.value?.component === comp.name);
      });
      return {
        config: { wide_screen_mode: true },
        header: { title: { tag: "plain_text", content: title } },
        elements: [
          { tag: "div", text: { tag: "lark_md", content: questionText } },
          ...ownActions,
          ...(ctx.appBaseUrl
            ? [{ tag: "note", elements: [{ tag: "lark_md", content: `🔗 也可在网页填写: ${ctx.appBaseUrl}/r/${rec.oa_id}` }] }]
            : []),
        ],
    };
  }

      /**
                   * 更新已发送的卡片。
                         * 优先用卡片回传回调里带的 token 调官方 card/update 接口（长连接/webhook 通用）；
                         * 无 token 时退回 PATCH im/messages（仅对非交互消息有效，交互卡由 token 接口承载）。
                   */
                        async update(rec: OaRecord, _ctx: SendContext, msgIndex?: number, cardToken?: string, openId?: string): Promise<void> {
              const api = new FeishuApi({ appId: this.appId, appSecret: this.appSecret });
              const token = await api.getTenantToken();
                    // RESPONDED/CANCELLED/EXPIRED → 无按钮的结果卡；部分提交/进行中 → 带按钮的进度卡
                    const card =
                      rec.status === "RESPONDED"
                      ? rec.components.length === 1
                                            ? buildAnsweredCard(rec, msgIndex ?? 0)
                                            : buildResultCard(rec)
                      : rec.status === "CANCELLED" || rec.status === "EXPIRED"
                                            ? buildResultCard(rec)
                                            : msgIndex !== undefined && rec.components[msgIndex]
                                              ? this.buildComponentCard(rec, msgIndex, _ctx)
                                              : buildProgressCard(rec);
                          if (cardToken) {
                            // 官方姿势：交互回传后 ACK 已完成（上层 dispatch），此处用 token 更新卡片
                            // V1 独享卡片（button 按钮卡）更新必填 open_ids，且须放在 card 对象内
                                                    const cardBody = { ...(card as object) };
                                                    if (openId && !("schema" in card)) {
                                                      (cardBody as Record<string, unknown>).open_ids = [openId];
                                                    }
                                                    const body = { token: cardToken, card: cardBody };
                            const res = await fetch("https://open.feishu.cn/open-apis/interactive/v1/card/update", {
                              method: "POST",
                              headers: {
                                Authorization: `Bearer ${token}`,
                                "Content-Type": "application/json; charset=utf-8",
                              },
                                                      body: JSON.stringify(body),
                            });
                            const json = (await res.json()) as { code?: number; msg?: string };
                            if (json.code !== 0) {
                              console.error(`[feishu] card/update FAIL: ${JSON.stringify(json)}`);
                              await this.sendStatusMessage(rec, token);
                            } else {
                              console.log(`[feishu] card/update OK msgIndex=${msgIndex}`);
                            }
                            return;
                          }
                          const msgId = rec.platform_msg_id;
                          if (!msgId) return;
                          const res = await fetch(`${this.msgUrl}/${encodeURIComponent(msgId)}`, {
                            method: "PATCH",
                            headers: {
                              Authorization: `Bearer ${token}`,
                              "Content-Type": "application/json",
                            },
                            body: JSON.stringify({ content: JSON.stringify(card) }),
                          });
                          const json = (await res.json()) as { code?: number; msg?: string };
                          if (json.code !== 0) {
                            console.error(`[feishu] PATCH FAIL: ${JSON.stringify(json)}`);
                            await this.sendStatusMessage(rec, token);
                          }
      }

                                /**
                                 * 撤回已发送的消息（CANCELLED 后把卡从会话里删掉）。
                                 * 拆卡场景逐张删除；接口删除失败不抛错（消息可能已被删/不可删），由上层兜底更新卡片。
                                 */
                                async recall(rec: OaRecord, _ctx: SendContext): Promise<void> {
                                  const msgIds = rec.platform_msg_ids?.length ? rec.platform_msg_ids : (rec.platform_msg_id ? [rec.platform_msg_id] : []);
                                  if (!msgIds.length) return;
                                  const api = new FeishuApi({ appId: this.appId, appSecret: this.appSecret });
                                  const token = await api.getTenantToken();
                                  for (const id of msgIds) {
                                    try {
                                      const res = await fetch(`${this.msgUrl}/${encodeURIComponent(id)}`, {
                                        method: "DELETE",
                                        headers: { Authorization: `Bearer ${token}` },
                                      });
                                      const json = (await res.json()) as { code?: number; msg?: string };
                                      if (json.code !== 0) {
                                        console.error(`[feishu] RECALL FAIL message_id=${id}: ${json.code} ${json.msg}`);
                                      } else {
                                        console.log(`[feishu] RECALL OK message_id=${id}`);
                                      }
                                    } catch (err) {
                                      console.error(`[feishu] recall 异常 message_id=${id}:`, err);
                                    }
                                  }
                                }

            /** 单组件卡：读已选区（禁用已选按钮），展示该题结果。text/multi 输出 2.0，choice/confirm 输出 1.0 */
            private buildComponentCard(rec: OaRecord, index: number, ctx: SendContext): Record<string, unknown> {
              const comp = rec.components[index];
              const answered = (rec.response ?? {}) as Record<string, unknown>;
              const done = answered[comp.name] !== undefined && answered[comp.name] !== "";
                                          const title = rec.title;
              const statusLine = done
                              ? `\n✅ ${
                    comp.type === "multi" && Array.isArray(answered[comp.name])
                      ? (answered[comp.name] as string[])
                          .map(
                            (v) =>
                              comp.options?.find((o) => o.value === v)?.label ?? String(v),
                          )
                          .join("、")
                      : comp.type === "choice"
                        ? (comp.options?.find((o) => o.value === answered[comp.name])?.label ?? String(answered[comp.name]))
                                      : comp.type === "confirm"
                                        ? answered[comp.name] === "false" || answered[comp.name] === false
                                          ? "已拒绝"
                                          : "已确认"
                                        : String(answered[comp.name])
                  }`
                : "";
                          const questionText = `${rec.description ? `${rec.description}\n` : ""}**${comp.label ?? comp.name}**${statusLine}`     ;
                                        // V2（text/multi）无 header，标题加粗放正文首行
                                        const v2QuestionText = `**${rec.title}**\n${questionText}`;

                          // text / multi → 2.0（与发送时同构，PATCH 不炸）
                          if (comp.type === "text" || comp.type === "multi") {
                            const isMulti = comp.type === "multi";
                            return {
                              schema: "2.0",
                              body: {
                                elements: [
                                  {
                                    tag: "markdown",
                                                                      content: `${v2QuestionText}${done ? "\n✅ 已完成" : ""}`,
                                  },
                                  ...(done
                                    ? []
                                    : [
                                        {
                                          tag: "form",
                                          elements: [
                                            ...(isMulti
                                              ? [
                                                  {
                                                    tag: "multi_select_static",
                                                    element_id: `multi_${rec.oa_id.replace(/\W/g, "_")}`,
                                                    name: comp.name,
                                                    required: comp.required !== false,
                                                    placeholder: {
                                                      tag: "plain_text",
                                                      content: comp.placeholder ?? "请选择（可多选）",
                                                    },
                                                    options: (comp.options ?? []).map((o) => ({
                                                      text: { tag: "plain_text", content: o.label },
                                                      value: o.value,
                                                    })),
                                                  },
                                                ]
                                              : [
                                                  {
                                                    tag: "input",
                                                    element_id: `input_${rec.oa_id.replace(/\W/g, "_")}`,
                                                    name: comp.name,
                                                    required: comp.required !== false,
                                                    placeholder: comp.placeholder
                                                      ? { tag: "plain_text", content: comp.placeholder }
                                                      : undefined,
                                                    label: { tag: "plain_text", content: comp.label ?? comp.name },
                                                  },
                                                ]),
                                            {
                                              tag: "button",
                                              text: { tag: "plain_text", content: "提交" },
                                              type: "primary",
                                              action_type: "form_submit",
                                              value: { oa_id: rec.oa_id, component: comp.name },
                                            },
                                          ],
                                          name: `form_${comp.name}`,
                                        },
                                      ]),
                                ],
                              },
                            };
                          }

                          // choice / confirm → 1.0
              return {
                config: { wide_screen_mode: true },
                header: { title: { tag: "plain_text", content: title } },
                elements: [
                              { tag: "div", text: { tag: "lark_md", content: questionText } },
                  ...buildActionElements(rec, answered).filter((e: Record<string, unknown>) => {
                    if (e.tag !== "action") return false;
                    const acts = (e.actions as { value?: { component?: string } }[]) ?? [];
                    return acts.some((a) => a.value?.component === comp.name);
                  }),
                              done
                                ? { tag: "note", elements: [{ tag: "lark_md", content: "✅ 此题已完成" }] }
                                : ctx.appBaseUrl
                                  ? { tag: "note", elements: [{ tag: "lark_md", content: `🔗 也可在网页填写: ${ctx.appBaseUrl}/r/${rec.oa_id}` }] }
                                  : { tag: "note", elements: [{ tag: "lark_md", content: "请选择" }] },
                ],
              };
            }

            /** 结果态通知文本（卡片 PATCH 失败的兜底） */
            private async sendStatusMessage(rec: OaRecord, token: string): Promise<void> {
        const targetId = rec.target.user_id ?? rec.target.gateway_user_id;
        if (!targetId) return;
              const lines: string[] = [];
        if (rec.status === "RESPONDED" && rec.response) {
                lines.push(`✅ 已收到你的选择：**${rec.title}**`);
                lines.push(renderResultText(rec));
              } else if (rec.status === "CANCELLED") {
                lines.push(`❌ **${rec.title}** 已取消`);
              } else if (rec.status === "EXPIRED") {
                lines.push(`⏰ **${rec.title}** 已过期`);
        }
              if (lines.length === 0) return;
        const url = new URL(this.msgUrl);
        url.searchParams.set("receive_id_type", "open_id");
        const res = await fetch(url.toString(), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            receive_id: targetId,
            msg_type: "text",
            content: JSON.stringify({ text: lines.join("\n") }),
          }),
        });
        const json = (await res.json()) as { code?: number; msg?: string };
        if (json.code !== 0) {
                throw new Error(`飞书发送状态消息失败: ${json.code} ${json.msg}`);
        }
      }
}