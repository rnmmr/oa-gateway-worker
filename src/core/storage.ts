import type { GatewayUser, OaRecord, OaStatus } from "./models.js";

/**
 * 持久化接口。
 * Node 版由 SQLite 实现，Worker 版由 Cloudflare D1 实现，
 * 内存版用于单测与最小演示。
 */
export interface Storage {
  create(rec: OaRecord): Promise<void>;
  get(oaId: string): Promise<OaRecord | undefined>;
  /**
   * 原子化状态迁移：仅当当前状态 === expectedFrom 时更新。
   * 返回迁移后的记录；若冲突返回 undefined。
   */
  transition(
    oaId: string,
    expectedFrom: OaStatus,
    to: OaStatus,
    patch?: Partial<OaRecord>,
  ): Promise<OaRecord | undefined>;
  /**
   * 不含状态迁移地累计响应（多组件卡片逐项提交用）。
   * 合并写入 response 并刷新 updated_at；返回更新后的记录，未找到返回 undefined。
   */
  savePartialResponse(oaId: string, response: Record<string, unknown>): Promise<OaRecord | undefined>;
  /** 已过期但状态仍为 SENT 的记录（供过期清扫） */
  listExpired(nowIso: string): Promise<OaRecord[]>;
}

/** 用户注册表持久化接口（Storage 可同时实现） */
export interface UserStore {
  /** upsert：同 (platform, platform_user_id) 更新，否则插入 */
  saveUser(u: GatewayUser): Promise<void>;
  /** 按网关别名查（忽略平台，取最近登记的） */
  getUserByGatewayId(gatewayUserId: string): Promise<GatewayUser | undefined>;
  /** 按平台 + 平台用户 ID 查 */
  getUser(platform: string, platformUserId: string): Promise<GatewayUser | undefined>;
  /** 列表（可选模糊搜索 display_name / gateway_user_id） */
  listUsers(platform?: string, keyword?: string): Promise<GatewayUser[]>;
  /** 平台内所有用户（通讯录全量覆盖用） */
  listUsersByPlatform(platform: string): Promise<GatewayUser[]>;
}

/** 内存实现：单测 / Worker 无 D1 时兜底（重启即失，仅演示用） */
export class InMemoryStorage implements Storage, UserStore {
  private map = new Map<string, OaRecord>();
  private users = new Map<string, GatewayUser>();

  // ── UserStore（内存实现）──────────────────────────
  async saveUser(u: GatewayUser): Promise<void> {
    this.users.set(`${u.platform}\u0000${u.platform_user_id}`, {
      ...u,
      updated_at: new Date().toISOString(),
    });
  }

  async getUserByGatewayId(gatewayUserId: string): Promise<GatewayUser | undefined> {
    let found: GatewayUser | undefined;
    for (const u of this.users.values()) {
        // 别名可能是 gateway_user_id（工号），也可能直接用 platform_user_id（open_id）
        if (u.gateway_user_id === gatewayUserId || u.platform_user_id === gatewayUserId) {
        if (!found || u.updated_at > found.updated_at) found = u;
      }
    }
    return found;
  }

  async getUser(platform: string, platformUserId: string): Promise<GatewayUser | undefined> {
    return this.users.get(`${platform}\u0000${platformUserId}`);
  }

  async listUsers(platform?: string, keyword?: string): Promise<GatewayUser[]> {
    let out = [...this.users.values()];
    if (platform) out = out.filter((u) => u.platform === platform);
    if (keyword) {
      const k = keyword.toLowerCase();
      out = out.filter(
        (u) =>
          (u.display_name ?? "").toLowerCase().includes(k) ||
          u.gateway_user_id.toLowerCase().includes(k),
      );
    }
    return out.sort((a, b) => (a.display_name ?? "").localeCompare(b.display_name ?? ""));
  }

  async listUsersByPlatform(platform: string): Promise<GatewayUser[]> {
    return [...this.users.values()].filter((u) => u.platform === platform);
  }

  // ── Storage（原实现）─────────────────────────────

  async create(rec: OaRecord): Promise<void> {
    this.map.set(rec.oa_id, rec);
  }

  async get(oaId: string): Promise<OaRecord | undefined> {
    return this.map.get(oaId);
  }

  async transition(
    oaId: string,
    expectedFrom: OaStatus,
    to: OaStatus,
    patch?: Partial<OaRecord>,
  ): Promise<OaRecord | undefined> {
    const rec = this.map.get(oaId);
    if (!rec || rec.status !== expectedFrom) return undefined;
    const next: OaRecord = {
      ...rec,
      ...patch,
      status: to,
      updated_at: new Date().toISOString(),
    };
    this.map.set(oaId, next);
    return next;
  }

    async savePartialResponse(
      oaId: string,
      response: Record<string, unknown>,
    ): Promise<OaRecord | undefined> {
      const rec = this.map.get(oaId);
      if (!rec) return undefined;
      const next: OaRecord = {
        ...rec,
        response: { ...(rec.response ?? {}), ...response },
        updated_at: new Date().toISOString(),
      };
      this.map.set(oaId, next);
      return next;
    }

  async listExpired(nowIso: string): Promise<OaRecord[]> {
    const out: OaRecord[] = [];
    for (const rec of this.map.values()) {
      if (rec.status === "SENT" && rec.expires_at <= nowIso) out.push(rec);
    }
    return out;
  }
}