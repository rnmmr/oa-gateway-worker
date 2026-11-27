/**
 * D1 存储单测：用 miniflare 跑真实 D1，验证 D1Storage 完整接口。
 * 运行: npx tsx --test test/d1-storage.test.ts
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Miniflare } from "miniflare";
import { D1Storage } from "../src/worker/storage.js";
import type { OaRecord, GatewayUser } from "../src/core/models.js";

const SCHEMA = `
CREATE TABLE oa (
  oa_id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
  target TEXT NOT NULL, components TEXT NOT NULL, status TEXT NOT NULL,
  platform_msg_id TEXT, platform_msg_ids TEXT, response TEXT, error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sent_at TEXT,
  responded_at TEXT, expires_at TEXT NOT NULL
);
CREATE TABLE gateway_user (
  platform TEXT NOT NULL, platform_user_id TEXT NOT NULL,
  gateway_user_id TEXT NOT NULL, display_name TEXT, avatar_url TEXT,
  source TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (platform, platform_user_id)
);
`;

let mf: Miniflare;
let storage: D1Storage;

function rec(over: Partial<OaRecord> = {}): OaRecord {
  return {
    oa_id: "oa_test1",
    title: "确认",
    target: { platform: "webhook", user_id: "u1" },
    components: [{ type: "confirm", name: "ok" }],
    status: "CREATED",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    expires_at: "2026-01-01T01:00:00.000Z",
    ...over,
  };
}

before(async () => {
  mf = new Miniflare({
    modules: true,
    script: `export default { fetch() { return new Response("ok"); } }`,
    d1Databases: ["DB"],
  });
  const ns = await mf.getD1Database("DB");
  // 逐条执行（ns.exec 按行切分，多行 DDL 会被截断）
  const statements = SCHEMA.split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await ns.prepare(stmt).run();
  }
  storage = new D1Storage(ns as unknown as D1Database);
});

after(async () => {
  await mf?.dispose();
});

test("create + get 往返", async () => {
  const r = rec();
  await storage.create(r);
  const got = await storage.get("oa_test1");
  assert.ok(got);
  assert.equal(got!.title, "确认");
  assert.equal(got!.status, "CREATED");
  assert.deepEqual(got!.components, r.components);
  assert.deepEqual(got!.target, r.target);
});

test("transition 原子迁移：期望状态不匹配返回 undefined", async () => {
  const r = rec({ oa_id: "oa_t2", status: "SENT" });
  await storage.create(r);
  const bad = await storage.transition("oa_t2", "CREATED", "EXPIRED");
  assert.equal(bad, undefined);
  const still = await storage.get("oa_t2");
  assert.equal(still!.status, "SENT");
});

test("transition 匹配时更新并保留补丁", async () => {
  const r = rec({ oa_id: "oa_t3", status: "SENT" });
  await storage.create(r);
  const updated = await storage.transition("oa_t3", "SENT", "RESPONDED", {
    response: { ok: true },
    responded_at: "2026-01-01T00:05:00.000Z",
  });
  assert.ok(updated);
  assert.equal(updated!.status, "RESPONDED");
  assert.deepEqual(updated!.response, { ok: true });
  assert.equal(updated!.responded_at, "2026-01-01T00:05:00.000Z");
});

test("savePartialResponse 合并累加", async () => {
  const r = rec({ oa_id: "oa_t4", status: "SENT", response: { a: 1 } });
  await storage.create(r);
  const merged = await storage.savePartialResponse("oa_t4", { b: 2 });
  assert.ok(merged);
  assert.deepEqual(merged!.response, { a: 1, b: 2 });
});

test("listExpired 只取 SENT 且过期", async () => {
  const now = "2026-01-01T00:30:00.000Z";
  await storage.create(
    rec({ oa_id: "oa_t5", status: "SENT", expires_at: "2026-01-01T00:10:00.000Z" }),
  );
  await storage.create(
    rec({ oa_id: "oa_t6", status: "SENT", expires_at: "2026-01-01T02:00:00.000Z" }),
  );
  await storage.create(
    rec({ oa_id: "oa_t7", status: "RESPONDED", expires_at: "2026-01-01T00:10:00.000Z" }),
  );
  const expired = await storage.listExpired(now);
  const ids = expired.map((r) => r.oa_id).sort();
  assert.deepEqual(ids, ["oa_t5"]);
});

test("平台消息 ID 数组往返", async () => {
  const r = rec({ oa_id: "oa_t8", platform_msg_ids: ["m1", "m2"] });
  await storage.create(r);
  const got = await storage.get("oa_t8");
  assert.deepEqual(got!.platform_msg_ids, ["m1", "m2"]);
});

test("用户注册表：upsert 与查询", async () => {
  const u: GatewayUser = {
    platform: "feishu",
    platform_user_id: "ou_123",
    gateway_user_id: "zhang.san",
    display_name: "张三",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
  await storage.saveUser(u);
  const byPlatform = await storage.getUser("feishu", "ou_123");
  assert.equal(byPlatform?.gateway_user_id, "zhang.san");

  const byGateway = await storage.getUserByGatewayId("zhang.san");
  assert.equal(byGateway?.platform_user_id, "ou_123");

  await storage.saveUser({ ...u, display_name: "张三丰" });
  const updated = await storage.getUser("feishu", "ou_123");
  assert.equal(updated?.display_name, "张三丰");

  assert.equal(await storage.getUserByGatewayId("nobody"), undefined);
});

test("用户列表与模糊搜索", async () => {
  await storage.saveUser({
    platform: "feishu",
    platform_user_id: "ou_2",
    gateway_user_id: "li.si",
    display_name: "李四",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  });
  const all = await storage.listUsers();
  assert.ok(all.length >= 2);
  const byPlatform = await storage.listUsers("feishu");
  assert.ok(byPlatform.every((u) => u.platform === "feishu"));
  const byKeyword = await storage.listUsers(undefined, "李");
  assert.ok(byKeyword.some((u) => u.display_name === "李四"));
  const byPlatformList = await storage.listUsersByPlatform("feishu");
  assert.ok(byPlatformList.length >= 2);
});