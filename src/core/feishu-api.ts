/**
 * 飞书开放平台 HTTP API 封装（无 SDK，Node / Worker 双端可用）。
 * 覆盖：tenant_access_token、通讯录分页拉取。
 */
export interface FeishuCredentials {
  appId: string;
  appSecret: string;
}

export interface FeishuApiOptions {
  /** 可选：token 缓存器（内存实现默认无缓存；Worker 场景可自行注入） */
  tokenCache?: { get(): string | undefined; set(token: string, expiresInSec: number): void };
}

const TOKEN_URL = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal";
const CONTACTS_URL = "https://open.feishu.cn/open-apis/contact/v3/users";

/** 简易内存 token 缓存（够 Node 用；Worker 多实例不共享，但能减少单实例重复换取） */
function defaultTokenCache() {
  let token: string | undefined;
  let expireAt = 0;
  return {
    get(): string | undefined {
      return token && Date.now() < expireAt ? token : undefined;
    },
    set(t: string, expiresInSec: number): void {
      token = t;
      expireAt = Date.now() + (expiresInSec - 60) * 1000; // 提前 60s 过期，避免边界
    },
  };
}

export class FeishuApi {
  private appId: string;
  private appSecret: string;
  private cache: { get(): string | undefined; set(t: string, s: number): void };

  constructor(creds: FeishuCredentials, opts?: FeishuApiOptions) {
    this.appId = creds.appId;
    this.appSecret = creds.appSecret;
    this.cache = opts?.tokenCache ?? defaultTokenCache();
  }

  /** 获取 tenant_access_token（带缓存） */
  async getTenantToken(): Promise<string> {
    const cached = this.cache.get();
    if (cached) return cached;
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
    });
    const json = (await res.json()) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    if (json.code !== 0 || !json.tenant_access_token) {
      throw new Error(`飞书获取 tenant_access_token 失败: ${json.code} ${json.msg}`);
    }
    this.cache.set(json.tenant_access_token, json.expire ?? 7200);
    return json.tenant_access_token;
  }

  /**
   * 分页拉取通讯录用户（需要 contact:user.base:readonly 权限）。
   * 回调里应连续调用直到 has_more=false。
   */
  async listUsersPage(params: {
    pageToken?: string;
    pageSize?: number;
  } = {}): Promise<{
    users: FeishuContactUser[];
    pageToken?: string;
    hasMore: boolean;
  }> {
    const url = new URL(CONTACTS_URL);
    url.searchParams.set("page_size", String(params.pageSize ?? 50));
    if (params.pageToken) url.searchParams.set("page_token", params.pageToken);
    const token = await this.getTenantToken();
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = (await res.json()) as {
      code?: number;
      msg?: string;
      data?: {
        items?: FeishuContactUser[];
        page_token?: string;
        has_more?: boolean;
      };
    };
    if (json.code !== 0) {
      throw new Error(`飞书拉取通讯录失败: ${json.code} ${json.msg}`);
    }
    const data = json.data ?? {};
    return {
      users: data.items ?? [],
      pageToken: data.page_token,
      hasMore: Boolean(data.has_more),
    };
  }

  /** 整表拉取（内部循环分页） */
  async listAllUsers(): Promise<FeishuContactUser[]> {
    const out: FeishuContactUser[] = [];
    let pageToken: string | undefined;
    for (;;) {
      const page = await this.listUsersPage({ pageToken });
      out.push(...page.users);
      if (!page.hasMore || !page.pageToken) break;
      pageToken = page.pageToken;
    }
    return out;
  }
}

/** 飞书通讯录用户（contact/v3/users 返回的子集） */
export interface FeishuContactUser {
  user_id?: string;
  open_id?: string;
  name?: string;
  avatar?: { avatar_72?: string };
  employee_no?: string;
}