---
version: <待定>
previous: <待定>
date: <YYYY-MM-DD>
breaking: true
---

<!--
升级说明草稿（add-front-worker 任务 4.1），尚未发布。版本号、previous 与日期由协调者发版时确定，并入 docs/upgrades/<version>.md。
标「待 … 合入后核对」的段落，在对应任务合入后逐句核对，再去掉标记。
-->

## 概要

MINOR，不兼容是。Cloudflare 上的网站从一个 Worker 改为两个（另加一个只管计数的小 Worker，见「登录等限流改为精确计数」），目的是让离服务器远的访客打开得更快。自托管仍是一个程序，不用切换；定价页的变化见下文。

每个网站单独安排，执行前先列清单取得同意。「必须执行的动作」第 2–7、12–16 条只改代码和配置，不影响线上；第 1、8、9、11 条会动线上设置；第 10 条才切换，等其余各条都做完再做。

**合并就等于开始切换**：本版本的代码合并进主分支以后，任何一次发布都会把域名换到前置，哪怕那次只想改一个字；带预发的项目，合并后预发会自动发布，预发当场就切换。所以先把其余各条做完、选好时间再合并；合并后到切换前又要紧急修线上的，从第 1 条记下的旧版本单独修，不要从主分支发布。

- **前置 Worker**：很小，留在访客附近，是唯一对外的入口。首页、博客、法律页和登录、注册、忘记密码页等提前生成的页面由它直接返回，不用等主程序启动。
- **主 Worker**：原来的整个程序，不再有公开地址，固定运行在数据库旁边。登录、工作台、账单这类要连续查好几次数据库的操作，不再每查一次就跨一次洋。

访客会看到的变化（日韩访客、美东数据库；以下是**估算**，每个站上线后要自己重测）：

- 首页等静态页在主程序没有预热时，约从 1 秒降到 0.3 秒；已预热时不变。
- 登录从提交到看见工作台快约 2 秒，注册快约 4 秒，账单页快约 2.8 秒，新对话开始回复快约 3 秒。
- 变慢的：完全不查数据库、又没有提前生成的页面，每次打开慢约 0.2 秒，如重置密码、验证邮箱、接受邀请、分享页、站点地图，以及未登录打开要登录的页面时跳去登录页的那一下。只查一次数据库的接口基本不变。
一个正式站的实测（2026-12-31，美东数据库，从东京和首尔各测 50 次，首字节中位数）：

| 打开什么 | 切换前 | 两步都完成后 |
|---|---|---|
| 首页 | 0.02 秒 | 0.02 秒 |
| 要查数据库的接口 | 0.57–0.62 秒 | 0.25–0.26 秒 |
| 定价页 | 0.03–0.05 秒 | 0.28 秒 |
| 未登录打开要登录的页面，跳去登录页 | 0.02–0.03 秒 | 0.24 秒 |

- 已有智能体对话的用户如果当初在亚洲创建对话，这些旧对话可能会慢一些：对话的存放位置在创建时就定了，不会跟着搬。
- 登录、注册、忘记密码页：打开不再等主程序，约快 0.2 秒，主程序没有预热时约快 1 秒以上；提交仍由主程序处理。见下面第二节。
- 定价页：每次打开慢约 0.25 秒，换来价格一直直接写在页面里，见下节。

### 定价页照旧直接带价格

定价页仍由主程序逐次返回，价格和套餐报价直接写在页面里，不执行脚本的抓取工具（包括多数 AI 爬虫）也看得到。代价是日韩访客每次打开慢约 0.25 秒，偶尔接近 1 秒；首页和登录类页面的提速不受影响。有三处变化：

- 主程序刚启动、共享缓存里又没有价目时，以前先显示示例或加载中，现在最多等 3 秒读数据库，读到就直接带价格返回。手上有价目时从不等，读数据库的次数不增加。3 秒还读不到才显示加载中，这种页面不会被缓存。
- 每次发布后自动检查各语言定价页的价格。没看到时发布流程会显示失败，但网站已经发布、不会自动退回，按提示修好后只重跑这一步；预告价格写在代码里，内容不对的，改好后要重新发布。关闭计费且没开预告价格、还没有带价格的公开套餐时写明是跳过。
- 月付卡片下面同时写出年付价格，不切换也看得到。

### 登录、注册、忘记密码页提前生成（只在 Cloudflare）

登录方式、错误提示、「上次使用」标记和登录后回到原页面都与以前一样，区别在这些内容从哪里来：

- **第三方登录按钮只看模板配置**（`template.config.ts` 的 `auth.oauth`），不再看线上有没有密钥。所以发布前会核对主 Worker 上有对应的密钥名称，缺了就在创建线上资源、改动数据库之前停下。只读名称，不读内容。
- **人机验证的公开 key 写进页面**，取自 `apps/web/wrangler.jsonc` 对应环境的 `TURNSTILE_SITE_KEY`。换 key 要重新构建发布，只在控制台改变量不会生效。正式环境还在用 Cloudflare 官方测试 key 的，构建会失败。
- 「上次使用」和登录失败提示在页面脚本就绪、表单可以填写的同一时刻出现。
- 自托管不变：这三页仍由服务端逐次返回。换凭据或人机验证的公开 key，更新 `.env` 或密钥文件后重新创建 web 与 jobs 容器，不用重新构建；只重启容器读不到 `.env` 的新值（命令见 `docs/runbooks/selfhost-deploy.md`「只换配置或密钥」）。模板配置里启用了却缺凭据，程序起不来。关掉一种登录方式要改模板配置并重新构建，同时清掉 `deploy/selfhost/compose.yaml` 里它的环境变量和密钥挂载。
- 重置密码、验证邮箱、接受邀请等地址里带令牌的页面不提前生成。

### 取代 0.27.0 升级说明的第 2–4 条

从 0.27.0 之前直接升到本版本的，跳过那三条里的旧做法，按本文执行：

- 第 2 条的 `devWorkerFirst`（`apps/web/scripts/check-static-routing.ts`）已被取代：本地开发时，源码和 `public/` 里的文件由开发服务器直接提供，其余才到 Worker，不用再登记只给本地开发用的路径。`run_worker_first` 现在写在 `wrangler.jsonc` 与 `wrangler.front.jsonc` 两份里，内容必须一致。
- 第 3、4 条的 `apps/web/src/server/project-gate.ts` 已取消，规则改写在 `apps/web/src/front/project.ts`。`staticFirst` 一并取消。
- 仍然有效的：第 1、5、6 条；第 3 条读预渲染页改用 `staticAsset`；第 4 条删掉 `_redirects`，只是规则改放到新文件。

## 登录等限流改为精确计数

