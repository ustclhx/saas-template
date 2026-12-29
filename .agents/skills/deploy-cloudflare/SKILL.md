---
name: deploy-cloudflare
description: 为本 SaaS 模板准备或部署 Cloudflare 环境，检查 Workers、Postgres/Hyperdrive、绑定、密钥名称与版本健康；默认只读预检，写入前确认动作清单。
---

# Cloudflare 部署

在含 `template.config.ts` 的项目根执行。技能接受 `--env <name>`（模板仓库默认 staging；新生成的项目不带预发，默认 production）、`--domain <HTTPS主机名>`、`--admin-email <邮箱>`；这些是技能输入，不是新 shell CLI。读取 `apps/{web,jobs}/package.json` 获取当前包名，下面 `@saas/*` 示例在生成项目中替换为实际 scope。管理员邮箱仅作为受限 secret 输入，报告中脱敏。

本机可能另装有 Cloudflare / Neon 官方 skill 或 MCP，它们只作命令语法与平台能力参考；与本技能或所引 runbook 冲突时以本技能为准：先只读预检、写入前确认动作清单，不经 Cloudflare / Neon 的 API 类 MCP 写入资源，写操作使用仓库内 wrangler 与 runbook 命令。

## 1. 只读预检

新站首次部署：准备新环境之前，先按 [docs/runbooks/launch-gate.md](../../../docs/runbooks/launch-gate.md) 确认本地 Demo 已验收，再往下做。

完整阅读 `docs/07-infrastructure.md` 与 `docs/runbooks/sentry.md`。production 读 `docs/runbooks/production-neon.md`，首次正式上线另读 `docs/runbooks/launch-gate.md`「正式环境首次上线核对」。核对四个 Wrangler 文件（前置 `apps/web/wrangler.front.jsonc`、主 Worker `apps/web/wrangler.jsonc`、限流计数 `apps/web/wrangler.limiter.jsonc`、`apps/jobs/wrangler.jsonc`）与 `.github/workflows/deploy-production.yml`。<!-- template-only:start -->模板与保留预发的项目：staging 读 `docs/runbooks/staging-neon.md`、`docs/runbooks/p2-staging-preparation.md`，核对 `.github/workflows/deploy-staging.yml`，部署契约见 `openspec/specs/staging-deployment/spec.md`。<!-- template-only:end -->

1. 确认是新生成项目还是模板已有环境，核对账户/项目归属、部署分支、完整 SHA、环境和域名。新生成的项目不带预发，线上只有 production，上线前在本地演示里检查；首次正式发布在 `RELEASE_PHASE=testing` 下进行。<!-- template-only:start -->原模板共享 staging 只由 main 成功 CI 自动发布，分支只能构建 dry-run。<!-- template-only:end -->新项目不可复用模板资源 ID、账号或 Gateway。各环境块中 KV、R2、队列由部署资源解析处理（`docs/07-infrastructure.md` §0「部署资源自动解析」），Hyperdrive、域名、vars 与凭据仍逐项配置；其他 `--env` 先规划完整环境块。
2. 读 `template.config.ts` 与 `PROJECT_SETUP.md`（生成项目有此文件），按开关建立绑定与 secret **名称**清单。billing 要求 credits；AI 要求 billing/credits；关闭媒体跳过 Workflow 与媒体密钥，FILES 仍供清理 Cron 使用。故障注入只在本地验收与模板 staging 使用，新环境常规部署省略 `AI_FAULT_INJECTION`，production 禁止该项。
3. 用部署资源解析的只读计划核对 KV、R2、队列与 Hyperdrive：它按约定名称查找，列出每个绑定的期望名称、来源（已固定 / 按名称找到 / 待创建 / 不能自动创建）与 ID，不创建资源，只写已 gitignore 的部署配置。
   它读取进程环境的 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`（`wrangler login` 不能代替）；缺凭据时退出 1 并列出所需令牌权限，记录缺口后交用户提供令牌再续跑。
   全部已固定 ID 的环境不调用 API。Worker、Workflow 与 secret 名称仍用 wrangler 只读命令核对，先读对应 `--help`，外部返回只保留资源身份和缺项，隐藏连接详情与邮箱。

```sh
pnpm deploy:resources --env <env>            # 只读 plan；不要加 --apply
pnpm deploy:resources --env <env> --verify   # 需要时另核对已固定 ID 在账号中存在
pnpm --dir apps/web exec wrangler whoami
pnpm --dir apps/web exec wrangler workflows list
pnpm --dir apps/web exec wrangler secret list --env <env> --format json
pnpm --dir apps/jobs exec wrangler secret list --env <env> --format json
```

<!-- template-only:start -->`pnpm staging:check-secrets` 只针对 staging 且按原模板默认功能检查 secret 名称；关闭 OAuth/支付等时根据实际开关解释缺项，其他 env 用上面参数化列表。它不读取 secret 值，也不是源码泄漏扫描。<!-- template-only:end -->

4. 只做本地构建验证。确认依赖已安装、工作树干净；构建不加载真实迁移凭据，不上传 Sentry source map。构建使用不可达的本地数据库占位环境，保留营销页降级。`APP_VERSION` 使用 `git rev-parse HEAD` 的完整 SHA，`CLOUDFLARE_ENV` 与所选 Wrangler 环境一致。
   构建读取第 3 步 plan 写出的 `wrangler.deploy.json`（与流水线一致）；plan 仍有缺项、没有写出部署配置时，先报告缺口，不改用已提交的占位 ID 构建。

```sh
APP_VERSION="$(git rev-parse HEAD)" pnpm --filter @saas/jobs exec wrangler deploy --config wrangler.deploy.json \
  --env <env> --dry-run --no-x-provision --outdir dist --var "APP_VERSION:$(git rev-parse HEAD)"
