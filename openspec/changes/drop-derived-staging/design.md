# Design

## Context

盘点结果（`git grep -i -e staging -e 预发`，排除归档 change 后约 430 个文件，绝大多数是历史验收记录与升级说明）。真正决定「衍生项目有没有预发」的只有下面几处：

| 位置 | 现状 | 影响 |
|---|---|---|
| `apps/web/wrangler.jsonc`、`apps/jobs/wrangler.jsonc` 的 `env.staging` | 生成器改名、清空资源 ID、APP_URL 写成 `https://staging.<域名>`、Plausible site 加 `-staging` | 新项目要删掉整段 |
| `.github/workflows/deploy-staging.yml` | main CI 通过后自动解析资源（`--apply` 创建 KV/R2/队列）→ 迁移 → 部署 → 健康 → 站点归属 → 冒烟 | 新项目不复制；首次创建资源改为本地 `--env production --apply --allow-production` |
| `scripts/production/check-release.mjs` | 正式发布与模板发版（`template-release.yml`）都调用，硬性要求该 SHA 有成功的 `deploy-staging.yml` 运行 | 没有预发的项目永远发不了正式版，必须改 |
| `scripts/production/check-wrangler-envs.mjs`（`pnpm check`） | 要求 `env.staging` 与 `env.production` 同时存在，并比对两者绑定集合 | 删掉 staging 段后 `pnpm check` 直接失败，必须改 |
| `scripts/staging/wait-healthy.mjs`、`check-site-isolation.mjs` | 正式发布也在用（`deploy-production.yml` 从目标提交检出路径调用） | 目录名与用途不符，迁到 `scripts/deploy/` |
| `scripts/staging/check-secrets.mjs` + 根 `staging:check-secrets` | 只核对预发 secrets | 新项目不复制 |
| `apps/web/playwright.config.ts` 的 `staging` 项目、`e2e/staging/smoke.spec.ts` | 预发流水线冒烟 | 新项目去掉；正式发布用的是同文件里的 `production` 只读冒烟 |
| `apps/*/package.json` 的 `deploy:staging` | 手工部署入口 | 新项目去掉 |
| `create-project.mjs` 生成的 `PROJECT_SETUP.md` | 资源计划写 `--env staging`、GitHub staging environment secrets、`STAGING_URL`、`BOOTSTRAP_ADMIN_EMAILS --env staging`、growth `--env staging`、Plausible `-staging` site、`growth-*-staging` 密钥 | 改为只写正式环境 |
| `scripts/template-sync.mjs` 用基准提交与目标提交的生成器各生成一份再三方合并 | 若新生成器不带预发，老项目同步会被删掉预发 | 需要参数记录老项目带预发 |
| 文档与技能 | `create-project.md` Cloudflare 部署章节、`07-infrastructure.md`、`ci.md`、`launch-gate.md`、`production-neon.md`（发布/回滚命令写着「仍需 staging」）、`analytics.md`、`third-party.md`、`deploy-cloudflare`（默认 `--env staging`）、`template-sync`（基线截图取 staging）、`quick-start` 技能，`staging-neon.md`、`p2-staging-preparation.md` 两份 runbook | 模板专属段落加 `template-only` 标记，副本里去掉 |

运行时代码里与 staging 相关的只有：AI 故障注入只在 `SENTRY_ENVIRONMENT=staging` 时生效（本地故障验收夹具本来就以这个标签运行），支付运行时日志把 `staging` 当作已知环境名。这两处对没有预发的项目无害，不改。

自托管目标已经不复制预发与正式发布工作流（`create-project.mjs` 按 target 跳过），本 change 不涉及。

## Goals / Non-Goals

**Goals:**
- 新生成的 Cloudflare 项目没有预发相关的配置、工作流、密钥检查与文档，`pnpm check`、`pnpm typecheck`、`pnpm test`、构建全部通过，正式发布门禁能在没有预发的情况下放行。
- 模板自身与三个已有衍生站的预发行为、发版门槛完全不变，template-sync 不删除它们的预发。
- 把原来靠预发兜住的检查分成「本地演示覆盖」与「首次正式上线核对」两部分写清。

**Non-Goals:**
- 不删除、不停用任何线上资源（三个老站的预发 Worker、Neon 项目、GitHub environment、密钥）；何时拆由主人另行决定。
- 不给已有项目提供「一键拆预发」工具；以后决定拆时另开 change。
- 不改 AI 故障注入、支付模式等运行时判断。

## Decisions

### D1 以「仓库里有没有预发流水线 / 配置」决定门禁，而不是加开关

