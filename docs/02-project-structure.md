# 02 · 项目结构与约定

## 1. Monorepo 目录

```
saas-template/
├─ apps/
│  ├─ web/                        # TanStack Start，部署为前置 Worker 与主 Worker
│  │  ├─ src/
│  │  │  ├─ front/                # 前置 Worker：唯一公开入口；project.ts 是项目自有的闸门与响应钩子
│  │  │  ├─ routes/               # 文件路由
│  │  │  │  ├─ (marketing)/       # 首页、定价、博客、法律页（尽量预渲染）
│  │  │  │  ├─ (auth)/            # 登录、注册、找回密码、邀请接受
│  │  │  │  ├─ app/               # 登录后的应用区（/app/$slug/...，个人空间也有 slug）
│  │  │  │  ├─ admin/             # 平台管理后台
│  │  │  │  └─ api/               # HTTP 接口：auth、webhooks、ai、public v1
│  │  │  ├─ components/           # 页面级组件
│  │  │  ├─ features/             # 按功能组织的 UI + server functions
│  │  │  │  ├─ billing/  ai/  workspace/  settings/  admin/ ...
│  │  │  ├─ server/               # 仅服务端：上下文、中间件、鉴权守卫
│  │  │  ├─ lib/                  # 前端工具
│  │  │  └─ styles/
│  │  ├─ content/                 # MDX：博客、文档、法律页
│  │  ├─ messages/                # Paraglide 文案，按功能拆分：<locale>/<feature>.json
│  │  ├─ messages-admin/          # 后台文案（单独的工程，固定 en、zh）：{en,zh}/<feature>.json
│  │  ├─ .dev.vars.example       # 本地认证模板；支付配置使用根目录 .env.example
│  │  ├─ wrangler.front.jsonc    # 前置 Worker：公开域名（routes）只写在这里
│  │  ├─ wrangler.limiter.jsonc  # 计数 Worker：限流的 Durable Object，没有公开入口（入口 src/limiter）
│  │  └─ wrangler.jsonc          # 主 Worker：绑定、vars 与运行位置（placement），没有公开地址
│  └─ jobs/                       # 纯 Worker：Workflows / Queue 消费者 / Cron
│     ├─ src/
│     │  ├─ workflows/ai-media.ts
│     │  ├─ queues/email.ts  events.ts
│     │  ├─ cron/credits-expire.ts  subscription-grants.ts  holds-sweep.ts  reconcile.ts  cleanup.ts
│     │  └─ index.ts              # 导出 fetch/queue/scheduled + Workflow 类
│     └─ wrangler.jsonc
├─ packages/
│  ├─ config/                     # template.config.ts 类型与默认值、env schema
│  ├─ db/                         # Drizzle schema、迁移、createDb()、scoped 查询
│  ├─ platform/                   # 目标中立能力契约、显式 cloudflare/node 入口
│  ├─ auth/                       # Better Auth 实例工厂与插件配置
│  ├─ billing/                    # PaymentProvider 接口 + stripe/ paypal/ 实现
│  ├─ credits/                    # 积分：grant / hold / capture / release / expire
│  ├─ entitlements/               # 套餐权益判断 can()
│  ├─ ai/                         # 文本模型注册、MediaProvider 接口 + fal/ 实现
│  ├─ storage/                    # R2 封装、预签名上传、SSRF 安全下载
│  ├─ email/                      # React Email 模板 + 发送接口
│  ├─ ui/                         # 共享组件与设计 token（Fluid/Radix），规范见 design-system.md
│  ├─ evals/                      # 提示词评测命令行（pnpm eval:prompts）与示例套件，仅根目录依赖
│  └─ shared/                     # 通用类型、错误、id 生成、时间工具
├─ plugins/<id>/                  # 构建期插件，包含清单、路由和各部署目标的入口（见 plugins.md）
├─ evals/                         # 项目自有的提示词评测套件 evals/<suite>/（模板不交付文件）
├─ infra/
│  ├─ postgres/                   # VPS 上的 docker-compose（PG + cloudflared + WAL-G）
│  └─ local/                      # 本地开发 docker-compose
├─ docs/
├─ .template-base.json          # 生成副本的模板提交、版本、参数与已包含迁移；需提交
├─ .env.example                 # 本地支付配置模板（只含键与占位符）
├─ .env.local                   # 本地真值，已 gitignore
├─ biome.json  package.json  pnpm-workspace.yaml  turbo.json
└─ CLAUDE.md / AGENTS.md          # AI 编码助手约定
```

**依赖方向**由 `pnpm check:deps`（`scripts/check-deps.mjs`）检查 manifest 与源码：