- 发生了什么：登录、对话、公开接口、分享卡片和管理员 MCP 的次数限制，以前用 Cloudflare 自带的限流。它在每个运行实例上各记各的，主 Worker 固定到数据库旁边以后，同一个人一分钟内连续试 26 次登录，一次都没有被拦下。
- 现在：每个访客的次数由一个专门的小程序统一记，到上限就拦，不多放一次。限额和以前一样（登录每分钟 10 次、对话 20 次、公开接口 60 次、分享卡片 30 次、管理员 MCP 每个令牌 120 次）。记次数的服务出错或 3 秒没有回应时，这次请求返回「暂时不可用」，不会放行。
- 对你的影响：账号里每个环境多一个 Worker，名字形如 `<项目>-web-limiter-production`，由发布流程自动创建，没有公开地址，也没有密钥。登录时按 IP 和按邮箱各记一次，以下是模板预发环境（主 Worker 在美国西部）量到的单次耗时，不是你网站的实测：平时每次约 0.03–0.08 秒；从未用过的邮箱第一次约 0.2 秒，IP 和邮箱都第一次出现时推算合计约 0.4 秒。计数存在第一次用到它的地方附近，不会跟着主 Worker 搬家：打开放置之前在亚洲用过的 IP，每次约 0.15 秒，之后一直比别人多约 0.1 秒，次数限制照样准确。费用按次数计：正常访问量基本在 Workers 付费套餐的包含额度内；超出后，有人用大量不同的 IP 或邮箱来刷，约每一百万个 4.3 美元；同一个 IP 或邮箱反复刷，每一百万次约 0.2 美元。这是估算，不是上限，也不含网站本身的请求和日志费。计数出故障时，登录、对话、公开接口和分享页会提示暂时不可用，不会放行；其他页面照常。自托管不变。
- 要你做什么：见「必须执行的动作」第 15、16 条。

## 必须执行的动作

1. 先准备好退路：确认线上正在运行的提交，已经把公开域名写在 `apps/web/wrangler.jsonc` 对应环境的 `routes` 里。域名是在控制台手工绑定、配置里没有的，先按旧结构补上并正常发布一次。网站还只靠 `workers.dev` 地址访问的也一样，否则切换时发布会停下。记下这个提交的完整编号、`v*` 标签和它成功的发布记录，带预发的项目预发和正式各记一份；没有这样一个版本，切换后就退不回去。（适用：target=cloudflare）
2. 同步代码。用目标版本自带的同步工具，在项目根目录运行：

   ```bash
   git clone --branch template-v<本版本> https://github.com/ustclhx/saas-template /tmp/template-front
   node /tmp/template-front/scripts/template-sync.mjs sync --project . --to template-v<本版本>
   ```

   同步还没发版的提交（试点）：克隆时不带 `--branch`，先运行 `git -C /tmp/template-front checkout <完整提交>`，`--to` 也写这个提交。

   同步工具只自动搬一种写法：`apps/web/wrangler.jsonc` 的 `env.staging`、`env.production` 里，`routes` 每条都是 `{ "pattern": "<主机名>", "custom_domain": true }`。顶层的 `routes`、任何一层的 `route`、带路径或通配符的普通路由、另加的环境，以及你已有自己的 `wrangler.front.jsonc`，都会在改动任何文件之前一次列全并停下：按提示改好、提交，再重跑。自己加过 `AUTH_NEAR_DB` 绑定的，先在该环境写 `"placement": { "mode": "off" }`、保留绑定，提交后再同步。项目还没有 `apps/web/src/front/project.ts` 时由同步工具交付一份空的；已经有自己写的，保留你的，不会被覆盖。同步报告的「注意」会写明搬了哪些域名、哪个环境还缺域名，逐条看完再往下做。
3. 把 `apps/web/src/server/project-gate.ts` 里的规则移到 `apps/web/src/front/project.ts`，然后删掉旧文件并提交。没改过的旧文件由同步工具删掉，这条可跳过；改过的会列为冲突「需人工迁移」，原文件不动。旧文件还在时构建会停下，并写明怎么移。
   - 跳转、按域名选预渲染目录、非本站语言返回 404：放进 `gateProjectRequest(request, env, config)`。第二个参数现在直接是 `env`，不再是 `{ env, envValid }`；第三个是 `front/config.project.ts` 返回的公开配置，用不到可以不写。
   - 爬虫访问上报、整站 noindex：放进 `finalizeResponse`，它能读到最终状态码，用 `context.waitUntil` 发送。首次切换时，从前置接到域名到新的主 Worker 发布成功之间（通常一两分钟，中途失败则到重跑成功或退回为止），旧主程序也还在上报，定价页这类由主程序返回的页面同一次抓取会记两次。记下切换的起止时间，看这段抓取量时按重复处理。
   - 这里拿不到数据库、会话和主 Worker 的密钥，只能做轻量判断；大小有上限，由 `pnpm check:worker-budget` 检查。（适用：target=cloudflare）
