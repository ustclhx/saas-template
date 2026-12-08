# CI 规范

目标：PR 检查约 5 分钟内出结果，合并到 staging 约 3 分钟；整套检查每个 PR 只在合并前跑，控制 Actions 用量。改 workflow 前先读本文。
衍生项目同步模板时沿用同一套规则；项目自己新增的 workflow 也按本文写。

## 1. 合并前必须通过的检查

- **必须通过**：`CI` workflow 的总检查 `CI result`（汇总全部 job，含 `tested-tree <tree>`）、`Template release checks`，以及 `PR description` workflow 的 `UI copy review recorded`：改了界面文字的 PR，说明里必须有填好的「界面文字 Neon 复审」一栏（模板见 `.github/pull_request_template.md`，判断规则见 `scripts/ci/check-ui-copy-review.mjs`），编辑说明会自动重跑。
- `CI result` 只在整套检查（`full`）、只改文档（`docs`）与 main 复用（`reuse`）时出现；未打「可以合并」标签的 PR 只有同一 job 改名的 `CI quick checks`，分支保护会一直等待 `CI result`（见 §2）。
- **触发时必须通过**：`Selfhost images`、`Selfhost disabled features`、`Selfhost deployment gates`。
  它们只在改到自建部署相关路径（见 §5）或打 `template-v*` 标签时运行，没有触发不阻塞合并，不设为分支保护的必需检查。
- `PR description` 要在编辑说明时重跑，`Template release checks` 是生成器会删掉的模板专用文件，所以两者不并进 `ci.yml`；它们各约 1 分钟。
- 分支保护（或规则集）只需把 `CI result`、`Template release checks`、`UI copy review recorded` 设为必需检查；仓库目前不设分支保护，协调者按上述规则判断「全绿」后合并，不等未触发或与本 PR 无关的检查。

## 2. CI 模式与合并前整套检查

`ci.yml` 的第一个 job `changes`（`scripts/ci/plan.mjs`）决定本次模式，判断不了一律回退 `full`：

| 模式 | 条件 | 运行内容 |
| --- | --- | --- |
| `docs` | 变更全部是 `docs/**`、`openspec/**`、根目录 `*.md`、`.agents/.claude/.omp` 下的 `.md` | 只跑 `lint`（`pnpm check` 会读取文档与技能文件） |
| `fast` | PR 含代码或配置，且没有「可以合并」标签 | 快检查：`lint`、`build` 只做类型检查、`test-packages` 与 `test-web` 只跑单元测试（连接串留空，集成测试自动跳过） |
| `full` | PR 有「可以合并」标签；main 上不能复用的 push；手动运行 | 全部任务（整套检查） |
| `reuse` | main 上的 push，提交树与其 PR 最近一次成功 CI 测过的合并树完全相同 | 跳过全部重任务，直接成功并触发 staging |

- **合并前整套检查**用标签触发：协调者审阅后给 PR 打「可以合并」标签（`labeled` 事件），本次运行走 `full`；之后同一 PR 的每次推送都带着标签，继续走 `full`。
  选标签而不是合并队列：合并由协调者手工逐个进行，标签不需要分支保护也能用，合并队列还要求 workflow 改听 `merge_group` 事件。标签名由 `plan.mjs` 的 `READY_LABEL` 决定，改名时同步本文与仓库标签。
- 打标签的整套运行在同一棵合并树上产生 `tested-tree <T>`，合并后 main 的 push 据此 `reuse`，不再重跑；没打标签直接合并时 main 回退 `full`，仍在部署前跑全套。
- PR 上加其他标签也会触发一次运行，模式照常按是否有「可以合并」决定，结果相同，只是多跑一次。
- `apps/`、`packages/`、`scripts/`、`deploy/` 下的 `.md/.mdx` 不算文档（内容集合与测试夹具会读取）。
- 衍生项目可在 `.github/ci-docs-paths.json` 中配置由以 `/` 结尾的仓库相对目录前缀组成的数组（例如 `["doc/"]`），将这些目录加入文档路径。
- `reuse` 的条件全部满足才成立：提交恰好是一个本仓库 PR 的合并提交；该 PR head 最近一次 CI 已完成且成功；
  该次运行恰好有一个成功的 `tested-tree <T>` job；`T` 等于本次提交树。PR 合并后 main 有其他提交时自然回退 `full`。