- `apps/*` 可依赖 `packages/*`；packages 不依赖 apps。
- 核心通过生成文件接入插件，插件之间通过 `requires.plugins` 声明依赖。入口、平台别名与测试规则见 [插件依赖边界](plugins.md#依赖边界)。
- `shared` 不依赖其他内部包；`config` 仅可依赖 shared；`db` 仅可依赖 shared/config。
- `platform` 仅可依赖 shared/config/db；config/db 不反向依赖 platform。业务包与 apps 可依赖 platform，业务包之间允许互相依赖，检查器没有规定它们的总顺序。
- `@saas/evals` 只允许根 `package.json` 依赖：任何 app 或 package 的 manifest 与源码（含测试）都不得依赖或引用它，评测工具不进入 Worker 与自托管运行时。说明见 [AI §3「提示词版本与评测」](06-ai.md#提示词版本与评测add-prompt-evals)。
- React 仅允许用于 `ui`。`email` 用 React Email 在服务端渲染邮件，可依赖 React / React DOM / React Email（`react-email`、`@react-email/*`），但不依赖 ui；其他包依赖 React Email 同样视为依赖 React。
- 交互原语、动效与图标库（`radix-ui`、`motion`、`lucide-react`、`class-variance-authority` 等）只允许 `ui` 依赖，`@radix-ui/*` 拆分包全局禁止；apps 只经 `@saas/ui` 使用组件。页面颜色与尺寸取设计 token，由 `pnpm check:ui` 检查。分层、token 三层（基线 → 预设 → 项目 `brand.css`）、模板与衍生项目的文件归属见 [设计规范](design-system.md)。

**平台导入边界**：业务通过 platform 中立入口访问平台能力。检查器解析 apps/packages 下的源码（含 test/probe/e2e，排除依赖和构建产物），识别静态 import、export from、动态 import、require 和 type import。`cloudflare:workers` / `cloudflare:workflows` 仅允许在 `packages/platform/src/cloudflare/**`；显式 app composition entry 只允许 `cloudflare:workers`。目标测试夹具按文件与模块名明确登记，`cloudflare:test` 只向这些夹具开放，不按目录或 `.test.ts` 后缀豁免。

入口与测试夹具清单位于 [`scripts/check-deps.rules.json`](../scripts/check-deps.rules.json)。A 4.6 已删除 `transition` 及其检查器豁免逻辑，业务导入不再有过渡额度。CF 环境校验、环境校验失败时的定价页装配与 Sentry 装配位于 web 的 `server/cloudflare/`，作为明确的 composition 辅助入口登记；绑定声明与仅含目标类型的夹具也逐文件登记（空模块列表不授权平台导入）。新增目标入口或测试夹具时只登记确切路径与所需模块，不扩大业务例外。CF/Node 适配器子入口（含相对路径）也仅向对应目标目录、明确入口和目标夹具开放；跨包相对导入同样执行基础包依赖方向检查。

平台能力的具体 API、CF 装配和 B 交接见 [平台能力与交接](platform-capabilities.md)。

### 项目自有扩展文件

模板只创建一次的文件（文件名多带 `.project.`）属于衍生项目：模板之后不再修改（`scripts/template-release.mjs`
的 `projectOwnedFiles` 检查），生成器与 template-sync 都不覆盖项目已有的版本（`scripts/template-sync/merge.mjs`
的 `projectOwnedPaths`）。项目在这些文件里接管模板行为，template-sync 更新引用它们的模板文件时不会产生冲突。
各领域的文件见对应文档（分享卡片、设计规范、SEO 内链、运行时设置、功能模型等）。以下列出请求入口、兜底页面、后台重新验证和 Studio 的扩展。

<!-- cloudflare-only:start -->
**项目闸门与最终响应** `apps/web/src/front/project.ts`：前置 Worker（`src/front/index.ts`，Cloudflare 上唯一的公开入口）的两个钩子。
`gateProjectRequest(request, env, config)` 在查找预渲染页之前调用（用不到 `config` 可以不写），返回值：

| 返回 | 行为 |
|---|---|
| `Response` | 直接返回，不再查静态文件与主 Worker；补安全头（HTML 按内联脚本哈希补 CSP）与请求 ID |
| `Request` | 只用于查找静态文件的改写请求（如多站点按 Host 把 `/about` 改为 `/sites/b/about`）；未命中时主 Worker 收到的仍是原始请求 |
| `undefined` | 不处理，沿用模板流程（默认实现） |

适合放必须早于静态页生效的规则：www 跳转、多站点按 Host 选预渲染目录、不属于本站的语言前缀返回 404、默认语言前缀 301
到无前缀、站点专属 favicon。钩子里自己读预渲染页时用 `server/cloudflare/assets.ts` 的 `staticAsset(request, env.ASSETS)`：
`html_handling` 为 `none`，直接 `env.ASSETS.fetch('/about')` 找不到 `about.html`。

`finalizeResponse(request, response, { env, config, waitUntil })` 在响应返回前调用，能读到最终状态码，用于爬虫上报与整站 noindex；
改响应头用 `front/response.ts` 的 `withResponseHeaders`。登记为静态文件的路径（`server/static-files.ts`）存在时由静态层直接返回，不经过两个钩子。

两个钩子的 `config` 是 `apps/web/src/front/config.project.ts` 的 `projectFrontConfig({ vars, config })` 在构建前置时返回的公开配置，默认空：
前置的部署配置不写 `vars`，要用站点标识、语言清单等公开值时从这里取，来源是主 Worker 所选环境的公开变量与模板配置，不用在前置里另写一份。密钥仍按 `secrets.required` 录入。

前置没有数据库、会话与主 Worker 的密钥，静态页不受主 Worker 配置错误影响（`public-site-availability`）。插件的 `worker.fetch` 在主 Worker 里，
静态页命中时不会执行，不能承担这类规则。Node 自托管没有前置，也不经过这两个钩子。
旧文件 `apps/web/src/server/project-gate.ts` 与 `staticFirst` 已取消；旧文件还在时 `pnpm build` 会停下并写明怎么迁移（`apps/web/scripts/old-project-gate.ts`）。
构建后在本机看访客看到的站点：`pnpm --filter @saas/web preview:front`；`pnpm --filter @saas/web test:front` 在构建产物上测前置与主 Worker（需要 Docker，数据库、密钥与模型都是临时的，不连外部服务）。
<!-- cloudflare-only:end -->

**服务端函数守卫** `apps/web/src/server/server-fn-guard.ts`：`start.ts` 的最后一个请求中间件，只处理框架判定为
server function 的请求（`handlerType === 'serverFn'`），Cloudflare 与 Node 入口行为一致。不带框架头 `x-tsr-serverFn: true`
的原始调用（扫描器整页打开、无 JavaScript 的原生表单）若函数返回值既不是 Response 也不是对象，框架拿不到响应会报 500，
这里改回 400（`cache-control: no-store`）。地址栏直接打开（裸 GET、`Sec-Fetch-Site: none`）由前面的同源校验先返回 403，不进入守卫。框架给出的任何响应（函数返回的 Response 或跳转、序列化结果、函数或中间件报错）守卫都不改动；其中未知错误的内容在序列化时已由统一出口（`apps/web/src/server/public-error.ts`）换成固定错误，参数校验的细节不返回浏览器。
地址里的函数 ID 为空（`/_serverFn/`、`/_serverFn//`）或不存在时框架会直接抛错、被转成 500，这里改回 404（`cache-control: no-store`）：
ID 为空在请求中间件之前就抛出，由同一文件的 `guardServerFnPath` 包在两个入口（`server.ts`、`server.node.ts`）的 Start 处理外面先拦下；
ID 不存在由中间件守卫接住框架查函数时的抛错，并记 `http.server_fn_unresolved` 警告。不带尾斜杠的 `/_serverFn` 不是函数地址，走页面路由的 404。

**根 404 与错误界面** `apps/web/src/features/app-shell/root-fallbacks.project.tsx`：导出 `RootNotFound` 与
`RootError`，默认是模板的 `NotFoundPage` / `ErrorPage`（`features/marketing/not-found.tsx`）。根路由
（`routes/__root.tsx` 的 `notFoundComponent`、`errorComponent`）与路由器默认的 `defaultNotFoundComponent`、
`defaultErrorComponent`（`router.tsx`）都从这里取，分享页等未自带错误界面的路由同样使用。项目换成品牌页面时只改
这两个导出，不改 `__root.tsx`。错误界面不显示错误详情，并给出回到站内的链接。

**后台重新验证** `apps/web/src/features/admin/step-up/step-up.project.ts`：`stepUpVerificationColumns(userId, { db, request })`
返回写 `verification` 表时追加的列（项目给该表加了必填列时使用，例如多站点的 `site`；模板列优先，不会被覆盖），
每次发码或校验在事务前调用一次；`stepUpEmailBrand(defaults, { db, request })` 返回验证码邮件的应用名与站点地址，
默认取模板配置与 `APP_URL`。两者只在后台 server function 内调用。

**令牌参数名** `packages/shared/src/token-params.project.ts`：`projectTokenParams` 列出项目在页面地址里用来带令牌的查询参数名，默认空数组，
与模板自带的 `token`、`providerRef`、`subscription_id`、`ba_token` 合并生效；地址里有这些参数时，会自己读取完整地址的统计脚本不运行，见 [统计 · 带令牌的地址](analytics.md#带令牌的地址)。

**定价目录附加数据** `apps/web/src/features/marketing/pricing-catalog.project.ts`：`readProjectPricingData(tx)` 在目录的只读事务里返回随公开定价目录
一起缓存的项目数据，默认 `undefined`（不附加）。缺这个字段（构建时没读到库、旧版本写入的目录）时按「未确认」处理。它进共享缓存和构建快照的服务端副本，不进公开响应和浏览器产物，服务端用
`readProjectPricing(runtime)` 取用，见 [计费 · 公开定价的刷新](05-billing.md)。

**定价页套餐类型** `apps/web/src/features/marketing/pricing-kind.project.ts`：`PROJECT_PRICING_KIND` 写明本项目卖订阅、积分包还是两者都有，
默认 `both`。目录到达前（加载中、读取失败）的标题按它显示，与实际套餐不一致时服务端记 `pricing.kind_mismatch` 警告。

**没开收费时的预告价格** `apps/web/src/features/marketing/pricing-preview.project.ts`：`PROJECT_PRICING_PREVIEW` 写本产品打算收的价格，默认 `null`。
关闭计费又打开 `marketing.pricingPreview` 时由 `/pricing` 只读显示，不查数据库、不接支付，只有定价页加载它；打开开关却没填、缺语言、套餐重名、金额或币种不对时，开发与构建都会停下。从衍生项目生成新项目时清空并关掉开关。

**上线检查的必含文字** `apps/web/scripts/geo-facts.project.mjs`：`PROJECT_GEO_FACTS` 按页面登记不执行脚本也必须读到的文字（产品定位、关键数字、价格等），
默认空；`check:geo` 按它核对，留空时检查不通过，多站点可按域名分开登记，见 [上线卡点 §1](runbooks/launch-gate.md#1-爬虫与搜索全链路)。从衍生项目生成新项目时清空。

**项目自己的 Vite 插件与构建前生成步骤** `apps/web/scripts/vite-plugins.project.ts`：`projectVitePlugins(target)` 返回的插件在本地开发、端到端测试、
Cloudflare 构建与自托管构建里都会加载，默认空。往 `public/` 写文件这类构建前步骤挂在插件的 `config` 钩子上，不写成 `package.json` 里 dev / build 的前置命令：
Nightly 的端到端测试和自托管都直接启动 Vite，不会运行那些命令。新的公开路径登记进 `apps/web/src/server/static-files.ts`，没登记时 `pnpm build` 会停下。生成步骤会执行多次，要能重复运行；脚本放在 `apps/web/scripts/`，根目录 `scripts/` 大多不进自托管镜像。

**不让搜索引擎进的路径** `apps/web/src/features/seo/private-paths.project.ts`：`PROJECT_PRIVATE_PATHS` 登记项目自己需登录的入口（如 `/buy`、`/create`），默认空。
登记后 `robots.txt` 禁抓、页面与跳转响应都带 `noindex, nofollow`，`check:geo` 一并核对。可索引页的地址等于它、在它之下或只是开头相同（如 `/create-guide`）时构建直接失败，要给页面改名或改登记；应用区与登录类页面在模板的 `private-paths.ts`，不用重复写。

**登录类页面预渲染清单** `apps/web/src/features/auth/auth-pages.project.ts`：`PROJECT_AUTH_PAGES` 列出 Cloudflare 构建期生成的登录、注册、忘记密码页完整路径，
默认 `undefined`，按启用的语言各一份，各站默认语言不同时同样改为全部动态；`[]` 表示全部保持动态，没列的保持动态。自托管不使用这份清单，见 [认证 · 登录类页面](04-auth-and-tenancy.md)。

**Studio 创作预设与发布检查** `plugins/studio/src/studio.project.ts` 导出 `studioPromptPresets`，默认空数组。
项目可按 `id`、`name`、`mode`（图片或视频）与 `text` 定义附加到用户提示词的预设。
`plugins/studio/src/moderation.project.ts` 导出异步 `checkPublish({ title, prompt, kind, modelKey, workspaceId })`，
默认返回 `{ action: 'allow' }`。项目也可返回 `{ action: 'review' }` 转人工复核，或返回
`{ action: 'reject', reason }` 拒绝发布。旧任务没有提示词时，`prompt` 为 `null`。

## 2. 为什么拆 `apps/jobs`

- Workflow 类必须由某个 Worker 导出；与 TanStack Start 的入口混在一起会增加耦合。已实测：web 经 `script_name` 绑定 jobs 中定义的 Workflow，创建实例、查询状态、`sendEvent` 均可用（Phase 0 任务 4.5、7.2）。
- 后台任务的 CPU / 依赖 / 发布节奏与 Web 不同，拆开后互不影响包体与稳定性。
- `apps/web` 通过 Workflow 绑定（`script_name: jobs`）启动工作流、通过 Queue 投递消息；需要同步调用时用 Service Binding。

## 3. 配置体系

三层配置，**各管各的内容、互不覆盖**（同一个配置项只属于其中一层，不存在「高优先级层覆盖低优先级层」）：

| 层 | 位置 | 内容 | 修改方式 |
|---|---|---|---|
| 密钥 | 线上 Wrangler secrets；本地支付 `.env.local`、认证 app `.dev.vars` | API Key、Webhook secret、Auth secret | 本地按模板填写；线上 `wrangler secret put` |
| 运行时设置 | 数据库 `setting` 表（KV 缓存） | 公告、注册开关、功能所用模型 | 管理后台或 Admin MCP |
| 模板配置 | `template.config.ts`（代码） | 功能开关与产品形态 | 改代码、重新部署 |

本地支付统一使用仓库根目录 `.env.example` / `.env.local`；Web、Jobs 与 billing seed/sync 共用 `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`、`PAYPAL_CLIENT_ID`、`PAYPAL_CLIENT_SECRET`、`PAYPAL_WEBHOOK_ID`，进程环境优先。本地 dev 入口只把这五项同步到对应 app 已忽略的 `.dev.vars` 管理区块，保留认证配置；其他认证/未来 AI 密钥不由这套支付入口加载。`.env.worktree` 继续负责 Orca 数据库与端口，不写支付密钥。线上不读取本机 `.env.local`，仍需分别配置 Worker secrets。步骤与本地预览构建边界见 [07 §4](./07-infrastructure.md#4-环境变量与绑定清单)。

将 Provider、部署和认证凭据放密钥层，将需随运营调整的选项放运行时设置，将决定代码路径和产品形态的开关放模板配置。

整体模块开关也属于模板配置：`billing.enabled`、`credits.enabled`、
`marketing.enabled`、`i18n.enabled` 默认均为 `true`。支付 provider 列表为空只隐藏支付渠道，
不等于关闭计费模块。计费依赖积分；AI 使用已有套餐授权与积分，因此启用 AI 时必须同时
启用计费和积分。团队工具可关闭计费、积分和所有 AI，保留认证、空间、邮件、运维事件与
成功 heartbeat，无需支付密钥或 `billing:seed`。关闭开关不删除历史账本。
`marketing.pricingPreview`（默认 `false`）让没开收费的项目公开一份只读的预告价格，与 `billing.enabled` 二选一，同时打开时配置校验报错。
有没有公开定价页只由 `features/marketing/public-pricing.ts` 的 `publicPricing()` 判断，新增入口时用它（浏览器会加载的代码用同目录 `pricing-mode.ts` 的 `PRICING_MODE`），不直接看 `billing.enabled`。
关闭营销后首页转向 `/app`，公开营销路由与预渲染关闭；关闭 i18n 后只编译默认语言，
不注册语言前缀入口，不读取语言偏好，也不展示语言切换。
后台不受影响：后台文案单独编成 `src/paraglide-admin`（`apps/web/messages-admin/` 与插件的 `messages-admin/`），
固定中英文，语言按后台侧栏的语言切换（Cookie `admin_locale`，只在管理员主动选择时写）→ 浏览器语言（任何中文变体都用中文，权重为 0 的不算）→ 英文，由服务端解析（`features/admin/admin-locale.ts`），
不读也不改账号的前台语言；后台代码只从 `paraglide-admin` 导入文案，由 `pnpm check` 的 `scripts/check-admin-copy.mjs` 守着。完整组合以真实副本 Node 构建及
空卷 Compose 登录/空间/heartbeat 验证，步骤见 [创建项目](create-project.md)。

`billing.appId` 写入 Stripe 结账元数据，并用来忽略同一 Stripe 账户下明确属于别的项目的付款通知
（规则见 [计费 §3](05-billing.md#3-webhook-处理流程)）。启用计费时，根配置测试要求填写
2–16 位小写字母、数字或连字符，首位为字母或数字。同一 Stripe 账户下的项目使用不同标识，上线后保持固定。
配置函数默认取 `null`。生成器从项目名称填入标识，单字符名称末尾补 `0`，长名称使用前 11 位、连字符和完整名称的 4 位短哈希。

营销首页区块的内容也在 `marketing` 段（openspec add-ui-design-system 8.5）：`stats` 为数据背书的数值与来源，
`items` 为空时区块不渲染，模板不提供示例数字；`steps` 为「如何开始」流程（为空不渲染）；`products` 为编号产品矩阵（按顺序编号，`image` 省略时显示占位框）；
`aiEntry` 为右下角悬浮 AI 入口（`href` 默认 `/app`，关闭文本 AI 时一并隐藏）。文案按 `i18n.locales` 逐语言填写，
缺语言在类型检查时报错，空值在构建期报错；区块眉标与标题等固定文案在 `apps/web/messages/<locale>/marketing-blocks.json`。

`marketing.performance` 控制预渲染营销页的首屏关键路径（openspec add-marketing-critical-path；只作用于 Cloudflare 构建
`pnpm build` 的预渲染 HTML，Worker 动态渲染页与自托管构建不变）。`@saas/config` 默认值与此前行为一致，模板示例全部开启：

| 字段 | 取值 | 作用 |
|---|---|---|
| `hydration` | `'eager'`（默认）/ `'after-paint'` | `after-paint` 去掉 modulepreload，水合入口在首次内容绘制后才下载；首帧更早，可交互稍晚 |
| `criticalCss` | `'full'`（默认）/ `'used'` | `used` 每页只内联本页 DOM 用到的规则（另保留全部 `@font-face`、`.dark`、`:has()`、`::before`/`::after` 以外的伪元素规则，以及条件与本页 `<html>` 属性相符的 `:root[...]`/`:lang()` 规则），完整样式表首帧后加载；项目可在 `apps/web/scripts/critical-css.project.mjs` 追加保留规则 |
| `homeScriptGzipBudget` | `null`（默认）/ 字节数 | 首页客户端静态闭包 gzip 合计上限，超出时 `pnpm build` 失败；同时把首页闭包中的 zod schema 从警告升为失败 |

构建后处理（`apps/web/scripts/inline-critical-css.mjs` + `marketing-html.mjs`）逐页比对改写前后 head 中的 title、meta、
canonical、alternate、图标与 JSON-LD，不一致即构建失败。开启 `used` 后用
`node apps/web/scripts/check-critical-css.mjs` 核对「只有关键样式」与「完整样式」的截图逐像素一致（只拦截首帧后加载器延后的样式表，项目自行插入的样式表两次都加载）
（需先 `pnpm --filter @<scope>/web build`；Cloudflare 项目由脚本自己启动前置与主 Worker，也可把已在运行的地址作第一个参数；自托管项目没有前置，先启动站点再给地址）。客户端加载 `template.config.ts` 时由构建期解析好的 JSON 代替，
zod 与配置校验不进入浏览器；首页水合闭包（静态闭包加上水合入口立即 `import()` 的路由树分包）中出现 zod schema 实现时，
首页包检查在设置了 `homeScriptGzipBudget` 时判失败，未设置时只警告，并按 sourcemap 列出引用 zod 的源文件。
路由树分包随每个页面的水合加载，因此：路由 `validateSearch` 用 `apps/web/src/features/routing/search.ts` 而不是 zod；
server function 的 schema 写在 `.validator()` / `.inputValidator()` 调用内（客户端编译时整段删除）；模块顶层的 zod 链式调用
在客户端构建中视为无副作用（`apps/web/scripts/client-pure-schemas.ts`），未被引用即摇掉，但参数里调用了 schema 变量方法
（如 `secret.optional()`）时需用 `/* @__PURE__ */ (() => z.object({...}))()` 包裹。`criticalCss: 'used'` 时另输出 `<noscript>` 引入完整样式表；入口脚本自己插入、该页没有带上的样式表（如 `fonts.project.ts` 导入的站点字体）也列入其中，关闭 JS 的访客样式完整。

根布局 `head` 的 `scripts` 由项目自己增加条目时，服务端与浏览器端必须逐条输出相同内容，不能有空脚本或内容相同的两条：路由按内容合并相同脚本，一端多出或少掉一条，其后的脚本整体错位，水合报 React #418。由 `apps/web/src/features/routing/root-head-scripts.test.ts` 守着。

`template.config.ts` 草案：

```ts
export default defineTemplateConfig({
  app: {
    name: 'MyApp', url: 'https://example.com', supportEmail: 'support@example.com',
    sameAs: [],                  // 官方社媒、GitHub 等主页的完整 https 网址，写进 Organization 结构化数据；空数组不输出
  },
  i18n: {
    locales: ['en', 'zh'],
    defaultLocale: 'en',
    untranslated: 'hide',        // 缺少译文：'hide' 不发布（404）；'fallback' 以默认语言内容回退显示
    rememberHomeLocale: false,   // 已登录且主动选过语言的用户打开首页时带到所选语言首页
  },
  tenancy: {
    multiTenant: false,          // false = 仅个人空间；true = 允许团队 workspace
    maxWorkspacesPerUser: 5,
  },
  auth: {
    emailPassword: true,
    requireEmailVerification: false, // 邮箱密码注册是否必须先验证邮箱才能登录；默认否，注册赠送积分要验证后才发
    emailOtp: true,              // 邮箱验证码登录（emailOTP 插件）
    magicLink: false,            // 魔法链接登录（magicLink 插件）
    oauth: ['google', 'github'],
    twoFactor: false,
    turnstile: true,
    sessionDays: 30,              // 登录保持天数：期间内访问过就自动续期；登录页同期标出上次使用的登录方式
  },
  billing: {
    providers: ['stripe', 'paypal'],   // 结账页展示顺序
    currency: 'usd',
    signupBonusCredits: 100,           // 邮箱已验证的新用户登录后自动发放；0 为不送
    pastDueGraceDays: 7,               // past_due 期间保留权益的天数
    subscriptionCreditGraceHours: 24,  // 订阅积分批次在周期末之后的额外有效期
    overage: {                         // 实际消耗超出预扣时平台承担的上限，超出部分从余额补扣 / 记欠费
      maxRatio: 0.2,                   // 单次最多承担预扣额的 20%
      maxCredits: 50,                  // 单次最多承担 50 积分
      dailyBudgetPerWorkspace: 200,    // 每个空间每天最多承担 200 积分
    },
    refundWindowDays: 30,              // 可申请退款的付款时间范围；退款需人工审核，默认不主动退
  },
  admin: {
    stepUpMinutes: 10,                 // 后台敏感操作重新验证的有效期（分钟，1–60）
    timeZone: 'Asia/Shanghai',         // 后台时间显示的时区（IANA 名称）；每日汇总仍按 UTC 日切分
    testEmailDomains: [],              // 测试邮箱域名：注册时自动标为测试账号、不计入统计（示例域名已内置）
  },
  ai: {
    text: { enabled: true, thinking: { default: 'off', userToggle: false }, reasoning: { display: false }, failedReplyRefund: 'no-visible-output' },
    image: true, video: true,
    // 新建模型时的默认计费方式，后台可逐个模型修改：'per_call' 按次 | 'token' 按 token | 'per_unit' 按张/秒
    defaultPricingMode: { text: 'token', image: 'per_call', video: 'per_call' },
  },
  features: {
    publicApi: false,            // API Key 调用 /api/v1
    blog: true, docs: false, waitlist: false,
  },
  // 界面主题：预设 neutral | blue | violet | green（只换强调色与焦点环）、圆角形状与控件密度；
  // 品牌 token 不写在这里，放项目自有的 apps/web/src/styles/brand.css；
  // appLayout：App 区布局，sidebar 工作台侧边栏（默认）| topbar 原有顶部布局
  ui: { preset: 'neutral', shape: 'rounded', density: 'default', appLayout: 'sidebar' },
})
```

`ui.shape` 目前只影响已接入 Fluid 的组件（按钮、选择器、弹窗）：`rounded` 跟随 `--radius`，
`pill` / `sharp` 使用固定圆角；卡片、输入框等其余组件仍按 `--radius` 渲染，随组件接入（tasks 4.x）逐步统一。

环境变量用 Zod 在启动时校验（`packages/config/env.ts`），缺失即报错，避免线上才发现。

### 运行时设置定义

模板设置由 `packages/db/src/settings.ts` 的 `templateSettings` 定义。新增项目设置时，在该目录下项目自有的 `settings.project.ts` 默认导出中登记，template-sync 会保留该文件。每项提供 Zod `schema`、通过该 schema 的 `default` 和 `description`，运营通知令牌等需脱敏的设置另标记 `secret: true`。登记时重复键和无效默认值会报错。后台与 MCP 写入按 schema 严格校验；收紧 schema 后，数据库中不再合规的旧值在读取时回落默认值，并记录 `runtime_setting.invalid_stored_value` 告警（只含键名）。后台设置页会提示这些键，MCP `settings.get` 返回 `source: 'fallback'`。重新保存合法值即可消除。

```ts
import { z } from 'zod'
import { defineSetting } from './setting-definition.ts'

export default {
  'project.summaryMaxChars': defineSetting({
    schema: z.number().int().min(1).max(10_000),
    default: 1000,
    description: '站内摘要最多保留的字符数',
  }),
}
```

服务端用 `getSetting(ctx, 'project.summaryMaxChars')` 获取推导类型后的值。需要按字符串读取动态注册的键时，用 `getSettingValue(ctx, key)`。当数据库中缺少该项时返回定义中的默认值，已有值不符合 schema 时抛错。后台和 MCP 保存时也使用该定义验证，schema 需同时接受会保存到数据库的规范化值。MCP 可列出并写入登记项，读取密钥项时仅显示设置状态。[管理员 MCP](admin-mcp.md#工具与权限)

功能模型键 `ai.model.<feature>` 由 AI 包根据功能登记自动生成。项目直接登记功能及沿用顺序，即可在后台选择模型。[功能模型](06-ai.md#功能模型)

## 4. 编码约定

模板版本与逐版本升级动作见 [升级说明](upgrades/README.md)：`template-v*` 是模板发布，
`v*` 是演示站及衍生项目自身的生产发布，会触发生产部署。

- **ID**：主键统一用 UUIDv7（时间有序，利于索引），列类型为 PG 原生 `uuid`（16 字节，比 `text` 存储的 36 字符更省空间、索引更小）。Better Auth 通过 `advanced.database.generateId` 生成 UUIDv7，其表的 id 与外键列也改为 `uuid`（Better Auth CLI 生成的 Drizzle schema 默认是 `text`，在 `packages/db/src/schema/{auth,tenancy}.ts` 中手动调整；已验证 better-auth 1.7.7 的核心、organization、admin 等插件在 `uuid` 列上可用，无需例外，见 `packages/auth/test/auth.test.ts`）。对外暴露的 ID 与内部一致，不另设公开 ID。
- **时间**：数据库一律 `timestamptz`，服务端只处理 UTC；展示层用 `Intl.DateTimeFormat` + 用户时区。
- **金额**：整数最小货币单位（cents）+ `currency` 字段；**积分**：整数。
- **租户过滤**：业务查询必须经过 `scoped(db, workspaceId)` 帮助函数，禁止在 feature 代码里手写 `where workspace_id = ...`。
- **服务端入口**：Server Function / API route 统一走中间件链：`withSession → withWorkspace → withEntitlement → handler`。
- **错误**：业务错误用带 `code` 的 `AppError`，API 返回 `{ error: { code, message } }`，前端按 code 做 i18n。
- **外部调用**：一律经过对应 package 的接口（PaymentProvider / MediaProvider / EmailSender），不在 feature 代码里直接用第三方 SDK。
- **Webhook**：一律「验签 → 去重 → 事务处理 → 异步副作用」四步。
- **迁移**：只通过 drizzle-kit 生成的 SQL 迁移变更 schema，迁移文件纳入版本控制。
  - drizzle-orm（0.45.3 实测）只执行 journal 中 `when` 大于库中最后一条已应用迁移 `created_at` 的迁移；`when` 更早的新迁移会被**静默跳过**，不报错，也不留记录。
  - 已发布的迁移不再修改，修复改用新迁移；迁移不得依赖固定的 idx 或文件名序号。
  - 衍生项目中，自有迁移沿用 drizzle-kit 默认命名；模板同步移植的迁移命名为 `<idx>_tpl_<原名>`，追加在序列末尾，`when` 晚于已有的全部迁移，原 tag 登记在 `.template-base.json` 的 `migrations` 中。
  - 先扩展后收缩：每个版本的 schema 必须让上一版本的代码仍可运行。删除、重命名、改类型、加约束等收缩变更至少晚一个版本发布，语句带 `-- template-contract: <原因>` 注释，升级说明声明 `requiresDeployed`，详见 [升级说明](upgrades/README.md)。

## 5. 本地集成测试数据库

Vitest 通过 `resolveTestDatabase()` 解析测试连接串，每项优先读取进程环境，再读取 `.env.worktree`。
设置了 `CI` 时只读取进程环境，不读取 `.env.worktree`：当前 shell 没有设置 `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` 与 `MIGRATION_DATABASE_URL` 时，`CI=1 pnpm test` 与模板同步工具的验证（工具会清除这两项）只跑单元测试；
进程环境里配置了这两项时，CI 模式照常用它们跑集成测试。单独运行的 Node 集成配置（如 `apps/jobs` 的 `test:node:integration`）不经此解析，仍读取 `.env.worktree`。
解析到连接串时打印实际使用的库名，测试失败时可从日志确认连的是哪个库。库名只接受两种写法：只写在路径里，或只写一个 `database` 查询参数（路径为空或与之相同）；重复的 `database`、`dbname` 等别名、空值、与路径不一致的参数，以及路径里带百分号编码的库名都会报错，避免隔离检查与驱动实际连接的库不一致。
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` 使用 `app` 账号，`MIGRATION_DATABASE_URL`
使用 `migrator` 账号，两者须指向同一隔离库。库名可用 `<项目>_wt_<名称>` 或 `<项目>_test`（可加后缀），CI 另接受 `<项目>_ci`（可加后缀）。

两处均未配置时，启用了 `devFallback` 的测试配置在本地使用 `<项目>_test`。连接参数优先采用
`apps/web/.dev.vars` 或根目录 `.env` 中指向 `_dev` 库的配置，其次读取本地 Compose 的 `POSTGRES_DB` 与字面端口映射，最后使用模板默认值。
需要指定不同的隔离库或运行要求 `required: true` 的测试时，配置上面的一对连接串。
CI 不推导本地测试连接串，也不读取 `.env.worktree`，未在进程环境配置时只运行允许离线执行的测试。

主 checkout 首次运行前，启动本地 PostgreSQL 并创建空的 `<项目>_test` 库。
使用项目自带的 Compose 时，在仓库根运行以下命令。

```sh
docker compose -f infra/local/docker-compose.yml up -d --wait
docker compose -f infra/local/docker-compose.yml exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'CREATE DATABASE "saas_test"'
docker compose -f infra/local/docker-compose.yml exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d saas_test < infra/local/initdb/02-db-grants.sql
```

默认测试库不存在时，`globalSetup` 会给出建库和授权命令。连接成功后，`globalSetup` 执行迁移，测试可写入夹具。
只有设置 `ALLOW_TEST_ON_DEV_DATABASE=1` 才允许测试连接开发库。此时，启用了 `devFallback` 的本地测试在没有测试连接串时使用上述开发连接配置。

<!-- template-only:start -->
`bash scripts/orca/setup.sh` 只用于 linked worktree。它会写入 `.env.worktree`，同时把该 worktree 的本地开发服务切到专用库。
<!-- template-only:end -->

## 6. 不接数据库的本地演示

| 命令 | 看到什么 |
|---|---|
| `pnpm dev:demo` | 开发服务器，改代码即时生效 |
| `pnpm preview:demo` | 先构建再打开，与正式产物相同的页面；自托管项目构建的是 Node 产物 |

两条命令都不需要数据库、`.dev.vars` 和任何密钥，也不启动 jobs，装完依赖就能运行。已经配好的 `.dev.vars`、`.env*`、`.env.worktree` 和终端里导出的变量，演示都不读，留着不影响。端口从 `WEB_PORT`（默认 3000）起找第一个空闲的，地址打印在终端里。
公开页全部可以打开：定价页显示仓库示例套餐，不能购买；画廊按还没有作品显示；公告按没有显示。所有人都是未登录的访客，后台与应用页照常跳到登录页或返回 404；
登录类页面和提交表单写明没有接数据库，接口返回 503，`/api/health` 返回 503 和 `mode: "demo"`。统计、错误上报与人机验证全部关闭，不向外部服务发请求。

- 只由这两条命令打开，缺数据库不会自动进入演示：普通启动缺配置时照旧失败，日志提示可以改用 `pnpm dev:demo`。
- 代码里只看 `apps/web/src/server/local-demo.ts` 的 `LOCAL_DEMO`，它是构建时写死的常量，不看域名和请求头。运行时的替身在 `server/demo-runtime.ts`，漏掉的取库调用立即报 `LOCAL_DEMO` 错误。
  项目新增要查库的公开页时，在读取的地方按 `LOCAL_DEMO` 给出示例或空数据。
- 演示产物写在 `apps/web/.wrangler/local-demo/`，不会盖掉 `dist` 与 `.output`。它不能上线：CI 与指定了部署环境的构建直接失败，正式构建最后由 `scripts/check-demo-artifact.mjs` 确认没有演示代码，
  部署脚本对主程序和静态文件都查一遍，有演示就拒绝。演示目录里没有能发布的配置；演示程序只有经这两条命令启动才运行，拿去别处启动会直接退出或每页报错。正式程序遇到 `LOCAL_DEMO` 变量也不启动。

演示要在浏览器里跑 WebAssembly 或 Worker（如图片、音视频处理）的项目，在 `apps/web/src/security-headers.ts` 的 `contentSecurityPolicy` 里按需放开，模板默认不放：
WebAssembly 在 `script-src` 加 `'wasm-unsafe-eval'`，不要用范围更大的 `'unsafe-eval'`；用 `blob:` 地址创建 Worker 时加一条 `worker-src 'self' blob:`，同源脚本文件的 Worker 不用改。
只加用到的那一项，并同步 `security-headers.test.ts`。依据：[script-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/script-src)、
[worker-src](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/worker-src)（2026-12-30 核对）。