4. 核对公开域名已从 `apps/web/wrangler.jsonc` 移到 `apps/web/wrangler.front.jsonc` 的同一环境。同步工具会把各环境的 `routes` 连同注释整段搬过去，值不变，裸域、www 和其他自有域名一起搬。下面两种要自己动手：没有用同步工具的，自己剪切过去并保留 `custom_domain: true`；仍是 `.invalid` 占位域名的（原来的配置里没写域名），填上真实域名。主 Worker 各环境的 `"workers_dev"`、`"preview_urls"` 都是 `false`，不留 `routes`；同步工具会一律关掉，原来开着的写进报告，切换后原来的 `workers.dev` 地址不再可用。`APP_URL` 仍写在主 Worker 与 jobs：原来就用自有域名的不用改；预发原来只用 `workers.dev` 的，先定好预发自己的域名，再一起改四处并保持一致：前置 `env.staging` 的 `routes`、web 与 jobs 的 `env.staging` 里的 `APP_URL`、预发发布工作流里的地址，其余准备见「部署顺序」。（适用：target=cloudflare）
5. 核对前置的名称和指向（同步工具已把 `MAIN` 改成你的主 Worker 名称，并带上 `account_id`）：`name` 不能与主 Worker 或 jobs 相同；`services` 里的 `MAIN` 指向同一环境的主 Worker，不加其他字段。主 Worker **保留原名**，改名会牵动智能体对话数据、密钥和任务流程。（适用：target=cloudflare）
6. 填主 Worker 的运行位置。`apps/web/wrangler.jsonc` 每个环境写 `"placement": { "region": "<地区>" }`，值按数据库所在地从 `scripts/deploy/placement-regions.json` 取。表里没有你的数据库地区时，按 `docs/07-infrastructure.md` §0「主 Worker 的运行位置」实测后补一条，不要凭地区同名去猜。第一次切换那次发布必须写 `{ "mode": "off" }`，写了地区会在改动数据库和线上程序之前停下；切换正常后再单独发布一次打开，见「部署顺序」。（适用：target=cloudflare）
7. 自己加过 `AUTH_NEAR_DB` 绑定（把登录转到另一个 Worker）的，填了地区后删掉这个绑定，检查不允许两者并存；登录相关的业务修复照常保留。（适用：target=cloudflare）
8. 钩子里用到密钥（如爬虫上报）的，把名称写进 `apps/web/wrangler.front.jsonc` 对应环境的 `"secrets": { "required": ["<名称>"] }`，并在 `apps/web` 目录运行 `pnpm exec wrangler secret put <名称> --config wrangler.front.jsonc --env production` 录入；带预发的项目，预发另录一份。要在前置第一次发布之前录好：这时前置还不存在，命令会先问要不要建一个空的，答是，它没有域名，不影响线上。登记了没录入，发布会在改动数据库和线上程序之前停下，并列出缺哪几个。没用到密钥的跳过。（适用：target=cloudflare）
9. 给发布用的 Cloudflare 令牌补权限：每个公开域名所在 Zone 的 Workers Routes **Write**，以及账号的 Hyperdrive Read；新增还没归任何 Worker 的域名时，再加 Zone Read 与 DNS Read。Workers Scripts Write 原来就有。只给 Workers Routes Read 也能通过发布前核对，却会在上传代码之后失败，所以换完要自己看一眼。（适用：target=cloudflare）
10. 第 11–16 条也做完后，按「部署顺序」完成首次切换。（适用：target=cloudflare）
11. 核对已启用的第三方登录。`template.config.ts` 的 `auth.oauth` 里每一项，主 Worker 上都要有对应的 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` 或 `GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`；在 `apps/web` 目录用 `pnpm exec wrangler secret list --env production` 看名称。新建项目或新环境先录入这些密钥，再用 `pnpm deploy:resources … --apply` 创建资源，顺序反了命令会停下、什么都不建。不用的登录方式从 `auth.oauth` 去掉。自己加过其他第三方登录的，在 `scripts/deploy/oauth-secrets.mjs` 和 `apps/web/src/features/auth/options.ts` 登记它需要的密钥名称。（适用：target=cloudflare）
12. 登录、注册或忘记密码页有自己改动的，核对能不能所有访客共用一份。
   - **各站默认语言不同的多站点项目**（`seo.linking.sites` 里写了域名，默认语言又与全局不同）不用动：清单保持 `undefined` 时三个页面都不提前生成，照旧按域名跳转语言。已经按站点分目录生成的，把全部完整路径写进 `apps/web/src/features/auth/auth-pages.project.ts`。
   - **默认语言相同、但登录页按域名区分账户站点或显示不同内容的多站点项目**，在同一个文件写 `[]`，三个页面都保持原样。
   - 改过这三个页面路由文件的：取数改为 `loader: loadAuthUiOptions`，它只把路径发给服务端，不带查询串与片段；「上次使用」和 `?error=` 改用 `features/auth/visitor-hints.ts` 的 `useVisitorHints` 读取，不要在首次渲染时读地址参数或 Cookie。
   - 自己加过第三方登录按钮的：失败后的去处 `errorCallbackURL` 改用 `features/auth/session-end.ts` 的 `signInErrorURL()`，写死 `/login` 会丢掉语言和原来要去的页面。自己加过魔法链接入口的，改用 `loginHref(getLocale())`，不要带去处，它会写进邮件。单元测试会拦下别的写法。
   - 只想让其中几页提前生成的，清单里只写那几页，没写的保持动态。（适用：target=cloudflare）
13. 处理定价页。
   - 在 `apps/web/src/features/marketing/pricing-kind.project.ts` 写明套餐类型：`both`（订阅与积分包都有，默认）、`subscriptions` 或 `packs`。写错时标题会在金额出现时变一次，服务端日志有 `pricing.kind_mismatch`。
   - 改过定价页的，确认 `snapshot: true` 时显示加载态、不显示金额，用 `features/marketing/pricing-loader.isomorphic.ts` 的 `loadPricing` 取数，目录区用 `pricing-page.tsx` 的 `PricingBody` 标出状态和带价格的套餐数（发布后检查靠这两个标记判断）。收在切换里的价格也要在卡片上写出来。`pricingKind` 移到 `features/marketing/pricing-data.ts`，参数由分组改为套餐列表，目录为空时返回 `undefined`。
   - 删除 `apps/web/src/features/marketing/pricing-pages.project.ts`，以及项目里引用它或依赖定价页提前生成的扩展：定价页不再提前生成。模板同步只报告这类删除，不会替你删。
   - `apps/web/src/features/marketing/pricing-catalog.project.ts` 归项目所有，模板同步不改它。里面的注释若还写读库截止是 3 秒，自己改成 5 秒。
   - 改价脚本跑完后加一步：到后台保存一次套餐。
   - 不要把 `/pricing` 加进预渲染范围：提前生成的页面里没有价格，发布后检查会失败。
14. 自己写的检查或测试若从 `/pricing` 的页面源码里读套餐报价：报价不再输出页面上看不到的价格（例如同一套餐另一个渠道的不同金额）。调用 `isPrerenderedPath`、`prerenderEntryPages` 的代码要多传一个模板配置参数。
15. 核对限流配置。同步工具会从 `apps/web/wrangler.jsonc` 删掉模板自带的 `ratelimits`，加上 `RATE_LIMITER` 绑定和 `apps/web/wrangler.limiter.jsonc`。（适用：target=cloudflare）
   - 自己另加过 `ratelimits` 的，一起删掉：`pnpm check` 不再允许它。代码里直接读 `env.RL_…` 的，改用 `rateLimiter.limit('<策略>', key)`；需要新的限额时，在 `packages/platform/src/capabilities.ts` 的 `defaultRateLimitPolicies` 加一个策略。
   - 改过限额的，把数字移到创建限流的地方（`apps/web/src/server.ts` 的 `createCloudflareRateLimiter` 传 `policies`）。管理员 MCP 用 `plugins['admin-mcp'].rateLimitPerMinute`，现在 Cloudflare 上也生效。
   - 自己写的插件，把清单里 `kind: 'rate_limit'` 的绑定删掉，改用上面的统一入口。
   - `wrangler.limiter.jsonc` 里已发布的迁移标签不能改名或删除。
16. 自己改过发布工作流或部署脚本的，给 `verify-activation.mjs` 加上 `--limiter <输出目录>/wrangler-limiter.ndjson`。计数 Worker 由 `deploy-web.mjs` 最先部署，不要另写步骤。（适用：target=cloudflare）

## 配置变更

- 新增 `apps/web/wrangler.front.jsonc`：前置 Worker 的名称、公开域名、指向主 Worker 的绑定。能写哪些字段由 `pnpm check` 限定。带预发的项目，预发与正式不能写同一个域名（带不带 www 算同一个），否则后发布的会把域名拿走。
- `apps/web/wrangler.jsonc`：去掉 `routes`；各环境必须写 `workers_dev: false`、`preview_urls: false` 和 `placement`。
- 新增 `apps/web/src/front/`，其中 `project.ts` 归项目所有。删除 `apps/web/src/server/project-gate.ts` 与 `staticFirst`。
- 新增 `scripts/deploy/deploy-web.mjs`、`scripts/deploy/placement-regions.json`；`verify-activation.mjs` 改为核对 jobs、计数、主 Worker 与前置。发布工作流不再单独运行 `wrangler deploy` 部署网站，自己改过工作流或写过部署脚本的要跟着换。
- 删除 `apps/web` 的 `deploy:staging`：它只部署主 Worker，不处理域名和前置。手动发布按 deploy-cloudflare 技能 §4 执行；jobs 的同名脚本保留。
- 新增 `apps/web/wrangler.limiter.jsonc` 与 `apps/web/src/limiter/`（限流计数）；删除全部 `RL_*` 绑定，生成器不再分配限流号段；插件清单的 `rate_limit` 绑定类型取消。
- `scripts/worker-budget.json` 新增 `limiter`（压缩后 5 KiB、本机启动 50 毫秒）和 `front`：压缩后 20 KiB、本机启动 50 毫秒。项目钩子确实需要更多的，先去掉重依赖，再按实测调高并写明原因。
- `/api/health` 新增 `front`（前置的版本；为 `null` 说明请求没有经过前置），响应头新增 `x-front-commit`。
- 新增项目自有文件 `front/config.project.ts`（在 `apps/web/src/` 下）：交给前置项目规则的公开配置，默认空。
- 新增两个项目自有文件：`features/marketing/pricing-kind.project.ts`（定价页套餐类型）、`features/auth/auth-pages.project.ts`（提前生成哪几份登录、注册、忘记密码页），都在 `apps/web/src/` 下。后一份写 `undefined` 时按启用的语言各生成一份（各站按域名使用不同默认语言的多站点项目除外，全部保持动态），写 `[]` 时全部保持动态。
- 构建新增一项检查：`apps/web/scripts/check-auth-html.mjs`（登录类页面的登录方式和人机验证 key 与配置一致，正式环境不能有官方测试 key）。清单里少生成一份或多出一份都会构建失败。
- 发布后新增一项检查：`scripts/deploy/check-pricing-html.mjs <站点地址> <目标提交>`（各语言定价页不执行脚本也看得到价格，币种和金额与套餐报价一致，并核对线上就是目标提交）。预发、生产流程自动运行，也可以单独运行；自托管在发布命令里做同样的检查，没通过时退出码是 3，发布包因此多带一个 `pricing-html.mjs`。
- `/api/health` 新增 `pricing.pages`：这个域名下各语言定价页的地址与语言，关闭计费且没开预告价格时为空。发布后检查按它决定查哪些页面、能不能跳过。
- 公开套餐目录的后台刷新间隔由 5 分钟改为 1 小时，爬虫不会再让数据库一直醒着。后台保存套餐仍立即生效；用脚本直接改价的，到后台保存一次套餐即可立即生效，否则约一小时后由下一次访问触发刷新，那一次仍可能看到旧价。
- 定价页不再由服务端读站点公告，横幅打开后才出现。
- 部署缺少无关的变量或绑定时，定价页仍能打开（其他动态页面照旧报错），订阅和积分包的购买按钮显示为不可点。
- 只有构建快照时，公开定价接口不再下发快照里的示例套餐与金额，`plans` 与 `prices` 为空，仍带 `snapshot: true`。
- `deploy-web.mjs` 新增 `check-build`：构建之后、数据库迁移之前核对产物，前置指错主 Worker、主 Worker 绑错计数 Worker，jobs 没有构建出入口文件，或 jobs 解析后的配置不是这个环境的程序和账号，都会停下。两个发布工作流各多一步 `Check built Workers`；预发也改为先构建、核对，再迁移数据库。自己改过发布工作流或写过部署脚本的，照此加上并调整先后。
- 发布后的站点归属检查遇到首页、图标、站点地图、`robots.txt` 返回 404 时会重试，合计最多 60 秒，仍是 404 才算失败。
- `deploy-web.mjs check` 增加第三方登录与前置密钥名称的核对，并拦下首次切换时写了运行位置的提交。它在资源解析之后、数据库迁移之前运行，这时预发或手动 `--apply` 可能已经建好了缺少的缓存、存储桶或队列，留着即可，重跑会认出它们。
- `pnpm deploy:resources --apply` 创建资源之前只核对第三方登录的密钥名称、域名归属、同名 DNS、路由占用，以及旧网站会不会因此断开（域名还是占位值时跳过域名几项）；前置的密钥与运行位置不在这一步核对。发布令牌不需要新权限。维护者本地创建资源用的令牌要有 Workers Scripts Read、公开域名所在 Zone 的 Workers Routes Read，域名还没归任何 Worker 时再加 Zone Read 与 DNS Read。
- 带预发的项目：预发发布工作流的手动入口可以填 `sha` 重新发布旧提交；每次运行的标题写明实际部署的提交，正式发布按它认预发成功。升级前的旧记录仍然有效，但升级合并到 main 之前的运行都不要点 Re-run，改从 main 手动填提交。自己改过这个工作流的，保留 `run-name`，并让它与 `DEPLOY_SHA`、检出的 `ref` 用同一个表达式。
- 第三方登录被取消或失败后，回到同一语言的登录页，并记得原来要去的页面和页内位置；魔法链接失效后回到同一语言的登录页，要重新从原页面进入；注册与邀请的验证邮件打开后也保持原来的语言。
- 根 `turbo.json` 的 `build` 把 `CLOUDFLARE_ENV` 与 `WRANGLER_DEPLOY_CONFIG` 计入缓存键：预发与正式的构建结果不再互相命中。应用自己的 `turbo.json` 给 `build` 写了 `env` 的，要保留 `$TURBO_EXTENDS$`。
- 模板同步：首次同步到本版本时先搬域名再合并，之后的同步保留你在前置里写的名称、域名和主 Worker 指向。配置文件读不懂、写法不能自动搬或搬完核对不符时，会在改动任何文件之前停下；写入中途失败时停在同步分支、不还原任何文件，原分支不变，按打印的步骤恢复后重跑。推断基准版本时，域名改从前置配置读取。
- 发版前的绑定变化检查把 `wrangler.front.jsonc` 一并算进去，并按环境分别比较。
- 用已有项目再生成新项目时，Worker、队列、桶、KV、Hyperdrive 的名称与 ID、域名和统计归属都按新项目重建或留空，不会指向来源项目的线上资源。
- 新生成的 Cloudflare 项目自带前置；正式域名填在 `wrangler.front.jsonc`，运行位置填在 `wrangler.jsonc`，两处都是占位值，不填就不能发布。
- 新生成的自托管项目不带前置的源码、配置、用例和发布工作流。链接检查和关键样式核对（`apps/web/scripts/check-links.mjs`、`check-critical-css.mjs`）要自己给出网站地址，自动检查里不跑链接检查。
- 自动检查的构建一项新增 `test:front`，只在完整检查时运行，见 `docs/ci.md`。
- 上面新增的项目自有文件和 `apps/web/src/front/project.ts` 由模板同步各交付一次：项目里还没有才放一份默认的；同步前已经自己写了的，原样保留，不产生冲突标记。以后模板再改这些文件，也不会改动你的。用已有项目再生成新项目时，这些文件的内容会一起带过去。
- 新项目启用了第三方登录的，`PROJECT_SETUP.md` 在创建资源那一步之前列出要先录入的密钥名称和命令；没启用的不出现这段。

## 同版本的其他改动

<!-- 取自 #819（开发检查与自托管），与前置 Worker 无关；发版时随本文一起定稿，「要你做什么」并入「必须执行的动作」。 -->

### 本机测试不会再误连正式站

- 发生了什么：有几套只该在自己电脑上跑的浏览器测试，没有检查终端里是否残留线上地址；会在预发站注册、付款的测试，也不检查填进来的预发地址是不是正式站。
- 现在：只限本机的测试，只要终端里设了预发或正式站地址就会停下。能连预发的测试，会拿填进来的预发地址和项目部署配置里写的正式域名比对，相同就停下，带不带 `www` 都算同一个站；预发和正式站地址同时设了也会停下。没写进部署配置的正式域名认不出来。
- 对你的影响：网站访客没有任何变化。`apps/web` 里自己新增的 `*.config.ts`（`vite`、`vitest` 开头的除外），没有写明能连哪里时，检查会不通过。
- 要你做什么：在自己新增的每份浏览器测试配置开头加一行 `// e2e-target: local-only`（只限本机）、`staging-only`（可连预发）或 `remote`（都可连），再按报错提示加上拒绝函数。确认正式域名都写在部署配置的正式环境里：`apps/web/wrangler.jsonc`，用了前置配置的项目写在 `apps/web/wrangler.front.jsonc`，两处都会读。

