# OA Gateway Worker（独立库）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/rnmmr/oa-gateway-worker)

> ⬆️ 点击即可一键部署到 Cloudflare（自动创建 D1/KV/DO，无需本地环境）。
> 详见 **[部署教程](docs/deploy-guide.md)**。

OA Gateway 的 **Cloudflare Workers 部署版**。与主库（[OA-Gateway](../OA-Gateway)）共享 core/adapters 源码，但**独立版本、独立部署**。

主库定位 Node（本机长连接 / 服务器回调）；本库定位 Cloudflare Worker（无固定 IP，仅飞书可用）。

## 部署方式（先看这个）

| 方式 | 命令 | 说明 |
| --- | --- | --- |
| **一键部署** ⭐ | 点上方按钮 | 浏览器完成，自动建 D1/KV/DO，生成 Workers Builds CI |
| **CLI 部署** | `npm run deploy` | 部署到 Cloudflare 边缘（不是本地！） |
| **本地调试** | `npm run dev` | 仅本地 `wrangler dev` 模拟，不影响线上 |

> `wrangler deploy` = 部署上线；`wrangler dev` = 本地调试。两者别混。
> 完整步骤（含 GitHub 推送、secret 配置、建表、排错）见 [docs/deploy-guide.md](docs/deploy-guide.md)。

## 为什么拆分

| | 主库 OA-Gateway | 本库 OA-Gateway Worker |
| --- | --- | --- |
| 运行时 | Node 22.5+（Fastify + SQLite） | Cloudflare Worker（D1） |
| 回调 | Webhook / 飞书长连接 / 内网穿透 | Webhook（`*.workers.dev`） |
| 部署形态 | 本机 / 服务器（固定 IP） | Cloudflare 边缘（动态 IP） |
| 平台限制 | 无 | 非飞书平台受 IP 白名单限制，**仅飞书推荐** |

## 快速开始（CLI 部署）

```bash
npm install
npx wrangler login                        # 浏览器授权 Cloudflare 账号
npx wrangler d1 create oa-gateway         # 首次，记下 database_id
npx wrangler kv namespace create KV       # 首次，记下 id
# 把上面两个 ID 填进 wrangler.toml
npm run db:init                           # 建表（远端）
npx wrangler secret put OA_API_TOKEN      # 设置鉴权 Token（强烈建议改掉默认值）
npm run deploy                            # 部署到 Cloudflare 边缘
```

部署完成会输出 `https://oa-gateway.<你的子域>.workers.dev`，用 `curl <地址>/health` 验证。

## 本地开发

```bash
cp .dev.vars.example .dev.vars   # 填入真实凭证（已被 .gitignore 忽略）
npm run db:init:local             # 本地 D1 建表
npm run dev                       # wrangler dev，本地 http://localhost:8787
```

## CI 自动部署（可选）

仓库自带 `.github/workflows/deploy.yml`：push 到 `main` 时自动「类型检查 → 测试 → 建表 → 部署」。
启用需在 GitHub 仓库 **Settings → Secrets and variables → Actions** 添加：

| Secret | 说明 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API Token，模板选 **Edit Cloudflare Workers** |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 控制台右侧的 Account ID |

> 用 Deploy to Cloudflare 按钮部署时会自动配好这两项。

> 本地调试用 `npm run dev`（`wrangler dev`），它是本地模拟，**不会**部署到线上。

## 环境变量

见 [wrangler.toml](wrangler.toml) 的 `[vars]` 与 `secret` 注释。仅飞书平台无 IP 白名单限制（参考主库 README 选型指南）。

## 架构

```
src/
  core/        # 共享：模型/状态机/存储接口/事件/校验/飞书验签/回调分发
  adapters/    # 共享：webhook、feishu、wecom、dingtalk
  worker/
    index.ts   # fetch / scheduled / queue 三入口
    session.ts # Durable Object：WS 直连 + setAlarm 精确超时
    storage.ts # D1：OA + 用户注册表
    kv.ts      # KV：平台 access_token 缓存
    env.ts     # 绑定类型
```

## 充分运用的 Workers 能力

| 能力 | 用途 | 代码 |
| ---- | ---- | ---- |
| **D1** | OA 记录 + 用户注册表持久化 | `worker/storage.ts` |
| **Durable Objects** | 每个 OA 一个会话实例：**WebSocket 直连**（取代 SSE 轮询），响应后即时推送 | `worker/session.ts` |
| **DO Alarms** | **秒级精确超时**：到 `expires_at` 自动标 EXPIRED 并推送（Cron 最快 1 分钟） | `session.ts#alarm()` |
| **KV** | 平台 access_token 缓存，避免 2h 内重复换取 | `worker/kv.ts` |
| **Queues** | 发送失败退避重试（绑定 `SEND_QUEUE` 后生效） | `index.ts#queue()` |
| **Cron Triggers** | 兜底过期清扫（DO alarm 为主力） | `index.ts#scheduled()` |

### 客户端订阅结果

```ts
// 方式一：SDK 自动选端点（SDK 在主库 OA-Gateway/sdk，可复制或发布后引入）
import { OAClient } from "./sdk/index.js";
const client = new OAClient({ baseUrl: "https://<worker>", apiToken });
const result = await client.wait(oaId); // 自动走 DO WS / 或轮询兜底

// 方式二：原生 WebSocket 直连 DO（无需 SDK）
const ws = new WebSocket(`wss://<worker>/api/v1/oa/${oaId}/ws`);
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data);
  if (msg.status === "RESPONDED") console.log(msg.response);
};
```

SDK 探测顺序：`/api/v1/oa/:id/ws`（Worker DO）→ `/ws`（Node 全局）→ 轮询兜底。

## 测试

```bash
npm test     # 19 项：D1 存储 8 项 + Worker e2e 11 项（miniflare 真跑 DO/WS/Alarm）
```

> ⚠️ `src/core`、`src/adapters` 与主库共享（复制同步），改动记得两边同步。