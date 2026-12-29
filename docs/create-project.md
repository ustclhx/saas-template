# 从模板创建项目

在已安装 Node >=22 与本仓库 pnpm 版本的环境中，运行根目录 create-project 脚本。
无参数会询问项目名称、域名、目标目录、默认语言、功能开关与插件。名称采用小写 kebab-case，
域名采用 HTTPS 主机名，语言支持 en、zh。部署目标 `--target cloudflare|selfhost` 默认
为 cloudflare；输出目录 `--output` 默认是当前目录的同级项目目录
（`../<项目名称>`），必须是模板目录之外尚不存在的目录。

非交互生成先预览、再执行。第一步用完整参数加 `--plan` 预览（`--json` 输出 JSON，供 Agent 读取；
`--json` 必须同时给出 `--name` 与 `--domain`，不进入交互）：

```sh
pnpm create-project --plan --json --name acme --domain acme.example --target cloudflare --output ../acme \
  --locale zh --ai text --features blog,waitlist --billing stripe --oauth google
```

第二步核对无误后，以相同参数去掉 `--plan` 和 `--json` 执行（完整生成与自检）：

```sh
pnpm create-project --name acme --domain acme.example --target cloudflare --output ../acme --locale zh \
  --ai text --features blog,waitlist --billing stripe --oauth google
```

预览不建目录、不写任何文件，列出解析后的目标目录、项目名与生成参数（即将写入 `.template-base.json`
的 `params`）、启用的插件及原因（模板默认、`--plugins` 指定或图片 / 视频 AI 自动加入）、跳过的插件及原因、
web 与 jobs 各自需要的绑定（Cloudflare 生产段的有效绑定，含继承的 assets）、要配置的密钥名（与生成的
`PROJECT_SETUP.md` 和根目录 `.dev.vars.example` 是同一份清单）、非敏感变量与 CI secret 名称，以及后续步骤；
只列名称，不含任何值，不运行 git。目标目录已存在、位于模板目录内、上级路径是普通文件或失效链接时，`conflicts` 列出原因、
`ok` 为 false 并以非零状态退出。预览与生成使用同一份解析结果：生成先算出同一计划，有冲突就拒绝，
否则只按计划写入（最终 wrangler 配置也在计划中生成、原样写入），所以两者的目标目录、插件选择、参数和绑定不会不一致。

**Breaking 参数迁移**：旧 `--target ../acme` 改为 `--output ../acme`。旧路径或非法部署目标
会明确失败并提示新用法，不会创建副本。

selfhost 非交互示例（团队工具全关组合）：

```sh
pnpm create-project --name acme --domain acme.example --target selfhost --output ../acme \
  --image-namespace ghcr.io/my-org/acme --ai '' --billing-enabled false \
  --credits-enabled false --marketing false --i18n false --locale zh
```

`--billing-enabled`、`--credits-enabled`、`--marketing`、`--i18n` 接受 true/false，默认 true，
分别写入模板的 billing.enabled、credits.enabled、marketing.enabled、i18n.enabled。
`--billing` 仍为支付 Provider 列表，空列表与关闭模块分别处理。
启用 billing 要求启用 credits。关闭 billing 时，生成器默认关闭 AI 并跳过依赖计费的插件。显式启用 AI 会报错，因为额度依赖套餐。
可以保留 credits 开启并关闭 billing，用于赠送积分；生成清单不要求支付 secret 或 billing seed。
开关写入模板，副本继续使用同一套业务源码。关闭营销后，`/` 转向 `/app`：未登录进入
登录页，已登录进入活跃或个人空间；定价、博客、文档、法律页、增长页面、公开增长 API、
robots 与 sitemap 不加入路由，营销页不预渲染，也不生成营销 OG 图。
关闭 i18n 后只编译 `--locale` 所选语言，所有路径无语言前缀，语言控件隐藏；
账号语言、Cookie 与 Accept-Language 不改变显示语言，`/en/...`、`/zh/...` 返回 404。
已有未接入 Paraglide 的固定文案仍按原页面显示；关闭开关不额外翻译这些文案。
生成器修改 ai.text.enabled 时保留其 thinking、reasoning、failedReplyRefund 等设置。