- 手动运行 `ci.yml` 并填 `probe_sha` 可只打印某个提交的复用判断（本次运行仍为 `full`，不部署）。
- 被跳过的 job 不影响 workflow 结论；`deploy-staging` 只看 CI 是否成功。

## 3. 任务拆分与缓存

- `ci.yml` 拆为 `lint`、`build`、`test-packages`、`test-web`、`node-web`、`node-jobs`、`node-build`、`e2e-smoke` 并行，
  共用 `.github/actions/setup-workspace`（安装约 20–30 秒），最后由 `result` 汇总成 `CI result`。新增检查放进已有 job，确有并行收益再拆新 job；
  增删 job 时同步 `tested` 与 `result` 的 `needs`，并决定它属于快检查还是只在 `full` 跑。
- 依赖缓存：`setup-workspace` 与 `prepare-local-tests` 经 `actions/setup-node` 的 `cache: pnpm` 缓存 pnpm store，键含 `pnpm-lock.yaml` 的哈希；
  需要安装依赖的 workflow 都用这两个 action，不直接 `pnpm install`。自建执行机的 store 留在本机，不下载缓存。
- `build` 在 `pnpm build` 之后运行构建后链接图检查 `pnpm --filter @saas/web check:links`
  （[站内链接规范](seo-internal-linking.md)）：复用同一 job 的 web 生产构建产物启动 `vite preview` 抓取，
  不重复构建、不需要数据库，模板约 30 个地址实测约 5 秒。`e2e-smoke` 跑的是 `vite dev`，没有生产产物，不放在那里。
  Turbo 缓存命中时恢复的 `dist` 不含 `.dev.vars`（刻意不缓存），检查脚本会按 `.dev.vars.example` 临时补一份。
  `vite preview` 还读取 Cloudflare 插件写出的 `.wrangler/deploy/config.json`，因此它在 web 的 build `outputs` 中，缓存命中时一并恢复。
- `build` 与 `test-packages` 用 Turbo 本地缓存（actions/cache，键含 OS、job、lockfile 与 sha）。
  缓存只在任务输入声明完整时安全：
  - 包内源码按字面相对路径引用包外文件时，必须进入该任务的 `inputs` 或根 `globalDependencies`；
    `scripts/check-turbo-inputs.mjs`（`pnpm check` 内，经其测试运行）会检查，动态拼出的路径仍需评审留意；
  - 影响行为的环境变量写进任务级 `env`/`passThroughEnv`（优先于全局）。Turbo 默认 strict env 模式，
    未声明的变量在任务进程里不存在。缺少连接串时，允许离线执行的 `vitest.config` 在 CI 会跳过集成测试。
    本地可能从 `.env.worktree` 或启用了 `devFallback` 的测试配置取得隔离库连接串，掩盖 CI 的透传遗漏。
    连接串统一经 `@saas/db/test-database` 的 `resolveTestDatabase()` 解析并做隔离检查（检查脚本把该调用计为读取
    连接串、`CI` 与 `ALLOW_TEST_ON_DEV_DATABASE`）；CI 库名须匹配 `*_ci` / `*_ci_*`，且 `CI` 为真；
    同一检查脚本会核对默认 `vitest.config` 字面读取的 `process.env.X` / `readLocalEnv('X')` 已在 test 任务中声明；
    不经 turbo 传入的变量（如手动探针开关）在该行或上一行注明 `turbo-env-ignore`；
  - 依赖数据库的测试（db、auth、billing、credits、entitlements、storage、jobs、web）设 `cache: false`，
    并透传 `CI`、`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`、`MIGRATION_DATABASE_URL`；
    迁移由各包 globalSetup（`@saas/db/test/global-setup`，带 advisory lock）完成，不需要额外排序；
  - 任务生成、且后续步骤会读取的文件必须写进该任务的 `outputs`，否则缓存命中时只回放日志、文件缺失。
    例：web `typecheck` 生成 `.content-collections/generated`、`src/routeTree.gen.ts`、`src/paraglide`，
    `build` 也生成内容集合，二者都已声明。
