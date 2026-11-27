/**
 * OA Gateway TypeScript SDK
 *
 * 零依赖、纯 TS：可在 Node (≥22，内置 WebSocket) 与 Cloudflare Worker / 浏览器
 * （EventSource / fetch）中直接使用。
 *
 * ```ts
 * import { OAClient } from "./sdk/index.js";
 *
 * const client = new OAClient({ baseUrl: "http://localhost:8787", apiToken: "dev-token" });
 * const oa = await client.create({
 *   title: "是否继续？",
 *   target: { platform: "webhook", gateway_user_id: "user_001" },
 *   components: [{ type: "confirm", name: "proceed", label: "确认继续" }],
 * });
 * const result = await client.wait(oa.oa_id, { timeoutMs: 5 * 60 * 1000 });
 * console.log(result.response);
 * ```
 */

// ─── 类型 ─────────────────────────────────────────────

export type ComponentType = "text" | "choice" | "confirm" | "multi";

export interface Option {
  label: string;
  value: string;
}

export interface Component {
  type: ComponentType;
  name: string;
  label?: string;
  placeholder?: string;
  options?: Option[];
  max?: number;
  required?: boolean;
}

export type Target = {
  platform: string;
  user_id?: string;
  gateway_user_id?: string;
};

export type OaStatus =
  | "CREATED"
  | "SENT"
  | "RESPONDED"
  | "EXPIRED"
  | "CANCELLED"
  | "FAILED";

export interface CreateInput {
  title: string;
  description?: string;
  target: Target;
  components: Component[];
  expires_at?: string;
}

export interface OaCreated {
  oa_id: string;
  status: OaStatus;
  created_at: string;
  expires_at: string;
  /** 问题组（多组件）场景：各子 OA ID，此时 oa_id 为空/缺省 */
  oa_ids?: string[];
  count?: number;
}

export interface OaInfo {
  oa_id: string;
  status: OaStatus;
  response?: Record<string, unknown>;
  responded_at?: string;
  expires_at?: string;
  error?: string;
}

export interface OAClientOptions {
  baseUrl: string;
  apiToken: string;
  /** 默认等待超时（毫秒），缺省 5 分钟 */
  defaultTimeoutMs?: number;
  /**
   * 自定义 fetch 实现（可选）。
   * 用于测试（miniflare 代理）、特殊运行时或需要注入鉴权头的场景。
   * 缺省用全局 fetch。
   */
  fetchImpl?: typeof fetch;
}

export interface WaitOptions {
  timeoutMs?: number;
  /** 轮询间隔（毫秒），仅轮询模式使用，缺省 1000 */
  pollIntervalMs?: number;
}

// ─── 客户端 ───────────────────────────────────────────

export class OAClientError extends Error {}

export class OAClient {
  private baseUrl: string;
  private apiToken: string;
  private defaultTimeoutMs: number;
  private fetchImpl: typeof fetch;

