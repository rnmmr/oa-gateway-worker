/**
 * Worker KV 辅助：平台 access_token 缓存（2h 有效，KV 存 1.8h 提前换）、
 * 通用短写缓存（JSON 序列化）。
 */

const TOKEN_TTL_MS = 100_000; // 平台 access_token 实际 7200s，保守取 100s 防止签名漂移
const PREFIX = "auth:";

export class KvCache {
  constructor(private kv: KVNamespace) {}

  private async getJson<T>(key: string): Promise<T | undefined> {
    const raw = await this.kv.get(key);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private async putJson(key: string, value: unknown, ttlSec?: number): Promise<void> {
    await this.kv.put(key, JSON.stringify(value), ttlSec ? { expirationTtl: ttlSec } : undefined);
  }

  /** 平台 access_token 带 key（corpId/appId）缓存 */
  async getPlatformToken(scope: string): Promise<string | undefined> {
    const v = await this.getJson<{ token: string; exp: number }>(`${PREFIX}${scope}`);
    if (!v) return undefined;
    // 距过期 < 10s 视为失效
    if (v.exp - Date.now() < 10_000) return undefined;
    return v.token;
  }

  /** 存 token：ttl 设为 TOKEN_TTL_MS 或显式 */
  async putPlatformToken(scope: string, token: string, ttlMs = TOKEN_TTL_MS): Promise<void> {
    await this.putJson(`${PREFIX}${scope}`, { token, exp: Date.now() + ttlMs }, Math.ceil(ttlMs / 1000));
  }

  /** 通用 KV JSON 缓存 */
  async cacheGet<T>(key: string): Promise<T | undefined> {
    return this.getJson<T>(key);
  }

  async cachePut(key: string, value: unknown, ttlSec = 300): Promise<void> {
    await this.putJson(key, value, ttlSec);
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(key);
  }
}