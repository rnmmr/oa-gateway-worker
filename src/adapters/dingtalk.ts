/**
 * 钉钉 Adapter：工作通知 actionCard 发送。
 *
 * 发送：POST /topapi/message/corpconversation/asyncsend_v2 (access_token)
 * 卡片：actionCard 文本 + 按钮（最多 2 个），点击跳 OA 回复 URL。
 *
 * 回复闭环走统一 Web 回复页 /r/:oa_id（所有平台通用）；
 * 钉钉原生互动卡片回调留到 P1（如需要）。
 */

import type { Adapter, SendContext, SendResult } from "../core/adapter.js";
import { renderCard } from "../core/card-render.js";
import type { OaRecord } from "../core/models.js";

export class DingtalkAdapter implements Adapter {
  readonly platform = "dingtalk";
  private appKey: string;
  private appSecret: string;
  private agentId: number;
  private tokenUrl = "https://oapi.dingtalk.com/gettoken";
  private sendUrl = "https://oapi.dingtalk.com/topapi/message/corpconversation/asyncsend_v2";

  constructor(appKey: string, appSecret: string, agentId: number | string) {
    this.appKey = appKey;
    this.appSecret = appSecret;
    this.agentId = Number(agentId);
  }

  private async accessToken(): Promise<string> {
    const url =
      `${this.tokenUrl}?appkey=${encodeURIComponent(this.appKey)}&appsecret=${encodeURIComponent(this.appSecret)}`;
    const res = await fetch(url);
    const json = (await res.json()) as { errcode?: number; errmsg?: string; access_token?: string };
    if (json.errcode !== 0 || !json.access_token) {
      throw new Error(`钉钉获取 access_token 失败: ${json.errcode} ${json.errmsg}`);
    }
    return json.access_token;
  }

  async send(rec: OaRecord, ctx: SendContext): Promise<SendResult> {
    const token = await this.accessToken();
    const body = {
          agent_id: this.agentId,
      userid_list: rec.target.user_id ?? rec.target.gateway_user_id,
      msg: {
        msgtype: "actionCard",
        actionCard: this.buildActionCard(rec, ctx),
      },
    };
    const res = await fetch(`${this.sendUrl}?access_token=${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { errcode?: number; errmsg?: string; task_id?: string };
    if (json.errcode !== 0) {
      throw new Error(`钉钉发送消息失败: ${json.errcode} ${json.errmsg}`);
    }
    return { platform: "dingtalk", platform_msg_id: json.task_id };
  }

  private buildActionCard(rec: OaRecord, ctx: SendContext): Record<string, unknown> {
    const { title, text, hint } = renderCard(rec);
    const replyUrl = `${ctx.appBaseUrl}/r/${rec.oa_id}`;

    // actionCard 最多 2 个按钮：choice 正好 2 个选项时映射为两个按钮，
    // 否则固定"打开回复页"（Web 端可看完整组件）
    const comp = rec.components[0];
    const opts = comp?.type === "choice" ? comp.options ?? [] : [];
    let btns: Record<string, unknown>[];
    if (opts.length === 2) {
      btns = [
        {
          title: `✅ ${opts[0].label}`,
          action_url: `${replyUrl}?${encodeURIComponent(comp!.name)}=${encodeURIComponent(opts[0].value)}`,
        },
        {
          title: `🚫 ${opts[1].label}`,
          action_url: `${replyUrl}?${encodeURIComponent(comp!.name)}=${encodeURIComponent(opts[1].value)}`,
        },
      ];
    } else {
      btns = [{ title: "打开回复页", action_url: replyUrl }];
    }

    return {
      title,
      text: `${text}\n\n（${hint}）`,
      btn_orientation: "1",
      btns,
    };
  }

  update?(): Promise<void> {
    // 工作通知不支持原地更新，跳过
    return Promise.resolve();
  }
}