「有没有预发」只用一个判断 `scripts/production/staging-presence.mjs` 的 `stagingPresence`：`.github/workflows/deploy-staging.yml` 与 web / jobs 两份 `env.staging` 三者都在为带预发，都不在为不带预发，只有一部分（半残）直接报错。正式发布门禁（`check-release.mjs`，读 main 发布工具检出）与 CI 守卫（`scripts/ci/workflows.test.mjs`）、`staging:check-secrets` 的默认环境都用它：带预发照旧要求该 SHA 预发成功；不带预发只要求 main + CI（原有 CI 绕过规则不变）+ `production` 审批。`check-wrangler-envs.mjs` 的生产自身规则（不许 workers.dev、不许 `-staging` 资源名、Plausible / pvuv 映射可解析）始终执行，只有两环境对比看 `env.staging` 是否存在。

- 为什么：模板与老站有这个文件，行为零变化；新项目没有，自然放行。不需要新的仓库变量或配置项，也不会出现「文件还在、开关关了」的不一致。
- 备选：仓库变量 `REQUIRE_STAGING`——多一个要配、会被配错的开关，否决。生成器改写 `check-release.mjs` 内容——同一脚本两种版本，template-sync 每次都冲突，否决。
- 风险：有人只删掉预发流水线文件来跳过门禁。半残由 `stagingPresence` 报错拦住；三者一起删等价于「决定不要预发」，要过合并请求审查，可以接受。模板仓库自己的保护靠 `scripts/ci/workflows.test.mjs` 守卫：模板（存在 `scripts/template-release.mjs` 时）`stagingPresence` 必须为带预发。

### D2 生成参数 `staging`：新项目关闭，缺省（老记录）按开启；不作为新项目的可选项

template-sync 用基准提交与目标提交的生成器各生成一份再三方合并。若新生成器默认不带预发，老项目（记录里没有这个键）的目标副本没有预发，三方合并就会删除它们的预发配置与工作流。因此：

- `normalizeParams` 中 `staging` 缺省值为 `on`（等于「老项目都带预发」），只在偏离缺省（`off`）时写入记录——与现有「后加参数只在偏离默认值时记录，旧生成器不认识也不会收到」规则一致。
- `create-project` 新建项目时固定传 `staging=off`，写入 `.template-base.json`；命令行帮助把 `--staging on` 标为「仅供同步已有带预发的项目」，交互式问答不问这一项，文档不把它列为新项目选项。
- 基准推断（`infer.mjs`）：副本 `apps/web/wrangler.jsonc` 有 `env.staging` 时按带预发处理（不写该键），没有则推断为 `off`。以 Wrangler 配置为准，因为预发工作流可能被项目单独删改，而绑定段决定实际部署。
- 「衍生项目可选择开启预发」：**不提供**（主人 2026-12-18 定）。这个参数只为保护三个老站而存在；老站的预发全部拆掉后（另行决定），连同 `true` 分支一起删除。

### D3 正式发布用到的两个脚本迁到 `scripts/deploy/`，旧 tag 回滚走旧路径

`deploy-production.yml` 从被发布提交的检出调用 `wait-healthy.mjs` 和 `check-site-isolation.mjs`。迁到 `scripts/deploy/` 后，正式发布先找新路径，找不到（回滚到迁移之前的旧 tag）再用 `scripts/staging/` 旧路径，保持「门禁脚本与被发布的提交同版本」的现有语义。`deploy-staging.yml` 只发布 main 的最新提交，直接用新路径。测试拆分：健康、站点归属与 IndexNow 用例（及 R2 CORS 配置 `files-cors.json`）移到 `scripts/deploy/release-gates.test.mjs`，`scripts/staging/staging.test.mjs` 只剩预发密钥检查（仅模板与老站有）。

- 备选一：从 main 的发布工具调用——回滚旧 tag 时会用新版门禁检查旧页面，可能把本来合规的回滚挡住，否决。
- 备选二：不迁，新项目保留只放两个正式发布脚本的 `scripts/staging/` 目录——名字误导，以后有人按目录名整块删掉会弄坏正式发布，否决。
- 旧路径分支在所有可回滚的 tag 都晚于迁移后删除。

### D4 没有预发时 Wrangler 环境检查改为「正式 vs 本地」

