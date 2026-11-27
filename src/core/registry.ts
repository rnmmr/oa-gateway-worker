/**
 * Adapter 注册中心（Node / Worker 共用）。
 *
 * 新增平台只需：
 * 1. 实现 Adapter（发送 + 可选回调）
 * 2. 提供 factory：build(env) 返回 adapter，callbacks(env) 返回回调路由
 * 3. 在模块底部 registerAdapter 一行
 * 入口（node/app.ts、worker/index.ts）零改动。
 */

import type { Adapter, AdapterCallbackDeps, AdapterCallbackRequest, AdapterCallbackRoute, AdapterCallbackResult, RegisterUserInput } from "./adapter.js";
import type { OaService } from "./service.js";
import { WebhookAdapter } from "../adapters/webhook.js";
import { FeishuAdapter } from "../adapters/feishu.js";
import { DingtalkAdapter } from "../adapters/dingtalk.js";
import { WecomAdapter } from "../adapters/wecom.js";
import { handleFeishuCallback } from "./callback.js";
import { handleWecomCallback } from "./wecom-callback.js";

/** 环境变量访问接口（Node process.env / Worker env 同形） */
export type AdapterEnv = Record<string, string | undefined>;

export interface AdapterFactory {
  build(env: AdapterEnv): Adapter | undefined;
  callbacks?(env: AdapterEnv): AdapterCallbackRoute[] | undefined;
}

const FACTORIES = new Map<string, AdapterFactory>();

/** 注册平台（模块加载时调用；重复注册同平台忽略） */
export function registerAdapter(platform: string, factory: AdapterFactory): void {
  if (!FACTORIES.has(platform)) FACTORIES.set(platform, factory);
}

/** 从环境变量构建所有已配置 Adapter */
export function createAdapters(env: AdapterEnv): Map<string, Adapter> {
  const map = new Map<string, Adapter>();
  for (const [platform, factory] of FACTORIES) {
    try {
      const adapter = factory.build(env);
      if (adapter) map.set(platform, adapter);
    } catch (err) {
      console.warn(`[adapter] ${platform} 初始化失败已跳过: ${(err as Error).message}`);
    }
  }
  return map;
}

/** 收集所有平台回调路由（按注册顺序去重 method+path） */
export function collectCallbackRoutes(env: AdapterEnv): AdapterCallbackRoute[] {
  const out: AdapterCallbackRoute[] = [];
  const seen = new Set<string>();
  for (const factory of FACTORIES.values()) {
    const routes = factory.callbacks?.(env);
    if (!routes) continue;
    for (const r of routes) {
      const key = `${r.method} ${r.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
    }
  }
  return out;
}

// ── 内置平台注册 ────────────────────────────────────

registerAdapter("webhook", {
  build: () => new WebhookAdapter(),
});

registerAdapter("feishu", {
  build: (env) => {
    if (!env.OA_FEISHU_APP_ID || !env.OA_FEISHU_APP_SECRET) return undefined;
    return new FeishuAdapter(
      env.OA_FEISHU_APP_ID,
      env.OA_FEISHU_APP_SECRET,
      (env.OA_FEISHU_ALLOWED_IDS ?? "").split(","),
    );
  },
  callbacks: (env) => [
    {
      method: "POST",
      path: "/webhook/feishu",
      async handle(req: AdapterCallbackRequest, deps: AdapterCallbackDeps): Promise<AdapterCallbackResult> {
        const result = await handleFeishuCallback(
          bridge(deps),
          {
            encryptKey: env.OA_FEISHU_ENCRYPT_KEY,
            verificationToken: env.OA_FEISHU_VERIFICATION_TOKEN,
          },
          {
            timestamp: req.headers["x-lark-request-timestamp"],
            nonce: req.headers["x-lark-request-nonce"],
            signature: req.headers["x-lark-signature"],
          },
          req.rawBody,
          true,
        );
        return { status: result.status, body: result.body, update: result.update };
      },
    },
  ],
});

registerAdapter("dingtalk", {
  build: (env) => {
    if (!env.OA_DINGTALK_APP_KEY || !env.OA_DINGTALK_APP_SECRET || !env.OA_DINGTALK_AGENT_ID) return undefined;
    return new DingtalkAdapter(env.OA_DINGTALK_APP_KEY, env.OA_DINGTALK_APP_SECRET, env.OA_DINGTALK_AGENT_ID);
  },
  // 钉钉 MVP 走 Web 回复页，无原生回调
});

registerAdapter("wecom", {
  build: (env) => {
    if (!env.OA_WECOM_CORP_ID || !env.OA_WECOM_AGENT_ID || !env.OA_WECOM_SECRET) return undefined;
    return new WecomAdapter(env.OA_WECOM_CORP_ID, env.OA_WECOM_AGENT_ID, env.OA_WECOM_SECRET);
  },
  callbacks: (env) => {
    if (!env.OA_WECOM_TOKEN || !env.OA_WECOM_AES_KEY) return undefined;
    const cfg = {
      token: env.OA_WECOM_TOKEN,
      aesKey: env.OA_WECOM_AES_KEY,
      corpId: env.OA_WECOM_CORP_ID ?? "",
    };
    const handle = async (req: AdapterCallbackRequest, deps: AdapterCallbackDeps): Promise<AdapterCallbackResult> => {
      const result = await handleWecomCallback(bridge(deps), cfg, req.url.searchParams, req.rawBody);
      return { status: result.status, body: result.body };
    };
    return [
      { method: "GET", path: "/webhook/wecom", handle },
      { method: "POST", path: "/webhook/wecom", handle },
    ];
  },
});

/** 回调依赖 → 现有回调处理函数需要的 service 形状 */
function bridge(deps: AdapterCallbackDeps): OaService {
  return {
    get: (oaId: string) => deps.getOa(oaId),
    respond: (oaId: string, response: Record<string, unknown>, skipUpdate?: boolean) => deps.respond(oaId, response, skipUpdate),
    respondPartial: deps.respondPartial
                  ? async (oaId: string, partial: Record<string, unknown>, msgIndex?: number, cardToken?: string, openId?: string, skipUpdate?: boolean) => {
                      await deps.respondPartial!(oaId, partial, msgIndex, cardToken, openId, skipUpdate);
        }
      : undefined,
    updateCard: (oaId: string, msgIndex?: number, cardToken?: string, openId?: string) =>
        deps.updateCard!(oaId, msgIndex, cardToken, openId),
    userRegistry: () =>
      deps.registerUser
        ? ({
                registerFromMessage: (u: RegisterUserInput) => deps.registerUser!(u),
          } as unknown as ReturnType<OaService["userRegistry"]>)
        : undefined,
  } as unknown as OaService;
}