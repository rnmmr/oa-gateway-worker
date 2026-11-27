# 第四批：Worker 版全面升级（2026-11-27）

## 背景

独立库 `OA-Gateway-worker` 原为「D1 + 轮询 SSE」精简版，未用上 Workers 的核心能力。
本次按「充分运用 Worker 功能」全面升级。

## 升级内容

| Workers 能力 | 用途 | 文件 |
| --- | --- | --- |
| D1 | OA 记录 + 用户注册表（含 multi 组件、拆卡、partial response） | `worker/storage.ts` |
| **Durable Objects** | 每 OA 一个会话实例，**WebSocket 直连**替代 SSE 轮询 | `worker/session.ts` |
| **DO Alarms** | **秒级精确超时**（Cron 最快 1 分钟，Alarm 可到秒） | `session.ts#alarm()` |
| KV | 平台 access_token 缓存（避免 2h 内重复换取） | `worker/kv.ts` |
| Queues | 发送失败退避重试（service 新增公开 `resend()`） | `index.ts#queue()` |
| Cron | 兜底过期清扫（Alarm 为主力） | `index.ts#scheduled()` |

## 关键架构点

- **无状态 Worker 无法维持 WS** → 每个 OA 用 `idFromName(oa_id)` 路由到专属 DO
- **响应发生在 Worker 请求里** → respond 后主动 `POST` 通知 DO，DO 查库后广播终态并 close
- **DO 的 `state.getWebSockets()`** 只追踪 `acceptWebSocket()` 的连接，这是推送生效的关键

## core 同步

主库 core 已进化（multi 组件 / platform_msg_ids 拆卡 / savePartialResponse / 用户注册表），
已同步 10 个文件到 worker 库：
adapter.ts、callback.ts、card-render.ts、feishu-proto.ts、models.ts、
registry.ts、service.ts、storage.ts、validate.ts、adapters/feishu.ts

## 验证（19 项全绿）

### D1 存储 8 项
往返、原子迁移冲突、补丁保留、partial 合并、过期筛选、消息 ID 数组、用户 upsert、模糊搜索

### Worker e2e 11 项（miniflare 真跑 DO/WS/Alarm）
- health / 创建 / 查询 / 401 / 非法回复 400 / 回复幂等 / 回复页 GET+POST / 取消
- **WS 等待闭环**：连上 → 回复 → 收到 RESPONDED 事件
- **WS 历史回放**：已终态 OA 连上立即收到结果
- **DO Alarm**：1.5s 过期 → 自动 EXPIRED 并推送

## 踩坑记录（重要）

1. **miniflare v4 用 `dispatchFetch` 不是 `fetch`**
2. **miniflare 的 WS 客户端必须调 `ws.accept()` 才能 send**
   （否则报 `You must call accept() on this WebSocket before sending messages`）
3. **`D1.exec()` 按行切分 SQL**，多行 CREATE TABLE 会被截断 → 必须逐条 `prepare().run()`
4. **esbuild 打包 worker** 才能给 miniflare 跑真实代码（`--external:node:*`）
5. `DurableObjectNamespace` 泛型带 brand，用无泛型版本绕开类型错误

## 部署命令

```bash
npx wrangler d1 create oa-gateway     # 首次
npm run db:init                        # 建表（远端）
npm run db:init:local                  # 本地调试
npx wrangler secret put OA_API_TOKEN
npm run deploy
```

## 文件清单（worker 库）

```
src/worker/
  index.ts    # fetch / scheduled / queue 三入口
  session.ts  # Durable Object：WS 直连 + setAlarm
  storage.ts  # D1：OA + 用户注册表
  kv.ts       # KV：token 缓存
  env.ts      # 绑定类型
test/
  d1-storage.test.ts   # 8 项
  worker-e2e.test.ts   # 11 项（miniflare）
```