- Playwright 浏览器统一用 `.github/actions/install-chromium`（只装 shell，缓存键含 Playwright 版本，apt 带超时），不直接 `playwright install --with-deps`。
  macOS 自建执行机上只安装浏览器到本机目录，跳过 GitHub 缓存与 apt 步骤。
  安装前它会停止并屏蔽 apt-daily / unattended-upgrades，最多等待 5 分钟让 dpkg/apt 锁释放。

## 4. 并发

- 每个 PR 触发的 workflow 都设 `concurrency`，PR 上 `cancel-in-progress: true`：同分支新推送（或打标签）自动取消旧运行。
- main push 与发布调用不得被取消：按 SHA 或 `run_id` 分组，`cancel-in-progress` 只在 `pull_request` 时为真。
  被取消的 main CI 会让该 SHA 永远不部署、不能发布。
- 部署流水线（`deploy-staging`、`deploy-production`）用固定 `concurrency` 分组且不取消时，GitHub 每组只保留**一个**排队中的 run：
  正在运行时又来两个 run，较早排队的那个会被较新的替换（状态为 cancelled）。例如连推两个 `v*` tag，中间那个版本不会部署。
  需要逐个部署时，等上一个完成再推下一个；被替换的版本可用 `workflow_dispatch` 指定 tag 补发。

## 5. 自托管镜像

- 只构建与发布 **linux/amd64**（2026-11 起；无异构部署需求）。`init-server.py` 拒绝 arm64 主机；
  本机 Apple Silicon 仍可构建 arm64 镜像做开发测试，但发布只读取 `policy.architectures`。
- 三个 Selfhost workflow 的 PR 与 main push 用同一份路径表（YAML 锚点），只在改到自建部署相关文件时运行；
  打 `template-v*` 标签（标签推送不看路径）与手动触发总是运行，所以每个模板版本都在发版提交上跑过一遍：
  - `Selfhost images`：selfhost 材料、本 workflow、依赖清单（决定 `pnpm deploy --prod` 闭包与原生 sharp）、initdb、镜像内的 Node 构建入口与插件生成；
    应用源码本身由 CI 的 `node-build` 覆盖。发布调用（`selfhost-publish.yml` 经 `workflow_call`）总是构建。
  - `Selfhost disabled features`：模板配置、`packages/config`、生成器、该测试自身与浏览器夹具、selfhost 材料。
  - `Selfhost deployment gates`：`deploy/selfhost/**` 与本 workflow（测试只读这个目录）。
- 发版后标签运行失败时，按发版闸门处理：修复并发补丁版本，衍生项目先不要同步该版本。
- 用 runner 自带 dockerd 的默认 driver；实测 `type=gha` 层缓存反而更慢，不要加回。
- PR 与 main 只上传证据 JSON；镜像 tar 只在发布调用时上传。

## 6. e2e 配置一览

配置文件都在 `apps/web/`。默认配置 `playwright.config.ts` 的 `testIgnore` 排除下表其他配置负责的用例；
新增独立配置时同步本表，并写明它在 PR CI、nightly 还是按需运行。

