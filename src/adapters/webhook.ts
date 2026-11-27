import type { Adapter, SendContext, SendResult } from "../core/adapter.js";
import { renderCard } from "../core/card-render.js";
import type { OaRecord } from "../core/models.js";

/**
 * Webhook Adapter：本地开发/测试用"伪 IM"。
 * 把 OA 渲染成一段可直接回复的文本，并提供一个交互方式的回执链接，
 * 方便在没有真实飞书应用时用 curl 打通完整闭环。
 *
 * 生产环境请使用真实的飞书 / 钉钉 / 企微 Adapter。
 */
export class WebhookAdapter implements Adapter {
  readonly platform = "webhook";

  async send(rec: OaRecord, ctx: SendContext): Promise<SendResult> {
    const { title, text, hint } = renderCard(rec);
    // 回执链接：回复地址指向 Gateway 的 /api/v1/oa/:id/reply
    const replyUrl = `${ctx.appBaseUrl}/api/v1/oa/${rec.oa_id}/reply`;
    console.log("[webhook] 发送 OA:\n" + [
      `📣 ${title}`,
      text,
      `（${hint}）`,
      `回复: curl -X POST -H 'Authorization: Bearer ${ctx.apiToken}' ${replyUrl} -d '{"environment":"staging"}'`,
    ].join("\n"));
    return { platform: "webhook" };
  }
}