CLOUDFLARE_ENV=<env> WRANGLER_DEPLOY_CONFIG=wrangler.deploy.json APP_VERSION="$(git rev-parse HEAD)" \
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE='postgres://app:app@127.0.0.1:1/unused' \
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_CACHED='postgres://app:app@127.0.0.1:1/unused' \
  pnpm --filter @saas/web build
pnpm --dir apps/web exec wrangler deploy --config dist/server/wrangler.json --no-x-provision --dry-run
pnpm --dir apps/web exec wrangler deploy --config dist/front/wrangler.json --no-x-provision --dry-run
pnpm --dir apps/web exec wrangler deploy --config dist/limiter/wrangler.json --no-x-provision --dry-run
```

预检报告附上 `pnpm check:worker-budget` 的结果（各 Worker 的 gzip 体积与本机启动耗时，与 `scripts/worker-budget.json` 的上限比较；平台在启动超过 1 秒时拒绝部署，见 `docs/ci.md` §3）。

已有 `.dev.vars` 可能复制进 SSR dist 供本地 preview 使用；dist 不公开分享、不提交。无目标环境配置时先报告缺口，待授权本地配置编辑后再执行该环境 dry-run。

## 2. 形成可确认的动作清单

默认停在预检报告：列出环境/SHA、每个资源的期望名/已有 ID/创建或复用、配置文件 diff、迁移与 seed 目标库、secret 名称、域名绑定、发布顺序及回滚策略，附 dry-run 结果。任何创建、配置写入、迁移、seed、secret put、CI secret、source map 上传或发布前请求用户明确确认这份清单。已明确批准同一清单的授权有效，范围变化需补充确认；只有“部署一下”不足以确认尚未列出的写入。

## 3. 获授权后准备新环境

按清单逐项执行，完成一项记录非敏感状态。重跑先比较名称、ID、账户、环境与用途；匹配即复用，冲突或不确定停止，不能用 `create || true` 掩盖错误。创建后立即填回实际 ID，保留已有匹配 secret，不自动轮换。

| 资源 | 执行入口与完成条件 |
| --- | --- |
| Neon Postgres 17 | production 按 `docs/runbooks/production-neon.md` §1–3 建项目/库、核对隔离与凭据，SQL 建受限 app/migrator/readonly（带预发的项目，staging 另见预发数据库手册）；Console 创建角色默认带 neon_superuser，不能直接用作 app。先核对目标库、角色 flags/owner；业务走 app、迁移走 migrator。非 pooled TLS 直连，无 D1、无需 Tunnel。 |
| Hyperdrive 两个 | 部署资源解析只按约定名称（`<前缀>hyperdrive<后缀>` / `<前缀>hyperdrive-cached<后缀>`）查找，缺失即失败。两种做法：① 用户在已授权的控制台按 `docs/runbooks/production-neon.md` §3a 输入受保护 app 连接，名称用只读计划列出的期望名称（自定义名称不会被查找到，须先回填两 app 的绑定 ID 再继续），分别关闭缓存、开启缓存 max_age=60，并回填两 app 同一环境 HYPERDRIVE/HYPERDRIVE_CACHED ID；② 仅限本地手动：production 运行 `pnpm deploy:resources --env production --apply --allow-production --create-hyperdrive`（缺 `--allow-production` 时 production 只读计划、不创建），带预发的项目 staging 运行 `pnpm deploy:resources --env staging --apply --create-hyperdrive`，连接串经进程环境 `HYPERDRIVE_APP_URL` 由用户安全输入，不进入 argv 或输出，CI 不使用此开关。agent 只记录名称、ID 与缓存状态。 |
| KV CACHE、R2 FILES、EMAIL/EVENTS 队列（含死信队列） | production 由维护者在本地运行 `pnpm deploy:resources --env production --apply --allow-production` 一次性补齐，CI 只查找（带预发的项目 staging 流水线每次部署前自动 `--apply`）。核对 plan 中的名称与前缀属于本项目后再执行；启用了第三方登录的先录入它的密钥；创建前会核对域名归属、同名 DNS、路由占用和密钥名称，不合格就停；创建后不回填 `wrangler.jsonc`，已填的真实 ID 不要删除。R2 保持私有；媒体开启时按 `scripts/deploy/files-cors.json` 的新 APP_URL 配 CORS 和仅该桶的 S3 token（通过安全输入）。 |
| CI 令牌权限 | `production` environment 的 `CLOUDFLARE_API_TOKEN` 只加 KV / R2 / Queues / Hyperdrive 四类读权限（带预发的项目 `staging` environment 的令牌另加 KV / R2 / Queues 写权限）。资源解析对全部已固定 ID 的环境无需新增。发布主 Worker 与前置另需 Workers Scripts Write、每个公开域名所在 Zone 的 Workers Routes Write、Hyperdrive Read；域名还没归任何 Worker 时再加 Zone Read 与 DNS Read。缺 Workers Routes Write 查不出来，会在上传代码之后才失败，换令牌后自己核对。权限名见 `docs/07-infrastructure.md` §0。 |
| Workers / Workflow | 在四份配置中声明明确且互不相同的 Worker 名；前置的 `MAIN` 指向同环境的主 Worker，不写 entrypoint，也不写 placement；主 Worker 保持 `workers_dev: false`、`preview_urls: false`、没有 `routes`；jobs 定义 Workflow，web 同名并用 `script_name` 指向 jobs。Workflow 随 jobs 发布创建，没有 `wrangler workflows create` 命令。 |
| 限流计数 | 主 Worker 的 `RATE_LIMITER` 用 `script_name` 指向同环境的计数 Worker（`apps/web/wrangler.limiter.jsonc`）；它由 `deploy-web.mjs` 最先部署，不用事先创建，也没有密钥。只防刷，不实现配额。 |
| 邮件通道 | jobs 三个环境已声明 `send_email` 绑定 `EMAIL`，不开通也能部署。选 `EMAIL_TRANSPORT=cloudflare` 时：只读用 `wrangler email sending list <域名>` 查开通状态；开通 `wrangler email sending enable <域名>` 会写 DNS（退信子域 MX/SPF/DKIM，无 DMARC 时加 `p=reject`），列入写入清单；发给任意收件人需 Workers Paid；不需要 `RESEND_API_KEY`，newsletter 需要 resend 通道。见 `docs/07-infrastructure.md` §4。 |
| 域名/vars | 非敏感 APP_URL、R2/Gateway ID、TURNSTILE_SITE_KEY、EMAIL_FROM、SENTRY_ENVIRONMENT、PAYMENT_MODE 放对应环境 vars；域名用 Worker custom domain 配置（当前 schema/help 核验后编辑 `apps/web/wrangler.front.jsonc` 的 routes，主 Worker 不写），主 Worker 的 placement 按 `scripts/deploy/placement-regions.json` 填写，核对 DNS/TLS 与 OAuth/Webhook 回调。流水线里的 wrangler 会直接覆盖同名 DNS 记录、接管归别的 Worker 的域名，所以先跑第 4 节的 `deploy-web.mjs check`，查到同名记录先弄清用途，删除 DNS 记录要另行确认。本地与 staging 保持 test；live 支付另按 `docs/05-billing.md` 的生产清单确认。 |

bindings/vars 不从顶层继承，复制完整所需环境块并逐项更新，不能只新增 name。新环境 Cron 档位按成本基线与用户选择；心跳核验按实际调度。

secret 来源与归属见 quick-start 和 `docs/07-infrastructure.md` §4。对获准缺项在对应 app 执行交互输入（真值不写参数、vars、PR、日志）：

```sh
pnpm exec wrangler secret put <SECRET_NAME> --env <env>
```

web 包括 BETTER_AUTH_SECRET、可选 BOOTSTRAP_ADMIN_EMAILS、所选 OAuth/Turnstile、AI Gateway 或直连 key；jobs 使用邮件/支付/媒体所需 secret；共享支付/媒体 secret 按主 Worker 与 jobs 实际消费配置。前置默认没有 secret，只有项目钩子（`src/front/project.ts`）用到时才在 `wrangler.front.jsonc` 的 `secrets.required` 登记名称，并在 `apps/web` 目录加 `--config wrangler.front.jsonc` 录入；登记了没录入时，`deploy-web.mjs check` 会在资源解析之后、数据库迁移之前停下（第三方登录的密钥更早，`--apply` 创建资源之前就核对）。`secret put` 会产生并部署 Worker 版本，属于写入清单，不能作为只读预检。新 Worker 尚未存在时先按当前 Wrangler 支持流程准备 secret 并协调首次发布，任何提示创建 Worker 都需在已批准清单内。CI secrets 按目标环境 workflow 与 runbook 在 GitHub environment 配置，stdin 输入，不进入 Worker；production 的部署与备份 environment 分开。

## 4. 迁移、发布与验收

1. 从受保护环境读取新库 migrator URL（禁用 tracing，禁止输出连接串），核对库名/角色后以 `MIGRATION_DATABASE_URL` 进程环境运行 `pnpm --filter @saas/db db:migrate`。billing 开启才从受保护输入取得目标app URL，先核对 current_database/current_user，再显式设置 `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` 进程环境运行 `pnpm billing:seed`；seed 不读取 DATABASE_URL/MIGRATION_DATABASE_URL，不让它回退到当前 `.env.worktree`。首次 free.models=[]，重跑保留既有模型授权。`billing:sync` 会调用支付平台，单独确认测试模式/目标账户后才运行。
2. production 按 `docs/runbooks/production-neon.md` §7 的 `v*` tag 与 environment 审批发布及回滚（仓库带预发时还要求该提交 staging 发布成功）。新项目首次正式发布在 `RELEASE_PHASE=testing` 下进行，发布后按 `docs/runbooks/launch-gate.md`「正式环境首次上线核对」逐条核对，全部通过再切 `live`。<!-- template-only:start -->原模板 staging 走 main CI 自动发布（`.github/workflows/deploy-staging.yml`），先核对 STAGING_URL、GitHub environment、secrets 和所部署 SHA；获授权重发已合入 main 的版本：`gh workflow run deploy-staging.yml --ref main`，退回旧提交加 `-f sha=<完整提交>`；升级合并到 main 之前的运行不要点 Re-run。<!-- template-only:end -->其他环境由已审阅的发布方案承载。
3. 明确允许手工部署的新环境，沿现有 workflow 的步骤执行。`check` 只读；主 Worker 与前置的先后由 `deploy` 按域名现在归谁决定，每步确认健康才走下一步，不要自己写 `wrangler deploy` 部署计数 Worker、主 Worker 或前置。令牌只从进程环境的 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 读取：

```sh
sha=$(git rev-parse HEAD); out=$(mktemp -d); url=https://<公开域名>   # 与 APP_URL 逐字一致，不带末尾斜杠
# 1. 资源解析之后、改动数据库之前先只读核对：旧网站会不会因换入口而断开、域名归属、同名 DNS 记录、路由占用、数据库地区与运行位置、第三方登录与前置的密钥名称。有一项不合格就停；从旧结构首次切换时运行位置要写 off
node scripts/deploy/deploy-web.mjs check --env <env> --url "$url"
# 2. 按 §1 第 4 步构建 jobs 与 web（web 的 build 同时产出前置），然后核对 jobs 与网站各程序的产物和配置一致（不联网），需要时注入并上传 source map，此后不再重建
node scripts/deploy/deploy-web.mjs check-build --env <env> --url "$url"
# 3. 迁移（本节第 1 条）
# 4. jobs
WRANGLER_OUTPUT_FILE_PATH="$out/wrangler-jobs.ndjson" pnpm --filter @saas/jobs exec wrangler deploy dist/index.js \
  --config wrangler.deploy.json --env <env> --no-bundle --no-x-provision --var "APP_VERSION:$sha" --message "$sha"