### 「测试没有运行」的检查更准，也更严

- 发生了什么：测试配置换一种写法，检查就可能把正在运行的测试说成没有运行，或者把没有运行的说成正在运行。
- 现在：直白的写法都能读懂；读不准的不再猜，会报「判断不了」，并说明是哪份配置的哪一处。
- 对你的影响：只影响开发时的检查，网站没有变化。改过浏览器测试配置的项目，升级后可能看到「判断不了」，检查会不通过。
- 要你做什么：按提示把那一处写直白，不用移动测试。最常见的是排除列表里按条件加入的几项：改成一直排除，再在需要它们的那个项目里写 `testIgnore: []`。

### 只有一种语言的项目也能通过检查

- 发生了什么：有一项检查默认项目带中文，只有一种语言的项目会失败。
- 现在：语言按项目自己的设置来。
- 对你的影响：只影响开发时的检查。
- 要你做什么：不用做什么；之前为此改过这项检查的，可以换回模板版本。

### 删掉自托管的项目也能通过检查

- 发生了什么：有一项检查默认项目带自托管构建，删掉它的项目会失败，同步模板时还会把相关设置带回来。
- 现在：项目没有自托管构建就跳过，也不会再带回来。
- 对你的影响：只影响开发时的检查。
- 要你做什么：还在用自托管的项目不用做什么。已经删掉自托管构建的项目，`apps/jobs/turbo.json` 里如果还留着 `build:node`，可以删掉。

