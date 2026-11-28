# 补充：CI 定位修正 + 仓库上线（2026-11-28）

## 关键澄清：CI 不该负责部署

Cloudflare 的**一键部署走的是 Workers Builds**（在 CF 侧读 wrangler.toml 构建部署），与 GitHub Actions 完全无关。

之前加的 `deploy.yml` 有两个真问题：

1. 和 Workers Builds **重复部署**，互相竞争
2. 需要 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 两个 secret，fork/PR 必挂

**已删** `deploy.yml`，改为纯质量门禁 `ci.yml`：
`npm install` → `tsc --noEmit` → `npm test`，**零 secret**。

## 其他修正

- **移除 `nodejs_compat`**：脚本验证 `src/core`、`src/adapters`、`src/worker`、`sdk` 全部零 `node:` import。
  移除后 19 项测试仍全绿，包体积 **111.94 KiB → 90.14 KiB**（gzip 27.70 → 22.60）。
- **CI 上 workerd 沙箱限制**：测试 bundle 原本用 `mkdtemp(tmpdir())` 输出到系统临时目录，
  CI 报 `can't use ".." to break out of starting directory` → 改为项目内 `dist/test/`。
- **`npm ci` → `npm install`**：CI 上 lock 严格同步易失败，且本项目无生产依赖（全 devDependencies），
  `ci` 的确定性收益为零。

## 仓库状态（已上线）

- 地址：`https://github.com/rnmmr/oa-gateway-worker`（public）
- 42 个文件，main 分支，HEAD = `b0f1300`
- CI：run #1（117d75e）✅ 22s；run #2（b0f1300）✅ 26s
- 一键部署按钮：`https://deploy.workers.cloudflare.com/?url=https://github.com/rnmmr/oa-gateway-worker`

## 未完成

- 仓库 description / topics 未设置：GitHub API 的 PATCH 需认证，匿名返回 401。
  需网页手动填（Settings 顶部 ⚙️），或提供带 repo 权限的 PAT。

## 验收命令（本地全绿）

```
npx tsc --noEmit              → exit 0
npx wrangler deploy --dry-run → 绑定齐全，90.14 KiB / gzip 22.60 KiB
npm test                      → 19 pass / 0 fail
```
