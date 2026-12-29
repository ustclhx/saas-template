# CI 规范

目标：PR 检查约 5 分钟内出结果，合并到 staging（模板与带预发的项目）约 3 分钟；整套检查每个 PR 只在合并前跑，控制 Actions 用量。改 workflow 前先读本文。
衍生项目同步模板时沿用同一套规则；项目自己新增的 workflow 也按本文写。

## 1. 合并前必须通过的检查

- **必须通过**：`CI` workflow 的总检查 `CI result`（汇总全部 job，含 `tested-tree <tree>`）、`Template release checks` workflow 的同名检查（模板专用，衍生项目没有这个 workflow），以及 `PR description` workflow 的 `UI copy review recorded`：改了界面文字的 PR，说明里必须有填好的「界面文字 Neon 复审」一栏（模板见 `.github/pull_request_template.md`，判断规则见 `scripts/ci/check-ui-copy-review.mjs`），编辑说明会自动重跑。
- 分支保护按**检查名**匹配，检查名就是 job 的 `name`（没有 `name` 时是 job id），不是 workflow 名；三项的 job 名都写死在 workflow 里，改名时同步分支保护。
- `CI result` 只在整套检查（`full`）、只改文档（`docs`）与 main 复用（`reuse`）时出现；未打「可以合并」标签的 PR 只有同一 job 改名的 `CI quick checks`，
  加了其他标签时是 `CI ignored label`，分支保护会一直等待 `CI result`（见 §2）。这两个名字都不设为必需检查。
- **触发时必须通过**：`Selfhost images`、`Selfhost disabled features`、`Selfhost deployment gates`。
  它们只在改到自建部署相关路径（见 §5）或打 `template-v*` 标签时运行，前两项在 PR 上还要带「可以合并」标签；没有触发或按规则跳过不阻塞合并，
  不设为分支保护的必需检查，模板发版闸门也不读取它们。
- `PR description` 要在编辑说明时重跑，`Template release checks` 是生成器会删掉的模板专用文件，所以两者不并进 `ci.yml`；它们各约 1 分钟。
  `Template release checks` 按与 CI `docs` 模式相同的规则判断，只改文档时跳过发版脚本测试、只做迁移、项目自有文件（与最近发布版本比，改了就失败）与升级说明的校验，检查照常给出结果。
- 分支保护（或规则集）只把 `CI result`、`Template release checks`（衍生项目没有，不设）、`UI copy review recorded` 设为必需检查。模板仓库 main 的分支保护已按这三项启用；
  协调者按上述规则判断「全绿」后合并，不等未触发或与本 PR 无关的检查。

## 2. CI 模式与合并前整套检查

`ci.yml` 的第一个 job `changes`（`scripts/ci/plan.mjs`）决定本次模式，判断不了一律回退 `full`：

| 模式 | 条件 | 运行内容 |
| --- | --- | --- |
| `docs` | 变更全部是 `docs/**`、`openspec/**`、根目录 `*.md`、`.agents/.claude/.omp` 下的 `.md` | `lint` 只跑 `pnpm check:docs`（biome、第三方登记表、升级说明里的核验 SQL、技能一致性这些读取文档与技能的校验），不跑测试；main 上的 push 另跑 Node 目标三项 |
| `fast` | PR 含代码或配置，且没有「可以合并」标签 | 快检查：`lint`、`build` 只做类型检查、`test-packages` 与 `test-web` 只跑单元测试（连接串留空，集成测试自动跳过） |
| `full` | PR 有「可以合并」标签；main 上不能复用的 push；手动运行 | 全部任务（整套检查）；Node 目标三项见下 |
| `reuse` | main 上的 push，提交树与其 PR 最近一次成功 CI 测过的合并树完全相同 | 跳过 Node 目标以外的重任务，Node 目标三项照跑，成功后触发 staging（带预发的仓库） |