  constructor(opts: OAClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiToken = opts.apiToken;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 5 * 60 * 1000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      authorization: `Bearer ${this.apiToken}`,
    };
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers(), ...(init.headers ?? {}) },
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = await res.text().catch(() => null);
    }
    if (!res.ok) {
      const msg =
        body && typeof body === "object" && "error" in body
          ? String((body as { error: unknown }).error)
          : `${res.status} ${res.statusText}`;
      throw new OAClientError(`OA Gateway ${res.status}: ${msg}`);
    }
    return body as T;
  }

  /** 创建 OA（同时发送） */
  create(input: CreateInput): Promise<OaCreated> {
    return this.request<OaCreated>("/api/v1/oa", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /** 查询 OA 当前状态与结果 */
  get(oaId: string): Promise<OaInfo> {
    return this.request<OaInfo>(`/api/v1/oa/${encodeURIComponent(oaId)}`);
  }

  /** 主动提交响应（自有客户端 / 测试用） */
  reply(oaId: string, response: Record<string, unknown>): Promise<OaInfo> {
    return this.request<OaInfo>(`/api/v1/oa/${encodeURIComponent(oaId)}/reply`, {
      method: "POST",
      body: JSON.stringify(response),
    });
  }

  /** 取消 OA */
  cancel(oaId: string): Promise<OaInfo> {
    return this.request<OaInfo>(`/api/v1/oa/${encodeURIComponent(oaId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

    /** 撤回 OA（取消 + 从会话里删掉已发消息） */
    recall(oaId: string): Promise<OaInfo> {
      return this.request<OaInfo>(`/api/v1/oa/${encodeURIComponent(oaId)}/recall`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    }

  /**
   * 等待 OA 进入终态并返回结果。
     * 策略：优先 WebSocket → 兜底短轮询。自动处理超时。
     *
     * WS 端点探测顺序（首个成功即用）：
     * 1. `/api/v1/oa/:id/ws` —— Worker 版（Durable Object，按 OA 隔离，终态即推）
     * 2. `/ws` —— Node 版（全局事件广播 + 近期回放）
   */
  async wait(oaId: string, opts: WaitOptions = {}): Promise<OaInfo> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    // 先查一次，已终态直接返回
    const cur = await this.get(oaId);
    if (isTerminal(cur.status)) return cur;

    if (typeof WebSocket !== "undefined") {
        for (const url of wsCandidates(this.baseUrl, oaId)) {
          try {
            return await waitByWs(oaId, url, timeoutMs);
          } catch (err) {
            if (err instanceof TimeoutError) throw err;
            // 连接失败/端点不存在 → 试下一个
          }
      }
    }
    return this.waitPoll(oaId, { ...opts, timeoutMs });
  }

  /** 轮询等待（最通用兜底） */
  async waitPoll(oaId: string, opts: WaitOptions = {}): Promise<OaInfo> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const interval = opts.pollIntervalMs ?? 1000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const rec = await this.get(oaId);
      if (isTerminal(rec.status)) return rec;
      if (Date.now() >= deadline) throw new OAClientError(`等待 OA ${oaId} 超时`);
      await sleep(interval);
    }
  }
}

function isTerminal(s: OaStatus): boolean {
  return s === "RESPONDED" || s === "EXPIRED" || s === "CANCELLED" || s === "FAILED";
}

class TimeoutError extends Error {}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function wsCandidates(baseUrl: string, oaId: string): string[] {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  const root = u.toString().replace(/\/+$/, "");
  return [
    `${root}/api/v1/oa/${encodeURIComponent(oaId)}/ws`, // Worker DO
    `${root}/ws`, // Node 全局
  ];
}

/**
 * 通过 WebSocket 等待：连接 /ws，订阅事件；若听到目标 oa_id 的终态事件即返回。
 * 不逐帧强匹配协议（兼容未来事件），超时抛出 TimeoutError。
 */
function waitByWs(oaId: string, wsUrl: string, timeoutMs: number): Promise<OaInfo> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new TimeoutError(`等待 OA ${oaId} WS 超时`));
    }, timeoutMs);

    ws.onopen = () => {
      // 服务器会回放近期事件，等待目标事件即可
    };
    ws.onmessage = (ev: MessageEvent) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          oa_id?: string;
          status?: OaStatus;
          response?: Record<string, unknown>;
        };
        if (msg.oa_id === oaId && msg.status && isTerminal(msg.status)) {
          clearTimeout(timer);
          ws.close();
          resolve({
            oa_id: msg.oa_id,
            status: msg.status,
            response: msg.response,
            responded_at: new Date().toISOString(),
          });
        }
      } catch {
        /* 忽略非 JSON 帧 */
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      ws.close();
      reject(new OAClientError(`WS 连接失败: ${wsUrl}`));
    };
        // 未拿到结果就被关闭（服务端拒绝/端点不存在）→ 让上层尝试下一个端点
        ws.onclose = () => {
          clearTimeout(timer);
          reject(new OAClientError(`WS 提前关闭: ${wsUrl}`));
        };
  });
}