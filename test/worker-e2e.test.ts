/**
 * Worker 端到端测试：esbuild 打包真实 worker → miniflare 运行（D1 + DO + WS）。
 * 覆盖：创建 OA → 查询 → WS 等待 → reply → WS 收到终态 → 取消。
 * 运行: npx tsx --test test/worker-e2e.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Miniflare } from "miniflare";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS oa (
  oa_id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
  target TEXT NOT NULL, components TEXT NOT NULL, status TEXT NOT NULL,
  platform_msg_id TEXT, platform_msg_ids TEXT, response TEXT, error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sent_at TEXT,
  responded_at TEXT, expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gateway_user (
  platform TEXT NOT NULL, platform_user_id TEXT NOT NULL,
  gateway_user_id TEXT NOT NULL, display_name TEXT, avatar_url TEXT,
  source TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (platform, platform_user_id)
);
`;

let mf: Miniflare;
let bundlePath: string;

before(async () => {
  // 注意：bundle 必须落在项目目录内。CI 上 workerd 有沙箱限制
  // （can't use ".." to break out of starting directory），
  // 用系统临时目录会启动失败。
  const outDir = resolve(process.cwd(), "dist", "test");
  await mkdir(outDir, { recursive: true });
  bundlePath = join(outDir, "worker.mjs");
  await build({
    entryPoints: ["src/worker/index.ts"],
    bundle: true,
    format: "esm",
    outfile: bundlePath,
    external: ["node:*"],
    logLevel: "error",
  });

  mf = new Miniflare({
    modules: true,
    scriptPath: bundlePath,
    d1Databases: ["DB"],
    kvNamespaces: ["KV"],
    durableObjects: { OA_SESSION: "OaSession" },
    compatibilityDate: "2025-01-01",
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      OA_API_TOKEN: "test-token",
      OA_APP_BASE_URL: "https://test.local",
    },
  });
  await mf.ready;

  const db = await mf.getD1Database("DB");
  for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) {
    await db.prepare(stmt).run();
  }
});

after(async () => {
  await mf?.dispose();
});

const auth = { authorization: "Bearer test-token" };
const jsonHeaders = { ...auth, "content-type": "application/json" };

function mfFetch(input: string, init?: RequestInit): Promise<Response> {
  // miniflare v4: dispatchFetch（mf.fetch 不存在）
  return typeof (mf as unknown as { fetch?: unknown }).fetch === "function"
    ? (mf as unknown as { fetch: (i: string, x?: RequestInit) => Promise<Response> }).fetch(input, init)
    : (mf as unknown as { dispatchFetch: (i: string, x?: RequestInit) => Promise<Response> }).dispatchFetch(input, init);
}

async function createOa(over: Record<string, unknown> = {}) {
  const res = await mfFetch("https://test.local/api/v1/oa", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      title: "选择环境",
      target: { platform: "webhook", gateway_user_id: "u1" },
      components: [
        {
          type: "choice",
          name: "env",
          options: [
            { label: "生产", value: "prod" },
            { label: "测试", value: "staging" },
          ],
        },
      ],
      ...over,
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("health", async () => {
  const res = await mfFetch("https://test.local/health");
  const body = (await res.json()) as { ok: boolean; runtime: string };
  assert.equal(body.ok, true);
  assert.equal(body.runtime, "worker");
});

test("创建 OA 返回 SENT", async () => {
  const { status, body } = await createOa();
  assert.equal(status, 201);
  assert.equal(body.status, "SENT");
  assert.ok(String(body.oa_id).startsWith("oa_"));
});

test("查询 OA", async () => {
  const { body } = await createOa();
  const res = await mfFetch(`https://test.local/api/v1/oa/${body.oa_id}`, { headers: auth });
  const got = (await res.json()) as { status: string; title: string };
  assert.equal(got.status, "SENT");
  assert.equal(got.title, "选择环境");
});

test("未授权 401", async () => {
  const res = await mfFetch("https://test.local/api/v1/oa");
  assert.equal(res.status, 401);
});

test("非法回复 400", async () => {
  const { body } = await createOa();
  const res = await mfFetch(`https://test.local/api/v1/oa/${body.oa_id}/reply`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ env: "not-an-option" }),
  });
  assert.equal(res.status, 400);
});

test("回复 → RESPONDED 且幂等", async () => {
  const { body } = await createOa();
  const oaId = body.oa_id as string;
  const r1 = await mfFetch(`https://test.local/api/v1/oa/${oaId}/reply`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ env: "staging" }),
  });
  const j1 = (await r1.json()) as { status: string; response: Record<string, unknown> };
  assert.equal(j1.status, "RESPONDED");
  assert.equal(j1.response.env, "staging");

  // 幂等：换值不覆盖
  const r2 = await mfFetch(`https://test.local/api/v1/oa/${oaId}/reply`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ env: "prod" }),
  });
  const j2 = (await r2.json()) as { response: Record<string, unknown> };
  assert.equal(j2.response.env, "staging");
});

test("Web 回复页：GET 出页面，POST 免 Token 回执", async () => {
  const { body } = await createOa({ title: "回复页" });
  const oaId = body.oa_id as string;
  const page = await mfFetch(`https://test.local/r/${oaId}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("回复页"));

  const posted = await mfFetch(`https://test.local/r/${oaId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ env: "prod" }),
  });
  assert.equal(posted.status, 200);
  const j = (await posted.json()) as { status: string };
  assert.equal(j.status, "RESPONDED");
});

test("取消", async () => {
  const { body } = await createOa();
  const res = await mfFetch(`https://test.local/api/v1/oa/${body.oa_id}/cancel`, {
    method: "POST",
    headers: jsonHeaders,
    body: "{}",
  });
  const j = (await res.json()) as { status: string };
  assert.equal(j.status, "CANCELLED");
});

test("WS 等待闭环：连上后回复，收到终态事件", async () => {
  const { body } = await createOa();
  const oaId = body.oa_id as string;

  const wsRes = await mfFetch(`https://test.local/api/v1/oa/${oaId}/ws`, {
    headers: { upgrade: "websocket" },
  });
  assert.equal(wsRes.status, 101);
  const ws = wsRes.webSocket;
  assert.ok(ws);
  ws.accept();

  const gotEvent = new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WS 超时未收到事件")), 8000);
    ws!.addEventListener("message", (ev: MessageEvent) => {
      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (msg.oa_id === oaId && msg.status === "RESPONDED") {
          clearTimeout(timer);
          resolve(msg);
        }
      } catch {
        /* ignore */
      }
    });
    ws!.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("WS error"));
    });
  });

  // 等待连接稳定后回复
  await new Promise((r) => setTimeout(r, 300));
  await mfFetch(`https://test.local/api/v1/oa/${oaId}/reply`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ env: "prod" }),
  });

  const msg = await gotEvent;
  assert.equal(msg.status, "RESPONDED");
  assert.equal((msg.response as Record<string, unknown>).env, "prod");
  ws!.close();
});