- **Node 目标**（`node-web`、`node-jobs`、`node-build`）由 `plan.mjs` 另输出的 `node` 决定，不随每次整套检查都跑：
  PR 的整套检查只在改动命中 `Selfhost images` 的路径表时跑：`plan.mjs` 用根依赖 `yaml` 解析 `selfhost-images.yml` 的 `on.pull_request.paths`（main push 以锚点引用同一份，不另抄），
  `changes` 只在带「可以合并」的 PR 上为此安装依赖；解析不出非空的纯字符串列表时照跑三项。
  main 上的每次 push 都跑这三项，`full`、只改文档的 `docs` 和复用的 `reuse` 推送都跑，所以每个 main 提交（也就是每个可发版提交）都有 Node 结果；手动运行跑全部 job，判断不了时也跑。
  CI 不由 `template-v*` 标签触发：标签打在已通过 main CI 的提交上，发版闸门看的就是那次 main CI。
  按规则跳过的三项显示为 skipped，`tested-tree` 与 `CI result` 都把它当作通过。PR 上改了应用源码而没命中路径表时，Node 目标要到合并后的 main push 才验，
  出问题在 main 上修。
  仓库有没有这三项看 `ci.yml` 的 `changes` 作业 `plan` 步骤里显式声明的 `CI_NODE_JOBS`（空格分隔的 job id），`plan.mjs` 只读这个声明、不在运行时解析 YAML，所以不装依赖的运行也判得准；声明与实际 job 一致由 `scripts/ci/workflows.test.mjs`（`pnpm check`）核对。
  删掉了这三项的项目（衍生项目删掉自托管交付层）把声明写成 `''`：PR、main push、手动运行和计划失败回退时 `node` 都为 false，带标签的 PR 不读路径表，计划说明不提 Node 目标；没有这条声明时按有处理。

- **合并前整套检查**用标签触发：协调者审阅后给 PR 打「可以合并」标签（`labeled` 事件），本次运行走 `full`；之后同一 PR 的每次推送都带着标签，继续走 `full`。
  选标签而不是合并队列：合并由协调者手工逐个进行，标签不需要分支保护也能用，合并队列还要求 workflow 改听 `merge_group` 事件。标签名由 `plan.mjs` 的 `READY_LABEL` 决定，改名时同步本文与仓库标签。
- 打标签的整套运行在同一棵合并树上产生 `tested-tree <T>`，合并后 main 的 push 据此 `reuse`，不再重跑；没打标签直接合并时 main 回退 `full`，仍在部署前跑全套。
- PR 上加其他标签也会触发一次运行，但只跑几秒钟的 `result`（显示为 `CI ignored label`），不跑任何检查；它按 `run_id` 单独分组，
  不会取消正在跑的整套检查，`plan.mjs` 的复用判断也跳过这类运行。标签字面量在 `ci.yml` 与两个 Selfhost workflow（§5）里写了几处，由 `scripts/ci/workflows.test.mjs` 核对与 `READY_LABEL` 一致。
- 只改文档时生成器对文档的处理（如 `template-only` 标记）不在 PR 上测；Nightly 的 `create-project-verify` 与下一次整套检查会覆盖。
- `apps/`、`packages/`、`scripts/`、`deploy/` 下的 `.md/.mdx` 不算文档（内容集合与测试夹具会读取）。
- 衍生项目可在 `.github/ci-docs-paths.json` 中配置由以 `/` 结尾的仓库相对目录前缀组成的数组（例如 `["doc/"]`），将这些目录加入文档路径。
- `reuse` 的条件全部满足才成立：提交恰好是一个本仓库 PR 的合并提交；该 PR head 最近一次 CI 已完成且成功；
  该次运行恰好有一个成功的 `tested-tree <T>` job；`T` 等于本次提交树。PR 合并后 main 有其他提交时自然回退 `full`。
- 手动运行 `ci.yml` 并填 `probe_sha` 可只打印某个提交的复用判断（本次运行仍为 `full`，不部署）。
- 被跳过的 job 不影响 workflow 结论；带预发的仓库，预发部署只看 CI 是否成功。

## 3. 任务拆分与缓存

- `ci.yml` 拆为 `lint`、`build`、`test-packages`、`test-web`、`node-web`、`node-jobs`、`node-build`、`e2e-smoke` 并行，
  共用 `.github/actions/setup-workspace`（安装约 20–30 秒），最后由 `result` 汇总成 `CI result`。新增检查放进已有 job，确有并行收益再拆新 job；
  增删 job 时同步 `tested` 与 `result` 的 `needs`，并决定它属于快检查还是只在 `full` 跑。
- 依赖缓存：`setup-workspace` 与 `prepare-local-tests` 经 `actions/setup-node` 的 `cache: pnpm` 缓存 pnpm store，键含 `pnpm-lock.yaml` 的哈希；
  需要安装依赖的 workflow 都用这两个 action，不直接 `pnpm install`。自建执行机的 store 留在本机，不下载缓存。
<!-- cloudflare-only:start -->
- `build` 在 `pnpm build` 之后运行构建后链接图检查 `pnpm --filter @saas/web check:links`
  （[站内链接规范](seo-internal-linking.md)）：复用同一 job 的 web 生产构建产物，在本机启动计数、主与前置三个 Worker（`apps/web/scripts/local-site.ts`），从前置抓取，
  不重复构建、不需要数据库，模板约 30 个地址实测约 5 秒。`e2e-smoke` 跑的是 `vite dev`，没有生产产物，不放在那里。
  Turbo 缓存命中时恢复的 `dist` 不含 `.dev.vars`（刻意不缓存），启动脚本会按 `.dev.vars.example` 在临时目录里补一份。
  `vite preview` 读取 Cloudflare 插件写出的 `.wrangler/deploy/config.json`，因此它在 web 的 build `outputs` 中，缓存命中时一并恢复。
