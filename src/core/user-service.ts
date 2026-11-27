import type { GatewayUser } from "./models.js";
import type { UserStore } from "./storage.js";

/**
 * 用户注册表服务：gateway_user_id 解析、消息自动登记、通讯录同步入口。
 * 平台无关；飞书通讯录拉取由 FeishuApi 提供，只在这里做映射/落库。
 */
export class UserService {
  constructor(private store: UserStore) {}

  /** 通讯录同步落库（upsert，保留已有 display 等字段的覆盖由 storage 处理） */
  async saveGatewayUser(u: GatewayUser): Promise<void> {
    await this.store.saveUser(u);
  }

  /** 消息事件自动登记（sender 信息不完整时 displayName 可省略） */
  async registerFromMessage(u: {
    platform: string;
    platformUserId: string;
    gatewayUserId?: string;
    displayName?: string;
  }): Promise<GatewayUser> {
    const gw = u.gatewayUserId ?? u.platformUserId;
    const now = new Date().toISOString();
    const existing = await this.store.getUser(u.platform, u.platformUserId);
    const user: GatewayUser = {
      platform: u.platform,
      platform_user_id: u.platformUserId,
      gateway_user_id: gw,
      display_name: u.displayName ?? existing?.display_name,
      avatar_url: existing?.avatar_url,
      source: existing?.source ?? "message",
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    await this.store.saveUser(user);
    return user;
  }

  /** 把 gateway_user_id 解析为指定平台的真实用户 ID；找不到返回 undefined */
  async resolveGatewayUser(platform: string, gatewayUserId: string): Promise<string | undefined> {
    const u = await this.store.getUserByGatewayId(gatewayUserId);
    if (!u || u.platform !== platform) return undefined;
    return u.platform_user_id;
  }

  async listUsers(platform?: string, keyword?: string): Promise<GatewayUser[]> {
    return this.store.listUsers(platform, keyword);
  }
}