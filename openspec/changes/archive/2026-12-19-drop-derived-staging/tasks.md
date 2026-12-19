# Tasks

第 1 组为合并请求一（模板与老站行为不变，含本 change 文件），第 2–4 组为合并请求二。PR #776（`CF_VERSION_METADATA`）合并前不碰该绑定，合并后由 1.7 补上。

## 1. 发布门禁与检查支持「没有预发」（模板行为不变）

- [x] 1.1 把 `scripts/staging/wait-healthy.mjs`、`check-site-isolation.mjs`、`files-cors.json` 迁到 `scripts/deploy/`，对应测试从 `scripts/staging/staging.test.mjs` 拆到 `scripts/deploy/`；`deploy-production.yml` 先用新路径、回滚旧 tag 时退回旧路径（design D3），`deploy-staging.yml` 改新路径；同步改 `docs/ci.md`、`docs/runbooks/launch-gate.md`、`production-neon.md`、生成器清单文字里的旧路径。验证：`git grep 'scripts/staging/\(wait-healthy\|check-site-isolation\)'` 无结果，`node --test scripts/deploy/*.test.mjs scripts/staging/staging.test.mjs` 通过。
- [x] 1.2 `scripts/production/check-release.mjs`：发布工具检出中不存在 `.github/workflows/deploy-staging.yml` 时跳过 staging 记录查询，只核对 main 与 CI（含现有绕过规则），输出写明「本仓库没有预发」。验证：`scripts/production/*.test.mjs` 新增「无预发文件放行」「无预发且不在 main 拒绝」「有预发无记录拒绝（原用例）」三项通过。
- [x] 1.3 `scripts/production/check-wrangler-envs.mjs`：没有 `env.staging` 时不报缺失，改为比对 `env.production` 与顶层绑定名集合（队列、KV、限流等），其余规则照常；有 staging 时行为不变。验证：新增「仅 production 一致通过」「production 漏声明顶层绑定失败并列出名称」用例通过，模板 `pnpm check` 通过。
- [x] 1.4 `scripts/ci/workflows.test.mjs`：现有针对 `deploy-staging.yml` 的断言在文件不存在时跳过；新增守卫——仓库含 `scripts/template-release.mjs`（即模板本身）时 `deploy-staging.yml` 必须存在，报错写明「模板必须保留预发，衍生项目才可以没有」。验证：在临时副本删掉该工作流时守卫失败，模板本身通过。
- [x] 1.5 `scripts/check-plugins.mjs`：插件绑定只检查顶层、`env.production`（必需）与实际存在的其他环境，不再把缺失的 `env.staging` 补成空对象。验证：`scripts/check-plugins.test.mjs` 新增「无 staging 段通过」「production 缺插件绑定仍失败」用例通过。
- [x] 1.6 `pnpm growth:provision`：`loadTargets` 只为配置中存在的环境（或 `--app-url` 指定的环境）构造目标；`--env all` 只展开存在的环境；显式 `--env staging` 而配置没有该段时以参数错误（退出码 2）退出并提示「本项目没有预发环境」。验证：`scripts/growth/provision.test.mjs` 新增「无 staging 时 all 只跑 production」「显式 staging 报清楚错误」，原有带 staging 的用例不变，`node --test 'scripts/growth/**/*.test.mjs'` 通过。
- [x] 1.7 （#776 合并后）在 1.3 的比对用例中加入 `CF_VERSION_METADATA`：production 漏声明该绑定时失败。验证：对应用例通过。
- [x] 1.8 合并请求一合并后核对 main 的 CI、Deploy staging 成功（模板预发照常发布）。验证：Actions 中该 SHA 的两条运行结论为 success，链接写入合并请求说明。 （#780、#781 合并后 main CI 与 Deploy staging 成功；Deploy staging https://github.com/ustclhx/saas-template/actions/runs/50451418021；模板 MINOR template-v0.25.0 已发，tag 5ca2e56c）

## 2. 生成器：新项目不带预发