### 自托管：从带符号链接的目录启动也能正常运行

- 发生了什么：把程序放在带符号链接的目录里启动（例如用 `current` 指向当前版本的目录），网站程序什么都不做就正常退出，没有报错，也不监听端口。后台任务的数据库迁移命令和提示词评测命令有同样的问题。
- 现在：三处都按文件的真实位置判断，照常启动。检查也从脚本目录扩大到全部源码，以后不能再写出这种判断。
- 对你的影响：用模板自带的镜像部署不受影响；自己换过部署目录结构的，不用再绕开符号链接。
- 要你做什么：不用做什么。自己的代码里有同样写法的，`pnpm check` 会指出位置，按提示改用 `scripts/lib/is-main.mjs`。

### 自托管：管理员名单和应急开关写进 `.env` 就能用

- 发生了什么：以前把管理员邮箱名单或应急开关写进 `.env` 不起作用，管理员丢了两步验证设备时，要先发一个新版本才能处理。
- 现在：两项都会传给网站，留空就是关闭。它们始终以当前 `.env` 为准：以前的部署记录里存过的旧值会被去掉，回滚时不会把已关闭的应急开关重新打开。
- 对你的影响：只影响自托管的项目，从升级后的版本开始有效。如果你的 `.env` 里早就写过这两项，升级后会开始生效；回滚到升级前的旧版本时，旧版本不认识这两项，它们不起作用。
- 要你做什么：升级前看一眼 `.env`：应急开关 `ADMIN_STEP_UP_RESCUE` 平时应当留空；名单 `BOOTSTRAP_ADMIN_EMAILS` 里只留该当管理员的邮箱，因为这些账号验证邮箱并登录后会成为管理员。把邮箱移出名单，不会撤回已经给出的管理员身份。以后改了这两项，要重新创建网站容器才生效，只重启不行。

### AI 爬虫逐个点名放行，并有一个上线前检查

- 发生了什么：`robots.txt` 以前只写了对所有爬虫的规则，没有点名；Cloudflare 又有几个开关会悄悄拦下 AI 爬虫，或在 `robots.txt` 前面加上禁抓内容，不专门去看发现不了。
- 现在：`robots.txt` 逐个点名放行 13 个搜索与 AI 爬虫，登录后的页面和接口照旧不让抓，登录、注册、找回密码这类页面现在也不让抓、不收录。新增一个只读的上线检查，报上 AI 爬虫的名字去读你的网站，告诉你哪些爬虫被挡、哪些该有的文字不执行脚本就看不到。它要手动运行，不影响发布。
- 对你的影响：访客看到的页面没有变化。`robots.txt` 里点名的爬虫会变多，以前自己点过名的也会换成这 13 个；切换前后对比 `robots.txt` 时，名字变多属于正常，要看的是每一组允许和禁止的路径对不对。登录、注册页会逐渐从搜索结果里消失。已经自己改过 `apps/web/src/features/seo/crawlers.ts` 的，同步时可能要合并。
- 有自己需登录的入口（如 `/buy`、`/create`）的：登记进 `apps/web/src/features/seo/private-paths.project.ts`，以前写在 `crawlers.ts` 里的也移过来。按开头匹配：可索引页的地址以任何一条私有路径开头（含模板新禁的登录类路径，如 `/login-tips`、`/create-guide`）时，升级后构建会失败，按报错给页面改名（旧地址做 301）或改登记。
- 要你做什么：在 `apps/web/scripts/geo-facts.project.mjs` 登记每个页面必须出现的文字（定位、关键数字、每个套餐的价格），一个部署有多个站点时按域名分开登记，运行 `pnpm --filter ./apps/web check:geo https://<域名>`，按提示改到通过；Cloudflare 各开关该怎么设，见 `docs/runbooks/production-neon.md`「AI 爬虫放行」。这个文件归项目所有，以后同步不会覆盖。

### 还没开收费，也能先公开打算收多少钱

- 发生了什么：以前关闭收费的网站没有定价页，访客和搜索引擎都看不到产品打算怎么收费。
- 现在：可以打开一个开关，让 `/pricing` 显示你写好的计划价格，并写明尚未开放购买。这一页只能看：没有购买按钮，不连数据库和支付服务，也不会告诉搜索引擎现在能买。首页不显示这些价格。
- 对你的影响：默认关闭，不打开时定价页仍是 404。没开收费的网站，首页主区的「查看定价」按钮以前点了没反应，现在没有定价页就不显示，打开预告后去定价页。已经开了收费的网站不受影响；两个开关不能同时打开，否则启动和构建都会报错。
- 要你做什么：想用的，先在 `apps/web/src/features/marketing/pricing-preview.project.ts` 写价格和每一档包含什么（启用了几种语言就写几种，各档名称不能重复），再把 `template.config.ts` 的 `marketing.pricingPreview` 改成 `true` 并重新发布。发布后检查说预告内容不对的，改好后也要重新发布，只重跑检查没有用。开始收费时关掉它，再打开 `billing.enabled`。这个文件归项目所有，以后同步不会覆盖；用已有项目再生成新项目时会清空。
- 自己改过导航、页脚或站点地图，并用 `billing.enabled` 判断要不要显示定价页的，改用 `features/marketing/public-pricing.ts` 的 `publicPricing()`，否则打开预告后这些地方不会出现定价页。