| 配置 | PR CI | nightly | 其他 |
| --- | --- | --- | --- |
| `playwright.config.ts`（默认，离线） | 否 | `e2e-full` 全量；`e2e-multi-tenant` 开启多空间后跑 workspace、app-shell | `staging` project 在 `deploy-staging`，`production` project 在 `deploy-production`（`v*` tag） |
| `playwright.smoke.config.ts` | `e2e-smoke`（只在合并前整套检查与 main 全量） | 否 | — |
| `playwright.subject-chat.config.ts` | 否 | `e2e-full` 的一步 | — |
| `playwright.disconnect.config.ts` | 否 | `e2e-full` 的一步 | 改对话流式输出、断连或 hold 回收时本地先跑 |
| `playwright.agents.config.ts` | 否 | `e2e-full` 的一步；插件解析结果中没有 agents 时跳过 | 改 agents 插件或升级其 SDK 时本地先跑 |
| `playwright.selfhost.config.ts` | `Selfhost disabled features`（按路径触发） | 否 | main push 按路径、`template-v*` 标签必跑 |
| `playwright.pvuv.config.ts` | 否 | 否（nightly 只跑 `pvuv-fjs-check` 哈希巡检） | 按需，时机见下 |
| `playwright.touch-targets.config.ts` | 否 | 否 | 按需截图，时机见下 |
| `playwright.stripe.config.ts`（`e2e-live/`） | 否 | 否 | 需要真实 Stripe 测试凭据与 `stripe listen`，时机见下 |

- `e2e-full` 的各步骤互不影响：前一步失败时后续照常运行，每步有自己的 `--output` 与 HTML 报告子目录
  （全量在 `test-results/`、`playwright-report/` 根，其余在同名子目录，失败时一并上传）。只能在全量步骤之后追加新步骤，
  Playwright 运行前会清空自己的输出目录。`notify-failure` 的 issue 标题列出失败步骤，如 `e2e-full（chat-disconnect） 失败`，
  正文写出每步结果；括号为空说明失败在安装、构建等 e2e 之外的步骤。job 超时或被取消（结果为 `cancelled`）同样开 issue，
  标为「超时或被取消」，正文提示看最后在跑的步骤与耗时。取消时 job 可能来不及写出步骤结果（正文记为「无结果」，标题也可能没有括号里的步骤名），
  Playwright 报告也只在失败时上传，以该 job 的日志为准。
- 在 `e2e-full` 中，disconnect 与 agents 本地实测各约 2 分钟（agents 含首次编译，webServer 超时 240 秒），
  不另起 runner，省去重复的安装与迁移。

按需配置不进 CI，下列改动在本地运行并在 PR 描述写明结果：

- **pvuv**：改 pvuv 接入、CSP 或统计脚本时（命令与完整时机见 [pvuv f.js 巡检](runbooks/pvuv-fjs.md)）。
- **touch-targets**：改触控尺寸、共享 UI 组件布局或触控规则时（[设计规范](design-system.md)「触控目标」）。
- **stripe**：改支付 Provider、结账、Webhook 或订阅变更逻辑时；发版前必须跑（[支付联通](runbooks/p2-payment-integration.md)「Stripe 首付自动化用例」）。

<!-- template-only:start -->
- **staging-acceptance**：`e2e/staging-acceptance/` 的 14 份配置（7 份 `.local` 在本地隔离库运行），
  必须运行的时机见 [Staging 验收脚本](runbooks/staging-acceptance.md)「什么时候必须跑」。
- **模板发版闸门**：打版本号之前，完整生成矩阵 `pnpm test:create-project:verify` 必须**按原时限全部通过**
  （nightly 的 `create-project-verify`，或一次完整运行，经 heavy.sh 跑），发版说明附那次运行的链接或日志路径，
  并写明每种配置通过与否、耗时。合并单个 PR 时因本机负载放行的超时不算数，发版前要补齐这次全过的运行。
  打版本号前，发版提交之前最近一次 Nightly 必须全绿；有失败 job 时只重跑失败项（§7）直到全绿，再打标签。
<!-- template-only:end -->

## 7. Nightly

- 模板每天一次（UTC 19:00，北京时间 03:00），只跑 main。仓库变量 `NIGHTLY_FREQUENCY=weekly` 时改为每周一次（北京时间周一 03:00）：
  workflow 里两条 cron 都在，各 job 的 `if` 按 `github.event.schedule` 选用一条，另一条触发的运行里全部 job 跳过，不计分钟。