Wrangler 的绑定不从顶层继承，原来靠「staging 与 production 绑定名一致」发现正式环境漏声明。没有 staging 后改为比对 `env.production` 与顶层配置（本地开发用的就是顶层）的绑定名集合；生产禁用变量（`PAYMENT_MODE`、`AI_FAULT_INJECTION`、`UI_PREVIEW`）、限流 namespace 互异且必需、Cron 档位、web/jobs 站点变量一致等规则照旧。PR #776 新增的 `CF_VERSION_METADATA`（顶层与各环境都声明）自然纳入比对。

### D5 本地演示覆盖什么、覆盖不了什么

本地演示（`launch-gate.md` §0 已要求主人验收本地 Demo 后才上正式）覆盖：

| 原来靠预发验证 | 本地做法 |
|---|---|
| 页面、登录、核心流程、手机宽度、深浅色 | `pnpm dev` 启动 web + jobs 双进程，浏览器走查 |
| 数据库迁移、租户隔离、积分与账务 | 本地 Docker Postgres，`db:migrate` 后跑集成测试与走查 |
| Queues、Workflows、Cron | jobs 本地进程（Wrangler 本地模拟）；Cron 用本地触发接口 |
| Stripe / PayPal 测试模式支付与回调 | 测试模式 + Stripe CLI 转发，或自建接收器 + Cloudflare quick tunnel（不用第三方接收器） |
| 媒体服务商回调 | 自建接收器 + quick tunnel |
| AI 故障与切换 | 已有本地故障验收夹具（以 staging 标签在本地运行） |
| 构建产物与体积 | `pnpm build`（含 jobs 部署 dry-run） |

覆盖不了、必须在正式环境首次发布后核对的，写入 `launch-gate.md` 新增的「正式环境首次上线核对」：

1. 资源：首次发布前在本机用 `pnpm deploy:resources --env production --apply --allow-production` 创建 KV/R2/队列，Hyperdrive 按 `production-neon.md` 建好；发布流水线「解析资源（只查找）」通过。
2. Worker secrets 与 GitHub `production` environment 凭据齐全（名称核对，不打印值）。
3. 迁移在 Neon 正式库成功，`/api/health` 返回本次完整 SHA 且 `db.status=up`；PR #776 的版本核对显示 web、jobs 各一个版本占 100%。
4. 自定义域名、HTTPS、`APP_URL` 与路由一致；站点归属门禁（站点地图、robots、canonical、hreflang、统计 site）通过。
5. Hyperdrive → Neon 真实链路的延迟与连接（本地 Postgres 测不到）。
6. 登录：OAuth 回调地址登记了正式域名；Turnstile 正式站点密钥；发信域名 DNS 与真实收信。
7. R2 预签名上传下载与 CORS 在正式域名可用。
8. 队列、Workflows、Cron 在正式环境至少各跑通一次（看 jobs 日志或后台任务记录）。
9. 支付：正式 webhook 登记与签名、按 `docs/05-billing.md` §8 清单做一笔真实小额收款并退款；在此之前不对外开放购买。
10. Sentry 收到正式环境事件，堆栈可读。
11. 以上通过后才放开收录与对外发布（沿用 `launch-gate.md` 后续各节）。

首次正式发布 MUST 在 `RELEASE_PHASE` 为测试阶段时进行，清单全部核对完再切上线阶段（主人 2026-12-18 定）——用现有机制，不新增。`launch-gate.md` §0 同时补本地核对项：本地正式构建预览（`pnpm build` 后 `vite preview`）、本地队列与定时任务各跑通一次（jobs 本地进程、`/__scheduled` 触发）、本地测试模式支付与回调（Stripe CLI 转发或自建接收器 + quick tunnel）。

### D6 文档与技能的处理方式

共享文档与技能里「模板自身预发」的段落加 `<!-- template-only:start/end -->`，生成器已有逻辑会在副本中删掉；衍生项目看到的默认流程是「本地演示 → 首次正式上线核对 → 正式发布」。`staging-neon.md`、`p2-staging-preparation.md` 在 `staging=off` 时不复制（指向它们的链接由现有逻辑改成说明文字），`resources.mjs` 的 Hyperdrive 提示改为按环境指向对应 runbook。`deploy-cloudflare` 技能：模板默认 `--env staging` 不变，衍生项目默认 `--env production`（首次上线走 D5 清单）。`template-sync` 技能的界面基线截图改为取正式环境当前版本或本地 main。

### D8 其余默认带 staging 的脚本：只对实际存在的环境运行

