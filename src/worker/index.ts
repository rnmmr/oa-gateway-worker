/**
 * OA Gateway — Cloudflare Worker 版。
 *
 * 充分运用 Workers 平台能力：
 * - D1       持久化（OA + 用户注册表）
 * - Durable Object  每 OA 一个会话：WebSocket 直连 + setAlarm 精确超时
 * - KV       平台 access_token 缓存（减少 2h 内的重复换取）
 * - Queue    发送失败退避重试（可选绑定）
 * - Cron     兜底过期清扫
 *
 * 路由：
 * - GET  /health
 * - POST /api/v1/oa                     创建并发送
 * - GET  /api/v1/oa/:id                 查询
 * - POST /api/v1/oa/:id/reply           回执
 * - POST /api/v1/oa/:id/cancel          取消
 * - GET  /api/v1/oa/:id/ws              WebSocket（经 DO）
 * - GET  /r/:id                         Web 回复页（能力 URL）
 * - POST /r/:id                         回复页提交
 * - GET/POST /webhook/*                 平台回调（注册中心分发）
 */

import { OaService } from "../core/service.js";
import { EventBus } from "../core/events.js";
import { createAdapters, collectCallbackRoutes, type AdapterEnv } from "../core/registry.js";
import {
  ValidationError,
  validateCreateInput,
  validateResponse,
  validateTarget,
} from "../core/validate.js";
import { replyPageHtml } from "../core/reply-page.js";
import { D1Storage } from "./storage.js";
import type { Env, SendJob } from "./env.js";

export { OaSession } from "./session.js";

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

function buildService(url: URL, env: Env): OaService {
  return new OaService({
    store: new D1Storage(env.DB),
    bus: new EventBus(),
    adapters: createAdapters(env as unknown as AdapterEnv),
    appBaseUrl: env.OA_APP_BASE_URL ?? url.origin,
    apiToken: env.OA_API_TOKEN ?? "dev-token",
    defaultTtlMs: Number(env.OA_DEFAULT_TTL_MS ?? 30 * 60 * 1000),
  });
}

