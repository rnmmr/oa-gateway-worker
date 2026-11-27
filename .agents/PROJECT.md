# OA Gateway — 项目总体情况

> 供 AI Agent 快速理解本项目。修改代码前先读这个文件。

## 是什么

OA Gateway 是一个 **AI Agent 远程人机交互基础设施**：AI Agent 在执行任务时需要用户参与时，通过它在 IM（飞书/钉钉/企微）上发起交互，用户在手机上回复，Agent 程序继续执行原任务。

核心理念（来自 PRD）：
- **由 AI 决定何时交互、如何等待、何时继续**；OA Gateway 只负责「创建请求、发消息、收回调、存结果、可查询」
- **不接管 Agent 的挂起/恢复**——由 Agent Runtime 负责；OA Gateway 只提供 HTTP/WebSocket 让等待程序自己等
- **协议与平台解耦**——Agent 只写统一 `components` 描述，Gateway 渲染成各平台卡片

## 双库结构

| 库 | 位置 | 运行时 | 用途 |
| --- | --- | --- | --- |
| **主库 OA-Gateway** | `D:\Project\OA-Gateway` | Node 22.5+（Fastify + SQLite） | 本机/服务器部署，完整功能 |
| **Worker 库 OA-Gateway-worker** | `D:\Project\OA-Gateway-worker` | Cloudflare Workers（D1） | 无固定 IP 的边缘部署 |

两者共享 `src/core` + `src/adapters` 源码（复制同步，改动 core 需两边同步）。

## 主库源码结构

```
src/
  core/          # 平台无关核心（Node/Worker 共用）
    models.ts        # OaRecord 状态机：CREATED→SENT→RESPONDED/EXPIRED/CANCELLED/FAILED
    service.ts       # 业务编排：create/createGroup/respond/respondPartial/cancel/sweepExpired/resend
    storage.ts       # Storage + UserStore 接口（SQLite/D1/内存三实现）
    registry.ts      # Adapter 注册中心：registerAdapter + createAdapters + collectCallbackRoutes
    validate.ts      # 组件/响应/target 校验
    events.ts        # 进程内事件总线（WS 推送/回放）
    card-render.ts   # 统一卡片渲染（文本+组件列表）
    reply-page.ts    # Web 回复页 /r/:oa_id（能力 URL，免 Token）
    callback.ts / wecom-callback.ts  # 飞书/企微回调解密处理
    feishu-crypto.ts / wecom-crypto.ts / aescbc.ts  # 各平台加密协议
    user-service.ts  # 用户注册表（gateway_user_id↔平台 ID 映射）
    feishu-api.ts / feishu-proto.ts  # 飞书 API / protobuf 帧
  adapters/      # webhook（测试）、feishu、dingtalk、wecom
  node/          # Fastify + SQLite 完整版（含飞书长连接 feishu-ws.ts）
  worker/        # Cloudflare Worker（D1 + DO + KV + Queue，详见 Worker 库）
  skills/        # SKILL.md + api-reference.md（此仓库自用）
sdk/             # 零依赖 TS SDK（Node 22+ 内置 WS / Worker 通用）
scripts/         # oa-init.ts 配置向导
examples/        # wait-websocket.ts 等待程序示例
test/            # 单测（crypto/registry/user/proto/oa-init/d1/worker-e2e/sdk-worker）+ e2e
```

## Worker 库（src/worker/）

```
index.ts    # fetch / scheduled / queue 三入口
session.ts  # OaSession Durable Object：每 OA 一个会话实例，WS 直连 + setAlarm 秒级超时
storage.ts  # D1 存储（OA + 用户注册表）
kv.ts       # KV：平台 access_token 缓存
env.ts      # 绑定/环境变量类型
```

## 平台支持

| 平台 | 发送 | 回执方式 |
| --- | --- | --- |
| webhook | 控制台打印 | POST /api/v1/oa/:id/reply（测试用） |
| feishu | 交互卡片按钮（可拆卡） | 原生卡片回调（AES-GCM + HMAC 验签） |
| wecom | template_card 按钮 | 原生回调（AES-CBC 解密 + SHA1 验签） |
| dingtalk | actionCard 按钮 | 跳转 Web 回复页 /r/:oa_id（原生回调 P1） |

## 核心 API

- `POST /api/v1/oa` 创建并发送（body: title/description/target/components/expires_at）
- `GET /api/v1/oa/:id` 查询状态与结果
- `POST /api/v1/oa/:id/reply` 提交响应（幂等）
- `POST /api/v1/oa/:id/cancel` 取消
- `GET /api/v1/oa/:id/ws` WebSocket 等待（Worker DO 直连；Node 全局 `/ws` 也可）
- `GET/POST /r/:id` Web 回复页（能力 URL，无需 Token）
- `GET/POST /webhook/*` 平台回调（注册中心分发）

状态机：`CREATED → SENT → RESPONDED(完成) / EXPIRED(超时) / CANCELLED(取消) / FAILED(失败)`

## 常用命令（主库）

```bash
npm run dev           # 启动 (默认 :8787, .env 配凭证)
npm run oa:init       # 交互式配置向导
npm test              # 43 单测 + 20 e2e（约 1 分钟）
npm run test:node     # 仅 Node 相关测试
npm run worker:check  # Worker 类型检查
npm run worker:build  # esbuild 打包 worker
```

Worker 库命令：`npm test`（19 项）、`npm run dev`（本地模拟）、`npm run deploy`（**部署到 Cloudflare 边缘**）。
Worker 部署三种方式（详见 `OA-Gateway-worker/docs/deploy-guide.md`）：
1. **一键部署**：GitHub public 仓库 + Deploy to Cloudflare 按钮（自动建 D1/KV/DO）
2. **CLI**：`npx wrangler login` → 建 D1/KV → `npm run deploy`
3. **本地调试**：`npm run dev`（wrangler dev，不影响线上）

## SDK 用法

```ts
import { OAClient } from "./sdk/index.ts";
const client = new OAClient({ baseUrl, apiToken });
const oa = await client.create({ title, target, components });
const result = await client.wait(oa.oa_id, { timeoutMs }); // 自动: DO WS → /ws → 轮询
await client.reply(oa.oa_id, { field: "value" });
await client.cancel(oa.oa_id);
```

## 关键约定

- 所有 API 请求带 `Authorization: Bearer <OA_API_TOKEN>`（唯一鉴权方式）
- 用户响应**先持久化，再返回成功**（幂等，重复提交返回已存结果）
- 平台 access_token 缓存 2h（Worker KV / Node 内存均可）
- 环境变量前缀 `OA_`（凭证清单见 [docs/platform-app-setup.md](docs/platform-app-setup.md)）
- 收发用的核心命令与 SDK、示例、Skill 都在本仓库内，勿引入多余依赖

## 高频踩坑（改代码先看）

1. **Fastify 同步 auth 钩子会导致 handler 永远不执行** → 鉴权必须 async
2. **回调验签需要原始 body** → Node 在 preParsing 缓存原始串，不能用 `JSON.stringify(req.body)` 重序列化
3. **miniflare v4**：用 `dispatchFetch`；miniflare 的 WS 客户端要调 `ws.accept()`；D1 `exec()` 按行切 SQL，多行 DDL 要逐条 `prepare().run()`
4. **DurableObjectNamespace** 泛型带 brand，用无泛型版本绕开类型报错
5. **两库 core 同步**：改 `src/core` 或 `src/adapters` 后记得 `Copy-Item` 到 OA-Gateway-worker（10 个文件）
6. `node:sqlite` 的 `.get()/.run()` 与 TS5.7 TypedArray 不兼容，需 `as unknown as` 桥接