- 衍生项目合并模板同步（main 上 `.template-base.json` 变化）后自动跑一次；模板仓库没有该文件，不触发。衍生项目要每周一次加同步后一次时，只设上面的变量。
- **失败后只重跑失败项，不整套重跑**：在原运行上点「Re-run failed jobs」，或 `gh run rerun <run-id> --failed`。
  修复已合并、需要在新提交上验证时，手动触发并在 `jobs` 填逗号分隔的 job 名（不留空格），例如
  `gh workflow run nightly.yml -f jobs=e2e-full,create-project-verify`；默认 `all` 跑全部。
- `e2e-full` 与 `e2e-multi-tenant` 跟随 `SAAS_E2E_RUNNER` 选执行机（§8）；`create-project-verify` 是发版闸门，要按原时限在固定环境里跑，留在 GitHub 机器上。

## 8. 自建执行机（端到端）

主人这台 Mac 上的自建执行机跑最重的端到端：CI 的 `e2e-smoke`（合并前整套检查与 main 全量）、Nightly 的 `e2e-full` 与 `e2e-multi-tenant`。
仓库变量 `SAAS_E2E_RUNNER=self-hosted` 时启用；不设或设成其他值时这些 job 在 GitHub 机器上跑（衍生项目默认就是这样）。安装与卸载见
[自建执行机安装](runbooks/self-hosted-runner.md)。

安全要求（仓库公开，必须同时满足）：

- **不跑外部代码**：只跑本仓库分支的 PR、main push、定时与手动触发。`runs-on` 条件要求 `github.event.pull_request.head.repo.full_name == github.repository`
  且作者不是 `dependabot[bot]`，否则回到 GitHub 机器；每个这类 job 第一步（检出之前、写在 workflow 里而不是本地 action，因为本地 action 来自被测代码）再核对一次事件来源，不符就失败。
  不使用 `pull_request_target`，也不在这些 job 里读取 secrets。
- **专用标签**：`runs-on: [self-hosted, macOS, saas-e2e]`，执行机只注册在本仓库，不加入其他仓库或组织的 runner 组；其他 job 不得使用 `self-hosted` 标签。
- **低权限隔离**：执行机以专用的非管理员 macOS 账号运行，工作目录在该账号主目录下，不登录主人的钥匙串、浏览器或 Apple ID；
  数据库是每个 job 在 `RUNNER_TEMP` 里建的一次性集群（`.github/actions/start-postgres`，只监听 127.0.0.1:29432），
  dev 服务器用 29400–29403 端口（`prepare-local-tests` 写入 `.env.worktree`），不碰主人的本地 Postgres 与开发端口。
- **关机或休眠**：任务在 GitHub 排队，开机后自动接着跑。GitHub 对排队的 job 最多等 24 小时，`timeout-minutes` 只从开始运行算起。

执行机长时间不在线时：

- **合并前整套检查**：`e2e-smoke` 排队超过约 30 分钟还没开始，就退回 GitHub 机器——把仓库变量 `SAAS_E2E_RUNNER` 改成 `github`，
  然后去掉再重新打上「可以合并」标签（新运行读取新变量，并取消排队中的旧运行）。执行机恢复后改回 `self-hosted`。
- **Nightly**：排队等执行机即可；赶发版时同样改变量后用 `jobs` 手动触发需要的 job。
- 改变量、注册或删除执行机都在仓库 Settings 里由协调者操作。

## 9. 新增或修改 workflow 的检查清单

- 有 `pull_request` 触发时：需要路径过滤吗？过滤后 main 是否仍有覆盖（路径过滤的 workflow 在发版标签上必跑）？
- 新 job 属于快检查还是只在 `full` 跑；`tested` 与 `result` 的 `needs` 已同步。
- 设置了正确的 `concurrency`（PR 取消、main 不取消）。
- 是否引入新的串行长步骤？超过 2 分钟的步骤先考虑并行或缓存。
- 用到 `self-hosted` 的 job 满足 §8 的全部安全要求。
- 合并后核对 main 的 CI、staging 部署与发布流水线结论。
