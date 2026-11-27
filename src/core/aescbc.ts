/**
 * 通用 AES-CBC + PKCS7 解密（钉钉 / 企业微信回调共用）。
 * 基于 WebCrypto，Node 16+ / Workers 均可用。
 *
 * - 钉钉：key = base64decode(aes_key)，iv = 16 个 0x00
 * - 企微：key = base64decode(aes_key + "=")，iv = key 前 16 字节
 */

import { base64ToBytes } from "./feishu-crypto.js";

function pkcs7Unpad(data: Uint8Array): Uint8Array {
  if (data.length === 0) throw new Error("空密文");
  const pad = data[data.length - 1];
  if (pad < 1 || pad > 16 || pad > data.length) throw new Error("PKCS7 填充非法");
  for (let i = data.length - pad; i < data.length; i++) {
    if (data[i] !== pad) throw new Error("PKCS7 填充校验失败");
  }
  return data.slice(0, data.length - pad);
}

async function importAesKey(rawKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    rawKey as unknown as BufferSource,
    { name: "AES-CBC" },
    false,
    ["decrypt"],
  );
}

/**
 * 解密 AES-CBC 密文（Base64 输入），返回 UTF-8 明文（已去 PKCS7 填充）。
 * @param key32 32 字节（256-bit）密钥
 * @param iv16 16 字节初始向量
 * @param cipherB64 Base64 密文
 */
export async function aesCbcDecrypt(
  key32: Uint8Array,
  iv16: Uint8Array,
  cipherB64: string,
): Promise<string> {
  const cipher = base64ToBytes(cipherB64);
  const key = await importAesKey(key32);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-CBC", iv: iv16 as unknown as BufferSource },
    key,
    cipher as unknown as BufferSource,
  );
  const unpadded = pkcs7Unpad(new Uint8Array(plain));
  return new TextDecoder().decode(unpadded);
}

/** 企微 43 字符 base64 aes_key → 32 字节 key */
export function wecomAesKey(aesKey: string): Uint8Array {
  return base64ToBytes(aesKey + "=");
}

/** 钉钉 base64 aes_key → 32 字节 key + 16 字节零 IV */
export function dingtalkAesKey(aesKey: string): { key: Uint8Array; iv: Uint8Array } {
  return { key: base64ToBytes(aesKey), iv: new Uint8Array(16) };
}

/**
 * 企微解密消息体明文布局：random(16) + msg_len(4, 大端) + msg + receiveid。
 * 返回 { msg, receiveId }。
 */
export function unpackWecomPlain(plain: string): { msg: string; receiveId: string } {
  const bytes = new TextEncoder().encode(plain);
  if (bytes.length < 20) throw new Error("企微明文过短");
  const lenView = new DataView(bytes.buffer, bytes.byteOffset + 16, 4);
  const msgLen = lenView.getUint32(0, false);
  if (msgLen < 0 || 16 + 4 + msgLen > bytes.length) throw new Error("企微明文长度非法");
  const msg = new TextDecoder().decode(bytes.slice(20, 20 + msgLen));
  const receiveId = new TextDecoder().decode(bytes.slice(20 + msgLen));
  return { msg, receiveId };
}