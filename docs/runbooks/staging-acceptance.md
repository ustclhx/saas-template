# Staging 验收脚本

脚本入口：`apps/web/e2e/staging-acceptance/playwright.config.ts`。默认 e2e 与 staging smoke 均不收集该目录；staging 默认以 `--headed` 运行并有人值守（设置 `STAGING_ACCEPTANCE_UNATTENDED=1` 时可无人值守，见下文「无人值守执行」），单 worker、无自动重试，不录制 trace、截图、视频，不将 Cookie 或 storageState 写入文件/日志；模型设置与后续验收在同一 worker 中顺序执行，失败后停止；仅在内存复用新鲜登录会话，避免逐用例重新登录触发认证限流。脚本只通过应用 HTTP/UI 产生业务数据，数据库证据查询仅使用 `NEON_READONLY_URL`，由 Node Postgres 驱动在同一 worker 内复用单条只读连接（会话默认只读、语句超时 30 秒、事务 READ ONLY），连接类失败带抖动退避重试，不依赖 Docker。

本 PR 不运行 staging，不部署，也不勾选 OpenSpec。脚本通过不等于 media 7.1/7.2、chat 5.1、admin 6.1 或 observability 1.2 全部验收完成。

## 什么时候必须跑

验收脚本不在 PR CI 与 nightly 中运行（其他 e2e 配置见 [CI 规范 §6](../ci.md#6-e2e-配置一览)）。PR 改动命中下表时，
有 `.local` 入口的先在本 worktree 隔离库跑本地入口，结果写进 PR 描述；合并且 main 自动发布到 staging 后，
由协调者在同一 SHA 上跑对应的 staging 入口。发布模板 MINOR 版本前，至少在 staging 跑一次默认入口与 `fault.config.ts`。

| 配置（`e2e/staging-acceptance/`） | 必须运行的改动 |
| --- | --- |
| `playwright.config.ts`（默认）/ `local.config.ts` | 媒体提交、预扣与结算，聊天接口，后台模型与积分调整，AI Gateway 或 Sentry 观测配置 |
| `fault.config.ts` / `fault.local.config.ts`、`fault.management.local.config.ts` | 媒体或文本的失败、取消、退款、超时路径，故障注入，服务商切换（fallback）与标准参数 |
| `provider-media.config.ts` / `provider-media.local.config.ts` | Replicate、kie 等服务商的提交、回调验签、转存与结算 |
| `studio.config.ts` / `studio.local.config.ts` | Studio 创作、作品发布、公开画廊与媒体、举报与后台审核 |
| `share-cards.config.ts` | 分享卡片与 OG 图片 |
| `harden-ai.config.ts` / `harden-ai.local.config.ts` | AI 免费失败与免费取消的限额、窗口，不确定提交的处理 |
| `harden-auth.config.ts` / `harden-auth.local.config.ts` | CSP 与安全头、构建后 `/assets/*` 的一年缓存、删号与保留期清理、验证码与重置密码限流；会触发认证限流，排在其他验收之后最后跑 |

只改文案、样式或与上表无关的模块时不需要运行。拿不准是否命中时按命中处理，并在 PR 中说明。

## 环境与执行（协调者）

在已忽略的 `.env.local` 中填写以下变量；不要把值粘贴到命令、卡片或 PR：

| 变量 | 用途 |
|---|---|
| `STAGING_URL` | 明确目标 HTTP origin，无账号、查询串或片段 |
| `STAGING_USER_EMAIL` / `STAGING_USER_PASSWORD` | `.env.local` 中随机生成的 `@example.com` 普通验收用户凭据；缺失仅跳过媒体与聊天 |
| `STAGING_TEST_USER_EMAIL` / `STAGING_TEST_USER_PASSWORD` | `.env.local` 中随机生成的 `@example.com` 专用后台测试用户凭据；缺失跳过 Admin 6.1 |
| `STAGING_ACCEPTANCE_RUN_ID` | 建议固定如 `acceptance-2026-10-12`；默认 UTC 日期 |
| `STAGING_ADMIN_CDP_URL` | 可选，例如 `http://127.0.0.1:9333`；连接系统 Chrome 专用 profile 完成管理员登录 |
| `NEON_READONLY_URL` | 只读证据连接，来自指定 staging 凭据文件 |

首次管理员由协调者在合并后为 web 配置可选 Worker secret `BOOTSTRAP_ADMIN_EMAILS`，
通过 stdin 录入逗号分隔邮箱名单，仓库与日志不保存真实邮箱。仅已验证且未封禁的名单账号会提升；
用 Google 登录且Google 返回 `email_verified=true`，且邮箱是 `@gmail.com` / `@googlemail.com`，或 ID token 的 `hd`（Workspace 托管域）与邮箱域名一致时即为已验证；其他账号（邮箱密码、GitHub、非 Gmail 且没有匹配托管域的 Google 账号）需在「个人资料与安全」页完成验证。用户创建、邮箱验证和重新登录时
都会检查，成功写入 `admin.user.bootstrap` 审计。移除名单不自动降权；撤权先移除名单再由运维显式修改数据库中的平台角色（当前后台不提供角色修改入口）。
现有部署流水线不写入或替换该 secret，配置只由协调者处理。

管理员不配置验收脚本的邮箱或密码环境变量。脚本打开 `/login` 后打印「请在弹出的浏览器中登录管理员账号」，等待最多 5 分钟；管理员亲自完成登录，可使用 Google OAuth。登录后脚本检查当前会话身份是否为平台管理员并可访问 `/admin`，后台测试的身份与唯一性检查使用该会话用户。未加 `--headed` 或登录身份不满足管理员要求时，脚本明确提示并停止该步骤。管理员 Cookie 只在当前 worker 内存中复用，不保存密码、Cookie 文件或 storageState；每次新进程需重新人工登录。

需要通过系统 Google Chrome 登录时，先启动专用 profile：

```sh
open -na "Google Chrome" --args --user-data-dir="$HOME/.config/saas-acceptance-chrome" --remote-debugging-port=9333 --remote-debugging-address=127.0.0.1
export STAGING_ADMIN_CDP_URL=http://127.0.0.1:9333
```

自 Chrome 136 起，默认 profile 不支持 remote debugging，必须使用专用 `--user-data-dir`（[Chrome 官方说明](https://developer.chrome.com/blog/remote-debugging-port)）。上面的目录是仓库外的普通浏览器 profile，会保留 Google 登录会话；不要使用日常 Chrome profile。脚本连接该 Chrome 并新开 staging `/login` 标签，等待最多 5 分钟进入同源 `/app/...`，仅将 staging 可用的 Cookie 复制到测试 context 内存，再关闭新标签并断开 CDP，保留系统 Chrome 和其他标签。需要密码、二次验证或设备确认时由用户亲自完成。未设置该变量时继续使用原有弹出浏览器登录流程。

普通用户与专用后台用户不存在时，脚本使用 `.env.local` 凭据通过普通注册页面创建；重跑复用已有账号，不重复注册。运行前需启用注册；当前 staging 为 `requireEmailVerification=false`，Turnstile 仍启用，需在可见浏览器中人工完成。专用后台用户必须与当前会话管理员、普通验收用户不同，已有账号只有姓名精确匹配脚本的专用 fixture、角色为 user 时才可复用。不要使用真实客户账号。

普通用户登录进入媒体/聊天验收前，脚本以只读数据库检查其有效套餐的 `features.models` 包含下表五个模型 key 或 `*`、可用积分至少 30，且没有欠费。新注册账号不保证满足这些条件；缺少模型权限或有欠费时，脚本失败并打印固定准备指引及用户 UUID，由管理员在 `/admin/billing/plans` 为其生效套餐多选五个模型 key 或 `*` 并保存后重跑。先在 `/admin/models` 创建模型，再授予套餐权限；仅建模型或发积分仍会返回 403。套餐编辑只更改 models 并记录前后审计，下一次请求生效；seed 重跑保留既有 models。脚本不修改套餐。仅可用积分不足 30 时，允许使用当前管理员会话通过已有的后台积分调整 UI 补足差额，该操作仍经过 adminAction 并留下审计，reason 精确为 `staging acceptance test credits <runId>`。调整前按同一空间和同一 run ID 查询审计，已有记录时不重复赠送；若已有调整后仍不足，提示人工核验，不换 run ID 绕过幂等检查。余额、欠费、套餐权益与审计查询继续只读，不直接写 staging 数据库。普通用户还需有可用存储，验收期间避免其他并发操作。

严格按 wave-common 的读取方式，从根目录执行（不加 shell tracing）：

```sh
set -a
. ./.env.local
. /Users/hxlee/workspace/saas-template/.env.staging-neon
set +a
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/playwright.config.ts --headed
```

管理员登录和 Turnstile 都由人在弹出的浏览器中完成，脚本不会在 staging 绕过验证。缺少相关环境变量会明确 skip。完整执行前检查没有 skip；不要将依赖缺失当作成功。

## 无人值守执行（add-media-provider-fallback D10）

设置 `STAGING_ACCEPTANCE_UNATTENDED=1` 时，管理员不再人工登录：脚本用专用验收管理员的
`STAGING_ADMIN_EMAIL` / `STAGING_ADMIN_PASSWORD` 走与普通用户相同的密码登录表单，可无头运行；Turnstile 用测试桩
（staging 配置 Cloudflare 官方测试 site key，服务端仍真实调用 siteverify）。普通与专用后台用户的注册同样使用测试桩。
后台新建模型、改定价、补发积分触发的重新验证（step-up）由脚本以 Password 方式自动填写管理员密码通过；
人工值守时仍由管理员在弹出的浏览器中完成。未设置该开关时保持上文的人工 / CDP 流程不变。

- 故障注入的权限规则不变：仍只接受实时、未模拟的平台管理员会话，API key 与普通用户一律拒绝。
- 管理员凭据任一缺失时明确失败（不 skip，不降级为人工或其他身份）；登录后会话不是平台管理员或无法打开 `/admin` 同样失败；
  密码登录未进入空间时只输出固定指引，不回显页面或凭据。
- 密码只从进程环境读取；Cookie 只在当前 worker 内存中复用，不写 Cookie 文件、storageState、证据或日志。

账号准备（协调者，一次性，2026-11-29 已完成）：

1. 生成随机 `@example.com` 邮箱与强密码，写入主 checkout 已忽略的 `.env.local`（`STAGING_ADMIN_EMAIL`、`STAGING_ADMIN_PASSWORD`），
   不粘贴到命令、卡片或 PR；该账号只用于 staging，生产不登记。
2. 在 staging 注册页以邮箱密码注册，并由协调者把该邮箱追加到 web 的 Worker secret `BOOTSTRAP_ADMIN_EMAILS`（stdin 录入）。
3. `BOOTSTRAP_ADMIN_EMAILS` 只提升**已验证邮箱**的账号；`@example.com` 无法收信，需协调者以运维权限一次性标记为已验证，
   下一次登录创建会话时提升并写入 `admin.user.bootstrap` 审计。
4. 保持其为密码账号，确保 step-up 有 Password 方式。

执行（从根目录，读取方式同上）：

```sh
set -a
. ./.env.local
. /Users/hxlee/workspace/saas-template/.env.staging-neon
set +a
export STAGING_ACCEPTANCE_UNATTENDED=1
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/fault.config.ts --workers=1 --retries=0
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/provider-media.config.ts --workers=1 --retries=0
```

验收凭据分两阶段管理：现阶段由协调者在本机读取已忽略的 `.env.local`，人工值守执行 staging 验收；生产发布阶段计划将普通与专用验收用户凭据迁入生产 GitHub environment secrets，并通过 GitHub Actions 执行。生产验收工作流及其管理员登录方案尚未实现，本次只记录迁移方向，不代表当前脚本能在 Actions 中完成生产验收。

同一用户、run ID 和步骤重跑会复用已有媒体任务或聊天会话。不要更换 run ID 作为故障恢复手段：新 ID 会产生新收费请求。提交结果不明确、已有用户消息却没有 assistant、重复任务、外部取消待确认会失败，先核对数据库证据与供应商作业再恢复。视频已完成时不能再证明取消退款。关页用例另存流中关页的动作证据；已有回复缺少对应动作证据时明确 skip、交给人工核验，不认证为关页成功。同 run ID 跨 UTC 日期恢复时，应将其动作证据复制到当日目录（保留原文件），否则同样 skip。

真实 staging 与本地假服务商证据统一写入 `EVIDENCE_DIR/staging-acceptance/<UTC日期>/<run-ID>-*.json`；未设置 `EVIDENCE_DIR` 时使用已被 Git 忽略的 `test-results/evidence/`。需要留档时设置 `EVIDENCE_DIR=/Users/hxlee/workspace/saas-template-evidence` 并提交到私有证据库，主仓库与 PR 只引用，不能提交证据。两种证据只含 ID、状态、定价、用量、积分、账本和审计记录 ID，不含邮箱、对话内容、请求体、Cookie、下载签名或连接串。同 run ID 同步骤覆盖最新证据，不同 run ID 分开保留。默认 reporter 只输出步骤标题/状态/失败代码位置；人工登录与账户准备的失败详情仅保留固定安全指引及必要用户 UUID，不输出邮箱或凭据。自行使用 verbose reporter 或 trace 可能泄露认证页面数据，勿用于可分享日志。

## 模型设置与当前阻塞

脚本使用稳定 key（`acceptance-*`），若已有同 key 就完整核对配置，不覆盖定价或重复创建。单次价格 1/2/3 积分；DeepSeek token 为输入 1、输出 2 积分/1k，最低 1；按次 2 积分，输入上限 4096、输出上限 1024。模型不附加套餐标签；普通用户套餐的 `features.models` 必须包含这五个 key 或 `*`，空列表不会授予模型权限。脚本不会修改 staging 套餐。

| Key | Provider / model |
|---|---|
| `acceptance-workers-image` | workers-ai / `@cf/black-forest-labs/flux-1-schnell` |
| `acceptance-fal-image` | fal / `fal-ai/flux/schnell` |
| `acceptance-fal-video` | fal / `fal-ai/wan/v2.2-a14b/text-to-video/turbo` |
| `acceptance-deepseek-token` / `acceptance-deepseek-call` | deepseek / `deepseek-flash` |

后台已提供 `Parameters schema (JSON)` 字段；脚本在新建媒体模型前检查该字段，缺失则明确 skip，不创建不可用模型、不写 staging 库。模型完整定义及平面参数 schema 在 `models.ts`；文本模型使用空对象 schema（默认文本配置），媒体模型使用明确的平面参数 schema。已有同 key 模型仍会完整核对配置。

fal 图片尺寸采用官方 API 支持的平面枚举 `square`，避免当前 schema 不支持嵌套尺寸对象。参考 [fal FLUX schnell API](https://fal.ai/models/fal-ai/flux/schnell/api)。参数与价格都冻结在任务快照中。

## 本地验证

本地配置只接受 worktree 隔离数据库和 loopback origin。管理员凭据优先使用进程中的 `LOCAL_ADMIN_EMAIL` / `LOCAL_ADMIN_PASSWORD`；未设置的键从主 checkout 已忽略的 `.env.local` 读取。`local-admin.ts` 通过 `git rev-parse --path-format=absolute --git-common-dir` 获取共享 git 目录，取其父目录定位主 checkout，再读取 `.env.local`，不依赖固定本机路径（#97）。仅读取这两个本地键，不导入 `STAGING_URL`、数据库连接或其他配置。两键齐全且非空时使用该账号；任一键缺失或为空时继续使用当前随机账号 fallback。不要打印这些凭据，也不要在本地执行前 source 整份主 checkout `.env.local`。

在 worktree 根目录先应用现有迁移，清除 staging 环境变量后执行；主 checkout 的本地管理员键无需复制到 worktree：

```sh
pnpm --filter @saas/db db:migrate
unset STAGING_URL NEON_READONLY_URL STAGING_ACCEPTANCE_LOCAL
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/local.config.ts
```

本地创建账号、晋升管理员、给普通空间配置这五个模型的测试权益并赠送 100 测试积分，采用现有 e2e 隔离库方式；这些写库动作只存在 `local-setup.ts`。媒体 schema 由本地种子提供，因此本地不证明后台 UI 能创建媒体 schema。本地配置注入文本假流、媒体假 Provider、简化 Workflow 调度和鉴权后的本地 R2 下载，业务提交/预扣/媒体 runner/转存/结算/账本仍走真实实现。视频保持 queued 供立即取消。无真实 AI/支付/Sentry 调用；Sentry 503 只证明禁用 gate，不能算错误上报验收。

`local-setup.ts` 查询该管理员账号，不存在时通过普通注册页面创建，再晋升管理员；现有账号直接复用。普通验收账号仍自动生成仅驻留进程的密码，自动登录管理员与验收用户，默认无头运行，不要求人工管理员登录；套餐和积分准备仍由上述本地种子完成。需要重跑同一普通账号时，在进程中提供相同 `STAGING_ACCEPTANCE_RUN_ID`、`STAGING_USER_EMAIL` / `STAGING_USER_PASSWORD`，且仍先 unset 远程目标变量；管理员可继续复用上述本地凭据。服务由 Playwright 启停，不复用现有 dev。

本地关页动作证据的写入与重跑读取都使用 `test-results/evidence/staging-acceptance`，不会写入 staging 的证据目录。跨 UTC 日期重跑时，在这个本地目录内复制对应动作证据到当日子目录；不要将本地文件搬到 runbook 证据目录。

## 媒体受控故障验收（待协调者发布后执行）

独立入口覆盖七个媒体场景、token/per_call 两种价格的四个文本场景，以及下文的服务商切换场景。普通
`acceptance.spec.ts`、默认 e2e 和 smoke 不收集故障用例。协调者确认 main 自动发布后，提供
`STAGING_URL`、只读 `NEON_READONLY_URL`、完整40位 `STAGING_FAULT_EXPECTED_SHA` 和稳定的
`STAGING_ACCEPTANCE_RUN_ID`，在管理员自己的空间运行：

```sh
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/fault.config.ts --headed --workers=1 --retries=0
```

准备检查要求 health 无缓存、数据库 up、SHA 完全匹配，管理员未模拟用户，空间拥有全部11个
模型权益、至少30积分、无欠费、可用并发与至少10 MiB剩余存储。脚本不会修改套餐或补发积分。
缺条件即失败并报告安全资源ID，人工准备后用同一 run ID恢复。整个模型准备与执行都在
try/finally 内：已有配置必须完整相同才启用，新模型经后台 UI创建；退出时逐项停用并核对审计。
每项停用最多尝试3次：每次先只读确认状态，已停用不再点击，等后台表单接管后才点 Disable，并以新审计确认；
配置或身份不匹配不重试。一项仍失败时继续处理其余模型，清理证据记录尝试次数与失败阶段
（read/configuration/editor/disable/confirm）及安全类别，按其中的 key/ID到后台恢复停用，不覆盖同名冲突模型。

修复后只重跑部分场景时，设 `STAGING_FAULT_SCENARIOS`（逗号分隔场景 ID，如
`chat-mid-stream-per_call`），套件只准备、执行并停用这些模型；未知或重复 ID 直接拒绝。
原 run 中已终态但证明不完整的资源会被同 run 恢复拒绝，此时经协调者批准使用新的 run ID 并只选该场景，
原资源保留为失败证据，不重复付费补全其他已通过场景。

同一 run复用已有 task或conversation/message，只接受证明完整的终态；在途、重复资源、缺失
证明、已发送但无 assistant或外部取消未确认时停止，禁止换 run ID重复付费补证据。每个终态
再观察60秒并核对同一资源、产出/通知/结算唯一性及同快照账本。两种超时固定60秒，fal正常
deadline20分钟、早到屏障最多10分钟；原矩阵约40分钟、含切换场景的整体超时90分钟（人工登录另预留5分钟），零重试，失败立即停止新增付费提交。

实施 worker仅执行下面的离线入口，不加载 staging凭据，不调用真实Provider、视频、支付或邮件：

```sh
unset STAGING_URL NEON_READONLY_URL STAGING_ACCEPTANCE_LOCAL
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/fault.management.local.config.ts
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/fault.local.config.ts
```

本地配置限定 loopback worktree隔离库、稳定日期run ID和当前HEAD，UI准备模型；假上游仍经过
生产故障包装、runner、真实格式签名webhook、R2转存与原结算。证据只写已忽略的
`test-results/evidence/staging-acceptance`。跨日期恢复需沿用原run ID，并在该本地目录复制当日动作证据；
不要复制到真实runbook证据目录。

正常脚本继续覆盖 Workers/fal 图片成功及 fal 视频取消。受控故障来自专用
`acceptance-fault-*` 模型的 `x-acceptance-fault` 元数据，仅 staging 开关开启且实时、未模拟的
平台管理员会话可以选用；普通用户与所有 API key 均拒绝。模型由独立故障套件经后台准备并在
finally 停用，不直接写 staging 数据，不手动部署。实施 worker 只运行本地夹具；实际套件须由
协调者确认 main 自动发布与 health SHA 后人工值守执行。

| 场景 / mode | 固定策略 | 验收与最小证明 |
|---|---|---|
| Workers 推理失败 / `workers-error` | 合成不可重试错误，不调用 AI 绑定 | failed、hold released、0 消费、无文件；injected=true、realProviderCalled=false |
| Workers 硬超时 / `workers-timeout` | 60 秒 deadline，持久 sleep 至真实 active 超时检查 | 同上，实际跨 deadline；证明截止/退款，不能声称真实 AI 挂起 |
| fal 回调丢失 / `fal-callback-lost` | 真实 submit 去掉 webhook；wait 5 秒，20 分钟 deadline | 原 request ID 轮询成功；pollCount>0、无 callback；文件/消费/通知各一份 |
| fal 回调早到 / `fal-callback-early` | 真实 submit/签名回调；jobId 落库后，正常 check 前最多10分钟屏障，每2秒持久sleep | callbackStoredAt 先于 callbackCheckedAt；未见该顺序不能由轮询成功替代；不重复产出/消费 |
| fal 响应丢失 / `fal-submit-response-lost` | 真实 ID 仅写证明后抛 ambiguous 错误，不提供 webhook | providerJobId 留空、一次 submit、不重提、failed 全退，证明 ID 在结算后保留 |
| fal 服务商失败 / `fal-provider-error` | wait 5 秒、20分钟 deadline；先查询原作业再包装 failed | failed、0消费、全退；真实成功回调不能抢先；按原 ID 尽力取消 |
| fal 硬超时 / `fal-timeout` | wait 5 秒、60秒 deadline；真实查询后包装 queued，sleep 不超剩余 deadline | failed 全退、实际跨 deadline；晚到结果/重放不重复结算，按原 ID 尽力取消 |

文本故障固定使用 `deepseek-flash`；包装器对故障调用关闭思考（`thinking: disabled`），否则 V4 默认思考可能只输出
reasoning 并用尽1024输出上限，正文阈值永不到达（fault-2026-10-14a 的 `chat-mid-stream-per_call`）。

fal 仅固定低成本 `fal-ai/flux/schnell` 图片模型，square、一张，最多五次提交；Workers 零次
真实推理。所有故障 hold 保持 deadline 后10分钟到期。媒体配置快照和独立执行证明分别保存在
`ai_task.input.acceptanceFault` 与 `acceptanceFaultProof`，不污染 Provider params 或结算 output。
后台修改/停用只影响新请求；runner 每持久步骤重新核验开关，关闭后不执行 Provider，走原失败全退。

失败 fal 证明区分 `cancellation-requested`（202 仅受理）、`already-terminal`（原 Provider 查询
已终态）和 `unconfirmed`（queued/running/查询失败）；取消不保证推理停止或不收外部费用。
未确认状态必须停止并交人工核验，不能通过再次提交补证据。证据只证明应用的一次提交及原 ID，
不承诺 Provider 内部是否又建了作业。早到只证明「jobId 落库后、正常读取前」的真实回调顺序，
不声称证明更严格的「jobId 落库前」时序；后者由本地竞态测试覆盖。

Workers 原错误码 `WORKERS_AI_GENERATION_FAILED`、fal 响应丢失 `MEDIA_SUBMISSION_UNCERTAIN`、
确定失败 `FAL_GENERATION_FAILED`、超时 `MEDIA_TIMEOUT` 在 Cloudflare step 序列化后可能变为
通用 `MEDIA_GENERATION_FAILED`。复核现 CF adapter 的非重试异常转换测试，记录实际安全错误码，
判定以持久注入证明、任务终态与积分为准。本地强制迟到/重放；staging 对原资源终态后再观察60秒，
没有实际晚到时只能记录观察，不能称为注入了真实晚到回调。

每个场景保存 task ID、hold ID、终态、消费 ledger ID、版本 SHA、mode、injected、
realProviderCalled、最小原 request ID/时序/取消证明与只读对账结果。失败释放原预扣即可，不要求额外
refund 分录。原 media 7.1/7.2 还包含 fal 视频成功产出；本套件实现和本地通过不提前勾选。

只读对账使用同一快照：`sum(credit_ledger.delta) = sum(active credit_grant.remaining) + sum(held credit_hold.amount) - sum(credit_debt.amount)`。active 批次不额外排除已到期而待 Cron 处理的记录，以免制造虚假差异。失败/取消只释放预扣，不要求额外 refund 分录；可花余额的 remaining 已减去 hold，不能再减一次。

## 服务商切换验收（add-media-provider-fallback D11，任务 8.3）

故障套件同一入口（`fault.config.ts`）在原矩阵之后执行以下切换场景，可用 `STAGING_FAULT_SCENARIOS` 只选其中几项。
二级切换（fal → Replicate → kie）由集成测试覆盖，staging 不注入第二级故障。

| 场景 ID | 主模型（专用） | 备用 | 注入 / 条件 | 预期与最小证明 |
|---|---|---|---|---|
| `fal-rate-limited-replicate` | `acceptance-fault-fal-rate-limited-replicate`（fal `fal-ai/flux/schnell`） | `acceptance-replicate-image` | 首个尝试注入 fal 429，不调用 fal | succeeded；尝试 = [fal `rate_limited` 无作业 ID, replicate 有作业 ID]；`realProviderCalled=false`；按主模型 2 积分结算一次、1 个文件 |
| `fal-rate-limited-kie` | `acceptance-fault-fal-rate-limited-kie` | `acceptance-kie-image` | 同上 | 同上，备用为 kie |
| `fal-failover-job-failed-replicate` | `acceptance-fault-fal-failover-job-failed-replicate` | `acceptance-replicate-image` | fal 真实作业被注入服务商侧失败 | succeeded；尝试 = [fal `provider_error` + 真实 request ID, replicate]；已落库回调（若有）只属于 Replicate 作业；fal 旧尝试的晚到回调只返回 200 记日志、不落库，证据记 `lateCallback.observed=false`（只记录观察，不声称已观测到） |
| `fal-failover-unavailable-kie` | `acceptance-fault-fal-failover-unavailable-kie` | `acceptance-kie-image` | 提交前经后台设置页把 kie 移出 `ai.mediaProviders`，主模型注入 429 | failed；只有 fal 一个尝试（无剩余候选时尝试上不记分类，以错误码 `FAL_RATE_LIMITED` 或序列化后的 `MEDIA_GENERATION_FAILED` 佐证）；`input.failover.skipped` 含 kie `unavailable`；预扣全额释放、0 消费；设置在提交后立即恢复原值，证据含停用与恢复的 `setting.updated` 审计 ID |
| `chat-before-stream-failover` | `acceptance-fault-chat-before-stream-failover`（deepseek，按次 2 积分） | `acceptance-failover-text` | 首个输出前注入可切换错误（`rate_limited`） | completed；消息 `usage_checkpoint.servedModelKeys=[acceptance-failover-text]`；定价快照为主模型，按次收 2 积分 |
| `agent-unavailable` | `acceptance-agent-unconfigured`（openai，无故障元数据） | `acceptance-failover-agent-text`（deepseek） | 真实配置：staging `AI_TEXT_EGRESS=direct` 且无 OpenAI 直连端点，主模型构造即 `AI_PROVIDER_NOT_CONFIGURED` | 轮次 completed，`servedModelKeys=[acceptance-failover-agent-text]`，按主模型定价结算；主服务商若实际已配置则明确失败 |

准备条件（缺一即失败，不算通过）：

- 协调者已在 staging 运行时设置 `ai.mediaProviders` 中启用 `fal, workers-ai, replicate, kie`（显式列表），并写入 Replicate / kie 的 secrets（8.1）。
  套件只在 `fal-failover-unavailable-kie` 中临时移除 kie，finally 恢复原值；恢复失败时报错并给出原值，需在后台设置页手动恢复。
  设置跨 PoP 生效最长约 60 秒，staging 保存后等待 65 秒再提交。
- 文本备用默认 OpenRouter `mistralai/mistral-small-3.2-24b-instruct`（OpenAI / Google 模型可能按出口地区返回 403）（staging web 与 jobs 需有 `OPENROUTER_API_KEY` secret，`AI_TEXT_EGRESS=direct` 时直连）；
  需要换服务商时用 `STAGING_FAILOVER_TEXT_PROVIDER` / `STAGING_FAILOVER_TEXT_MODEL` 换成另一家已配置服务商（不能是 deepseek：备用链要求服务商不同）。
- 管理员空间套餐 `features.models` 含所选场景的主模型 key 或 `*`（备用模型不需要权益）；agent 插件已启用。

### 标准参数切换场景（provider-compatible-media-params 5.1 / 5.2）

主模型为完整 fal FLUX schnell 参考模板（`apps/web/src/features/ai/admin-model-params.ts` 的 `fal-flux-schnell`，带 `x-standard`）
加 `x-acceptance-fault: fal-rate-limited`，备用为下文的 `acceptance-std-*-image`（Replicate / kie 参考模板）。
用户按 fal 原生写法提交非默认取值，证明受理时按标准参数换算或跳过。`fal-rate-limited` 注入 429、不调用 fal，因此受理时不强制单张 square，
接受主 schema 合法的取值，张数上限 2（备用会被真实调用）；其余真实调用 fal 的故障模式仍只接受单张 square。证据只记标准参数名与换算后的取值，不记提示词。

| 场景 ID | 主模型 | 备用 | 提交 | 预期与最小证明 |
|---|---|---|---|---|
| `std-aspect-replicate` | `acceptance-fault-std-aspect-replicate` | `acceptance-std-replicate-image` | `image_size=landscape_16_9` | succeeded；尝试 = [fal `rate_limited`, replicate]；`input.failover.candidates` 中 Replicate 候选 `aspect_ratio="16:9"`；按主模型 2 积分结算 |
| `std-aspect-kie` | `acceptance-fault-std-aspect-kie` | `acceptance-std-kie-image` | 同上 | 同上，kie 候选 `aspect_ratio="16:9"` |
| `std-param-unsupported` | `acceptance-fault-std-param-unsupported` | `acceptance-std-kie-image` | `num_images=2`（kie Nano Banana 固定 1 张） | failed；只有 fal 一个尝试；`input.failover.skipped` 含 kie `rejected_input` / `param_unsupported`，`params=["num_outputs"]`；预扣全额释放、0 消费 |

5.2 staging 运行（协调者执行；需先部署含本变更的版本）：

```sh
STAGING_FAULT_SCENARIOS=std-aspect-replicate,std-aspect-kie,std-param-unsupported \
  pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/fault.config.ts --workers=1 --retries=0
STAGING_PROVIDER_MEDIA_SCENARIOS=std-image,std-video \
  pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/provider-media.config.ts --workers=1 --retries=0
```

管理员空间套餐 `features.models` 需含三个 `acceptance-fault-std-*` 主模型（或 `*`）；普通验收用户套餐需含 `acceptance-std-image` / `acceptance-std-video`。

模型生命周期（协调者 2026-11-29）：只有 `acceptance-fault-*` 与故意指向未配置服务商的 `acceptance-agent-unconfigured` 在 finally 停用；
`acceptance-replicate-*`、`acceptance-kie-*`、`acceptance-std-*`（同时是 8.2 真实生成模型或其备用）与文本备用长期保持启用。已有同 key 模型只核对、不覆盖。
原四个媒体切换场景的主模型 schema 只保留 `prompt`，备用为只接受 1:1 的旧验收模型（staging 已有同 key 行，保持不变）；
标准参数规则（provider-compatible-media-params）下备用不必逐字段照搬主模型，新场景改用完整模板，见上节。验收故障对 fal 主尝试强制的 `image_size=square`、`num_images=1` 不再带给备用（修复受理时备用被误判 `rejected_input`）。

本地离线入口（假 fal / Replicate / kie 上游，真实格式签名回调：fal Ed25519、Replicate Standard Webhooks、kie HMAC）同上：

```sh
unset STAGING_URL NEON_READONLY_URL STAGING_ACCEPTANCE_LOCAL
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/fault.local.config.ts
```

本地 globalSetup 在隔离库把 `ai.mediaProviders` 设为四家显式列表（与 staging 一致）；假 Replicate / kie 提交时先重放 fal 首个尝试的签名回调，
要求返回 200 且不改变任务，否则假上游拒绝提交使场景失败。

## Replicate / kie 真实生成（任务 8.2）

独立入口 `provider-media.config.ts`（默认 e2e、smoke 与普通 acceptance 不收集）：普通验收用户各提交一次下列非故障模型与下文两个长期主模型，
验证回调验签、转存（下载字节数一致）、实际服务商与唯一尝试、按快照扣款一次与同快照对账。模型经管理员后台 UI 创建/核对并保持启用；
只重跑部分模型时设 `STAGING_PROVIDER_MEDIA_SCENARIOS`（如 `kie-wan-video`，未知或重复 ID 直接拒绝）。

| Key | 服务商 / 模型 | 参数（最便宜、最短） | 官方价格（核对 2026-11-29） |
|---|---|---|---|
| `acceptance-replicate-image` | replicate / `black-forest-labs/flux-schnell` | 1 张、1:1、png、1 步 | $0.003/张（[模型页](https://replicate.com/black-forest-labs/flux-schnell)、[价格](https://replicate.com/pricing)） |
| `acceptance-replicate-video` | replicate / `wan-video/wan-2.2-t2v-fast` | 480p、81 帧 | 480p $0.05/段（与 fal 视频同为 Wan 2.2 A14B 加速版，[模型页](https://replicate.com/wan-video/wan-2.2-t2v-fast)） |
| `acceptance-kie-image` | kie / `google/nano-banana` | 1:1（`aspect_ratio`；`image_size` 已废弃）、png | 文档未列单价（[文档](https://docs.kie.ai/market/google/nano-banana.md)） |
| `acceptance-kie-wan-video` | kie / `wan/2-2-a14b-text-to-video-turbo` | 480p，`aspect_ratio=16:9`、`enable_prompt_expansion=false`、`acceleration=none`（kie 必填，缺失时返回 code 500） | 480p 一段约 40 kie credits（2026-11-30 实测，[文档](https://docs.kie.ai/market/wan/2-2-a14b-text-to-video-turbo.md)）；原 Seedance V1 Lite 在 kie 侧持续 Internal Error，弃用 |

长期主备（不改 `acceptance-fal-image` / `acceptance-fal-video`）由同一入口经后台 UI 创建/核对并保持启用。
provider-compatible-media-params 5.1 起主备都直接取后台参考模板（带 `x-standard` / `fixedDuration`），使用新 key；
备用先于主模型准备但不单独生成，主模型各做一次正常（无故障）真实生成，证明 fal 主模型直接成功、只有一个尝试、受理时冻结的候选为完整备用链：

| Key | 主模型（参考模板） | 备用（按顺序，参考模板） | 提交 |
|---|---|---|---|
| `acceptance-std-image` | fal / `fal-ai/flux/schnell`（`fal-flux-schnell`，2 积分） | `acceptance-std-replicate-image`（`replicate-flux-schnell`）、`acceptance-std-kie-image`（`kie-nano-banana`） | `image_size=square`、1 张 |
| `acceptance-std-video` | fal / `fal-ai/wan/v2.2-a14b/text-to-video/turbo`（`fal-wan-turbo`，`fixedDuration` 5，3 积分） | `acceptance-std-replicate-video`（`replicate-wan-2.2-fast`，81 帧 = 5 秒）、`acceptance-std-kie-video`（`kie-wan-2.2-turbo`，固定 5 秒） | `480p`、`16:9` |

备用与主模型价格同级（图片 2、视频 3 积分，按次、成功计费）。旧的 `acceptance-failover-image` / `-video`（只含 `prompt` 的简化版）
不再列入任何套件，staging 上的旧行可由协调者在后台停用；定义保留在 `models.ts` 供核对。

普通用户套餐需包含这六个 key（四个备用服务商模型与两个 `acceptance-std-*` 主模型）或 `*`，缺失时脚本给出用户与空间 ID 的准备指引并失败。产出域名不在适配器精确白名单
（Replicate `replicate.delivery`；kie `tempfile/file/static.aiquickdraw.com`）时任务以 `*_INVALID_RESPONSE` 失败，错误信息只含主机名，
脚本报告该主机名后停止；白名单不自动放宽，由协调者核对官方文档后决定是否加入精确主机名。

本地离线入口：`pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/provider-media.local.config.ts`。

## Studio 创作站验收（add-media-studio 10.3）

独立入口 `studio.config.ts`（默认 e2e、smoke 与普通 acceptance 不收集），单 worker、零重试，
`STAGING_ACCEPTANCE_UNATTENDED=1` 时无头。链路如下：

1. 普通验收用户在 `/app/<slug>/studio` 用 `acceptance-fal-image`（2 积分）与 `acceptance-fal-video`（480p，3 积分）各生成一次。
   模型经 `?model=` 选定，参数取 schema 默认值，然后核对结果在创作页显示、扣费一次与账本对账。
2. 在「我的作品」经界面发布视频与图片，作品为待审核。
3. 视频作品：
   - 发布后立即出现在画廊，作品页带 `noindex`，画廊站点地图不含它。
   - 公开媒体 `/media/w/<workId>/<version>` 完整请求 200，`Range: bytes=0-15` 返回 206，`Content-Range` 与文件大小一致。
     随后多次范围请求记录每次的 `cf-cache-status`。
   - 验收管理员在 `/admin/studio` 待审核栏通过。审计写入 `studio.work.approve`，`noindex` 消失，作品进入画廊站点地图。
   - 作者在「我的作品」取消发布。绕过共享缓存的作品页立即 404。
     纯匿名作品页与旧媒体地址在 5 分钟内有界等待 404，每次观察都写入证据。
4. 图片作品：
   - 匿名访客（Turnstile 测试桩）、作者、管理员依次在作品页举报，直到达到 `template.config.ts` 中的
     `plugins.studio.reportHideThreshold`（默认 3，脚本只读取，不修改 staging 配置）。
   - 达到阈值时，作品自动隐藏并递增版本，画廊、作品页与旧媒体地址回源 404。管理员随后在「被举报」栏恢复，审计为 `studio.work.restore`。
   - 可用举报人少于阈值时，证据写明 `path: reported-queue` 与原因。例如 staging 未配置 Turnstile 时匿名举报关闭。
     这时改为在「被举报」栏下架（原因 spam，审计 `studio.work.remove`），再从「已下架」栏恢复。
   - 最后作者取消发布，staging 画廊不保留验收作品。

前置条件：

- 普通验收用户的套餐包含 `acceptance-fal-image`、`acceptance-fal-video`，以及上文「模型设置」的其余 key 或 `*`。
  可用积分至少 30，不足时脚本沿用后台补发；还需要可用存储。
- 两个模型在 staging 已存在且配置与 `models.ts` 一致。脚本只核对，不新建付费模型，缺失时失败并提示先运行普通验收准备。
  显示名可选，脚本按 `display_name` 或 key 核对创作页的选中模型。
- 模板启用 `plugins.studio` 且图片、视频两种模式均开启。staging 部署包含 Studio 迁移。
- 无人值守需要专用验收管理员（见上文「无人值守执行」）。审核操作的 step-up 级别为 `never`，不弹出重新验证。
- `cf-cache-status` 来自本机房 Cache API 命中。配置 `CF_PURGE_TOKEN` / `CF_ZONE_ID` 后，取消发布或隐藏时其他机房也会主动清除。
  未配置时其他机房最长 1 天后过期（[Studio 公开媒体](../06-ai.md#studio-公开媒体)）。脚本请求通常落在同一机房。

执行（从根目录，读取方式同上）：

```sh
set -a
. ./.env.local
. /Users/hxlee/workspace/saas-template/.env.staging-neon
set +a
export STAGING_ACCEPTANCE_UNATTENDED=1
export EVIDENCE_DIR=/Users/hxlee/workspace/saas-template-evidence
pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/studio.config.ts --workers=1 --retries=0
```

重跑与证据：

- 同一 run ID 重跑时，生成按提示词中的固定标记从只读库找回已有任务，不重复付费。
  已写入证据的阶段跳过，未完成的阶段按当前作品状态继续。提交结果不确定时脚本停止，不再次点击，应重跑同一 run ID。
- 多次请求后仍未观察到 `cf-cache-status: HIT` 时，`studio-video-media` 如实记录全部观察值，并标为 `complete: false`。
  用例失败但后续阶段继续执行。重跑同一 run ID 会重新观察该阶段，不伪造命中。
  取消发布或隐藏后旧地址在等待时限内仍未返回 404 时同样失败，并保留观察值。
- 证据写入 `EVIDENCE_DIR/staging-acceptance/<UTC日期>/<run-ID>-studio-*.json`，同 run ID 跨 UTC 日期恢复时先把已有证据复制到当日目录。
  证据只含任务、文件、作品、举报与审计 ID，以及状态、HTTP 状态码、`Content-Range`、`cf-cache-status`、版本号和积分。
  不含提示词、标题、媒体地址签名或邮箱。`studio-summary` 列出各阶段结果。
- 设 `STAGING_STUDIO_REPORTERS`（`anonymous`、`user`、`admin` 的子集，如 `user,admin`）可只用部分举报人，
  用于验证阈值不足时的后台处理路径。

本地离线入口：`pnpm --filter @saas/web exec playwright test -c e2e/staging-acceptance/studio.local.config.ts`。
它沿用 `fault.local.config.ts` 的隔离库、假 fal 上游（签名回调、R2 转存与结算）和本地管理员，覆盖上述整条链路。
本地 Miniflare 只模拟本机 Cache API，`cf-cache-status` 只记录、不要求命中。本地每次默认新建 run ID 与普通用户。
需要验证重跑时，传入同一 `STAGING_ACCEPTANCE_RUN_ID`。

## Chat 与 AI Gateway 核对（待日志读取 token）

脚本对两个 DeepSeek 模型分别完成正常回复、点击停止、流中关闭页面；记录 message/conversation/hold ID、消息 token 数、检查点 token 数、积分和 ledger。关闭页面场景要求尾部在30秒内完成并恢复完整回复；若真实输出超时，此用例失败，应另按长流检查点与10分钟回收器验收，不能把部分回复当成完整成功。staging 停止/关页必须实际发生在仍生成时。

**Gateway 对比 pending**：目前缺少 AI Gateway 日志读取权限 token，脚本不查 Gateway、不推断已通过 <1% 差异要求，也不决定 chat 2.9 的即时查询/延后补差方案。

取得权限后，在 AI Gateway Logs 用证据中的生成开始时间、Provider/model 与独占验收窗口筛选调用。当前请求没有发送带 message ID 的 `cf-aig-metadata`；如果时间窗口有多个候选，关联核验也应保持 pending，后续需经授权补齐关联 ID，不能随意挑选相近记录。唯一关联确认后，记录日志 ID、`tokens_in`/`tokens_out` 和可查询延迟，与 `ai_message.input_tokens/output_tokens` 比较；正常完成输入/输出差异应<1%，超出要调查统计口径。停止/断开场景记录是否具有实际 usage、检查点是否估算、是否受预扣封顶；日志缺 usage 时标为无法比对，不伪造零差异。不要导出 prompts、responses 或完整请求头。官方字段参考 [Gateway 日志详情 API](https://developers.cloudflare.com/api/resources/ai_gateway/subresources/logs/methods/get/)。

服务商报错、超过30秒的关页及回收结算不由本脚本强行制造；用专用代理/模型夹具验证后保存脱敏账本证据。OpenSpec chat 5.1 与 2.9 保持未完成直到真实要求全部验收。

## Admin 人工补充（待用户确认）

脚本只操作专用用户：搜索封禁、解封、模拟并退出、幂等补发25积分、公告修改与恢复；每项保存审计 ID。恢复公告在 finally 中执行；进程被强制中止时，下次从上一次设置变更 audit 的旧值恢复。脚本不输出公告正文。

失败支付回调重放与退款审核由用户确认具体 Stripe Test/PayPal Sandbox 资源后人工执行，不进入脚本。重放前记录 webhook event/payment ID 与状态，通过后台重放，核对平台/本地付款/积分没有重复入账并保存审计 ID。退款审核先确认金额与积分是否可收回，记录申请/payment/refund/audit ID 与供应商状态，复核对应积分账本；不得用真实支付制造测试。按 [支付联通 runbook](p2-payment-integration.md) 操作。

次日检查 metrics 看板的截至时间和专用操作对应积分/任务汇总，保存日期、指标值与审计关联；后台显示不是实时数据，脚本不提前勾选 admin 6.1。

## Sentry 1.2 人工核对

脚本以管理员浏览器同源 POST `/api/admin/observability/sentry-test`，仅记录500状态和 `x-request-id`。503为未启用Sentry，403/404为同源/权限问题，都不是成功发送证据。测试异常可明确再次触发。

按 [Sentry runbook](sentry.md) 等 main 自动发布成功，记录 health 完整SHA。在指定项目查询 `environment:staging release:<SHA> requestId:<ID>`；确认 event ID、dist=web、release、TypeScript函数/文件/行号与源码上下文，并确认事件没有凭据或对话内容。jobs仍需现有Workflow/Queue/Cron真实失败事件核对dist=jobs与源码映射。保存脱敏事件链接/ID及堆栈位置，只有真实上报与source map要求全部通过后由协调者勾选1.2。
