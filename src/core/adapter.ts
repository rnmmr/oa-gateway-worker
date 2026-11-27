import type { Component, OaRecord, OaTarget } from "./models.js";

/** 创建 OA 的入参（API 层校验后传入） */
export interface CreateOaInput {
  title: string;
  description?: string;
  target: OaTarget;
  components: Component[];
  /** 过期时间（ISO），缺省由调用方计算 */
  expiresAt?: string;
  /** 由调用方生成并注入的 oa_id（测试用） */
  oaId?: string;
}

export interface SendResult {
  platform: string;
  platform_msg_id?: string;
  /** 拆卡场景：每张卡的消息 ID，与 rec.components 按序对应 */
  platform_msg_ids?: string[];
}

export interface SendContext {
  appBaseUrl: string;
  apiToken: string;
}

/** 平台回调的规范化请求（HTTP 层负责把原始请求转成这个形状） */
export interface AdapterCallbackRequest {
  method: "GET" | "POST";
  /** 含 query（企微 GET 验证需要 msg_signature 等参数） */
  url: URL;
  headers: Record<string, string | undefined>;
  /** POST 原始 body 字符串（用于验签） */
  rawBody: string;
}

export interface AdapterCallbackResult {
  status: number;
  body: unknown;
  /** 可选：延时卡片更新；HTTP 响应发出之后调用（飞书要求先响应再更新，否则复原） */
  update?: () => Promise<void>;
}

/** 回调处理所需的外部依赖（由 HTTP 层注入 service） */
export interface AdapterCallbackDeps {
  respond(oaId: string, response: Record<string, unknown>, skipUpdate?: boolean): Promise<void>;
  /** 可选：多组件卡片部分提交（逐个点击）；msgIndex 为触发回调的卡片在 components 中的下标 */
      respondPartial?(oaId: string, partial: Record<string, unknown>, msgIndex?: number, cardToken?: string, openId?: string, skipUpdate?: boolean): Promise<void>;
  getOa(oaId: string): Promise<OaRecord | undefined>;
  /** 延时更新平台侧卡片（由回调层在响应/ACK 之后调用） */
  updateCard?(oaId: string, msgIndex?: number, cardToken?: string, openId?: string): Promise<void>;
  /** 可选：消息/卡片回调里把平台用户自动登记进注册表 */
  registerUser?(u: RegisterUserInput): Promise<void>;
}

/** 自动登记入参（与 UserService.registerFromMessage 对齐） */
export interface RegisterUserInput {
  platform: string;
  platformUserId: string;
  gatewayUserId?: string;
  displayName?: string;
}

/**
 * 平台 Adapter 契约。
 * 所有实现保持无状态：发送、更新均为纯函数 + HTTP 出站。
 * 回调路由由工厂的 callbacks() 声明（见 registry.ts），HTTP 层自动挂载。
 */
export interface Adapter {
  readonly platform: string;
  /** 将组件数组渲染为该平台可展示的交互载体并发送 */
  send(rec: OaRecord, ctx: SendContext): Promise<SendResult>;
  /**
   * 可选：更新已发送的消息（关闭响应、标记已过期等）。
   * msgIndex 为拆卡场景被点的卡下标；cardToken 为卡片回传回调里携带的更新凭证（飞书）；
   * openId 为触发回调的用户 open_id（V1 独享卡片更新必填）。
   */
  update?(rec: OaRecord, ctx: SendContext, msgIndex?: number, cardToken?: string, openId?: string): Promise<void>;
    /**
     * 可选：撤回已发送的消息（撤销操作后从会话里删掉消息）。
     * 需要平台支持消息删除（飞书 im/v1/messages/:id/delete）。
     */
    recall?(rec: OaRecord, ctx: SendContext): Promise<void>;
}

export interface AdapterCallbackRoute {
  method: "GET" | "POST";
  /** 不含 query，如 /webhook/wecom */
  path: string;
  handle(
    req: AdapterCallbackRequest,
    deps: AdapterCallbackDeps,
  ): Promise<AdapterCallbackResult>;
}