- [x] 2.1 `scripts/template-base.mjs`：新增可选参数 `staging`，缺省为 `on`，只在为 `off` 时写入记录并传给生成器；记录里只接受 `off`；`paramsToArgs`/`validateParams` 支持该键。验证：`template-base.test.mjs` 新增「缺省不写入」「off 写入并能往返」用例通过。
- [x] 2.2 `scripts/create-project.mjs`：新建项目固定写 `staging=off`；接受 `--staging on|off`（帮助文字注明仅供同步已有带预发项目），交互问答不新增问题。`staging=off` 时：删除两份 wrangler 的 `env.staging` 段（含其中注释）、不复制 `deploy-staging.yml`、`scripts/staging/`、`apps/web/e2e/staging/`、`docs/runbooks/staging-neon.md`、`docs/runbooks/p2-staging-preparation.md`；删除 `apps/*/package.json` 的 `deploy:staging` 与根 `staging:check-secrets`，并把 `staging.test.mjs` 从根 `check` 脚本中去掉；`apps/web/playwright.config.ts` 去掉 `STAGING_URL` 与 `staging` 项目；不再执行 staging APP_URL、Plausible `-staging`、`STAGING_URL` 占位替换。验证：`create-project.test.mjs` 新增「默认副本无任何预发文件与配置」断言（列出上述每一项）以及「`--staging on` 副本与改动前一致」断言，均通过。
- [x] 2.3 生成器写出的 `PROJECT_SETUP.md` 与 `.dev.vars.example` 注释：`staging=off` 时资源计划改为 `pnpm deploy:resources --env production`，写明首次发布前本机运行 `--apply --allow-production`；GitHub secrets 段改为 `production` environment；去掉 `STAGING_URL`、`STAGING_MIGRATION_DATABASE_URL`、`BOOTSTRAP_ADMIN_EMAILS --env staging`、growth `--env staging`、`growth-*-staging`、Plausible staging site、「上线前另做 staging 验收」，改为指向本地演示与「正式环境首次上线核对」。验证：测试断言默认副本的 `PROJECT_SETUP.md` 不含 `staging`（忽略大小写），且含 `--env production` 与核对清单链接。
- [x] 2.4 `scripts/deploy/resources.mjs` 的 Hyperdrive 提示按环境指向 runbook（staging → `staging-neon.md`，production → `production-neon.md`），用法说明保持两种环境。验证：`scripts/deploy/resources.test.mjs` 断言 production 缺 Hyperdrive 时提示指向 `production-neon.md`。
- [x] 2.5 `create-project.verify.test.mjs`：默认组合（`staging=off`）真实副本通过安装、`pnpm check`、`pnpm typecheck`、单元测试与构建；保留一个 `staging=on` 组合。验证：`pnpm test:create-project:verify` 全部通过（不放宽现有超时）。 （完整 Nightly https://github.com/ustclhx/saas-template/actions/runs/50451000302 的 create-project-verify 全部组合通过，含默认无预发组合，未放宽超时）

## 3. template-sync 与基准推断保留老项目预发

- [x] 3.1 `scripts/template-sync.mjs`：基准与目标都按记录的 `staging`（缺省 `on`）生成；目标提交的生成器认识该参数、基准提交不认识时，`--staging on` 不传给基准生成器（遇到「Unknown option '--staging'」去掉该参数重试）（旧生成器本来就带预发）。验证：`template-sync.test.mjs` 新增「无 staging 键的老记录同步到新版本后 `env.staging`、`deploy-staging.yml`、`scripts/staging/check-secrets.mjs` 仍在且无冲突」「`staging=off` 记录同步不引入预发」两项通过。
- [x] 3.2 `scripts/template-sync/infer.mjs`：副本 `apps/web/wrangler.jsonc` 有 `env.staging` 时不写该键（即带预发），没有时推断 `staging=off`。验证：`infer.test.mjs` 新增两项用例通过。
- [x] 3.3 `.agents/skills/template-sync/SKILL.md` 与 `.claude/skills/template-sync/SKILL.md`：界面基线截图改为取正式环境当前版本或本地 main；对比截图「部署到 staging 预览」改为本地启动；写明老项目的预发不会被同步删除、拆除需另行决定。验证：两份内容一致（`scripts/agent-skills.test.mjs` 通过）。

## 4. 文档、技能与上线核对清单