### 不建数据库也能在本机看公开页

- 发生了什么：以前生成项目后，要先建好数据库、填好密钥，才能在本机打开网站；少一样，每个页面都报错。
- 现在：装完依赖运行 `pnpm dev:demo` 就能打开全部公开页；`pnpm preview:demo` 看构建后的样子。Cloudflare 和自托管都能用。演示里没有真实数据：定价页显示示例套餐、不能购买，登录和提交表单写明没有接数据库。不会向统计、错误上报、人机验证等外部服务发请求，也不读你已经配好的 `.dev.vars` 和 `.env` 文件。
- 对你的影响：线上不受影响。演示的构建结果单独存放，不能部署，离开这两条命令也启动不了；正式环境误设了演示开关，程序会直接停下报错，不会悄悄变成演示。平时用 `pnpm dev` 启动而缺配置时，照旧报错，只是多一句可以改用演示的提示。
- 要你做什么：不用改配置。自己加过要查数据库的公开页的，想让它在演示里也能打开，在读数据的地方按 `apps/web/src/server/local-demo.ts` 的 `LOCAL_DEMO` 给出示例或空数据。自己改过 `apps/web/package.json` 里 `build` 或 `build:node` 命令的，把末尾的 `node scripts/check-demo-artifact.mjs dist`（自托管是 `.output`）也带上。不要在部署环境里设置 `LOCAL_DEMO`。

### 首页可以写明官方社媒和 GitHub 主页

- 发生了什么：搜索引擎和 AI 没法从网站本身确认哪些社媒账号是你的。
- 现在：`template.config.ts` 的 `app.sameAs` 可以填官方主页的完整 https 网址，写进首页给搜索引擎读的组织信息。默认空，不输出。
- 对你的影响：不填就没有任何变化。
- 要你做什么：长期运营的站填上自己真实在用的主页，并加一个公开的 `/changelog` 页面，做法见 `docs/create-project.md`「更新日志页」。

### 构建前生成步骤要挂在 Vite 配置上

- 发生了什么：从 0.25.0 起，夜间的完整浏览器测试不再先运行 `pnpm build`，而是直接启动开发服务器；当时的升级说明漏写了这一点。靠 `package.json` 里 dev 或 build 的前置命令往 `public/` 生成文件的项目，夜间检查会因为文件不存在而报 404。
- 现在：新增项目自有文件 `apps/web/scripts/vite-plugins.project.ts`，写在里面的插件在本地开发、浏览器测试、Cloudflare 构建和自托管构建里都会运行。默认空，以后同步不会覆盖。
- 对你的影响：没有构建前生成步骤的项目不受影响。
- 要你做什么：把构建前的生成步骤改成这个文件里的插件，在它的 `config` 钩子里生成，再删掉 `package.json` 里的前置命令；以前直接改 `vite.config.ts` 或 `vite-shared.ts` 加插件的，也可以移过来。生成步骤一次构建会执行多次，要能重复运行；脚本放在 `apps/web/scripts/` 里。生成的公开路径（如 `/data/*`）还没登记的，加进 `apps/web/src/server/static-files.ts` 的 `STATIC_FILES`。改完删掉已生成的文件，直接运行 `pnpm --filter ./apps/web exec vite dev`，确认那些地址能打开。

### 账户页和找回密码的说明更准，重置链接保留语言

- 发生了什么：账户页的「密码」区块对没有密码的人一律写「你使用第三方账号注册」，用邮箱验证码注册的人看到的是错的。没开邮箱密码登录的网站，两步验证仍叫人先设置密码。重置密码后，提示只说其他设备会退出，其实当前这台也要重新登录。从中文页面找回密码，邮件里的链接打开的是默认语言的页面。
- 现在：
  - 没有密码的账号都写「当前账号没有设置密码。」。开着邮箱密码登录的网站，下面多一个「通过邮件设置密码」的链接，进入原有的找回密码页；设好后可用邮箱和密码登录，原来可用的方式照旧。
  - 没开邮箱密码登录时，没有密码的账号在两步验证里看到的是两步验证只用于密码登录、当前网站不提供这种登录方式。
  - 重置成功的提示写明所有设备都要重新登录，包括当前这台。
  - 找回密码的邮件链接回到提交时那种语言的页面。
  - 账户页各区块的底色、标题和间距统一。定价页在浏览器关掉 JavaScript 时的提示改成更清楚的说法。
- 对你的影响：文案键 `account_password_nopassword` 和 `auth_your_password_has_been_updated_other_signed_in` 的意思变了，键名不变；新增 `account_password_set` 和 `account_twofactor_passwordonly`。重置密码让所有设备退出是原有行为，没有改。
- 要你做什么：改过这两条旧文案或加过其他语言的，按新的意思重写，并补上两个新键的译文。自己渲染 `PasswordSection` 或 `TwoFactorSection` 的，补上 `passwordAvailable` 参数，值取自 `loadAccount`。项目自己调用 `requestPasswordReset` 的，`redirectTo` 写成 `mailReturnURL('/reset-password')`（`features/auth/session-end.ts`）；写死公开页面地址的，单元测试会报出来。

### 从空间邀请来的人，注册、找回密码、切换语言后都回到同一份邀请

- 发生了什么：还没注册的人打开邀请、从登录页点「注册」，注册完进了自己的个人空间，要回去翻邮件重新打开邀请。中文邀请登录后变成默认语言。邀请邮件的链接一律打开默认语言的页面，和邮件正文的语言可能不同。从登录页点「忘记密码」，重置完也找不回邀请。在邀请、登录、注册、找回密码、重置密码、验证邮箱这几页切换语言，邀请会丢；验证失败的页面切换后还会显示成验证成功。
- 现在：
  - 密码注册、邮箱验证码、登录链接、第三方登录，以及先验证邮箱再登录，完成后都回到同一份邀请，并保持邀请链接的语言。
  - 找回密码也一样：申请、邮件里的链接、重置成功或链接失效、回登录页，都带着这份邀请。
  - 在这几页切换语言，邀请不丢，并换成新语言的邀请；验证失败、登录失败的提示也还在。
  - 在重置密码页切换语言，重置链接不会带过去，页面显示链接已失效，可以重新申请，也可以后退回到原来那页继续。这样重置链接里的令牌不会再多进一次访问日志。
  - 登录过的人在带令牌的页面（重置密码、邀请、分享页、临时对话、支付回跳等）切换语言或做其他操作时，发给服务器的来源地址不再带着令牌，只留页面路径。其他页面照旧。
  - 仍有一处没覆盖：登录、注册、忘记密码页刚打开、脚本还没加载完时，就点它们之间的链接（「注册」「忘记密码」「返回登录」），邀请带不过去，要重新打开一次邀请邮件。
  - 邀请邮件的正文和页面用同一种语言：收件人账号的语言本站支持时用它；还没注册，或本站已经没有这种语言时，用默认语言。