- `build` 再跑 `pnpm --filter @saas/web test:front`（只在 `full` 跑）：在同一份构建产物上启动计数、主与前置三个 Worker，
  测静态页、跳转、安全头、登录与接口经前置的行为，以及限流逐个、并发都只放行到限额；再测依赖不可用时函数、页面与接口只返回固定错误和通用提示，并按请求编号核对服务端留下了对应的诊断记录（`apps/web/test/front/error-exit.mjs`）。它用 Docker 起一个临时 `postgres:17` 容器，数据库、密钥与模型都是临时的，不连外部服务，
  结束时等三个 Worker 的进程全部退出、端口释放，否则失败。
  放进容器里跑时给容器加 `--init`：Node 作 1 号进程不回收已结束的孙进程，等待退出会超时。
- `build` 接着跑 `pnpm --filter @saas/web test:demo`（只在 `full` 跑）：另外构建一份本地演示到 `.wrangler/local-demo/`，核对本机环境文件进不来、
  Wrangler 离线 dry-run 不接受它的主 Worker 与前置、没有启动条件时主 Worker 不运行。演示不许在 CI 里构建，用例自己去掉 `CI` 变量再构建；它不碰 `dist`。
<!-- cloudflare-only:end -->
- `build` 还跑 Worker 服务端预算 `pnpm check:worker-budget`（`scripts/check-worker-budget.mjs`，只在 `full` 跑，全部 Worker 合计约 30 秒；自托管项目没有前置，只查 web、limiter 与 jobs）：
  用 `pnpm build` 的产物生成与上传相同的包（web 用 `dist/server/wrangler.json`，前置 front 用 `dist/front/wrangler.json`，计数 limiter 用 `dist/limiter/wrangler.json`，jobs 用 `dist/index.js` 加 `--no-bundle`，
  都不从源码重新打包，构建缓存命中、没有插件生成文件的干净工作区也能跑），再用官方的 `wrangler check startup --worker`
  在执行机上的 workerd 里执行入口模块顶层代码并录 CPU 剖析（[命令说明](https://developers.cloudflare.com/workers/wrangler/commands/workers/#startup)，
  2026-12-18 按锁定的 wrangler 4.146 的 `--help` 与官方文档核对）。某个 Worker 在 `scripts/worker-budget.json` 写 `null` 只报告。
  - **体积**（确定值，硬性阻断）：gzip 按部署日志 `Total Upload … / gzip` 的同一算法（其余模块在前、入口在最后拼接后整体压缩）算出，
    超过 `gzipKiB` 即失败；未压缩体积另按平台上限 64 MiB 检查（[Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)：
    未压缩 64 MiB、启动 1 秒，没有压缩后上限，2026-12-18 核对）。上限按实测加约一成余量（2026-12-18 GitHub 执行机：
    web 4923 KiB → 5400 KiB，jobs 831 KiB → 950 KiB）。front 定为 20 KiB：模板实测 6.8 KiB（2026-12-24），误从 `@saas/config` 等包的根入口导入、带进校验库就会超出；确属必要的增长在同一 PR 调高并在说明里写原因，衍生项目按自己的实测改。
    limiter 只有一个计数类，定为 5 KiB、启动 50 ms，超出说明误带了别的模块。
  - **启动耗时**（本机测量，只防严重退化）：同一个包测 3 次取最小值，每次的实测值都打在日志里供看趋势。
    同一包多次测量波动很大（关闭插件的生成项目 jobs 5 次 92–175 ms），贴着实测值设上限会偶发失败，
    所以 web 与 jobs 的 `startupMs` 以平台的 1 秒上限为准留一半安全余量，都是 500 ms；超过它说明顶层代码已接近会被平台拒绝部署的程度。
    front 要让访客打开静态页时几乎不用等启动，定为 50 ms；它的启动短于剖析的采样间隔，实测值可能是 0。
  - 超限时输出最大的上传模块、按 source map 汇总的来源包（读构建目录里的 `.map`）与启动时自身耗时最多的脚本，
    并上传 `worker-startup-profiles` 剖析文件（拖进 Chrome DevTools 或 VS Code 看火焰图）。
    查谁变大了：在本分支与 main 上分别 `pnpm build && pnpm check:worker-budget --report`（通过预算也列出这些清单，不判失败），对比两份列表。
- `test-web` 最后一步 `pnpm check:without-plugins`（只在 `full` 跑，单测要该 job 装的 Chromium）：临时改写 `template.config.ts` 去掉全部可选插件，跑 web 类型检查与单元测试，拦住依赖某个插件存在的核心测试。
  多语言打开时，再只编译默认语言，重跑覆盖 web 源码与测试的 `tsc -p tsconfig.json`，提前发现测试假设存在第二种语言的问题。
  这一步复用已安装的依赖和生成的路由、内容，必须放在该 job 最后，结束后恢复配置并重新生成插件注册文件和文案。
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
  被取消的 main CI 没有成功结论，该 SHA 过不了常规发布。
<!-- cloudflare-only:start -->
  `live` 阶段的生产发布要求成功 CI；紧急修复只能手动触发 `deploy-production` 并填写原因来绕过 CI。
<!-- cloudflare-only:end -->
- 固定分组且不取消时，GitHub 默认每组只保留**一个**排队中的 run，较早排队的会被较新的替换（状态为 cancelled）。
  部署与发布类 workflow（自托管镜像是 `selfhost-publish`）因此加 `queue: max`：排队的 run 按先来后到逐个执行（最多 100 个）。
<!-- cloudflare-only:start -->
  Cloudflare 的发布是 `deploy-production`，带预发的仓库另有 `deploy-staging`，同样加 `queue: max`。
  连推两个 `v*` tag 时每个都部署（生产发布门禁：提交在 main 历史上并经 `production` environment 人工审批；常规发布还要求同一 SHA 有成功的 main push CI，`RELEASE_PHASE=testing` 或手动触发并填写原因的 `hotfix` 只免 CI，其余不免；带预发的仓库另要求该 SHA 有成功的 staging 部署，见 `scripts/production/check-release.mjs`）。
<!-- cloudflare-only:end -->
  `queue: max` 不能与 `cancel-in-progress: true` 同用；actionlint 1.7.12 还不认识这个键，`.github/actionlint.yaml` 对这几个文件忽略该条。
  `scripts/ci/workflows.test.mjs` 检查部署与发布类 workflow 都带着它。
  `nightly` 等定时任务保持默认：排队中的旧运行被新运行替换正合适（只需要最新一次）。

<!-- staging-only:start -->
- 带预发的仓库：排队按检查跑完的先后，两次合并挨得近时旧提交可能排在新提交后面。`deploy-staging` 自动发布前先比对线上版本号，
  已包含目标提交就跳过；手动发布与重跑不比较，退回旧版本用手动发布。跳过的运行不算预发成功，要正式发布那个提交时先手动发布一次预发。
<!-- staging-only:end -->

## 5. 自托管镜像

- 只构建与发布 **linux/amd64**（2026-11 起；无异构部署需求）。`init-server.py` 拒绝 arm64 主机；
  本机 Apple Silicon 仍可构建 arm64 镜像做开发测试，但发布只读取 `policy.architectures`。
- 三个 Selfhost workflow 的 PR 与 main push 用同一份路径表（YAML 锚点），只在改到自建部署相关文件时运行；
  打 `template-v*` 标签（标签推送不看路径）与手动触发总是运行，所以每个模板版本都在发版提交上跑过一遍。
- `Selfhost images` 与 `Selfhost disabled features`（后者只有模板仓库有，生成器会删掉）在 PR 上只随合并前整套检查运行，与 CI 的「可以合并」规则相同（§2）：
  打这个标签（且改动命中路径表）时跑，之后同一 PR 的每次推送都带着标签，继续跑；没有该标签的推送里 job 被 `if` 跳过（显示为 skipped，不计分钟）；
  其他标签的事件同样跳过，并按 `run_id` 单独分组，不取消正在跑的运行。main push 按路径、标签与手动触发不受影响。
  所以 PR 上镜像或功能裁剪坏了，最晚在打标签时发现；`Selfhost deployment gates`（读 `deploy/selfhost/**` 与 `scripts/deploy/pricing-html.mjs`，约 1 分钟）仍按路径在每次推送上跑。
  - `Selfhost images`：selfhost 材料、本 workflow、依赖清单（决定 `pnpm deploy --prod` 闭包与原生 sharp）、initdb、镜像内的 Node 构建入口（含两种构建共用的 `vite-shared.ts` 与直接引入的构建脚本，不含测试文件）与插件生成、`template.config.ts`；
    应用源码本身由 CI 的 `node-build` 覆盖（§2：PR 上随这张路径表，main push 一律跑）。发布调用（`selfhost-publish.yml` 经 `workflow_call`）总是构建。
  - `Selfhost disabled features`（模板专用）：模板配置、`packages/config`、生成器及其导入的脚本、该测试自身与浏览器夹具、selfhost 材料、
    用到的共用步骤（`setup-workspace`、`install-chromium`）、锁文件与依赖清单。
  - `Selfhost deployment gates`：`deploy/selfhost/**`、`scripts/deploy/pricing-html.mjs`（定价页检查的规则，随发布包带上、在 web 容器里运行，测试也直接用它）与本 workflow。
  - `scripts/ci/workflows.test.mjs` 核对路径表覆盖这些任务直接读取的文件：生成器与验收脚本的 import 闭包、Node 构建入口直接引入的构建脚本、用到的本地 action 及其嵌套引用、
    模板开关与依赖清单，且纯文档改动不触发。增减任务读取的文件时同步路径表与该测试。
- 发版后标签运行失败时，按发版闸门处理：修复并发补丁版本，衍生项目先不要同步该版本。
- 用 runner 自带 dockerd 的默认 driver；实测 `type=gha` 层缓存反而更慢，不要加回。
- PR 与 main 只上传证据 JSON；镜像 tar 只在发布调用时上传。

## 6. e2e 配置一览

配置文件都在 `apps/web/`。默认配置 `playwright.config.ts` 的 `testIgnore` 排除下表其他配置负责的用例；
新增独立配置时同步本表，并写明它在 PR CI、nightly 还是按需运行。
`apps/web` 下除 `vite*`、`vitest*` 外的每份 `*.config.ts` 开头写一行 `// e2e-target: local-only|staging-only|remote`，
不能连的站点用 `e2e/local-only.ts` 的 `refuseRemote()` 拒绝；能连线上的再调用 `e2e/refuse-production.ts`，
带预发的项目用它拒绝把正式站填进 `STAGING_URL`。由 `scripts/check-e2e-targets.mjs`（`pnpm check`）逐份试加载守着。
收集范围（`testDir`、`testMatch`、`testIgnore`、`projects`）直接写明，`scripts/check-test-files.mjs` 读不懂时不通过。

| 配置 | PR CI | nightly | 其他 |
| --- | --- | --- | --- |
| `playwright.config.ts`（默认，离线） | 否 | `e2e-full` 全量（分 3 片并行）；`e2e-multi-tenant` 开启多空间后跑 workspace、app-shell、account-switch（两者定义在可复用的 `e2e-full.yml`、`e2e-multi-tenant.yml`） | <!-- cloudflare-only:start -->`production` project 在 `deploy-production`（`v*` tag）；带预发的仓库另有 `staging` project 在 `deploy-staging`<!-- cloudflare-only:end --> |
| `playwright.smoke.config.ts` | `e2e-smoke`（只在合并前整套检查与 main 全量） | 否 | — |
| `playwright.subject-chat.config.ts` | 否 | `e2e-full` 中 other configs job 的一步 | — |
| `playwright.disconnect.config.ts` | 否 | `e2e-full` 中 other configs job 的一步 | 改对话流式输出、断连或 hold 回收时本地先跑 |
| `playwright.agents.config.ts` | 否 | `e2e-full` 中 other configs job 的一步；插件解析结果中没有 agents 时跳过 | 改 agents 插件或升级其 SDK 时本地先跑 |
| `playwright.two-factor.config.ts` | 否 | `e2e-full` 中 other configs job 的一步 | 改登录页、两步验证或升级 Better Auth 时本地先跑 |
| `playwright.token-address.config.ts` | 否 | `e2e-full` 中 other configs job 的一步 | 改 `features/analytics/` 的统计脚本、守门代码或 `route-path.ts` 时本地先跑 |
| `playwright.selfhost.config.ts` | `Selfhost disabled features`（打「可以合并」且按路径触发） | 否 | main push 按路径、`template-v*` 标签必跑 |
| `playwright.pvuv.config.ts` | 否 | 否（nightly 只跑 `pvuv-fjs-check` 哈希巡检） | 按需，时机见下 |
| `playwright.touch-targets.config.ts` | 否 | 否 | 按需截图，时机见下 |
| `playwright.stripe.config.ts`（`e2e-live/`） | 否 | 否 | 需要真实 Stripe 测试凭据与 `stripe listen`，时机见下 |

- `e2e-full` 由并行的几个 job 组成，每个 job 有自己的 runner、临时数据库和 dev 服务器，不跑生产构建（CI 的 `build` 已覆盖）：
  - **全量 3 片**（`e2e-full (1/3)` … `(3/3)`）：默认配置 `workers: 1` 串行（认证入口按 IP 限流），单个 runner 跑完 158 条要 23–33 分钟，
    按测试文件 `--shard` 分 3 片；每片多出约 1 分钟的安装与迁移。用例必须不依赖其他文件留下的数据（分片后各自从空库开始）。
    Playwright 按用例条数、文件名顺序连续切片，耗时最长的 admin-*、ai-chat、ai-media 都落在第 1 片，它最慢（2026-12-18 实测：centralus 13 分 2 秒，另两片 6–8 分钟；eastus 15 分 32 秒，另两片 9–10 分钟）。
    用例增多后最慢一片接近 20 分钟时加片数，不调大时限。
  - **other configs**：subject-chat、disconnect、agents、two-factor、token-address 五套独立配置各自启动 dev 服务器，合计约 10–12 分钟（前四套实测 9–10 分钟，token-address 本机 1.3 分钟），
    在同一个 job 里依次跑。各步骤互不影响：前一步失败时后续照常运行，每步写自己的 `--output` 与 HTML 报告子目录。新增独立配置追加到这个 job。
  - **results**：几秒钟的汇总，读全量分片合起来的结论与各配置步骤的结果，作为可复用 workflow 的 outputs（matrix 的 outputs 只留最后一个成功分片的值，不能用来报失败）。
- 时限：3 个分片与 other configs 各 30 分钟；results 只读结论，5 分钟。最慢的是第 1 片，同一份代码随机房不同：2026-12-18 分到 centralus 时 13 分 2 秒，分到 eastus 时 15 分 32 秒（eastus 一向慢约 30%），离时限约一倍余量。所有步骤都用 `list` 报告逐条打印用例耗时，变慢时从日志直接找出慢用例。失败时上传报告：
  全量每片一个 artifact `playwright-full-report-and-traces-<片号>`，其余配置在 `playwright-configs-report-and-traces` 的同名子目录。
- `notify-failure` 的 issue 标题列出未通过的部分及其结论，如 `e2e-full（2/3 超时或被取消） 超时或被取消`、`e2e-full（chat-disconnect 失败） 失败`：
  片号取自本次运行的 job 记录，other configs 超时、步骤来不及写结果时按 job 记录里的步骤补出配置名（文案由 `scripts/ci/nightly-failure.mjs` 生成，有单元测试；片数与步骤名和 `e2e-full.yml` 一致也由该测试核对，发版闸门按同一份片数核验），正文写出每一片与每套配置的结果；括号为空说明失败在安装等 e2e 之外的步骤。job 超时或被取消（结果为 `cancelled`）同样开 issue，
  标为「超时或被取消」，正文提示看最后在跑的步骤与耗时。取消时 job 可能来不及写出步骤结果（正文记为「无结果」，标题也可能没有括号里的步骤名），
  Playwright 报告也只在失败时上传，以该 job 的日志为准。
- 自建 Mac 只有一台执行机，这几个 job 在上面依次排队跑，总时长与拆分前相近。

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
  打版本号前跑发版闸门 `node scripts/ci/nightly-gate.mjs <发版提交> --version <x.y.z>`，`Template release` workflow 在标签上再跑一次同一检查：
  - **所有版本**：发版提交或它在 main 上的祖先最近一次**完整**的 Nightly，同一次运行里四项全绿。只跑部分 job 的手动运行、
    按频率全部跳过的定时运行不算完整，会被跳过，不同运行的结果不拼在一起；同一运行里重跑失败项后按最新结果算。
    最近一次完整运行有失败时只重跑失败项（§7）直到全绿。拆分后的 `e2e-full` 要每一片、other configs 与 results 都在且成功，
    缺片、某片被跳过或只剩 results 成功都不算通过；拆分前只有一个 `e2e-full` job 的旧运行照常认。
  - **MINOR 及以上（版本号末位为 0）**：发版提交上还要有 Mac 跑的 `nightly-mac/e2e-full`、`nightly-mac/e2e-multi-tenant` 都成功（§8）。
    准备大版本时，确定发版提交后在私有仓库手动触发一次：`gh workflow run nightly-mac.yml --repo <私有仓库> -f sha=<发版提交完整 SHA>`
    （Mac 需开机、不休眠，约 40 分钟），两项全绿再打标签；失败时修复后在新的发版提交上重新触发。
    闸门只认公开仓库变量 `NIGHTLY_MAC_REPORTER` 指定的发布者（接口返回的 `creator.login`）、链接指向变量 `NIGHTLY_MAC_REPO` 私有仓库运行的状态，
    同一项取最新一条；其他人写的同名状态不算。
    Mac 还没装好、公开仓库没设 `NIGHTLY_MAC_REPORTER` 时，大版本不要求这一项，闸门输出与发版运行摘要里会警告「本版未跑 Mac 整套」，
    发版说明照实写明；设了这个变量之后才强制（只设发布者、没设 `NIGHTLY_MAC_REPO` 时不通过）。
<!-- template-only:end -->

## 7. Nightly

- 模板每天一次（UTC 19:00，北京时间 03:00），定时与推送只跑 main；手动触发可用 `--ref <分支>` 在合入前对其他分支跑两套 e2e 与 `create-project-verify`（pvuv 巡检与失败开问题单仍只在 main），发版闸门不认这种运行，只认 main 上的。仓库变量 `NIGHTLY_FREQUENCY=weekly` 时改为每周一次（北京时间周一 03:00）：
  workflow 里两条 cron 都在，各 job 的 `if` 按 `github.event.schedule` 选用一条，另一条触发的运行里全部 job 跳过，不计分钟。
- 衍生项目合并模板同步（main 上 `.template-base.json` 变化）后自动跑一次；模板仓库没有该文件，不触发。衍生项目要每周一次加同步后一次时，只设上面的变量。
- **失败后只重跑失败项，不整套重跑**：在原运行上点「Re-run failed jobs」，或 `gh run rerun <run-id> --failed`。
  修复已合并、需要在新提交上验证时，手动触发并在 `jobs` 填逗号分隔的 job 名（不留空格），例如
  `gh workflow run nightly.yml -f jobs=e2e-full,create-project-verify`；默认 `all` 跑全部。
<!-- template-only:start -->
- 只跑部分 job 的手动运行用于验证修复，不能当作发版凭据（§6 模板发版闸门只认完整运行）；要一次新的完整运行就用默认的 `all`。
<!-- template-only:end -->
- 四项都在 GitHub 机器上跑。`e2e-full` 与 `e2e-multi-tenant` 定义在可复用 workflow 里，大版本发版前私有仓库的 Mac 调用同一份（§8）。
  `create-project-verify` 是发版闸门，要按原时限在固定环境里跑。

## 8. 自建执行机（端到端）

仓库是公开的：任何人都能开分叉 PR，PR 里可以改 workflow 本身，所以公开仓库里的 `if`、仓库变量、标签或检出前的判断都拦不住它把任务派到
注册在本仓库的执行机上（审批分叉运行只是人工把关）。因此**公开仓库不注册自建执行机**，所有 workflow 都在 GitHub 机器上跑，
`scripts/ci/workflows.test.mjs` 检查没有任何 `runs-on` 指向自建执行机、也没有 `pull_request_target`。

主人 Mac 上的执行机只注册在一个**私有仓库**（只有主人能改那里的 workflow），只在模板发**大版本**（MINOR 及以上）前手动跑一次
最重的 `e2e-full` 与 `e2e-multi-tenant`。平时的端到端（合并前的 `e2e-smoke`、每天的 Nightly）都在 GitHub 机器上跑。

- **入口**：私有仓库的 `Mac release e2e`（来源 `.github/mac-e2e/nightly-mac.yml`，复制过去使用）只有手动触发，输入发版提交；
  以 `@main` 调用本仓库的 `e2e-full.yml`、`e2e-multi-tenant.yml`，不传 secrets。
- **只测 main 上的代码**：输入的提交须是公开仓库 main 上已有的完整 SHA；被调用的 workflow 在检出前再拒绝手动以外的触发，
  检出后、运行任何检出的代码前核对提交是 `origin/main` 的祖先。合并到 main 只有仓库主人能做，所以 Mac 上不会跑未经审阅的代码。
- **结果写回**：私有仓库在 GitHub 机器上的 `report` job 用一个专用 GitHub App（只装在本仓库、只有 Commit statuses 读写）换出的一小时令牌，
  在被测提交上写 `nightly-mac/e2e-full`、`nightly-mac/e2e-multi-tenant`；App 私钥与令牌都不进 Mac。状态的发布者因此是 `<App>[bot]`，
  模板发版闸门（§6）只认公开仓库变量 `NIGHTLY_MAC_REPORTER` 写明的这个发布者。
- **专用标签与隔离**：标签 `self-hosted, macOS, saas-e2e`；执行机以专用的非管理员 macOS 账号运行，工作目录在该账号主目录下，
  不登录主人的钥匙串、浏览器或 Apple ID；数据库是每个 job 在 `RUNNER_TEMP` 里建的一次性集群（`.github/actions/start-postgres`，只监听 127.0.0.1:29432），
  dev 服务器用 29400–29403 端口（`prepare-local-tests` 写入 `.env.worktree`），不碰主人的本地 Postgres 与开发端口。
- 安装、核对与卸载见 [自建执行机安装](runbooks/self-hosted-runner.md)。衍生项目不发模板版本，不需要这台执行机。

关机或休眠：任务在私有仓库排队，开机后接着跑；GitHub 对排队的 job 最多等 24 小时，`timeout-minutes` 只从开始运行算起，
超时没跑的套件写回 `error`，开机后重新触发即可。大版本发版要等 Mac 这一次全绿，没有退回 GitHub 机器代替的办法。
改变量、建私有仓库、注册或删除执行机都在 GitHub Settings 里由协调者操作。

## 9. 新增或修改 workflow 的检查清单

- 有 `pull_request` 触发时：需要路径过滤吗？过滤后 main 是否仍有覆盖（路径过滤的 workflow 在发版标签上必跑）？
  超过几分钟的重任务是否只随「可以合并」标签跑（写法照 §5 的两个 Selfhost workflow，标签字面量由 `workflows.test.mjs` 核对）？
- 新 job 属于快检查还是只在 `full` 跑；`tested` 与 `result` 的 `needs` 已同步。
- 设置了正确的 `concurrency`（PR 取消、main 不取消）。
- 是否引入新的串行长步骤？超过 2 分钟的步骤先考虑并行或缓存。
- 不在公开仓库使用 `self-hosted` 或 `pull_request_target`（§8，`scripts/ci/workflows.test.mjs` 检查）；部署与发布类固定分组加 `queue: max`（§4）。
<!-- cloudflare-only:start -->
- 生产的发布步骤（`deploy-production.yml`；带预发的项目另有 `deploy-staging.yml`）：步骤名、先后与四个发布命令都是固定写法，与 `scripts/ci/workflows.test.mjs` 里的约定逐字一致，这些步骤不带 `if`、不 `continue-on-error`；改写法时两处一起改。
  - 顺序：核对数据库已应用的迁移 → 解析资源（创建前核对域名归属、旧网站会不会断开、第三方登录的密钥名称）→ `deploy-web.mjs check` 只读核对（含前置的密钥名称；首次切换不能同时打开运行位置）→ 构建 → `deploy-web.mjs check-build` 核对 jobs 与网站各程序的产物 → 迁移 → jobs → `deploy-web.mjs deploy` → `verify-activation.mjs` → 站点隔离 → 冒烟。
  - 定价页的价格由最后单独的 `pricing` 任务检查（`scripts/deploy/check-pricing-html.mjs`）：排在迁移、全部程序发布与冒烟之后，失败时网站已经发布、不会自动退回，也不影响再发布旧版本；修好后只重跑这个任务。它带上目标提交，开始和结束各读一次 `/api/health`，前置与主 Worker 任一不是目标提交就失败，这时重跑没有用，要重新发布目标提交。目标提交没有这个脚本时写明跳过。
  - 主 Worker 与前置谁先由 `deploy-web.mjs` 按域名归属决定，它自己等每一步健康；工作流里不另写部署 web 或等待健康的步骤。目标提交没有前置时只部署 web。计数 Worker 总在最前面部署（主 Worker 绑定的 Worker 不存在时 Cloudflare 拒绝部署）；目标提交没有它的配置时跳过，线上的留着不动。
  - 脚本取自发布工具的检出，以 `--root` 指向目标提交。`scripts/deploy/release-workflow.test.mjs` 把工作流里的命令取出来，用替身实跑两种顺序、退回旧提交与失败即停。
  - 每次发布在改动任何东西之前运行 `check-rollback.mjs`（带预发的项目，预发也一样）：只读查询数据库已应用的迁移，判断目标提交能不能配合。它不读健康接口（[生产发布 runbook](runbooks/production-neon.md)「回滚」）。
  - 推送标签时 GitHub 运行的是标签所指提交里的工作流。`check-release.mjs` 从 main 运行，发现那份 `deploy-production.yml` 与 main 不同就停下，`testing` 与 `hotfix` 都不能绕过；旧提交从 main 手动运行并填写标签。改了 `deploy-production.yml` 之后，之前的提交都要这样发布。
<!-- staging-only:start -->
  - `deploy-staging.yml` 手动运行时可以填 `sha` 发布 main 历史里的旧提交。第一步先验证是完整提交号，检出后再核对 HEAD。`run-name`、`DEPLOY_SHA` 与检出的 `ref` 用同一个表达式，其余步骤都用 `DEPLOY_SHA`；`check-release.mjs` 按标题认实际部署的提交，自动发布也一样，因为它的运行记录挂在 main 当时的最新提交上。没有目标标题的只有升级前的旧记录，按 `head_sha` 认。升级合并到 main 之前的运行，不论有没有标题都不要点 Re-run，要重新发布就从 main 手动填 `sha`。
<!-- staging-only:end -->
  - `deploy-production.yml` 手动运行时填标签：先在 main 的检出里解析成提交，之后核对与部署都用解析结果。
<!-- cloudflare-only:end -->
- 自托管的镜像由 `selfhost-publish.yml` 手动发布：填完整的 40 位提交号，先验证它在 main 历史里、main 的 CI 已成功，再检出。
- 合并后核对 main 的 CI 与部署、发布流水线的结论。