- [x] 4.1 `docs/runbooks/launch-gate.md` 新增「正式环境首次上线核对」一节（design D5 的 11 条：资源、secrets、迁移与健康、版本核对、域名与站点归属、Hyperdrive 链路、登录与发信、R2、队列/Workflows/Cron、支付真实小额收款与退款、Sentry），写明首次正式发布在 `RELEASE_PHASE` 测试阶段进行、全部核对完再切上线；§0 补本地正式构建预览（`pnpm build` 后 `vite preview`）、本地队列与定时任务（`/__scheduled` 触发）、本地测试模式支付回调三项核对。
- [x] 4.2 `docs/runbooks/production-neon.md`：建库、受限角色、Hyperdrive 步骤并入本手册，不再引用 `staging-neon.md`；§7 发布与回滚改为「带预发的仓库还需 staging」。验证：默认副本中 `production-neon.md` 不含指向 `staging-neon.md` 的链接，步骤完整。验证：生成副本中该节完整保留，`check-legal-placeholders` 等 `pnpm check` 通过。
- [x] 4.3 `docs/create-project.md`：Cloudflare 部署章节改为「本地演示 → 首次创建正式资源 → 正式发布 → 首次上线核对」；模板预发相关段落（staging 资源命名示例、`STAGING_URL`、`--env staging` 命令、Plausible `-staging`）放进 `template-only` 标记或改写为正式环境。验证：默认副本的 `docs/create-project.md` 不含 `staging`（模板维护说明除外），`git grep` 对照无遗漏。
- [x] 4.4 `docs/07-infrastructure.md`（环境表、`deploy:resources` 示例、本地双进程与 Cron 触发说明）、`docs/ci.md`（deploy-staging 只属模板、衍生项目合并后只核对 CI）、`docs/analytics.md`（Plausible staging site、`--env staging` 只属带预发项目）、`docs/runbooks/sentry.md`（secrets 位置改为正式环境，模板验收段落加 `template-only`）、`docs/runbooks/growth-provision.md`、`docs/third-party.md`（staging 行标明模板专用）、`docs/README.md`、`README.md`：按同一口径改写，模板专属段落加 `template-only`。验证：生成默认副本后 `grep -ril staging docs README.md` 只剩明确标注「模板」或「带预发项目」的句子，逐条列在合并请求说明里。
- [x] 4.5 `deploy-cloudflare` 技能两份：模板默认 `--env staging` 保持；衍生项目默认 `--env production`，首次上线步骤引用 launch-gate 新节；`quick-start` 技能两份去掉生成后「上线前做 staging 验收」的说法。验证：`scripts/agent-skills.test.mjs` 通过，默认副本中技能不再引导到 `--env staging`。
- [x] 4.6 `docs/upgrades/<版本>.md`：写明已有项目同步这一版不变（预发保留并照常更新）；新项目不带预发；以后拆老站预发需主人另行决定；正式发布门禁的新判定方式。验证：`template-release` 草稿校验通过。
- [x] 4.7 改动前说法复查：`git grep -n -i -e 'staging 验收' -e '先部署.*staging' -e '已成功发布到 staging' -e 'STAGING_URL'` 在会进入衍生副本的文件中逐条核对，已改或已标 `template-only`；结果列在合并请求说明。

## 5. 发版与通知

- [x] 5.1 合并请求二合并后核对 main CI 与 Deploy staging 成功；按现有门槛发模板 MINOR（完整 nightly、`test:create-project:verify` 7/7），Release 说明附验证链接。验证：tag 发布流水线成功。 （template-v0.25.0：完整 Nightly https://github.com/ustclhx/saas-template/actions/runs/50451000302，Deploy staging https://github.com/ustclhx/saas-template/actions/runs/50451418021，Template release https://github.com/ustclhx/saas-template/actions/runs/50453584927，Release https://github.com/ustclhx/saas-template/releases/tag/template-v0.25.0）
- [x] 5.2 通知 xuanxue、headbop、memewhirl 维护方：同步这一版预发保持不变；拆除预发另行请主人决定。验证：通知记录在协调者交接中（不删除任何线上资源）。 （2026-12-19 已通知 xuanxue、headbop、memewhirl 维护方同步，预发保持不变；拆除另行请主人决定）