# 5. 计数 Worker、主 Worker 与前置：输出 wrangler-limiter.ndjson、wrangler-web.ndjson、wrangler-front.ndjson，自己等待健康，不用另跑 wait-healthy
node scripts/deploy/deploy-web.mjs deploy --env <env> --url "$url" --sha "$sha" --output-dir "$out"
# 6. 线上版本核对（只读）
node scripts/deploy/verify-activation.mjs --jobs "$out/wrangler-jobs.ndjson" --web "$out/wrangler-web.ndjson" \
  --front "$out/wrangler-front.ndjson" --limiter "$out/wrangler-limiter.ndjson" --health "$url/api/health" --sha "$sha" \
  --web-config apps/web/dist/server/wrangler.json
```

   第 5 步中断后，处理提示里的问题再重跑同一条命令即可，它会重新读取域名归属。

4. 版本门要求 HTTP200、db.up，主 Worker（`version`）与前置（`front.version`）的完整 SHA 都等于目标；`front` 为 `null` 说明请求没有经过前置。`verify-activation.mjs` 再要求前置、主 Worker、计数 Worker 与 jobs 当前部署都只有这次上传的版本且占 100%，两个 `workerVersionId` 与控制面一致，域名归前置，主 Worker 没有任何公开地址，运行位置与配置相同；失败按输出的「排查」提示处理，不自行改分流或回滚；每个参数只写一次，重复参数会被直接拒绝。核对 jobs 心跳按调度推进（reduced 档是半小时，不要求10分钟），注册/登录/个人空间与所启功能冒烟。production 只读冒烟：`PRODUCTION_URL=<URL> pnpm --filter @saas/web exec playwright test --project production`。<!-- template-only:start -->staging 浏览器配置先核对 `apps/web/playwright.config.ts` 的 URL 来源，再运行 `pnpm --filter @saas/web exec playwright test --project staging`。<!-- template-only:end -->
5. BOOTSTRAP_ADMIN_EMAILS 仅 web secret；名单内账号已验证且未封禁才提升。注册→验证邮箱→重新登录→访问 `/admin`，核对 bootstrap 审计。移除名单不自动撤权。按 quick-start 完成模型、套餐授权、余额与首个 AI 调用；缺凭据标记待验收。

## 故障与完成条件

- 占位 ID、缺绑定或 wrong env：先看 `pnpm deploy:resources --env <env>` 的 plan；KV/R2/队列缺失经确认后 `--apply`，Hyperdrive 按上表处理，修正已授权配置后重做 dry-run；禁止指向模板现有资源“先跑通”。
- 资源解析失败：名称冲突时列出的多个 ID 交用户决定保留哪个或在配置中固定，不自行挑选；缺权限时按提示调整令牌，不跳过绑定。
- 迁移失败：停止发布，调查迁移/角色/目标库，不用 app 提权或忽略错误；数据库可能已有部分新 schema。
- 发布停在域名核对：域名归别的 Worker、有同名 DNS 记录、被更具体的路由占用，或令牌缺权限。按提示查清归属后重跑，不手动绕过；健康接口没有前置标识时，先看该域名有没有跳转规则（`docs/07-infrastructure.md` §0）。
- 运行位置核对不过：对照表没有数据库所在地区时按 `docs/07-infrastructure.md` §0「主 Worker 的运行位置」实测后补一条；暂时不放置就明确写 `{ "mode": "off" }`。
- 旧 SHA/503：版本门有界失败，记录安全字段；按已审阅 schema 向后兼容条件部署上一应用版本，主 Worker 与前置一起换回（那个版本没有前置时只部署 web，由它取回域名），保留新库与资源，不执行 down migration，不照抄 runbook 已删除的旧资源 ID。
- secret 缺项、BYOK401、模型不可见：分别查名称/所属Worker、Gateway Run鉴权、套餐授权；不输出 key。

交付环境/完整 SHA、实际资源清单、命令退出码、health/冒烟与未完成项；dry-run 仅证明构建可用。只有实际迁移、发布、SHA、管理员与所启功能验收完成才声明部署成功。