/** 通知 DO 推送终态 */
async function notifyDo(env: Env, oaId: string): Promise<void> {
  try {
    const id = env.OA_SESSION.idFromName(oaId);
    const stub = env.OA_SESSION.get(id);
    await stub.fetch(`https://do/notify?oa_id=${encodeURIComponent(oaId)}`, { method: "POST" });
  } catch (err) {
    console.warn(`[worker] notify DO 失败: ${(err as Error).message}`);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const apiToken = env.OA_API_TOKEN ?? "dev-token";

    if (url.pathname === "/health") {
      return json({ ok: true, ts: new Date().toISOString(), runtime: "worker" });
    }

    // ── WebSocket：转发到 DO ───────────────────────
    const wsMatch = url.pathname.match(/^\/api\/v1\/oa\/([^/]+)\/ws$/);
    if (wsMatch && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const oaId = wsMatch[1];
      const id = env.OA_SESSION.idFromName(oaId);
      const stub = env.OA_SESSION.get(id);
      return stub.fetch(`https://do/ws?oa_id=${encodeURIComponent(oaId)}`, request);
    }

    // ── 平台回调（注册中心分发）────────────────────
    const callbackRoutes = collectCallbackRoutes(env as unknown as AdapterEnv);
    const matched = callbackRoutes.find(
      (r) => r.method === request.method && r.path === url.pathname,
    );
    if (matched) {
      const rawBody = request.method === "POST" ? await request.text() : "";
      const headers: Record<string, string | undefined> = {};
      request.headers.forEach((v, k) => (headers[k] = v));
      const service = buildService(url, env);
      const result = await matched.handle(
        { method: request.method as "GET" | "POST", url, headers, rawBody },
        {
          getOa: (oaId) => service.get(oaId),
          respond: async (oaId, response) => {
            await service.respond(oaId, response);
            await notifyDo(env, oaId);
          },
        },
      );
      return json(result.body, result.status);
    }

    // ── Web 回复页（能力 URL，无需 Token）───────────
    const replyMatch = url.pathname.match(/^\/r\/([^/]+)$/);
    if (replyMatch) {
      const oaId = replyMatch[1];
      const service = buildService(url, env);
      const rec = await service.get(oaId);
      if (!rec) return json({ error: "not_found" }, 404);
      if (request.method === "GET") {
        return new Response(replyPageHtml(rec, `/r/${oaId}`), {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (request.method === "POST") {
        try {
          const response = validateResponse(rec.components, await request.json());
          const updated = await service.respond(oaId, response);
          await notifyDo(env, oaId);
          return json({ ok: true, oa_id: updated.oa_id, status: updated.status });
        } catch (err) {
          if (err instanceof ValidationError) return json({ error: err.message }, 400);
          return json({ error: (err as Error).message }, 500);
        }
      }
      return json({ error: "method_not_allowed" }, 405);
    }

    // ── API 鉴权 ──────────────────────────────────
    if (request.headers.get("authorization") !== `Bearer ${apiToken}`) {
      return json({ error: "unauthorized" }, 401);
    }

    const service = buildService(url, env);
    const m = url.pathname.match(/^\/api\/v1\/oa(?:\/([^/]+))?(?:\/(reply|cancel))?$/);
    if (!m) return json({ error: "not_found" }, 404);
    const [, oaId, action] = m;

    // 创建
    if (request.method === "POST" && !oaId) {
      try {
        const body = (await request.json()) as Record<string, unknown>;
        const { title, description, components } = validateCreateInput(body);
        const target = validateTarget(body.target);
        const rec = await service.create({
          title,
          description,
          target,
          components,
          expiresAt: typeof body.expires_at === "string" ? body.expires_at : undefined,
        });
        if (rec.status === "FAILED") {
          // 发送失败：可选入队重试
          if (env.SEND_QUEUE) await env.SEND_QUEUE.send({ oaId: rec.oa_id, attempt: 1 });
        }
        return json(
          {
            oa_id: rec.oa_id,
            status: rec.status,
            created_at: rec.created_at,
            expires_at: rec.expires_at,
            error: rec.error,
          },
          201,
        );
      } catch (err) {
        if (err instanceof ValidationError) return json({ error: err.message }, 400);
        return json({ error: (err as Error).message }, 500);
      }
    }

    if (!oaId) return json({ error: "method_not_allowed" }, 405);

    // 查询
    if (request.method === "GET") {
      const rec = await service.get(oaId);
      if (!rec) return json({ error: "not_found" }, 404);
      return json(publicRecord(rec));
    }

    // 回执
    if (request.method === "POST" && action === "reply") {
      try {
        const rec = await service.get(oaId);
        if (!rec) return json({ error: "not_found" }, 404);
        const response = validateResponse(rec.components, await request.json());
        const updated = await service.respond(oaId, response);
        await notifyDo(env, oaId);
        return json({ oa_id: updated.oa_id, status: updated.status, response: updated.response });
      } catch (err) {
        if (err instanceof ValidationError) return json({ error: err.message }, 400);
        return json({ error: (err as Error).message }, 500);
      }
    }

    // 取消
    if (request.method === "POST" && action === "cancel") {
      const rec = await service.cancel(oaId);
      await notifyDo(env, oaId);
      return json({ oa_id: rec.oa_id, status: rec.status });
    }

    return json({ error: "method_not_allowed" }, 405);
  },

  /** Cron：兜底过期清扫（DO alarm 是主力，这里防漏） */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        const service = buildService(new URL("https://local.invalid"), env);
        const expired = await service.sweepExpired();
        for (const rec of expired) await notifyDo(env, rec.oa_id);
        console.log(`[cron] 过期清扫 ${expired.length} 条`);
      })(),
    );
  },

  /** Queue：发送失败重试 */
  async queue(batch: MessageBatch<SendJob>, env: Env): Promise<void> {
    const service = buildService(new URL("https://local.invalid"), env);
    for (const msg of batch.messages) {
      const job = msg.body;
      try {
        const rec = await service.get(job.oaId);
        if (!rec || rec.status !== "FAILED") {
          msg.ack();
          continue;
        }
        if (job.attempt >= 3) {
            console.warn(`[queue] ${job.oaId} 重试达上限，放弃（${rec.error ?? ""}）`);
          msg.ack();
          continue;
        }
          // 真正重发：FAILED → sendRec → SENT 或再次 FAILED
          const updated = await service.resend(job.oaId);
          if (updated.status === "SENT") {
            msg.ack();
          } else {
            console.warn(`[queue] ${job.oaId} 第 ${job.attempt} 次重试仍失败: ${updated.error ?? ""}`);
            msg.retry({ delaySeconds: 30 * job.attempt });
          }
      } catch (err) {
        console.error(`[queue] 处理失败: ${(err as Error).message}`);
        msg.retry({ delaySeconds: 30 });
      }
    }
  },
};

function publicRecord(rec: {
  oa_id: string;
  status: string;
  title: string;
  response?: Record<string, unknown>;
  responded_at?: string;
  expires_at: string;
  error?: string;
}) {
  return {
    oa_id: rec.oa_id,
    status: rec.status,
    title: rec.title,
    response: rec.response,
    responded_at: rec.responded_at,
    expires_at: rec.expires_at,
    error: rec.error,
  };
}