- `scripts/check-plugins.mjs`（`pnpm check`）把缺失的 `env.staging` 补成空对象再检查插件绑定，去掉 staging 后会报缺绑定。改为只检查顶层、`env.production`（必需）与实际存在的其他环境。
- `pnpm growth:provision`：默认 `--env all` 展开为 production + staging，`loadTargets` 无论有没有 `env.staging` 都构造 staging 目标，管理员令牌步骤会因缺 `APP_URL` 阻塞。改为 `all` 只展开实际存在的环境（`wrangler.jsonc` 有该段，或该环境用 `--app-url` 指定）；显式 `--env staging` 而配置没有该段时以参数错误退出，提示「本项目没有预发环境，去掉 --env staging」。
- `scripts/deploy/resources.mjs`：Hyperdrive 缺失提示按环境指向 runbook（D6）。
- `scripts/sentry-probe.mjs` 在本地 Miniflare 里以 `staging` 标签发事件：只是本地探针的环境名，衍生项目照样能用，不改。
- 文档：`docs/runbooks/sentry.md`（secrets 位置写成 web-staging/jobs-staging 与 GitHub staging environment）、`docs/analytics.md`（staging site、`--env staging`）、`docs/runbooks/growth-provision.md` 按「正式环境；带预发的项目另有 staging」口径改写，模板验收记录段落加 `template-only`。

### D9 正式手册自包含

`docs/runbooks/production-neon.md` 现在的建库、受限角色、Hyperdrive 步骤引用 `staging-neon.md`；新项目不再带 `staging-neon.md`，链接会被改成「模板维护资料」说明文字，等于缺步骤。把这些步骤并入 `production-neon.md`，使正式手册自包含；模板保留 `staging-neon.md`（只服务模板自身与老站预发）。

### D7 与 PR #776 的关系

#776 在 web 的顶层、staging、production 都声明 `CF_VERSION_METADATA`，并让 `check-wrangler-envs.mjs` 把它纳入 staging/production 一致性比对；正式发布在健康检查后核对线上 Worker 版本。本 change：
- 依赖 #776 先合并，在它之上改 `check-wrangler-envs.mjs` 与 `deploy-production.yml`，避免两个合并请求同改一处。
- 生成器去掉 staging 段时一并去掉 staging 里的 `CF_VERSION_METADATA`，顶层与 production 保留；D4 的比对保证 production 不会漏声明。
- 没有预发后，#776 的版本核对成为「上线的就是这次构建」的主要保证，首次上线清单第 3 条要求看到它通过。

## Risks / Trade-offs

- [正式环境首发问题暴露在线上] → 首发在测试阶段进行、未开放收录与收款前按 D5 清单逐条核对；生产发布仍有资源只查找、迁移前门禁、健康与版本核对、只读冒烟与回滚。
- [没有预发后迁移直接打到正式库] → 迁移规则不变（与上一版本代码兼容、回滚前 schema 兼容检查）；本地先对本地库跑同一迁移；Neon PITR 与逻辑备份照旧。
- [老项目同步时预发被误删] → D2 缺省值语义 + template-sync 测试覆盖「无 `staging` 键的记录同步后预发文件仍在」。
- [删掉流水线文件即可跳过门禁] → 见 D1；模板仓库有守卫测试。
- [故障注入只认 staging 标签，正式环境永远无法开启] → 这是现有安全设计（生产禁止），不变。
- [生成器多一个组合] → 只有 `staging=on/off` 两种，verify 矩阵各留一个用例，老站拆完后删除 `on`。

## Migration Plan

1. 合并请求一（模板与老站行为不变，含本 change 文件）：脚本迁到 `scripts/deploy/` 并从发布工具调用；`check-release.mjs`、`check-wrangler-envs.mjs`、`check-plugins.mjs`、`growth:provision` 支持没有预发；工作流守卫；合并后核对 main 上 Deploy staging 成功。#776 未合并前不碰 `CF_VERSION_METADATA`；#776 合并后在随后的合并请求里补上「production 对顶层比对」纳入该绑定的用例。
3. 合并请求二：生成器 `staging` 参数与新项目默认关闭、template-sync / 基准推断、`PROJECT_SETUP.md`、文档与技能、上线核对清单、升级说明；`pnpm test:create-project:verify` 全通过（含 `staging=off` 与 `staging=on` 各一）。
4. 发模板 MINOR（按现有发版门槛：Deploy staging 成功 + 完整 nightly + verify 7/7）。
5. 通知三个衍生站：同步这一版不变；不动它们的预发。

回滚：撤回对应合并请求即可，模板与老站从未改变行为。若在此期间已生成没有预发的新项目又需要预发，删掉它 `.template-base.json` 里的 `staging` 键后同步，即可得到预发配置（线上资源另建）。
