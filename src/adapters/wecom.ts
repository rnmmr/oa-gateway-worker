/**
 * 企业微信 Adapter：应用消息 template_card 发送 + 卡片按钮 URL 回调。
 *
 * 发送：POST /cgi-bin/message/send (access_token)
 * 卡片：template_card 类型按钮（button_selection），点击跳转 OA 回复 URL。
 *
 * 回复闭环走通用 Web 回复页（/r/:oa_id），不依赖企微原生解密回调，
 * 因此发送组件统一渲染成 text/choice/confirm 均可回复的页面。
 * 企微原生 template_card_event 回调同样支持（见 wecom-crypto.ts）。
 */

import type { Adapter, SendContext, SendResult } from "../core/adapter.js";
import { renderCard } from "../core/card-render.js";
import type { Component, OaRecord } from "../core/models.js";

export class WecomAdapter implements Adapter {
  readonly platform = "wecom";
  private corpId: string;
  private agentId: string;
  private secret: string;
  private tokenUrl = "https://qyapi.weixin.qq.com/cgi-bin/gettoken";
  private sendUrl = "https://qyapi.weixin.qq.com/cgi-bin/message/send";

  constructor(corpId: string, agentId: string, secret: string) {
    this.corpId = corpId;
    this.agentId = agentId;
    this.secret = secret;
  }

  private async accessToken(): Promise<string> {
    const url =
      `${this.tokenUrl}?corpid=${encodeURIComponent(this.corpId)}&corpsecret=${encodeURIComponent(this.secret)}`;
    const res = await fetch(url);
    const json = (await res.json()) as { errcode?: number; errmsg?: string; access_token?: string };
    if (json.errcode !== 0 || !json.access_token) {
      throw new Error(`企微获取 access_token 失败: ${json.errcode} ${json.errmsg}`);
    }
    return json.access_token;
  }

  async send(rec: OaRecord, ctx: SendContext): Promise<SendResult> {
    const token = await this.accessToken();
    const body = this.buildMessage(rec, ctx);
    const res = await fetch(`${this.sendUrl}?access_token=${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { errcode?: number; errmsg?: string; msgid?: string };
    if (json.errcode !== 0) {
      throw new Error(`企微发送消息失败: ${json.errcode} ${json.errmsg}`);
    }
    return { platform: "wecom", platform_msg_id: json.msgid };
  }

  /** 组件 → 企微 template_card 消息体 */
  private buildMessage(rec: OaRecord, ctx: SendContext): Record<string, unknown> {
    const { title, text, hint } = renderCard(rec);
    const replyUrl = `${ctx.appBaseUrl}/r/${rec.oa_id}`;

    // 首个组件解析为卡片按钮选择（最多 6 个选项；text 则只展示回复链接）
    const comp = rec.components[0];
    const options = comp?.type === "choice" ? (comp.options ?? []).slice(0, 6) : [];

    const card = {
      card_type: "text_notice",
      source: { icon_url: "", desc: "OA Gateway", desc_color: 0 },
      main_title: { title },
      quote_area: { type: 1, url: replyUrl, appid: "", title: "在手机上回复", quote_text: hint },
      horizontal_content_list: [],
      card_action: { type: 1, url: replyUrl },
      task_id: rec.oa_id,
      button_list:
        options.length > 0
          ? options.map((o) => ({
              text: o.label,
              style: 1,
              key: JSON.stringify({ oa_id: rec.oa_id, component: comp!.name, value: o.value }),
            }))
          : [{ text: "打开回复页", style: 2, key: replyUrl }],
    };
    return {
      touser: rec.target.user_id ?? rec.target.gateway_user_id,
      msgtype: "template_card",
      agentid: Number(this.agentId),
      template_card: card,
      enable_id_trans: 0,
    };
  }

  update?(): Promise<void> {
    // 企微卡片不支持原地更新（需消息撤回），MVP 跳过
    return Promise.resolve();
  }
}

/** 供 wecom-crypto 使用的卡片 key 编码 */
export function encodeCardKey(payload: Record<string, string>): string {
  return JSON.stringify(payload);
}