import type { GatewayUser, OaRecord, OaStatus } from "../core/models.js";
import type { Storage, UserStore } from "../core/storage.js";

function rows(res: { results?: Record<string, unknown>[] }): Record<string, unknown>[] {
  return res.results ?? [];
}

function rowToRecord(row: Record<string, unknown>): OaRecord {
  return {
    oa_id: String(row.oa_id),
    title: String(row.title),
    description: row.description == null ? undefined : String(row.description),
    target: JSON.parse(String(row.target)),
    components: JSON.parse(String(row.components)),
    status: row.status as OaStatus,
    platform_msg_id: row.platform_msg_id == null ? undefined : String(row.platform_msg_id),
    platform_msg_ids:
      row.platform_msg_ids == null
        ? undefined
        : (JSON.parse(String(row.platform_msg_ids)) as string[]),
    response: row.response == null ? undefined : JSON.parse(String(row.response)),
    error: row.error == null ? undefined : String(row.error),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    sent_at: row.sent_at == null ? undefined : String(row.sent_at),
    responded_at: row.responded_at == null ? undefined : String(row.responded_at),
    expires_at: String(row.expires_at),
  };
}

function rowToUser(row: Record<string, unknown>): GatewayUser {
  return {
    platform: String(row.platform),
    platform_user_id: String(row.platform_user_id),
    gateway_user_id: String(row.gateway_user_id),
    display_name: row.display_name == null ? undefined : String(row.display_name),
    avatar_url: row.avatar_url == null ? undefined : String(row.avatar_url),
    source: row.source == null ? undefined : String(row.source),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

/**
 * Cloudflare D1 存储：OaRecord + GatewayUser。
 * 表结构见 worker-schema.sql。
 */
export class D1Storage implements Storage, UserStore {
  constructor(private db: D1Database) {}

  // ── OaRecord ──────────────────────────────────────
  async create(rec: OaRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO oa (oa_id, title, description, target, components, status,
          platform_msg_id, platform_msg_ids, response, error, created_at, updated_at,
          sent_at, responded_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        rec.oa_id, rec.title, rec.description ?? null, JSON.stringify(rec.target),
        JSON.stringify(rec.components), rec.status, rec.platform_msg_id ?? null,
        rec.platform_msg_ids ? JSON.stringify(rec.platform_msg_ids) : null,
        rec.response ? JSON.stringify(rec.response) : null, rec.error ?? null,
        rec.created_at, rec.updated_at, rec.sent_at ?? null, rec.responded_at ?? null,
        rec.expires_at,
      )
      .run();
  }

  async get(oaId: string): Promise<OaRecord | undefined> {
    const row = await this.db
      .prepare("SELECT * FROM oa WHERE oa_id = ?")
      .bind(oaId)
      .first();
    return row ? rowToRecord(row as Record<string, unknown>) : undefined;
  }

  async transition(
    oaId: string,
    expectedFrom: OaStatus,
    to: OaStatus,
    patch?: Partial<OaRecord>,
  ): Promise<OaRecord | undefined> {
    const now = new Date().toISOString();
    const res = await this.db
      .prepare(
        `UPDATE oa SET
           status = ?, updated_at = ?,
           platform_msg_id = COALESCE(NULLIF(?, ''), platform_msg_id),
           platform_msg_ids = COALESCE(NULLIF(?, ''), platform_msg_ids),
           response = COALESCE(?, response),
           error = COALESCE(?, error),
           sent_at = COALESCE(?, sent_at),
           responded_at = COALESCE(?, responded_at)
         WHERE oa_id = ? AND status = ?`,
      )
      .bind(
        to, now,
        patch?.platform_msg_id ?? "",
        patch?.platform_msg_ids ? JSON.stringify(patch.platform_msg_ids) : "",
        patch?.response ? JSON.stringify(patch.response) : null,
        patch?.error ?? null,
        patch?.sent_at ?? null,
        patch?.responded_at ?? null,
        oaId, expectedFrom,
      )
      .run();
    if (res.meta.changes === 0) return undefined;
    return this.get(oaId);
  }

  async savePartialResponse(
    oaId: string,
    response: Record<string, unknown>,
  ): Promise<OaRecord | undefined> {
    const now = new Date().toISOString();
    const rec = await this.get(oaId);
    if (!rec) return undefined;
    const merged = { ...(rec.response ?? {}), ...response };
    await this.db
      .prepare("UPDATE oa SET response = ?, updated_at = ? WHERE oa_id = ?")
      .bind(JSON.stringify(merged), now, oaId)
      .run();
    return this.get(oaId);
  }

  async listExpired(nowIso: string): Promise<OaRecord[]> {
    const res = await this.db
      .prepare("SELECT * FROM oa WHERE status = 'SENT' AND expires_at <= ?")
      .bind(nowIso)
      .all();
    return rows(res).map(rowToRecord);
  }

  // ── GatewayUser ───────────────────────────────────
  async saveUser(u: GatewayUser): Promise<void> {
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO gateway_user (platform, platform_user_id, gateway_user_id, display_name,
           avatar_url, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, platform_user_id) DO UPDATE SET
           gateway_user_id = excluded.gateway_user_id,
           display_name = COALESCE(excluded.display_name, gateway_user.display_name),
           avatar_url = COALESCE(excluded.avatar_url, gateway_user.avatar_url),
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .bind(
        u.platform, u.platform_user_id, u.gateway_user_id, u.display_name ?? null,
        u.avatar_url ?? null, u.source ?? "message", u.created_at ?? now, now,
      )
      .run();
  }

  async getUserByGatewayId(gatewayUserId: string): Promise<GatewayUser | undefined> {
    const row = await this.db
      .prepare(
        "SELECT * FROM gateway_user WHERE gateway_user_id = ? ORDER BY updated_at DESC LIMIT 1",
      )
      .bind(gatewayUserId)
      .first();
    return row ? rowToUser(row as Record<string, unknown>) : undefined;
  }

  async getUser(platform: string, platformUserId: string): Promise<GatewayUser | undefined> {
    const row = await this.db
      .prepare("SELECT * FROM gateway_user WHERE platform = ? AND platform_user_id = ? LIMIT 1")
      .bind(platform, platformUserId)
      .first();
    return row ? rowToUser(row as Record<string, unknown>) : undefined;
  }

  async listUsers(platform?: string, keyword?: string): Promise<GatewayUser[]> {
    let sql = "SELECT * FROM gateway_user";
    const args: string[] = [];
    const clauses: string[] = [];
    if (platform) {
      clauses.push("platform = ?");
      args.push(platform);
    }
    if (keyword) {
      clauses.push("(display_name LIKE ? OR gateway_user_id LIKE ?)");
      args.push(`%${keyword}%`, `%${keyword}%`);
    }
    if (clauses.length) sql += " WHERE " + clauses.join(" AND ");
    sql += " ORDER BY updated_at DESC LIMIT 200";
    const res = await this.db.prepare(sql).bind(...args).all();
    return rows(res).map(rowToUser);
  }

  async listUsersByPlatform(platform: string): Promise<GatewayUser[]> {
    const res = await this.db
      .prepare("SELECT * FROM gateway_user WHERE platform = ?")
      .bind(platform)
      .all();
    return rows(res).map(rowToUser);
  }
}