test("WS：已终态的 OA 连上立即收到结果", async () => {
  const { body } = await createOa();
  const oaId = body.oa_id as string;
  await mfFetch(`https://test.local/api/v1/oa/${oaId}/reply`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ env: "staging" }),
  });

  const wsRes = await mfFetch(`https://test.local/api/v1/oa/${oaId}/ws`, {
    headers: { upgrade: "websocket" },
  });
  assert.equal(wsRes.status, 101);
  const ws = wsRes.webSocket!;
    ws.accept();
  const msg = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("未收到历史结果")), 5000);
    ws.addEventListener("message", (ev: MessageEvent) => {
      clearTimeout(timer);
      resolve(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });
  });
  assert.equal(msg.status, "RESPONDED");
  ws.close();
});

test("DO Alarm：到期自动 EXPIRED 并推送", async () => {
    // 1.5 秒后过期
    const expiresAt = new Date(Date.now() + 1500).toISOString();
    const { body } = await createOa({ expires_at: expiresAt });
    const oaId = body.oa_id as string;

    const wsRes = await mfFetch(`https://test.local/api/v1/oa/${oaId}/ws`, {
      headers: { upgrade: "websocket" },
    });
    assert.equal(wsRes.status, 101);
    const ws = wsRes.webSocket!;
    ws.accept();

    const msg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Alarm 未在预期时间内触发")), 12000);
      ws.addEventListener("message", (ev: MessageEvent) => {
        try {
          const m = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (m.oa_id === oaId && m.status === "EXPIRED") {
            clearTimeout(timer);
            resolve(m);
          }
        } catch {
          /* ignore */
        }
      });
    });

    assert.equal(msg.status, "EXPIRED");
    // 落库也应该是 EXPIRED
    const check = await mfFetch(`https://test.local/api/v1/oa/${oaId}`, { headers: auth });
    const rec = (await check.json()) as { status: string };
    assert.equal(rec.status, "EXPIRED");
    ws.close();
});