启用计费时默认开启文本、图片和视频。Stripe、PayPal、Google、GitHub 与 Turnstile 默认开启，
可选功能仅开启 blog。一般列表传空字符串可全部关闭，交互时输入 `-` 可清空列表。
省略 `--plugins` 时，继承源模板 `template.config.ts` 中启用的插件。有可选插件时，交互会列出适用于
所选部署目标的插件，直接回车使用模板默认值。输入逗号分隔的插件 ID 会替换默认选择。`--plugins ''`（交互输入 `-`）
清空选择。`--ai` 含 `image` 或 `video` 时会自动加入 `media`，包括选择为空时。
生成器会跳过部署目标不支持的默认插件，以及依赖的插件或功能未启用的插件，并打印原因。
为 `--target selfhost` 显式选择仅支持 Cloudflare 的插件会在创建目录前报错。
启用 `media` 时，`--media-providers` 接受逗号分隔的服务商 ID，写入 `template.config.ts` 的
`plugins.media.providers`，默认值为 `['fal', 'workers-ai']`。要生成不含媒体能力的项目，请关闭
`image` 和 `video`。若传入显式插件列表，列表也应省去 `media`。见 [媒体配置](06-ai.md#4-图片--视频异步任务)。

`--analytics plausible|off` 选择产品分析：默认 plausible（新词站），长期词站可 off，写入
`features.analytics`。`--plausible-domain` 是该站 site_id（默认项目名），
`--plausible-host` 是共用的自建实例 HTTPS 地址；未提供地址时脚本不注入，配置后才启用，见
[埋点文档](analytics.md)。
新项目不带预发（staging）：线上只有正式环境，上线前的检查在本地演示里做，见 [新站上线卡点](runbooks/launch-gate.md) §0
与「正式环境首次上线核对」。`--staging on` 只供 template-sync 重新生成已有带预发的项目，不作为新项目选项。
`--features guides` 开启答案优先指南页（`/guides`），副本带三类可修改的示例，默认关闭。
`--turnstile false` 关闭 Turnstile，`--multi-tenant true` 启用团队空间，
`--support-email` 设置支持邮箱。完整参数见帮助命令。

生成完成后使用模板锁定版本的 Biome 格式化副本并整理 import；若模板尚未安装依赖，
只通过 pnpm 获取该版本的 Biome。默认随后运行 frozen-lockfile 安装、typecheck 和 test。
自检使用 CI 模式，清除调用者的数据库连接环境变量，只验证单元测试，不访问模板数据库。
`--skip-check` 仍执行格式化，只跳过安装和自检。失败时脚本返回非零状态并保留副本方便排查。

生成内容包含改名的包作用域、Worker / Queue / Workflow 名称、站点品牌、
`template.config.ts`、根目录与 `apps/web` 的 `.dev.vars.example`（`apps/web` 的原样保留模板内容）和 `PROJECT_SETUP.md`。
副本根目录还包含 `.template-base.json`，用于之后采纳模板更新，请将它一起提交到项目仓库。
源模板的 `docs/growth-sources.md` 不随副本复制。首次接入后由新项目生成并维护自己的清单。
记录的字段为 `schemaVersion`（当前为 1）、`repository`（去凭据的 HTTPS origin，无 origin 时为 null）、
`commit`（源模板的完整 40 位 SHA）、`version`（HEAD 上最高的合法 `template-v<SemVer>`
版本，未打模板 tag 时为 null）、`clean`（源工作区是否干净）、`params`（展开默认值的
CLI 参数，键排序、列表去重保序，不包含输出目录）和 `migrations`（副本 journal 中的迁移 tag）。
实际启用的插件与同一部署目标和功能开关下的有效默认值不同时，生成器将其写入 `params.plugins`，
供同步时重建副本。例如，显式清空模板默认启用的插件且未自动加入 `media` 时，记录为 `[]`。
生成器不记录本机源目录、输出目录或 Git 用户信息；参数中的支持邮箱是项目配置的公开联系地址。
源目录不是 Git 仓库时，`repository`、`commit`、`version` 为 null，`clean=false`；
有未提交改动时也标记 `clean=false`，这种来源不能作为可信同步基准。
用已生成副本再次生成时，会重新记录当前源状态，不继承旧记录。
同一源与参数的生成文件列表、内容和权限保持一致；普通文件为 0644、可执行文件和目录为 0755。
Hyperdrive / KV 的部署 ID 使用可识别的占位值，AI Gateway / R2 账号标识保持为空，由部署资源解析补齐。
限流的计数 Worker（`apps/web/wrangler.limiter.jsonc`）随项目改名，与主 Worker 的绑定保持一致；随发布自动创建，不用填 ID。
Queue 名会同步到 jobs 消费者与测试。
FILES 桶按项目改名，R2_FILES_BUCKET 与绑定保持一致；文本模式也保留文件清理 Cron 所需的 FILES 桶。
清单按 AI、支付、OAuth 与 Turnstile 开关列出资源与密钥，并按启用的插件列出所需绑定与密钥。
生成器按插件清单移除未启用插件在 Wrangler 顶层与各环境的绑定。
生成新副本时，Durable Object 迁移会移除停用插件的类，同一迁移 tag 下的其他类继续保留。
关闭 `media` 时会移除它声明的 Workflow 和 Workers AI 绑定，清单也省略媒体服务商与媒体 R2 S3 密钥。
所有插件源码都随副本保留。日后启停插件时，更新 `template.config.ts` 的 `plugins` 键和部署绑定，再重新构建。
密钥模板只包含空值，APP_URL 使用公开默认地址，来自固定的变量名清单；脚本不读取本地真值生成模板。

selfhost 副本复用 `deploy/selfhost/compose.yaml`、配置示例及仓库已有发布/运维材料。
`--image-namespace` 为不含标签的 OCI namespace，默认 `ghcr.io/configure-owner/<项目名称>`，
本版参数校验与现有 GHCR 发布器一致，只接受小写 `ghcr.io/<owner>/<project>`。
必须替换 configure-owner；镜像为 `<namespace>/<service>:<完整40位SHA>`，
`.env.example` 的 `IMAGE_NAMESPACE` 和 `selfhost-publish.yml` 的 namespace 输入默认值同步更新，
trust/publish 的运行时输入表达式保持一致。`selfhost-images.yml` 只读构建与 smoke，
正式发布只使用内置 GITHUB_TOKEN，无需 CF 或服务器凭据。
自己的功能配置必须在 CI 重新构建，不能直接使用模板仓库镜像。
生成副本可继续作为源创建下一项目，namespace 会按下一项目参数重新写入。

`PROJECT_SETUP.md` 的 selfhost 清单包含受限 secret 文件、PG TLS、专用 ingress、
Compose、同 SHA release、health/jobs/heartbeat、兼容回滚、ownership 与双目标备份恢复步骤。
生成器继承 owner 已提供的交付文件；当前部署/回滚入口为 `deploy/selfhost/deploy.sh`，
初始化为 `init-server.sh`，release 打包/校验为 `release/bundle.py`，外部代理为
`compose.proxy.yaml`；配套 Python/防火墙文件一并继承。参考
[部署](runbooks/selfhost-deploy.md)、[初始化](runbooks/selfhost-init.md)、
[release](runbooks/selfhost-release.md) 和 [代理](runbooks/selfhost-proxy.md) runbook。
<!-- template-only:start -->
恢复/drill 材料尚未交付，首次真实 registry 发布与 B/D ownership 签收仍待协调者确认。缺失文件
在清单中标为待交付，不将生成成功当成实际部署或恢复验收通过。
<!-- template-only:end -->
自托管 secret 通过受限文件与对应 `_FILE` 配置，示例值为空；不使用 Cloudflare 凭据。
自托管副本不复制 Cloudflare 正式发布与 Neon 备份 workflow；Cloudflare 副本保留这些通用发布/备份入口，需配置自身资源与凭据。
OAuth/Turnstile 关闭时副本 Compose 和示例同步移除其要求；原模板文件保持不变。

生成器只交付初始化与运行新项目需要的材料：排除模板路线图、并行波次、一次性验收/交接记录、全部历史 change、Phase 0 探针、Orca 生命周期脚本与模板验收 workflow。业务单测/类型检查依赖的本地夹具、脱敏支付回调录制、OpenSpec 主规格及项目扩展技能保留。Neon production runbook 保留建库、受限角色、Hyperdrive、资源、密钥和发布/回滚步骤，资源名随项目改写；只服务预发的工作流、脚本、冒烟用例与 runbook 不复制。混合文档以 `template-only` 注释标明仅供模板维护的部分，派生时删除；指向排除资料的链接改为说明文字。新项目自行建立私有验收记录，证据写入 `EVIDENCE_DIR`，默认落在已忽略的 `test-results/evidence/`。

复制排除各级 `.git`、node_modules、`.env` / `.env.*` 和 `.dev.vars*`（保留 example）、
`.wrangler`、dist、`.turbo`、coverage、构建和测试生成目录、进行中的 `openspec/changes`、
探针 results、image-artifacts/image-set/release-bundle 发布产物、selfhost-release 压缩包、Python缓存、日志和证书私钥，以及各级 secrets/、certs/、.data/、job-owners/ 与 selfhost 的 ownership/owners/、
backups/backup-data/、releases/release-state/、state/.state/ 等运行目录。
无扩展名密码与 owner/release 状态不会复制；`.env.example`、`secrets.example` 和运维脚本保留。符号链接不复制，二进制文件原样保留。
脚本不创建远程资源、不写入密钥；上线前按清单和 [基础设施文档](07-infrastructure.md) 配置，
另行在本地验证数据库迁移、集成测试与端到端流程。

测试使用 Node 内置 test runner，在临时目录验证改名、真值排除、功能清单和路径边界，
无论成功或失败均清理测试目录；不向源树注入测试密钥。

<!-- template-only:start -->
完整副本验证使用 `pnpm test:create-project:verify`，覆盖五种配置：Cloudflare 显式选择 `--plugins studio`（只英文、关闭多语言，
测试写死其他语言会在此失败）或 `--plugins agents`（均连带 `media`）、Cloudflare 关闭计费并清空支付渠道（自动关闭 AI，保留积分；副本的测试须按实际配置断言）、selfhost 默认插件，
以及从 selfhost 副本再次生成的全关组合（计费、积分、营销、i18n、AI 与插件）。各副本检查模板原名称与排除目录，
安装依赖并运行 check、typecheck、单元测试和部署目标的构建。Cloudflare 副本验证无凭据的 production plan 报告缺凭据、
退出 1 且保持已跟踪文件未变。selfhost 默认插件副本配置 `plugins.studio.kinds: ['image']`，验证图片创作与导航，
并检查 Node 产物排除 `agents`。停用 Studio 的副本检查路由与产物中没有 Studio 入口和模块。关闭 AI 的副本检查媒体与
`agents` 执行代码已移除，全关 selfhost 副本另运行 Cloudflare web 构建。矩阵还验证 `--target selfhost --plugins agents`
被拒绝。验收结束后清理临时目录。
独立只读 `selfhost-features.yml` 从真实源生成全关副本、构建镜像并在空卷 Compose 启动，
实际验证 SSR/静态资源、登录/空间、关闭入口、成功 heartbeat 与完整 SHA。
完整副本矩阵单独运行，避免日常边界测试重复安装完整依赖。

<!-- template-only:end -->
生成后先在项目目录运行 `pnpm dev:demo`，不建数据库、不填密钥就能看到全部公开页；`pnpm preview:demo` 看构建后的样子，见 [本地演示](02-project-structure.md#6-不接数据库的本地演示)。
用了 `--skip-check` 时先运行 `pnpm install --frozen-lockfile`。登录、后台与付款等功能要按下面的步骤接好数据库。

新库初始化时，先以 migrator 应用已有迁移，再将新库 app 连接通过进程环境传给
`pnpm billing:seed`（变量名为 `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`）。
这条命令只写套餐示例，不调用支付服务；billing.enabled=false 的项目跳过 seed，
AI 关闭且积分模块可按需保留。仅清空支付 Provider 列表时 billing 仍开启，仍需套餐初始化。
首次 seed 的 `free.features.models=[]`，不开放任何 AI 模型。按以下顺序完成首次运行：

1. 为 web 配置可选 `BOOTSTRAP_ADMIN_EMAILS`：线上使用 Worker secret（在 apps/web 执行
   `pnpm exec wrangler secret put BOOTSTRAP_ADMIN_EMAILS --env production`，通过 stdin 录入）；
   自托管填部署目录的 `.env`；本地填 `apps/web/.dev.vars`。逗号分隔，去除两侧空白并忽略大小写；模板保持空值。
2. 用名单账号登录。邮箱必须已验证且账号未封禁；用 Google 登录且Google 返回 `email_verified=true`，且邮箱是 `@gmail.com` / `@googlemail.com`，或 ID token 的 `hd`（Workspace 托管域）与邮箱域名一致时可直接提升；
   其他账号（邮箱密码、GitHub、非 Gmail 且没有匹配托管域的 Google 账号）先在「个人资料与安全」页完成验证（站点须已接通实际发信），再访问后台。已有账号重新登录也会检查并提升。
3. 在 `/admin/models` 创建模型，然后到 `/admin/billing/plans` 为用户生效套餐（新用户通常为 free）
   多选模型 key 或 `*`（全部模型）并保存。仅新增模型或发积分仍不足以授予调用权限。

套餐页只编辑模型授权，其他权益和价格原样保留；不存在的历史 key 会警告并保留，允许主动移除。
权限在下一次请求生效。重跑 `billing:seed` 保留既有 `features.models`（包括空列表），
其他示例配置仍按 seed 更新。不要为快速验收改模板 free 默认策略。

未配置或空名单会禁用自动提升；移除邮箱不会自动撤销已授予的 admin。
需要撤权时先移除名单，再由运维显式修改数据库中的平台角色（当前后台不提供角色修改入口），否则下一次登录会再次提升。
提升写入 `admin.user.bootstrap` 审计。真实邮箱不要写入代码、文档、PR 或日志。
`BOOTSTRAP_ADMIN_EMAILS` 不放在 wrangler vars 中；现有部署流水线只部署 Worker，
不写入或替换此 secret。

## Cloudflare 部署

新项目线上只有正式环境。顺序是：三份独立 Demo 方案合并定稿 → 交项目协调者排期，按定稿开发本地 Demo → 本地演示验收通过（都见[上线卡点](runbooks/launch-gate.md) §0）→ 首次创建正式资源 →
在 `RELEASE_PHASE=testing` 下首次正式发布 → 按「正式环境首次上线核对」逐条核对 → 改为 `live`。

1. 在项目根目录先运行只读计划。将目标账号的 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID` 提供给当前进程。

   ```sh
   pnpm deploy:resources --env production
   ```

   plan 列出各绑定的来源、期望名称与缺项。KV 按 Worker 的项目名前缀和环境后缀命名，例如 `acme-cache-production`；
   R2 桶和队列（含死信队列）沿用配置中的名称。同一账号下每个项目使用不同前缀，确认按名称找到的资源归属后再部署。
   全部资源就绪时 plan 写出两份 Git 忽略的 `apps/*/wrangler.deploy.json`。缺凭据或缺资源时退出 1。

2. 按 [production-neon](runbooks/production-neon.md) 建库、受限角色与两个 Hyperdrive 配置（§2–§3a）。核对计划后，
   由维护者在本机用有写权限的令牌运行 `pnpm deploy:resources --env production --apply --allow-production`
   创建缺失的 KV、R2 桶和队列；启用了第三方登录的，先在 `apps/web` 目录用 `wrangler secret put <名称> --env production`
   录入它的密钥，命令在创建前会核对名称，缺了就停下。提供 `HYPERDRIVE_APP_URL` 并加 `--create-hyperdrive` 时一并创建 Hyperdrive。
   正式发布流水线只查找、不创建，缺资源会在构建前失败。
   在 `apps/web/wrangler.jsonc` 的 `env.production` 填写 `APP_URL`、所选功能需要的 `TURNSTILE_SITE_KEY` 和 `AI_GATEWAY_ID`，
   以及主 Worker 的运行位置 `placement`：按数据库所在地区从 `scripts/deploy/placement-regions.json` 取，表里没有该地区时先按 [主 Worker 的运行位置](07-infrastructure.md) 实测，占位值不改会在发布前停下。
   自定义域名的 `routes` 填在 `apps/web/wrangler.front.jsonc` 的 `env.production`。
   [Hyperdrive](https://developers.cloudflare.com/hyperdrive/get-started/) ·
   [Hyperdrive 创建权限](https://developers.cloudflare.com/api/resources/hyperdrive/subresources/configs/methods/create/) ·
   [自定义域名](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) ·
   [Turnstile](https://developers.cloudflare.com/turnstile/get-started/) ·
   [AI Gateway](https://developers.cloudflare.com/ai-gateway/get-started/)（2026-11-26 核对）

3. 在 GitHub `production` environment 配置项目的部署和迁移凭据（`PROJECT_SETUP.md` 列出名称），流水线令牌只需读取资源。
   上线前定好生产主域：核对 `apps/web/wrangler.jsonc` 生产段 `vars.APP_URL` 是 `https://<生产主域>`（生成时按 `--domain` 写入，
   主域不同就改）；把 `apps/web/wrangler.front.jsonc` 生产段 `routes` 的 `configure-production-domain.invalid` 改为生产主域并保留 `custom_domain: true`
   （裸域、www 或其他自有域名可以各加一条；`apps/web/wrangler.jsonc` 不写 `routes`）；把 `.github/workflows/deploy-production.yml` 的 `PRODUCTION_URL` 改为同一个
   `https://<生产主域>`。两处地址都要逐字写成 `https://<小写主机名>`，不带末尾斜杠、端口、路径、问号、井号或末尾点；`routes` 的域名同样小写、
   不带末尾点。生产发布第一步（`scripts/production/check-production-domain.mjs`）会检查，不合格会在迁移前失败并给出应写成的样子。
   按 `PROJECT_SETUP.md` 分别配置 web 和 jobs 的 Worker secrets、`SENTRY_DSN` 与发件设置。
   CI 将完整提交 SHA 用于 `APP_VERSION` 和 Sentry release，Sentry 上传凭据仅用于 source map。 [Sentry runbook](runbooks/sentry.md)
   [KV 创建权限](https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/methods/create/) ·
   [R2 创建权限](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/create/) ·
   [Queues 创建权限](https://developers.cloudflare.com/api/resources/queues/methods/create/) ·
   [Hyperdrive 读取权限](https://developers.cloudflare.com/api/resources/hyperdrive/subresources/configs/methods/list/)（2026-11-26 核对）

4. 把仓库变量 `RELEASE_PHASE` 设为 `testing`，对 main 上已通过 CI 的提交推送 `v*` tag，审批后流水线迁移并发布 jobs、web。
   首次部署的数据库迁移完成后，按启用功能运行 seed 并配置后台模型授权，再按 [上线卡点](runbooks/launch-gate.md)
   「正式环境首次上线核对」逐条核对，全部通过后改为 `live`。发布与回滚见 [production-neon §7](runbooks/production-neon.md#7-发布与回滚)
   与 [基础设施文档](07-infrastructure.md) §5。

<!-- template-only:start -->
模板仓库自身保留预发：main CI 通过后自动发布 staging（流水线在迁移前运行 `pnpm deploy:resources --env staging --apply`
创建缺失资源），正式发布与模板发版都要求同一提交预发成功。预发的建库与 Hyperdrive 见 [staging-neon](runbooks/staging-neon.md)。

<!-- template-only:end -->
上线前按 [成本基线](runbooks/production-neon.md#4-项目设置与预算) 配置：Neon 0.25–1 CU、production reduced Cron、扫描路径 WAF 规则，且不做高频健康轮询。

<!-- template-only:start -->
2026-10-12 临时 `saas-smoke` 部署验收已通过，临时云资源与本地副本已清理，
脱敏状态、ID 与界面观察见 6.1 证据（私有证据库 `saas-template-evidence:create-project/2026-10-12/acceptance.json`）
及 资源清单（私有证据库 `saas-template-evidence:create-project/2026-10-12/resources.md`）。
临时 jobs 删除前需先移除其两个 Queue consumer，否则 Cloudflare 会拒绝删除 Worker；
限流 namespace 为 Worker 绑定内的独立整数标识，清理时随临时 Worker 移除绑定。

<!-- template-only:end -->

## 首次部署后的增长接入

启用了营销站的新项目，在 `create-project` → `deploy:resources`（Cloudflare）→ 首次部署成功后，按 `PROJECT_SETUP.md` 在本机先运行 `pnpm growth:provision` 查看计划，确认后加 `--apply`（只对项目实际有的环境运行）。自托管项目按清单用 `--env production --app-url <已部署的 HTTPS 地址>` 指定目标。

清单列出各数据源所需的本机钥匙串条目，包括按新项目名生成的数据库连接和管理员令牌条目。若仓库名与生成时的项目名不同，核对命令输出的实际项目名及条目后缀。首次接入后审阅并提交 `docs/growth-sources.md`。

自动接入不可用时，按清单在 GSC 验证网域、在 Bing 从 GSC 导入或手工验证，再核对两边都收到了本站的 `/sitemap.xml`。Plausible 和 pvuv 也有后台操作指引。 [增长接入手册](runbooks/growth-provision.md) · [Google 网域验证](https://support.google.com/webmasters/answer/9008080?hl=en) · [Bing 添加与验证](https://www.bing.com/webmasters/help/add-and-verify-site-12184f8b)（2026-12-02 核对）

新站放开收录或对外发布前，按[新站上线卡点](runbooks/launch-gate.md)逐条核对（先由三个模型各出一份 Demo 方案并经主人定稿，交项目协调者排期后再按定稿做本地 Demo，验收通过后才上生产）。

### 更新日志页

长期变现站与后续新首站必须有公开的 `/changelog`，让访客和 AI 看到产品一直在更新。模板不默认带这一页，用现有内容和 `new-static-page` 技能加：

1. 在 `apps/web/content-collections.ts` 照 `legal` 的写法加一个 `changelog` 集合，每种语言一份 `apps/web/content/changelog/<语言>/index.mdx`，写明标题、描述和 `updatedAt`；按日期倒序，一次更新一小节。
2. 按 `new-static-page` 技能加 `/changelog` 页面：在 `apps/web/src/features/seo/pages.project.ts` 登记（`titleMain`、`parent: '/'`、`lastmod` 取 `updatedAt`），它就会进站点地图和 `llms.txt`；把 `/changelog` 加进 `apps/web/src/features/marketing/prerender.ts` 的预渲染范围，页脚放一个链接。
3. 只写真实发生过、用户感觉得到的更新，写清日期和变化；没有更新就不写，不补编历史。

同时在 `template.config.ts` 的 `app.sameAs` 填官方社媒、GitHub 等主页的完整网址，见[上线卡点 §1](runbooks/launch-gate.md#1-爬虫与搜索全链路)。

## 采纳模板更新

同步脚本以目标版本的模板为准，不运行项目里的旧副本。先克隆目标版本，再对项目执行同步：

```bash
git clone --branch template-v0.3.0 https://github.com/ustclhx/saas-template /tmp/template
node /tmp/template/scripts/template-sync.mjs sync --project . --to template-v0.3.0
```

- `--to` 指定版本 tag、分支或提交，缺省为最高版本的 `template-v*` 发布；没有模板发布时退回模板默认分支，并在报告中注明。未指定 `--to` 时报告在目标后标明「默认」；目标提交没有发布 tag 时报告标明「目标未发布」，基准记录的 `version` 写 null。
- `--branch <名称>` 指定本地同步分支，默认使用 `template-sync/<目标短 SHA>`。首次同步时创建该分支。未完成时切到该分支并保留原 `--branch` 和 `--to` 参数续跑。同步完成后，仍可显式指定原分支和更晚的目标，前提是该分支相对项目 `main` 或 `origin/main` 只包含模板同步提交。
- `--template` 覆盖 `.template-base.json` 中的仓库地址，可以是本地路径。
- `--skip-migration <模板迁移 tag>` 可重复：项目有意删除了某些表时，跳过依赖它们的模板迁移。跳过的迁移不移植，但登记为已处理，以后不会再出现；请自行确认项目代码不依赖它。
- `--verify-db <URL>` 指向一个空的隔离库：先执行项目已有迁移，再执行移植的迁移，确认增量路径会执行全部移植迁移。未提供时报告标为跳过。
- `--confirm-deployed <版本号>` 可重复，声明该模板版本已部署且线上健康，用于越过升级说明的 `requiresDeployed` 边界。
- `--skip-verify` 只供同步工具自身的测试使用：仍完成合并与迁移移植，但不更新基准记录，并以非 0 退出。

开始前，同步会检查基准记录是否有效且 `clean=true`、工作区是否干净（含未跟踪文件）、模板是否可克隆，以及基准与目标提交是否都存在。任一项失败都会直接退出，项目分支和文件保持原样。显式续同步要求目标晚于已记录的基准；通常基准与目标相同时报告「已是最新」并以 0 退出。缺少记录时，先做基准推断。

同步过程：

1. 用基准提交和目标提交各自的生成器，按记录的参数各生成一份副本。已记录的插件选择也参与重建，未启用插件的源码照常合并。支持格式化的生成器也会格式化同步参照。旧版基准保留当时的生成结果，因此首次同步到支持格式化的版本会带入格式调整，可能与项目同一行的修改重叠。
2. 在同步分支上逐个文件做三方合并。迁移目录、`.template-base.json`、`PROJECT_SETUP.md`、`pnpm-lock.yaml` 和项目自有的 `docs/growth-sources.md` 不参与合并。项目自有扩展只在首次生成或由模板新增时交付，生成时同步改名，之后由项目自行维护。模板删除的文件不会从项目中删除，只在报告中列出（没改过的旧闸门除外，见下文）。
3. 模板新增的迁移追加到项目迁移序列末尾，见 [迁移约定](02-project-structure.md#4-编码约定)。模板改动或删除了已发布的迁移时，同步停止。
4. 任一 `package.json` 有变化时，先 `pnpm install --no-frozen-lockfile` 重新解析锁文件，再用 `--frozen-lockfile` 确认；随后检查 `drizzle-kit generate` 无变化，再运行 `pnpm typecheck` 和 `pnpm test`。工具以 CI 模式、清除数据库连接串运行测试，只验单元测试。同步后要在本地跑集成测试时，按[本地集成测试数据库](02-project-structure.md#5-本地集成测试数据库)为同步目录准备空的隔离库。
5. 全部通过后，在同步分支上提交基准记录的更新。工具不会推送，也不会合并。

**首次同步到带前置 Worker 的版本**（Cloudflare 项目，`scripts/template-sync/front.mjs`）：合并前先把项目写在主 Worker（`apps/web/wrangler.jsonc`）各环境的 `routes`
连注释搬到前置（`apps/web/wrangler.front.jsonc`），主配置里不再保留；前置绑定改成项目实际的主 Worker 名称，`account_id` 一并带上。主 Worker 的 `workers_dev`、`preview_urls` 一律改为 `false`，原来开着的会写进报告；`placement` 写过的保留。以后的同步按普通合并保留前置里项目写的值。写入中途失败时停在同步分支、不还原任何文件，原分支不变；按打印的步骤恢复后重跑。

只自动搬一种写法：`env.staging`、`env.production` 的 `routes`，每条都是 `{ "pattern": "<主机名>", "custom_domain": true }`。下面几种在建同步分支之前一次列全并停下，不改任何文件，按提示改好、提交后重跑：

- 顶层写了 `routes`，或任何一层写了 `route`；
- `routes` 里有普通路由（带路径、通配符、`zone_name` 等）；
- 有 staging、production 以外的环境，或缺少模板带的环境；
- 项目已有自己的 `apps/web/wrangler.front.jsonc`；
- 搬完核对不符，例如 `AUTH_NEAR_DB` 绑定与 `placement` 的地区并存（在该环境写 `"placement": { "mode": "off" }`，保留绑定，提交后重跑）。

没有真实域名的环境（如预发还在用 `workers.dev`）保留占位值，报告的「注意」会列出，切换前要填。
项目已有自己的 `apps/web/src/front/project.ts` 时内容不变。旧闸门 `apps/web/src/server/project-gate.ts` 没改过的自动删除，这是删除文件的唯一例外；改过的列为冲突「需人工迁移」：
把规则搬到 `apps/web/src/front/project.ts`、删除旧文件并提交后重跑。

如果旧项目的自有扩展仍引用模板作用域，例如 `fonts.project.ts` 中的字体类型导入，
同步会保留该文件，需在项目里将引用改为自己的作用域。

报告默认写到 `<项目 git 目录>/template-sync/<目标短 SHA>.md`，不进入仓库，路径会打印在终端。报告包含：

- 冲突文件及原因；
- 模板已删除、项目中保留的文件（标明项目是否改过）；
- 已应用的变更；
- 移植的迁移（原 tag → 新 tag）与已跳过的迁移；
- 按版本顺序排列的升级概要、说明链接，以及按基准参数过滤后的「必须执行的动作」待办；
- 说明中的迁移清单与实际处理的迁移（包括主动跳过的迁移）不一致、或缺少升级说明时的警告；
- 锁文件中版本变化的包；
- 各项验证结果；
- `PROJECT_SETUP.md` 的变化：只列出，不写入项目。

**冲突处理**：冲突文件保留冲突标记，留在同步分支的工作区，不提交；这时跳过依赖安装、迁移移植和验证，基准记录不变。「项目已删除、模板修改了的文件」也算冲突，项目一侧保持原样，由使用者决定保留还是删除。模板删除的文件不算冲突：确认项目不再使用后自行删除并提交，仍在使用的今后由项目自己维护。模板只改了已发布迁移的整行注释时不会停止同步，报告单列这些迁移。逐个解决并提交后，在同步分支上用原参数再运行一次（包括已指定的 `--to` 和 `--branch`）。工具会继续迁移移植、验证和基准更新。验证失败时也一样，修复、提交后重跑即可，已移植的迁移会沿用，不重复追加。

**按版本分段同步**：同步读取目标树中的 [升级说明](upgrades/README.md)，依版本顺序汇总，后续对旧说明的勘误也会生效。动作的适用条件来自基准记录的 `params`：列表参数表示包含该值，多个条件必须全部满足。基准位于两个版本之间时，第一份说明会提示「部分动作可能已随基准完成，需逐项核对」。

如果目标区间内的升级说明声明了 `requiresDeployed: N`，工具会先将目标截断到 N，并提示先部署 N，再继续同步。例如从 0.2.0 升至 0.4.0，而 0.4.0 要求先部署 0.3.0：

```bash
node /tmp/template/scripts/template-sync.mjs sync --project . --to template-v0.4.0
# 审阅并采纳同步分支，完成 0.3.0 部署，确认线上健康后再运行：
node /tmp/template/scripts/template-sync.mjs sync --project . --to template-v0.4.0 --confirm-deployed 0.3.0
```

`--confirm-deployed` 是使用者的部署声明，工具不会替你部署或检查线上环境；有多个边界时逐段完成并重复传入已部署版本。

**已有项目没有基准记录**可用 `infer-base` 从项目首个提交的树还原生成参数，包括 `template.config.ts` 中 `plugins` 的键，再在模板 main 的首父提交历史中逐一生成候选副本。默认时间窗为项目首个提交前后各 3 天，可指定日期范围。
若生成提交保留非媒体插件清单，推断会将静态读取的插件列表（含空列表）写入基准。重建时使用该列表，避免继承候选模板不同的默认选择。

```bash
node /tmp/template/scripts/template-sync.mjs infer-base --project . --since 2026-10-16 --until 2026-10-20
# 无法还原的参数按提示补齐，例如：
node /tmp/template/scripts/template-sync.mjs infer-base --project . --param media-providers=fal,workers-ai
# 审阅候选和参数后，明确指定候选完整 SHA 才会写入：
node /tmp/template/scripts/template-sync.mjs infer-base --project . --write <候选完整SHA>
```

推断默认使用脚本所在的模板仓库，`--template <URL|路径>` 可覆盖来源；`--param key=value` 可重复。cloudflare 项目找不到镜像 namespace 时沿用生成器默认值 `ghcr.io/configure-owner/<项目名称>`，来源标为生成器默认。输出包含参数及来源、分数最低的前 5 个候选（SHA、日期、标题、差异行数和差异最大的 5 个文件）。评分只统计生成副本中存在的路径，项目独有文件单独列出，`.template-base.json` 不计分。候选超过 `--threshold <行数>`（默认 50）时拒绝写入；没有 `--write` 时仅展示结果。写出的记录包含候选发布版本和生成副本的迁移 tag，工具不提交到 Git，请审阅后自行提交。

## Agent Skills

Codex 使用项目内的 `.agents/skills/`，Claude 使用 `.claude/skills/`。
在项目根按技能名发起请求，例如 Codex `$quick-start`、Claude `/quick-start`；
也可直接要求 agent 阅读对应 `SKILL.md` 执行。生成副本会一起继承技能并改写包 scope。

| 技能 | 用途 |
| --- | --- |
| [quick-start](../.agents/skills/quick-start/SKILL.md) | 收集项目名、域名、部署目标、功能与语言，非交互生成、自检、本地 PG/管理员与首个 AI 调用 |
| [deploy-cloudflare](../.agents/skills/deploy-cloudflare/SKILL.md) | 新环境资源/绑定/secret 名称预检，迁移、发布、health SHA 与管理员；支持 `--env/--domain/--admin-email` |
| [deploy-selfhost](../.agents/skills/deploy-selfhost/SKILL.md) | 空白主机、GHCR 同 SHA image-set/bundle、部署与 health、兼容回滚和备份恢复入口 |
| [new-page](../.agents/skills/new-page/SKILL.md) | admin/app 路由、类型化 Server Functions、表格/表单、导航和 i18n |
| [new-module](../.agents/skills/new-module/SKILL.md) | 复用现有表与领域模块，租户服务、鉴权入口、运行时设置与积分边界 |
| [new-static-page](../.agents/skills/new-static-page/SKILL.md) | 多语言营销/法务 MDX 或静态路由、SEO、sitemap 与预渲染 |
| [add-ai-model](../.agents/skills/add-ai-model/SKILL.md) | 后台模型编辑器、参数 schema/定价/套餐授权；必要时新增 Provider |
| [configure-feature-model](../.agents/skills/configure-feature-model/SKILL.md) | 为上线功能经 Admin MCP 配置模型、核对解析来源并验收 |
| [security-scan](../.agents/skills/security-scan/SKILL.md) | 工程检查、敏感路径与凭据扫描、鉴权/注入/账本等 diff 审查 |
| [template-sync](../.agents/skills/template-sync/SKILL.md) | 衍生项目采纳模板更新：版本区间与升级说明预检、本地分支三方合并、迁移移植与验证、基准推断、UI 截图对比 |
| [ui-design](../.agents/skills/ui-design/SKILL.md) | 是否需要设计稿的判断、衍生项目视觉方向（brand.css / 多站点）、Design 画布状态矩阵与确认、离线副本与 OpenSpec 记录 |

示例：`$quick-start 创建 acme，目标 selfhost，默认中文，关闭计费和 AI`；
`/deploy-cloudflare --env production --domain app.example.com --admin-email <管理员邮箱>`；
`$new-page 新增 app 通知列表`。管理员真实邮箱与 key 只填受限配置，不进入提交或公开报告。

部署技能默认只读预检与本地 dry-run；列出具体动作清单并确认后才创建资源、
写配置/secret、迁移或发布。<!-- template-only:start -->模板共享 staging 继续只由 main 自动发布。<!-- template-only:end -->
quick-start 的生成/安装/typecheck/unit 与本地/外部验收分开报告：
缺凭据的 AI、邮件、支付和部署保持待验收，dry-run 不代表部署成功。

<!-- template-only:start -->
维护时编辑 `.agents/skills/<name>/SKILL.md` 后复制到 `.claude` 同名路径，
新技能两份逐字节一致，不用符号链接（生成器不复制符号链接）。提交前核对：

```sh
for skill in quick-start deploy-cloudflare deploy-selfhost new-page new-module new-static-page add-ai-model configure-feature-model security-scan template-sync ui-design; do
  cmp ".agents/skills/$skill/SKILL.md" ".claude/skills/$skill/SKILL.md" || exit 1
done
```

现有 OpenSpec 技能保留各 agent 的调用语法差异，不纳入此复制命令。
<!-- template-only:end -->
