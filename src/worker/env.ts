/**
 * Worker 绑定与环境变量。
 * 与 wrangler.toml 的 [[d1_databases]] / [[kv_namespaces]] / [[durable_objects]] 对应。
 */

import type { OaSession } from "./session.js";

// 让 OaSession 参与类型导出（wrangler 通过 class_name 定位，此处仅保留引用）
export type { OaSession };

export interface Env {
  /** D1 数据库 */
  DB: D1Database;
  /** KV（平台 token 缓存） */
  KV: KVNamespace;
  /** Durable Object：OA 会话 */
    OA_SESSION: DurableObjectNamespace;
  /** 可选：发送重试队列 */
  SEND_QUEUE?: Queue<SendJob>;

  // ── 环境变量 ─────────────────────────────────────
  OA_API_TOKEN?: string;
  OA_APP_BASE_URL?: string;
  OA_DEFAULT_TTL_MS?: string;

  OA_FEISHU_APP_ID?: string;
  OA_FEISHU_APP_SECRET?: string;
  OA_FEISHU_ENCRYPT_KEY?: string;
  OA_FEISHU_VERIFICATION_TOKEN?: string;

  OA_WECOM_CORP_ID?: string;
  OA_WECOM_AGENT_ID?: string;
  OA_WECOM_SECRET?: string;
  OA_WECOM_TOKEN?: string;
  OA_WECOM_AES_KEY?: string;

  OA_DINGTALK_APP_KEY?: string;
  OA_DINGTALK_APP_SECRET?: string;
  OA_DINGTALK_AGENT_ID?: string;
}

/** 队列消息：发送失败重试 */
export interface SendJob {
  oaId: string;
  attempt: number;
}