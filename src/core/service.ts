import type { Adapter, CreateOaInput } from "./adapter.js";
import type { EventBus } from "./events.js";
import {
  generateOaId,
  StateTransitionError,
  TERMINAL_STATUSES,
  type OaRecord,
  type OaStatus,
} from "./models.js";
import { isResponseComplete, validatePartialResponse, validateResponse } from "./validate.js";
import type { Storage, UserStore } from "./storage.js";
import { UserService } from "./user-service.js";

export interface ServiceOptions {
  store: Storage;
  bus: EventBus;
  adapters: Map<string, Adapter>;
  /** 供 Adapter 生成回调 URL 的基地址 */
  appBaseUrl: string;
  /** API Token（写入 Webhook Adapter 回调头校验） */
  apiToken: string;
  defaultTtlMs: number;
  /** 可选：用户注册表（gateway_user_id 解析 / 消息自动登记） */
  userStore?: UserStore;
}

const nowIso = () => new Date().toISOString();

export class OaService {
  private store: Storage;
  private bus: EventBus;
  private adapters: Map<string, Adapter>;
  private appBaseUrl: string;
  private apiToken: string;
  private defaultTtlMs: number;
  private users?: UserService;

  constructor(opts: ServiceOptions) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.adapters = opts.adapters;
    this.appBaseUrl = opts.appBaseUrl;
    this.apiToken = opts.apiToken;
    this.defaultTtlMs = opts.defaultTtlMs;
    this.users = opts.userStore ? new UserService(opts.userStore) : undefined;
  }

  /** 用户注册表能力（消息自动登记 / 通讯录同步 / 列表查询） */
  userRegistry(): UserService | undefined {
    return this.users;
  }

  /**
     * 创建"问题组"：多组件时拆成多个单组件 OA 独立发送、独立回执。
     * 单组件时退化为单 OA（等价于 create）。
     * 返回 { oaIds, expected }（expected 为按序对应的子 OA 记录）。
     */
    async createGroup(input: CreateOaInput): Promise<{ oaIds: string[]; records: OaRecord[] }> {
      const oaIds: string[] = [];
      const records: OaRecord[] = [];
      for (let i = 0; i < input.components.length; i++) {
        const comp = input.components[i];
        const label = comp.label ?? comp.name;
        const single = {
          ...input,
          title: `${input.title}·${i + 1}/${input.components.length} ${label}`,
          components: [comp],
        };
        const created = await this.create(single);
        oaIds.push(created.oa_id);
        records.push(created);
      }
      return { oaIds, records };
    }

    /**
     * 创建 OA 并立即发送。
     * 若 target 用 gateway_user_id，且注册表中存在映射，则解析为真实平台 user_id 后发送；
     * 无映射时保留原样（webhook 调试、wecom/dingtalk 直传 userid 场景依赖此行为）。
     */
  async create(input: CreateOaInput): Promise<OaRecord> {
    const now = nowIso();
      let target = input.target;
    const rec: OaRecord = {
      oa_id: input.oaId ?? generateOaId(),
      title: input.title,
      description: input.description,
        target,
      components: input.components,
      status: "CREATED",
      created_at: now,
      updated_at: now,
      expires_at: input.expiresAt ?? new Date(Date.now() + this.defaultTtlMs).toISOString(),
    };
      // 解析 gateway_user_id → 平台 user_id（找到映射就替换；找不到保留原样）
      if (target.gateway_user_id && !target.user_id && this.users) {
        try {
          const resolved = await this.users.resolveGatewayUser(
            target.platform,
            target.gateway_user_id,
          );
          if (resolved) {
            target = { ...target, user_id: resolved };
            rec.target = target;
          } else {
            console.warn(
              `[service] gateway_user_id "${target.gateway_user_id}" 在平台 ${target.platform} 无登记，` +
                `按原样发送（如需解析，先让用户给机器人发消息或执行用户同步）`,
            );
          }
        } catch (err) {
          console.warn(
            `[service] gateway_user_id 解析失败，按原样发送: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
    }
      await this.store.create(rec);
      this.bus.emit({ type: "created", oa: rec });
      return this.sendRec(rec);
  }

  /** 重新发送（仅限 FAILED 状态；供 Queue 重试调用） */
    async resend(oaId: string): Promise<OaRecord> {
      const rec = await this.store.get(oaId);
      if (!rec) throw new Error(`OA 不存在: ${oaId}`);
      if (rec.status !== "FAILED") return rec; // 非 FAILED 不重发
      return this.sendRec(rec);
    }

    /** 发送（仅限 CREATED / FAILED 状态） */
  private async sendRec(rec: OaRecord): Promise<OaRecord> {
      const adapter = this.adapters.get(rec.target.platform);
      if (!adapter) {
        return this.fail(rec.oa_id, `没有可用的平台 Adapter: ${rec.target.platform}`);
      }
      try {
        const res = await adapter.send(rec, {
          appBaseUrl: this.appBaseUrl,
          apiToken: this.apiToken,
        });
        const updated = await this.transition(rec.oa_id, ["CREATED", "FAILED"], "SENT", {
          platform_msg_id: res.platform_msg_id,
          platform_msg_ids: res.platform_msg_ids,
          sent_at: nowIso(),
          error: undefined,
        });
        this.bus.emit({ type: "sent", oa: updated });
        return updated;
      } catch (err) {
        return this.fail(
          rec.oa_id,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

  /** 发送失败：仅当仍处于可迁移状态时标记 FAILED */
  private async fail(oaId: string, reason: string): Promise<OaRecord> {
    const updated = await this.transition(oaId, ["CREATED", "SENT", "FAILED"], "FAILED", {
      error: reason,
    });
    this.bus.emit({ type: "failed", oa: updated });
    return updated;
  }

  async get(oaId: string): Promise<OaRecord | undefined> {
    return this.store.get(oaId);
  }

  /**
   * 记录用户响应（幂等：RESPONDED 后重复提交直接返回已存结果）。
   * 先持久化，后通知：保证回调成功即 Agent 可读到结果。
     * msgIndex 可选：拆卡场景指定刷新那张卡（未提供刷新首张 / 结果卡）。
     * skipUpdate=true 时只落库不刷卡（由回调层在 ACK 之后调 updateCard，避免"更新后立即复原"）。
   */
    async respond(oaId: string, response: Record<string, unknown>, msgIndex?: number, cardToken?: string, openId?: string, skipUpdate?: boolean): Promise<OaRecord> {
    const rec = await this.store.get(oaId);
    if (!rec) throw new Error(`OA 不存在: ${oaId}`);
    if (rec.status === "RESPONDED") return rec; // 幂等
    if (!TERMINAL_STATUSES.has(rec.status) && rec.status !== "SENT") {
      throw new StateTransitionError(rec.status, "RESPONDED");
    }
    const respondedAt = nowIso();
    const updated = await this.transition(oaId, ["SENT", "CREATED"], "RESPONDED", {
      response,
      responded_at: respondedAt,
    });
    this.bus.emit({ type: "responded", oa: updated });
      if (!skipUpdate) {
        // 回执成功后刷新平台侧卡片（飞书 card/update）；失败不阻塞状态流转
        const adapter = this.adapters.get(updated.target.platform);
        if (adapter?.update) {
          try {
            await adapter.update(updated, {
              appBaseUrl: this.appBaseUrl,
              apiToken: this.apiToken,
            }, msgIndex, cardToken, openId);
          } catch (err) {
            console.error(`[service] respond update failed: ${oaId}`, err);
        }
        }
      }
    return updated;
  }

    /** 延时更新平台侧卡片（回调 ACK 之后调用，避免"更新后立即复原"） */
    async updateCard(oaId: string, msgIndex?: number, cardToken?: string, openId?: string): Promise<void> {
      const rec = await this.store.get(oaId);
      if (!rec) return;
      const adapter = this.adapters.get(rec.target.platform);
      if (adapter?.update) {
        try {
          await adapter.update(rec, {
            appBaseUrl: this.appBaseUrl,
            apiToken: this.apiToken,
          }, msgIndex, cardToken, openId);
        } catch (err) {
          console.error(`[service] updateCard failed: ${oaId}`, err);
        }
      }
    }

      /**
       * 记录"部分响应"（多组件卡片逐个点击）。
       * 只累计 response 不迁移状态；当累计结果覆盖全部必填字段时，
       * 自动转为完整 respond（RESPONDED + 平台卡片刷新）。
       * 返回更新后的记录。
       */
      async respondPartial(
        oaId: string,
        partial: Record<string, unknown>,
              msgIndex?: number,
                      cardToken?: string,
                      openId?: string,
                    skipUpdate?: boolean,
      ): Promise<OaRecord> {
        const rec = await this.store.get(oaId);
        if (!rec) throw new Error(`OA 不存在: ${oaId}`);
        if (rec.status === "RESPONDED") return rec; // 幂等
        const saved = await this.store.savePartialResponse(oaId, partial);
        if (!saved) throw new Error(`OA 不存在: ${oaId}`);
        const complete = isResponseComplete(saved.components, saved.response);
        if (complete) {
                  // 全部必填齐 → 完整出发（透传 msgIndex/cardToken/openId，刷新那张卡）
                        return this.respond(oaId, saved.response ?? {}, msgIndex, cardToken, openId, skipUpdate);
        }
              if (!skipUpdate) {
              // 部分提交：PATCH 被点的那张卡（禁用已选按钮），失败不阻塞
                const adapter = this.adapters.get(saved.target.platform);
                if (adapter?.update) {
                  try {
                    await adapter.update(saved, {
                      appBaseUrl: this.appBaseUrl,
                      apiToken: this.apiToken,
                                  }, msgIndex, cardToken, openId);
                  } catch (err) {
                    console.error(`[service] partial update failed: ${oaId}`, err);
                  }
          }
        }
        return saved;
      }

      /** 当前累计响应中是否已覆盖全部必填字段 */
      isComplete(rec: OaRecord): boolean {
        return isResponseComplete(rec.components, rec.response);
      }

  async cancel(oaId: string): Promise<OaRecord> {
    const rec = await this.store.get(oaId);
    if (!rec) throw new Error(`OA 不存在: ${oaId}`);
    if (rec.status === "CANCELLED") return rec;
    const updated = await this.transition(oaId, ["CREATED", "SENT"], "CANCELLED");
    const adapter = this.adapters.get(rec.target.platform);
    if (adapter?.update && updated.status === "CANCELLED") {
      try {
        await adapter.update(updated, {
          appBaseUrl: this.appBaseUrl,
          apiToken: this.apiToken,
        });
      } catch (err) {
        // 平台撤回失败不阻塞状态流转
        console.error(`[service] cancel update failed: ${oaId}`, err);
      }
    }
    this.bus.emit({ type: "cancelled", oa: updated });
    return updated;
  }

  /** 撤回：转 CANCELLED + 从会话里删掉已发消息（飞书 DELETE im/messages） */
  async recall(oaId: string): Promise<OaRecord> {
    const rec = await this.store.get(oaId);
    if (!rec) throw new Error(`OA 不存在: ${oaId}`);
    if (rec.status === "CANCELLED") return rec;
    const updated = await this.transition(oaId, ["CREATED", "SENT"], "CANCELLED");
    const adapter = this.adapters.get(rec.target.platform);
    if (adapter?.recall && updated.status === "CANCELLED") {
      try {
        await adapter.recall(updated, {
          appBaseUrl: this.appBaseUrl,
          apiToken: this.apiToken,
        });
      } catch (err) {
        // 撤回失败不阻塞状态流转（状态仍 CANCELLED，卡片可能留着）
        console.error(`[service] recall failed: ${oaId}`, err);
      }
    }
    this.bus.emit({ type: "cancelled", oa: updated });
    return updated;
  }

  /** 过期清扫：SENT 且超过 expires_at 的标记为 EXPIRED */
  async sweepExpired(): Promise<OaRecord[]> {
    const expired = await this.store.listExpired(nowIso());
    const out: OaRecord[] = [];
    for (const rec of expired) {
      const updated = await this.transition(rec.oa_id, ["SENT"], "EXPIRED");
      if (updated) {
        this.bus.emit({ type: "expired", oa: updated });
              const adapter = this.adapters.get(updated.target.platform);
              if (adapter?.update) {
                try {
                  await adapter.update(updated, {
                    appBaseUrl: this.appBaseUrl,
                    apiToken: this.apiToken,
                  });
                } catch (err) {
                  console.error(`[service] expired update failed: ${updated.oa_id}`, err);
                }
              }
        out.push(updated);
      }
    }
    return out;
  }

  private async transition(
    oaId: string,
    expectedFrom: OaStatus[],
    to: OaStatus,
    patch?: Partial<OaRecord>,
  ): Promise<OaRecord> {
    for (const from of expectedFrom) {
      const updated = await this.store.transition(oaId, from, to, patch);
      if (updated) return updated;
    }
    const current = await this.store.get(oaId);
        throw new StateTransitionError(current?.status ?? ("UNKNOWN" as OaStatus), to);
  }
}