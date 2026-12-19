# Proposal

## Why

主人 2026-12-18 决定：衍生站点的预发（staging）必要性不大，以后上线前的检查默认在本地演示里做，线上只有正式版本。现在生成器给每个新项目都带一整套预发（两份 Worker 配置的 staging 段、预发发布流水线、独立 Neon 项目与密钥、预发验收脚本），而且正式发布门禁硬性要求「同一提交先在预发发布成功」，新站即使不想要预发也绕不开。模板自身保留预发：模板发版前要在真实 Cloudflare 上验证 Workflows、Queues、Hyperdrive 与支付回调，「Deploy staging 成功才打 tag」的发版门槛不变。

## What Changes

- 生成器（Cloudflare 目标）默认不再给新项目生成预发：不写 `env.staging`（web、jobs 两份 wrangler 配置）、不复制 `deploy-staging.yml`、预发密钥检查（`scripts/staging/check-secrets.mjs`、`staging:check-secrets`）、`deploy:staging` 脚本、`e2e/staging` 冒烟与 Playwright `staging` 项目、预发 Neon 与预发准备两份 runbook；`PROJECT_SETUP.md` 清单改为只列正式环境的资源、密钥与 GitHub `production` environment，资源计划命令改为 `--env production`。
- 生成参数新增 `staging`：新项目记录为关闭；`.template-base.json` 里没有这个键的已有项目一律按「带预发」处理，所以 template-sync 不会删掉 xuanxue、headbop、memewhirl 现有的预发，它们的预发文件继续跟着模板更新。新项目不提供「可选开启预发」（主人 2026-12-18 定），参数只供同步已有项目使用（见 design D2）。
- 正式发布门禁：只有仓库里有预发发布流水线时，才要求「该提交预发发布成功」；没有预发的项目要求提交在 main 上、main CI 通过，并经 `production` environment 审批。模板与三个老站行为不变。
- `pnpm check` 的 Wrangler 环境检查：有 `env.staging` 时规则不变；没有时把 `env.production` 的绑定集合与顶层（本地开发）配置比对，生产禁用变量、限流 namespace 互异、Cron 档位、站点归属等其余规则照常。
- 正式发布用到的 `wait-healthy.mjs`、`check-site-isolation.mjs` 从 `scripts/staging/` 移到 `scripts/deploy/`，正式发布改从 main 的发布工具目录调用（与其他门禁脚本一致，回滚旧 tag 也能运行）；模板预发流水线同步改路径。
- `pnpm check` 的插件绑定检查与 `pnpm growth:provision` 只对实际存在的环境运行；显式 `--env staging` 而项目没有预发时给出清楚提示。
- `production-neon.md` 自包含建库、受限角色与 Hyperdrive 步骤（新项目不再带 `staging-neon.md`）；`sentry.md`、`analytics.md`、`growth-provision.md` 按正式环境口径改写。
- 首次正式发布必须在 `RELEASE_PHASE` 测试阶段进行，核对清单过完再切上线（主人 2026-12-18 定）。
- 本地演示覆盖原来靠预发验证的内容（本地 web + jobs 双进程、本地 Postgres、支付与服务商回调经 Stripe CLI 转发或自建接收器 + quick tunnel），覆盖不了的写进新的「正式环境首次上线核对」清单，放在上线卡点 runbook 里，首次正式发布后、开放收录与收款前逐条核对。
- 文档与技能同步改：`docs/create-project.md`、`docs/07-infrastructure.md`、`docs/ci.md`、`docs/runbooks/launch-gate.md`、`docs/runbooks/production-neon.md`、`docs/analytics.md`、`docs/third-party.md`、`deploy-cloudflare` 与 `template-sync`、`quick-start` 技能（`.agents`、`.claude` 两份）；模板专属的预发段落用 `template-only` 标记，副本里自动去掉。
- 升级说明（`docs/upgrades/<版本>.md`）写明：已有项目同步这一版不变；新项目没有预发；以后要拆老站预发另行决定。
- 不删除、不停用任何线上资源；不改模板自身的预发流水线行为与发版门槛。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `project-bootstrap`：生成的 Cloudflare 项目默认不带预发；基准记录新增预发参数；资源清单只列正式环境；「staging 地址不沿用生产域名」只适用于带预发的项目。
- `production-deployment`：正式发布门禁只在仓库有预发流水线时要求预发成功；凭据隔离要求在没有预发时不再提预发。
- `release-site-isolation`：静态配置检查在没有 `env.staging` 时不报缺失，改为核对正式环境与本地配置的绑定一致。
- `template-sync`：缺少预发参数的基准记录按带预发处理，同步不删除已有项目的预发；基准推断从预发流水线文件还原该参数。
- `staging-deployment`：明确预发只存在于模板自身与保留预发的已有衍生项目。

## Impact

- 代码：`scripts/create-project.mjs`、`scripts/template-base.mjs`、`scripts/template-sync/infer.mjs`、`scripts/production/check-release.mjs`、`scripts/production/check-wrangler-envs.mjs`、`scripts/staging/*` → `scripts/deploy/*`、`scripts/check-plugins.mjs`、`scripts/growth/provision.mjs`、`scripts/growth/lib/targets.mjs`、`.github/workflows/deploy-production.yml`、`.github/workflows/deploy-staging.yml`（只改脚本路径）、`scripts/ci/workflows.test.mjs`、`apps/web/playwright.config.ts`、根与 `apps/*` 的 `package.json`、`scripts/deploy/resources.mjs`（Hyperdrive 提示指向）。
- 测试：`create-project.test.mjs`、`create-project.verify.test.mjs`、`template-sync.test.mjs`、`template-base.test.mjs`、`scripts/production/*.test.mjs`、`scripts/staging/staging.test.mjs`（随脚本迁移）。
- 运行时代码不改：AI 故障注入仍只认 `SENTRY_ENVIRONMENT=staging`（本地故障验收本来就以 staging 标签运行），组件预览页仍在开发环境开放。
- 与 PR #776（正式发布核对 Worker 版本）的关系：第一个合并请求不依赖它、不碰 `CF_VERSION_METADATA`；它合并后补上该绑定的比对用例。没有预发后，正式发布后的版本核对是首要安全网。
- 费用：新站不再需要预发 Neon 项目与预发 Worker；模板与老站不变。
- 发版：模板 MINOR（生成结果变化，对已有项目无破坏）。
