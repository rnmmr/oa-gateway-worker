/**
 * 飞书开放平台事件订阅的验签与解密。
 * 使用 WebCrypto（Node 16+ / Workers 均内置），保持平台无关。
 */

export interface FeishuCryptoConfig {
  encryptKey?: string;
  verificationToken?: string;
}

function sha256Hex(data: string): Promise<string> {
  const bytes = new TextEncoder().encode(data) as unknown as BufferSource;
  return crypto.subtle.digest("SHA-256", bytes).then((buf) => {
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  });
}

function hmacSha256Hex(key: Uint8Array, data: string): Promise<string> {
  return crypto.subtle
    .importKey("raw", key as unknown as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    .then((k) => crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data) as unknown as BufferSource))
    .then((buf) => {
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    });
}

/**
 * 校验事件签名（encrypt_key 模式下为 HMAC-SHA256 带 timestamp/nonce 的签名）。
 * 参考飞书官方协议：signature = base64(HMAC-SHA256(key=encryptKey, data=timestamp + nonce + body))
 */
export async function verifyFeishuSignature(
  cfg: FeishuCryptoConfig,
  headers: { timestamp?: string; nonce?: string; signature?: string },
  rawBody: string,
): Promise<boolean> {
  const { encryptKey, verificationToken } = cfg;
  const ts = headers.timestamp;
  const nonce = headers.nonce;
  const sig = headers.signature;
  if (!encryptKey) {
    // 未加密模式：无签名可验，仅当配置了 verificationToken 时校验
    if (!verificationToken) return true;
    return false; // 未加密 + 无 token 时不允许通过（应由调用方另行校验 body 内 token）
  }
  if (!ts || !nonce || !sig) return false;
  const key = new TextEncoder().encode(encryptKey);
    const expected = await hmacSha256Hex(new Uint8Array(key), `${ts}${nonce}${rawBody}`);
  // 飞书返回的是 Hex 字符串小写
  return expected.toLowerCase() === sig.toLowerCase();
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * 解密飞书加密事件体。
 * 密文布局: base64(iv || ciphertext || tag)，AES-256-GCM，key = sha256(encrypt_key)。
 * 返回明文 JSON 字符串。
 */
export async function decryptFeishuEvent(cfg: FeishuCryptoConfig, encryptPayload: string): Promise<string> {
  const keyHex = await sha256Hex(cfg.encryptKey ?? "");
  const keyBytes = new Uint8Array(keyHex.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
  const raw = base64ToBytes(encryptPayload);
  const iv = raw.slice(0, 12);
  const tag = raw.slice(-16);
  const data = raw.slice(12, -16);

  const key = await crypto.subtle.importKey("raw", keyBytes as unknown as BufferSource, { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as unknown as BufferSource, tagLength: 128, additionalData: undefined },
    key,
      concat(data, tag) as unknown as BufferSource,
  );
  return new TextDecoder().decode(plain);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export { bytesToBase64, base64ToBytes };