- 对你的影响：登录后能回到带已启用语言前缀的邀请页。邀请地址同时认得更严：路径必须写成 `/accept-invitation`（可带语言前缀，大小写一致，末尾不加斜杠），后面只有 `?id=` 和一个有效的邀请编号；其他写法登录后进 `/app`。模板自己发出的邀请邮件不受影响。项目自己改过登录、注册、找回密码、重置密码、验证邮箱、接受邀请这几页，或改过 `AuthLayout`、`LanguageControls` 的，同步时可能要合并。
- 要你做什么：自己调用 `invitationUrl` 或 `toTemplate`（`apps/web/src/server/auth-email.ts`）的，补上最后一个语言参数；自己的页面要在登录后回到邀请的，地址用 `invitationHref(语言, 编号)` 生成（`features/auth/login-href.ts`），不要手写；自己的服务端代码从来源地址（`Referer`）读查询参数的，在带令牌的页面上读不到了，改用函数参数传；自己改过 `apps/web/src/start.ts` 里 `serverFns.fetch` 的，把改动移到新文件 `apps/web/src/server-fn-fetch.ts`；自己写了注册或找回密码页的，验证和重置邮件的回跳地址改用 `mailReturnURL`。自己的页面用了 `<LanguageControls placement="inline" />` 的，改成 `placement="bare"`，底色和内边距用 `className` 补（写法见 `auth-layout.tsx`），类型检查会报出来。其他项目不用做什么。

### 没启用的统计代码不再下载给访客

- 发生了什么：PostHog、Clarity 和 Cloudflare 自带统计即使没有启用，它们的接入代码也会随首页下载。
- 现在：正式构建按 `template.config.ts` 去掉没启用的那几项，首页脚本更小。启用任何一项时，统计行为和页面安全策略与以前一样。
- 对你的影响：不用做什么。项目自己改过 `apps/web/src/features/analytics/` 里 `client.ts`、`track.ts`、`head.ts` 或 `analytics.tsx` 的，同步时可能要合并。

### 首页下载的脚本更少，登录客户端不会再混进来

- 发生了什么：读取「登录已过期」提示的代码会顺带引用整个登录客户端（约 16 KB）。首页或公开页放了对话、分享等功能的网站，访客一打开就要下载它。定价页、账单页和对话页的加载骨架也留在每一页都下载的公共脚本里。
- 现在：登录后跳去哪里的计算单独成一个小文件，加载骨架改为打开对应页面时才下载，并且单独成一个文件，不用等整页内容下载完就能先显示；首页与各页共用的页头页脚单独成一个脚本。模板首页的脚本从 218,524 字节降到 208,668 字节，打开后一共要下载的脚本从 305,980 字节降到 284,604 字节（压缩后）。首页再混进登录客户端时，设了 `homeScriptGzipBudget` 的项目构建会失败，没设的给出警告。
- 对你的影响：首页脚本上限不变。项目自己的页面写了加载骨架却没有单独拆出来的（包括和页面组件拆在同一组的），单元测试会失败并列出是哪几个文件。
- 要你做什么：
  - 从 `features/auth/auth-client.ts` 导入 `AFTER_SIGN_IN_PATH`、`safeAppDestination`、`requestedDestination`、`signInDestination` 或 `signInCallbackURL` 的，改从 `features/auth/sign-in-destination.ts` 导入；导入 `requestLogPath` 的，改从 `features/seo/request-log-path.ts` 导入。类型检查会报出没改的地方。
  - 自己的页面有 `pendingComponent` 的，在同一个路由选项里加上 `codeSplitGroupings`，让骨架独占一组，写法照测试的报错。骨架不要从路由文件里导出，导出的拆不出去；几处共用的移到单独的文件。
  - 从 `features/marketing/pricing-page.tsx` 导入 `PricingHero`、`PricingHeading`、`PricingFacts`、`PricingBody`、`PricingFaq`、`PricingSkeleton` 或 `PricingState` 的，改从 `features/marketing/pricing-frame.tsx` 导入；改过这几段样式或文字的，把改动挪过去。类型检查会报出没改的导入。

### 前置的项目规则能读到公开配置

- 发生了什么：前置 Worker 的部署配置里没有站点标识、语言清单这类公开配置，`front/project.ts` 里的规则读不到，只能自己想办法在构建时塞进去。
- 现在：新增项目自有文件 `apps/web/src/front/config.project.ts`。构建时把主程序的公开变量和模板配置交给它，返回的内容会写进前置，`gateProjectRequest` 的第三个参数和 `finalizeResponse` 的 `context.config` 都能取到。
- 对你的影响：默认是空的，不用的不受影响。以后同步不会覆盖。`front/project.ts` 里已经写好的两参数 `gateProjectRequest(request, env)` 不用改，类型检查和运行都照旧；要用公开配置时再加第三个参数。
- 要你做什么：自己改过 `apps/web/scripts/build-front.ts` 来塞配置的，把取值移到这个文件，再把构建脚本恢复成模板版本。密钥不要放进来，照旧用 `wrangler secret put` 录入。

### 发布检查、请求日志和菜单的几处修正

- 发生了什么：内联脚本里有 `i<k.length` 这类写法时，发布检查会漏读后面的正文，误报「缺少内容」；请求日志把 `/llms-full.txt` 当成收录密钥文件，记成 `/{key}.txt`；错误上报里带查询参数的这类地址认不出来；鼠标悬停打开的菜单在电脑很忙时，移开后可能不关；生成的项目缺少自托管的三个示例配置（备份、对象存储、只读副本）；只卖一类套餐或只有一种语言的项目，`test:front` 会失败。
- 现在：都已改好。`test:front` 的错误出口检查没跑完时，会写明停在哪一步。发布检查改用按 HTML 标准解析的库 `parse5`，属性里写着标签字样也不会读错。`indexnow`、`llms-full`、`security` 这几个公开文件名（不分大小写）不能再当 `INDEXNOW_KEY`，设成它们按没有配置处理，不提交收录。`test:front` 按 `pricing-kind.project.ts` 写明的套餐类型和启用的语言核对。
- 对你的影响：同步后会多出 `deploy/selfhost/.env.backup.example`、`.env.object-storage.example`、`.env.replica.example`，`.gitignore` 也多三行例外，每行只放行其中一个文件。
- 要你做什么：`.gitignore` 自己改过、同步时有冲突的，保留 `!/deploy/selfhost/.env.backup.example` 等三行，否则这三个文件提交不进去；不要写成 `!.env.*.example`，那会把别处装着真实配置的同名文件也放进仓库。`INDEXNOW_KEY` 正好是上面三个名字之一的，换一把随机的密钥，web 运行环境和生产部署的 GitHub secret 两处一起换。定价页的付款链接不进 `/app` 而是自己的入口（如 `/buy`）的，确认它已登记在 `private-paths.project.ts`。

### 构建不再被占用的调试端口卡住

- 发生了什么：构建会占用固定的调试端口 9229（带工作区配置时是工作区自己的端口）。同一台电脑上有别的程序占着它时，首页预先生成会报 500，构建失败，看不出原因。
- 现在：构建和 `vite preview` 都不再打开调试端口；本地开发照旧。
- 对你的影响：影响构建和构建预览。在构建预览里用调试器连 9229 的，改到本地开发里连。
- 要你做什么：不用做什么。

