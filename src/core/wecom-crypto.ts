/**
 * 企业微信回调消息处理（模板卡片按钮事件）。
 *
 * 官方加密协议：
 * - POST /webhook/wecom?msg_signature=...&timestamp=...&nonce=...
 * - body: { "encrypt": "base64(AES-CBC(...))" }
 * - 验签: SHA1(sort(token, timestamp, nonce, encrypt)) === msg_signature
 * - 明文: random(16) + len(4) + msg + receiveId
 */

import { aesCbcDecrypt, unpackWecomPlain, wecomAesKey } from "./aescbc.js";

export interface WecomCryptoConfig {
  token: string;
  aesKey: string; // 43 字符，不带 =
  corpId: string;
}

async function sha1Hex(data: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(data) as unknown as BufferSource,
  );
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 企微标准验签 */
export async function verifyWecomSignature(
  cfg: WecomCryptoConfig,
  query: { msgSignature?: string; timestamp?: string; nonce?: string },
  encrypt: string,
): Promise<boolean> {
  const { msgSignature, timestamp, nonce } = query;
  if (!msgSignature || !timestamp || !nonce) return false;
  const sorted = [cfg.token, timestamp, nonce, encrypt].sort().join("");
  const expect = await sha1Hex(sorted);
  return expect === msgSignature;
}

export interface WecomEvent {
  /** 解密后的完整消息体 */
  raw: Record<string, unknown>;
  event: string;
  /** 按钮点击回调（template_card_event） */
  taskId?: string;
  cardAction?: { value?: string };
  fromUser?: string;
  msgId?: string;
  createTime?: string;
}

/** 解密并解析企微回调消息体 */
export async function parseWecomEvent(
  cfg: WecomCryptoConfig,
  encrypt: string,
): Promise<WecomEvent> {
  const key = wecomAesKey(cfg.aesKey); // 32 字节
  const iv = key.slice(0, 16);
  const plain = await aesCbcDecrypt(key, iv, encrypt);
  const { msg, receiveId } = unpackWecomPlain(plain);
  if (receiveId !== cfg.corpId) {
    throw new Error(`企微 receiveId 不匹配: ${receiveId}`);
  }
  const raw = JSON.parse(msg) as Record<string, unknown>;
  const event = String(raw.Event ?? "");
  const we: WecomEvent = { raw, event };
  if (event === "template_card_event") {
    const actionInfo = raw.ActionInfo as Record<string, unknown> | undefined;
    we.taskId = String(raw.TaskId ?? "");
    we.cardAction = actionInfo?.CardAction as { value?: string } | undefined;
  }
  if (event === "subscribe" || event === "enter_agent" || event === "click") {
    we.fromUser = String(raw.FromUserName ?? "");
  }
  if (raw.MsgId) we.msgId = String(raw.MsgId);
  if (raw.CreateTime) we.createTime = String(raw.CreateTime);
  return we;
}