# 部署教程：把 OA Gateway Worker 部署到 Cloudflare 边缘

> 一句话先讲清楚：
> - **`wrangler dev`** = 在**本地**起一个 Worker 模拟环境（调试用，不改线上）
> - **`wrangler deploy`** = 真正**部署到 Cloudflare 边缘网络**，得到 `https://<你的名字>.workers.dev` 公网地址
> - **Deploy to Cloudflare 按钮** = 网页点一下完成全部部署，**无需本地安装任何东西**

有三种方式，按推荐顺序：

---

## 方式一：一键部署（Deploy to Cloudflare 按钮）⭐ 最推荐

无需安装 Node/wrangler，全程浏览器完成。

### 前提
- 一个 GitHub 账号（仓库必须是 **public**）
- 一个 Cloudflare 账号（没有的话部署过程会引导注册，免费）

### 第 1 步：把本库推到 GitHub

本目录还不是 git 仓库，先在 GitHub 建一个 public 仓库（例如 `oa-gateway-worker`），然后：

```bash
cd D:\Project\OA-Gateway-worker
git init
git add .
git commit -m "init OA Gateway worker"
git branch -M main
git remote add origin https://github.com/rnmmr/oa-gateway-worker.git
git push -u origin main
```

### 第 2 步：点 Deploy 按钮

在 [README.md](README.md) 顶部有按钮，或直接访问：

```
https://deploy.workers.cloudflare.com/?url=https://github.com/rnmmr/oa-gateway-worker
```

### 第 3 步：按网页引导

1. **GitHub 授权** —— 允许 Cloudflare 的 Workers 应用访问
2. **选择仓库** —— 刚推送的 `oa-gateway-worker`
3. **配置部署** —— Cloudflare 会：
   - 自动创建 **D1 数据库**（`oa-gateway`）并回填 `database_id` 到 wrangler.toml
   - 自动创建 **KV namespace**（`KV`）并回填 `id`
   - 自动配置 **Durable Object**（OA_SESSION）和 **Cron 触发器**
   - 若启用了 Queue 也会自动创建
4. **部署命令** —— 默认 `npx wrangler deploy`；建议改为：
   ```
   npx wrangler d1 execute oa-gateway --remote --file=./worker-schema.sql && npx wrangler deploy
   ```
   （这样每次部署都会自动建表，schema 是幂等的）
5. 点击 **Deploy**

等待约 1-2 分钟，完成后得到地址：
`https://oa-gateway.<你的子域>.workers.dev`

> 💡 按钮部署会自动配置 **Workers Builds**：以后每次 push 到 main 都自动重新部署。

### 第 4 步：配置凭证（Secret）

部署页会引导，或到 Cloudflare 控制台 → Workers → `oa-gateway` → **Settings → Variables and Secrets**：

| 类型 | 名称 | 必填 |
| --- | --- | --- |
| Secret | `OA_API_TOKEN` | ✅（强烈建议改掉默认 dev-token） |
| Secret | `OA_FEISHU_APP_ID` | 用飞书就填 |
| Secret | `OA_FEISHU_APP_SECRET` | 用飞书就填 |
| Secret | `OA_FEISHU_ENCRYPT_KEY` | 飞书回调加密时填 |
| Secret | `OA_FEISHU_VERIFICATION_TOKEN` | 飞书回调验证时填 |
| (企微/钉钉同理，见 docs/platform-app-setup.md) |

### 第 5 步：验证

```bash
curl https://oa-gateway.<你的子域>.workers.dev/health
# → {"ok":true,"ts":"...","runtime":"worker"}
```

返回 `ok` 即部署成功。

---

## 方式二：wrangler CLI 手动部署（已有本地环境时）

```bash
cd D:\Project\OA-Gateway-worker
npm install
npx wrangler login                # 浏览器授权
npx wrangler d1 create oa-gateway # 首次：记下返回的 database_id，填进 wrangler.toml
npx wrangler kv namespace create KV   # 首次：记下返回的 id，填进 wrangler.toml
npx wrangler d1 execute oa-gateway --remote --file=./worker-schema.sql  # 建表
npm run deploy                    # = wrangler deploy，部署到边缘
```

填好 wrangler.toml 的 `database_id` / `id` 后，后续只需：

```bash
npm run deploy
```

设置凭证：

```bash
npx wrangler secret put OA_API_TOKEN
npx wrangler secret put OA_FEISHU_APP_ID
npx wrangler secret put OA_FEISHU_APP_SECRET
```

## 方式三：本地调试（不部署，先看效果）

```bash
npm run dev   # = wrangler dev，本地 http://localhost:8787
npx wrangler d1 execute oa-gateway --local --file=./worker-schema.sql
```

> `wrangler dev` 用的本地 D1 是模拟的，跟线上数据隔离。

---

## 部署后必做：数据库初始化

一键部署/CLI 部署**都不会自动建表**（除非把建表命令写进了部署步骤）。

**一键部署方式**：部署页把命令改成含 `d1 execute` 的那条即可，或控制台执行：

```bash
npx wrangler d1 execute oa-gateway --remote --file=./worker-schema.sql
```

（schema 里全是 `CREATE TABLE IF NOT EXISTS`，安全可重复执行。）

## 常见问题

| 现象 | 原因/解决 |
| --- | --- |
| deploy 报 `bindings.D1` 缺 id | 没把 `npx wrangler d1 create` 返回的 `database_id` 填进 wrangler.toml（一键部署会自动填） |
| 部署成功但 /health 404 | 部署的不是最新代码：Push 后等 Workers Builds 完成 |
| D1 表不存在 | 没跑 schema；`npm run db:init`（CLI）或在部署命令里带上 `d1 execute` |
| 回调 URL 填什么 | 就是 `.workers.dev` 域名 + `/webhook/feishu`（如 `https://oa-gateway.xxx.workers.dev/webhook/feishu`），无需配 OA_APP_BASE_URL（服务端自动用请求域名） |
| 无法用私有仓库一键部署 | Deploy 按钮要求仓库 public |