## 数据库变更

无

## 部署顺序

合并进主分支之前，先在自己的分支上手动跑一次全套端到端测试（Actions 里的 Nightly 选这个分支运行），全部通过再合并：合并请求上的检查只跑其中一部分，合并后又随时可能切换。

首次切换分两次发布，两次之间核对通过再继续。不要合并成一次：分开做，出了问题能分清是哪一步造成的。

首次切换的实测（2026-12-30，一个正式站）：第一次发布约两分钟完成；域名移交期间有一次探测返回 500，下一次探测（约三秒后）已恢复。满 24 小时后做第二次，约两分半钟，期间探测全部正常。选访客少的时候做。

1. **第一次：换入口，运行位置写 `off`。** 照平时流程发布即可，发布脚本会自己认出域名还归主 Worker，按下面的先后执行：
   1. 资源解析之后、数据库迁移之前先只读核对：运行位置是不是 `off`、前置登记的密钥录了没有、主 Worker 是不是还只靠自己的 `workers.dev` 地址对外服务（是就停下，先做第 1 条）、每个域名归谁、有没有同名 DNS 记录、有没有别的路由占用。不合格就停下，数据库和线上程序都没有改动；预发缺少的缓存、存储桶或队列可能已经建好，不用删。
   2. 部署限流计数 Worker，它要先于主 Worker 存在。
   3. 部署前置并接过域名；每个域名都连续 3 次证明由前置处理后，才继续。
   4. 部署主 Worker，它从此没有公开地址；最后核对各 Worker 的版本与域名归属。
2. 按「验证」核对静态页、登录、付款回调。
3. **第二次：打开运行位置。** 把 `placement` 改成第 6 条选定的地区，单独发布一次，再核对速度。
4. 之后的日常发布不用管先后：脚本先更新计数 Worker 和主 Worker，再更新前置。

中途失败时按提示处理，然后重跑同一次发布，脚本会重新读取域名现在归谁再决定下一步。关于域名：

- 域名从主 Worker 转到前置，是在同一个 Cloudflare 账号里改归属，不需要改 DNS，也不用先删掉旧绑定。
- 已有同名 DNS 记录时，流水线里的 wrangler 会**直接覆盖**它，而不是绑定失败，所以发布脚本查到就停。先弄清那条记录的用途再处理。控制台的行为不同：已有同名 CNAME 时不能创建（[官方说明](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)，2026-12-25 核对）。
- 域名在 Cloudflare 的跳转规则里先被跳走的，前置接不到请求，发布会停下；处理办法见 `docs/07-infrastructure.md` §0。

带预发的项目：先在预发做完全部步骤，再安排正式站。预发还在用 `workers.dev` 地址的，先给它定一个自有域名，绑到现有的预发主 Worker，改好 web 与 jobs 的 `APP_URL`、预发发布工作流里的地址、文件桶跨域、第三方登录和支付的测试回调，确认正常后再切换；切换后 `workers.dev` 地址不再可用。

## 验证

1. 本地：`pnpm check`、`pnpm build`、`pnpm check:worker-budget` 通过；`pnpm --filter ./apps/web preview:front` 打开的就是访客看到的网站，逐个试你移过来的跳转、多域名和语言规则。`pnpm --filter ./apps/web test:front`（需要 Docker）在构建产物上测各 Worker 的配合。
2. 每个公开域名打开 `/api/health`：`version` 与 `front.version` 都是本次提交，响应头有 `x-front-commit`。
3. 主 Worker 在控制台里没有任何域名、路由和 `workers.dev` 地址。发布脚本只查公开域名所在的 Zone，所以在控制台逐个打开账号里其他 Zone 的 Workers 路由页，确认没有一条还指向主 Worker。
4. 打开 `/login`、`/register`、`/forgot-password`：按钮与 `auth.oauth` 一致，人机验证能通过；用第三方登录一次后退出，再打开登录页，那个按钮上有「上次使用」；打开 `/login?error=access_denied` 有错误提示。
5. 首页、博客、定价页、登录、第三方登录、上传、对话、一次付款回调各走一遍；开着爬虫上报的，用伪装的爬虫标识访问一个静态页，确认后台收到记录。
6. 限流：在登录页用不存在的邮箱和错误密码连续提交，一分钟内第 11 次起提示次数过多；等一分钟后恢复。打开运行位置之后再试一次，并比较两种邮箱的登录快慢：打开之前登录过的，和从没用过的。
7. 打开运行位置后，`/api/health` 的响应头 `cf-placement` 是对照表里的机房，`db.latencyMs` 接近对照表的数值（刚发布时会偏高，多读几次再判断；含建立连接，对照表 5 毫秒的实测约 10 毫秒）；首页速度没有变化。

## 回滚

- **从 main 的手动发布入口重新发布上一个正常的提交**，主 Worker 与前置会一起换回去，不要只退其中一个。先停止往 main 合并，再按下面做，填的都是第 1 条记下的那一份：
  - 正式：Actions 里选 main 运行 Deploy production，填旧标签；命令是 `gh workflow run deploy-production.yml --ref main -f tag=vX.Y.Z`。
  - 预发：Actions 里选 main 运行 Deploy staging，`sha` 填旧提交的完整编号；命令是 `gh workflow run deploy-staging.yml --ref main -f sha=<完整提交>`。成功后撤回 main 上的切换合并，否则下一次合并又会切换。
  - 误合并而没有固定域名的旧提交：发布会在改动任何东西之前停下，旧网站照常；直接撤回那次合并，不要手动填旧提交。
- 退回还没有计数 Worker 的旧版本时，发布照常成功，旧版本用回自带的限流；计数 Worker 留在账号里不动，不要删除，再次升级时继续用。旧版本的主 Worker 若仍固定在数据库旁边，限流会拦不住，所以退回后要确认运行位置也一并退回。
- 退回没有前置的旧版本时，由旧的网站 Worker 取回域名，多出来的前置 Worker 不再接到访客，删除它之前先取得同意。
- 不要给旧提交推送新标签：旧提交自带的发布流程没有新的核对。
- 只想撤回运行位置：把 `placement` 改回 `{ "mode": "off" }`，发布一次。
- 退回前流水线会核对数据库迁移能否兼容旧代码；本版本没有数据库变更。退回旧版本后，移到 `front/project.ts` 的规则由旧版本自己的 `project-gate.ts` 继续执行，所以不要在旧结构上改规则后忘了同步到新文件。

## 已知问题

- 换人机验证的公开 key 后、重新发布之前，登录类页面仍用旧 key。先发布新页面，再停用旧 key。
- 上面的秒数来自本地计数加推算，不是真实日韩访客的实测。
- 亚洲创建的旧智能体对话不会搬到数据库旁边，可能比以前慢。
- 打开或更换运行位置之前用过的 IP、邮箱和令牌，限流计数可能还留在原来的地区，登录会比新的慢一些。
- 分享卡片的图片缓存集中到数据库附近的一处，离它远的访客重复打开时稍慢。
- 数据库地区不在对照表里的站，填地区之前必须先实测，否则发布会停下；可以先写 `{ "mode": "off" }`，只得到静态页变快的好处。
