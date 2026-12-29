# Design

## Context

动机见 proposal.md。与方案有关的现状：

- `apps/web/src/server.ts` 是唯一入口，依次执行请求编号、环境校验、项目闸门、预渲染页查找、动态处理。首页虽是静态的，也要等整个入口的代码启动。
- 合并到 main 且 CI 通过后会自动部署预发，所以任何合并都会改变预发。
- 三个已有衍生站都是 `staticFirst = true`，没有项目用 `false`。它们的入口各有自己的改动：www 跳转、按域名选页、爬虫上报、整站 noindex。爬虫上报需要最终状态码，只有「请求前」的钩子不够用。
- 提速主要针对日韩访客访问美东（主人 2026-12-24 明确）。三个衍生站的主 Worker 都没设运行位置，默认在访客附近执行；它们的生产库在美东，模板预发库在 `aws-us-west-2`。静态页慢在启动，动态页慢在一步等一步地查库，每次都跨洋。
- `docs/runbooks/production-neon.md` §1a 记录：主人此前选定预发不绑定自定义域名，预发部署令牌只有账号级权限。

### 依据

「试验」指 2026-12-23 预发前置试验；「本地」指 2026-12-24 用 wrangler 4.146.0 跑的两个最小 Worker，不代表线上结果。

| 事实 | 依据 |
|---|---|
| 冷启动首页首字节中位数 / p75：前置 272 / 286 ms（21 次），主程序 1043 / 1204 ms（17 次） | 试验 |
| 启动 CPU 中位数 / p75：前置 6.4 / 9.3 ms，主程序 487 / 673 ms | 试验 |
| 已启动时两者没有可分辨差异；`/login` 冷启动两边都约 1.5 秒 | 试验 |
| 大请求体逐字节一致；客户端 IP、地区、Cookie、Origin、签名头、主机名、查询串保留；302 与多个 Set-Cookie 保留；断开后 `waitUntil` 跑完；WebSocket 到 Durable Object 可用 | 本地 |
| 前置没有、主程序有的文件能取到；两边都没有时返回 404 `no-store` | 本地，两个独立进程 |
| 用仓库现有代码打包的最小前置 gzip 3.7 KiB；改从 `@saas/config` 根入口导入则为 27.7 KiB | 本地 |
| 放弗吉尼亚（`aws:us-east-1`，落在 IAD）查一次美东库 13–18 ms；与库同名的 `aws:us-east-2` 落在 ORD，36–42 ms；不放置、从洛杉矶进 95 ms | xuanxue-saas 预发库实测，2026-12-24（该项目 PR #479 的说明） |
| 执行位置从洛杉矶换到东京，查一次美西库多约 105 ms | `docs/07-infrastructure.md` §8，2026-10-03 实测；当时的库在开发者本机，只取差值 |
| Smart Placement 在约 3,000 次请求后仍没有把 Worker 移到库旁边 | 同上 |
| 放置只对默认入口的 `fetch` 生效；RPC、具名入口、定时任务不受影响；跨机房时不传 `ctx.props`；经 ASSETS 绑定取的文件从 Worker 执行处返回 | [放置](https://developers.cloudflare.com/workers/configuration/placement/) |
| 原生限流绑定按执行机房、实际上按每个运行实例各自计数，主 Worker 放置后拦不住 | [限流](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/#locality)；2026-12-28 在预发与临时 Worker 实测，见第 14 节 |
| Durable Object 默认建在首次 `get()` 的附近，建好后不搬 | [数据位置](https://developers.cloudflare.com/durable-objects/reference/data-location/) |
| 定价页、登录页、注册页现在都是动态页（响应带 nonce）；首页、博客、法律页、指南是预渲染页 | 预发响应头，2026-12-24；定价页另核对了 headbopcreator 与 xuanxue-saas 两个域名 |
| 定价页、登录页、注册页、忘记密码页都能预渲染成功。定价页成品没有可见金额，只有加载态，所以最后没有采用（见第 13 节）；登录页却把示例假凭据当真，写死了 Google 按钮和测试用验证组件 | 临时改预渲染范围跑一次 `vite build`，2026-12-24，改动未提交 |
| 正式站定价页的 HTML 现在直接带真实金额和商品报价数据（headbopcreator 3 条，xuanxue-saas 每个域名 16 条） | 只读抓取，2026-12-24 |
| 服务绑定不增加请求费，默认同机同线程执行；目标 Worker 须先存在 | [服务绑定](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) |
| `!` 排除规则优先；未排除且文件不存在时才进入 Worker | [run_worker_first](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/) |
| 单次全量部署也有新旧混用的几秒 | [版本混用](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/) |
| 关 `workers_dev` 不会关掉版本预览地址，须另设 `preview_urls: false` | [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) |

官方链接（含第 11 节）均于 2026-12-24 核对。线上转发时的客户端 IP、支付回调、流式、WebSocket 与分享卡片缓存**尚未在真实 Cloudflare 上验证**，列为切换后的必测项。

## Goals / Non-Goals

**Goals:**

- 冷启动时首页不等主程序；主程序出错或正在启动时，预渲染页照常可看。
- 日韩访客的动态请求只跨洋一次，多次查库的页面和接口明显变快。
- 动态功能的行为、权限与限流额度不变。
- 预发能完整演练切换、日常发布和回滚。

**Non-Goals:**

- 不缩短主程序自身的启动：冷启动的动态请求仍要等它。
- 不搬数据库，不改后台任务（jobs）的运行位置。
- 不改正式网站，不决定哪个站试点。
- 不改自托管结构，不做保温请求，不引入新的缓存产品。

## Decisions

### 1. 只有一条分流规则

前置收到请求后依次：生成请求编号 → 项目闸门（静态目录里的文件不过闸门，与主 Worker 一致）→ GET/HEAD 且非 WebSocket 时查静态文件 → 命中即返回，否则把原请求转给主 Worker → 项目最终响应钩子 → 返回。前置不维护动态路径清单，新增路由不用改它。

| 内容 | 归属 | 说明 |
|---|---|---|
| `/assets/*`、`/og/*`、`/fonts/share-card/*`（登记在 `static-files.ts`） | 前置的静态层 | 存在时不执行 Worker 代码（其中的 `.html`、`.txt`、`.xml` 与带转义的地址除外）；不存在时见第 4 节 |
| 预渲染页（完整清单见第 13 节）、`favicon.ico` | 前置 | 先经闸门，再补安全头 |
| 尾斜杠、`.html`、`/index` | 前置 | 沿用现有 307 到规范地址，只对存在的预渲染页生效 |
| www 跳转、多域名选页 | 前置的项目闸门 | 选页只影响静态查找，未命中时转发原始请求 |
| 404 页面 | 主 Worker | 文案、语言与项目错误页都在主程序 |
| 静态目录下不存在的文件 | 主 Worker | 404、`no-store`，不渲染页面 |
| robots.txt、站点地图、IndexNow 密钥文件 | 主 Worker | 当前即动态生成 |
| 分享卡片与字体 | 主 Worker | 继续从自己的静态副本读取字体，不经前置绕回 |
| 定价页、登录提交、接口、支付、上传、对话、WebSocket、Durable Object、限流 | 主 Worker | 绑定与密钥全部留在主 Worker。登录、注册、忘记密码页的页面外壳改由前置返回，见第 13 节 |
| 爬虫上报 | 前置的最终响应钩子 | 预渲染页和动态响应都能拿到最终状态码；静态目录里存在的文件由静态层直出，不经过钩子；模板默认不做事 |
| 整站 noindex | 前置的最终响应钩子，加 `public/_headers`；robots.txt 仍由主 Worker | 钩子用 `withResponseHeaders` 加头；直出目录不经过钩子，在 `_headers` 中还没有该头的目录（模板是 `/assets/*`）下加 `X-Robots-Tag: noindex` |
| 静态 HTML 的 CSP 哈希 | 前置 | 复用 `withStaticSecurityHeaders` |
| 动态页的 CSP nonce | 主 Worker | 前置不改动已有安全头 |
| 请求编号 | 前置生成，主 Worker 沿用 | 见第 2 节 |
| 日志 | 主 Worker 照旧写 `http.request`；前置只写异常的事件名与错误类型，闸门、静态查找、主 Worker、最终钩子、后台工作各一个事件名，不写正文、cause 与堆栈 | 与现状一致：静态命中今天也不写日志，不新增日志量 |

任务 1.2 之前，CSP 里带有取自主 Worker 密钥的 Sentry 地址，前置拿不到。浏览器端并没有使用 Sentry（模板与三个衍生站都没有浏览器 SDK），而现有规范要求只列实际使用的来源，所以 1.2 已从两边一起去掉该来源。其余公开值（分析、pvuv、R2 账号）在构建前置时从 web 已选定环境的配置读入，只有一份来源。

### 2. 转发与信任

转发用 `new Request(原请求, { headers })`，只覆盖两个内部头：`x-request-id` 与 `x-front-version`。这样方法、请求体、地址、`request.cf`、取消信号与 `redirect: manual` 都保留。前置不读取、不缓冲请求体，101 响应原样返回。

| 功能 | 为何照常 |
|---|---|
| 客户端 IP 与限流 | Cloudflare 边缘写入 `cf-connecting-ip`，前置不改写，主 Worker 仍从同一头读取。官方文档没有逐字说明服务绑定下的该头，切换后用真实请求核对 |
| 地区、协议、主机名 | `request.cf` 与 URL 随请求传递 |
| 会话 Cookie、防跨站校验、登录回跳 | 浏览器看到的域名不变，Cookie、Origin 与 Set-Cookie 原样传递，`APP_URL` 仍是公开地址 |
| 支付回调验签 | 请求体不解析，签名头不改 |
| 上传、流式对话 | 请求与响应都按流传递 |
| WebSocket 与 Durable Object | 升级请求跳过静态查找；类和数据仍属于原主 Worker，不迁移 |
| 后台延续任务 | 仍由主 Worker 自己的 `waitUntil` 承担 |

**请求编号**：前置总是新生成并覆盖访客传来的值；主 Worker 在请求带前置版本头、且编号为合法 UUIDv7 时沿用，否则自己生成。没有前置版本头就是没有经过前置（本地开发、构建期预渲染、尚未切换的环境），此时入站编号不可信；不为此设开关。主 Worker 没有公开地址，所以这个头不能由访客直接送达。

**防绕过**：主 Worker 每个环境都不写 `routes`，`workers_dev: false`，`preview_urls: false`。`scripts/production/check-front-worker.mjs` 在合并前检查（`pnpm check`）；发布后再从 Cloudflare 读取实际状态，确认主 Worker 没有域名、没有公开地址。即使误开了地址，客户端 IP 仍由边缘写入，登录与权限也由主 Worker 自己校验，不会因此失守。

不用共享密钥：它会多一份要轮换的凭据，而没有公开地址已经足够。不用绑定的 `ctx.props`：主 Worker 设了运行位置后，跨机房时该值不会传递。前置必须调用主 Worker 的默认 `fetch`，绑定不得写具名入口，否则放置不生效。

### 3. 构建

- 前置源码在 `apps/web/src/front/`：`index.ts`（模板）与 `project.ts`（项目自有）。
- 配置在 `apps/web/wrangler.front.jsonc`：名称、域名、静态规则、到主 Worker 的绑定、版本元数据。没有密钥、数据库、KV 或队列。
- 主程序的 Vite 构建不变；之后由 `scripts/build-front.ts` 单独打包前置，写出 `dist/front/index.js` 和已选定环境的 `dist/front/wrangler.json`。两者用同一份 `dist/client`。
- 需要轻量子入口 `@saas/config/analytics` 与 `@saas/platform/cloudflare/request-metadata`，避免带入校验库。

不用 Cloudflare Vite 插件的附属 Worker：该插件只给入口 Worker 配静态资源（[官方说明](https://developers.cloudflare.com/workers/vite-plugin/reference/static-assets/)），而主 Worker 必须保留自己的静态副本；源码里也只搬运入口 Worker 引用的资源。单独打包影响最小。

本地开发仍是 `vite dev` 只跑主程序：页面实时渲染，源码模块与 `public/` 里的文件由 Vite 直接提供，不用 `run_worker_first` 规则。前置在构建产物上验证：wrangler 4.146.0 在一个进程里同时跑两个带静态资源的 Worker 时，读取另一份资源会返回 500，换成两个进程后正常，所以测试脚本固定用两个进程。

### 4. 静态文件与新旧混用

主 Worker 的静态规则修复（静态目录 404 被缓存一年）已由 #798 合并，随 0.27.0 发布。规则清单、缺失文件的处理函数和构建检查都以它为准，本 change 不另写一套，只把同一组规则用到前置。

前置和主 Worker 都带同一次构建的静态文件，`assets` 使用同一组规则：

- `html_handling: "none"`；`run_worker_first` 只列必须先进 Worker 的内容：`/favicon.ico`、`/*.html`、`/*.txt`、`/*.xml`，以及 ASCII 转义写法 `/*%2*` 到 `/*%7*`。图标与 `.txt`、`.xml` 可能按域名改写，也要让服务端统计看到；转义写法若直接进静态层，会先 307 到真实文件名，绕开闸门。
- 可以直接公开的静态目录登记在 `src/server/static-files.ts` 的 `STATIC_FILES`（模板为 `/assets/*`、`/og/*`、`/fonts/share-card/*`），不进 `run_worker_first`：文件存在就由静态层返回，不执行 Worker。目录里的 `.html`、`.txt`、`.xml` 与带转义的地址仍先到 Worker，内容与缓存不变。
- 不使用 `"/*"` 加 `"!/assets/*"`。排除路径即使文件不存在也归静态层，而 `_headers` 按路径生效，于是 404 会带上一年缓存。
- 登记的静态路径不过闸门。前置查不到就问主 Worker；主 Worker 也没有，才由 `staticFileResponse` 返回 404 `no-store`，不渲染页面。
- 预渲染页由 `staticAsset` 自己按地址找文件，把 `/about/`、`/about.html`、`/index.html` 等写法 307 到无后缀的规范地址。静态层对别的地址的跳转不算找到文件，不转给访客。
- 本地开发不用这组规则，页面脚本由 Vite 提供。

| 时间窗 | 页面与脚本 | 结果 |
|---|---|---|
| 主 Worker 已新、前置仍旧 | 旧首页配旧脚本 | 都在前置，正常 |
| 同上 | 新动态页要新脚本 | 前置没有，主 Worker 有，正常 |
| 前置部分节点已新 | 新首页的脚本请求落到旧节点 | 主 Worker 已有新文件，正常 |
| 前置已新，访客还开着旧页 | 旧脚本两边都没有 | 与今天一样取不到，但 404 不再被记住一年 |
| 回滚中 | 先回主 Worker，再回前置 | 静态文件规则相同；新页面调用旧接口的短暂不匹配与今天的回滚相同 |

构建后检查（`apps/web/scripts/check-static-routing.ts`，已随 #798、#799 合并）：

- 配置：`assets.binding` 为 `ASSETS`；`html_handling` 必须为 `none`；`not_found_handling` 不写或为 `none`，否则静态层会代替缺失的文件返回页面；`run_worker_first` 是路径列表，不得有 `!` 规则。查两份配置的顶层与各环境，以及本次构建实际生效的主 Worker 配置；两份配置每个环境生效的 `run_worker_first` 相同。
- `run_worker_first` 不得碰到登记的目录。例外是全站规则 `/*.html`、`/*.txt`、`/*.xml` 与 `/*%2*` 到 `/*%7*`：它们本来就会覆盖登记目录里的同类地址，只多经一次 Worker。
- 文件：`dist/client` 的每个文件要么已登记，要么命中 `run_worker_first`，新增文件漏登记会直接失败。例外是平台自己读取、不公开的 `/_headers`、`/.assetsignore`；`/.dev.vars`、`/wrangler.json` 只有被 `.assetsignore` 排除才放行，否则按会被公开报错。
- 不得有 `_redirects`（报错指向 `apps/web/src/front/project.ts` 的 `gateProjectRequest`），不得有同名的 `X` 与 `X.html`。

### 5. 部署、核对与回滚

**日常发布**：资源解析 → 构建全部 Worker → 数据库迁移 → jobs → 限流计数 Worker（第 14 节）→ 主 Worker → 前置 → 核对。预发保持现有「迁移在构建之前」的顺序。前置的绑定要求目标先存在，且新脚本需要先在主 Worker 就位，所以主 Worker 在前。

**顺序判定**：发布脚本只读查询每个域名的归属，并逐个探测实际由谁回应，按下表决定。每一行都先部署限流计数 Worker：主 Worker 绑定的 Worker 不存在时 Cloudflare 拒绝部署；目标提交没有它的配置时跳过。中断后重跑按当时的状态重新判定，不另存进度、不加锁。

| 控制面与探测 | 顺序 |
|---|---|
| 主 Worker 正用自己的公开地址（workers.dev 或预览地址）对外服务，而配置里的域名都没有归属 | 停下，不改动任何东西 |
| 主 Worker 不存在，或配置里的域名都没有归属（主 Worker 没有在对外服务） | 主 Worker → 前置；主 Worker 只核对控制面，不等公开健康 |
| 任一域名仍归主 Worker（含只切了一部分） | 前置 → 逐域证明 → 主 Worker |
| 域名全归前置且启用，每个域名都能证明由前置处理 | 日常：主 Worker → 前置 |
| 域名全归前置，但有域名停用或证明不了 | 先修前置 → 逐域证明 → 主 Worker |
| 部分归前置、部分没有归属（主 Worker 已在） | 前置 → 逐域证明 → 主 Worker |

旧主 Worker 自己能处理闸门和静态页，前置接上它即可工作；新主 Worker 已不含闸门，所以前置没有接住全部域名之前不更新主 Worker。

**旧主 Worker 还没绑固定域名就合并**：这时先更新主 Worker 会关掉它的公开地址，前置接管之前网站没有入口。所以在创建资源、迁移和部署 jobs 之前就停下（创建资源前复用发布核对的同一个域名归属检查，域名归别的 Worker、同名 DNS、路由占用也在这里停），提示先发布一份「旧结构加固定域名」的提交；不自动代为切换，因为那份提交同时是退路。

真正的新站和只为录入密钥而建的空 Worker 仍要能走首次上线，区分依据是**当前承接流量的版本有哪些绑定**，2026-12-28 核对：

- `wrangler secret put` 遇到不存在的 Worker 时，先上传一个空脚本、绑定为空，再写入密钥（wrangler 4.146.0 源码 `createDraftWorker`），不改 workers.dev 开关。所以空 Worker 只有密钥一种绑定，而真正的主 Worker 一定还有数据库、缓存等绑定。
- 不用「有没有部署」：写入密钥会[新建版本并立即部署](https://developers.cloudflare.com/workers/configuration/secrets/)，两者都有部署。
- 不用「公开地址开没开」单独判断：[接口参考](https://developers.cloudflare.com/api/workers/methods/get/)写默认关闭，[workers.dev 说明](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)写创建时即分配，两处不一致，也没有在真实账号上测过。地址都关着时直接放行，开着才去读绑定，所以哪种说法成立结论都对。
- 绑定读自[版本详情](https://developers.cloudflare.com/api/workers/versions/methods/get/)，Workers Scripts Read 即可，发布令牌不用加权限。接口没有返回绑定，或地址开着却读不到当前部署、版本清单为空时，都按正在服务处理，停下：[还没部署过的版本也能用预览地址访问](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/)，没有当前部署不等于没人在用。

**逐域证明**：前置在 `/api/health` 的响应上带 `x-front-commit`，值只有它的构建提交；主 Worker 返回任何状态、转发主 Worker 失败或前置自己跳转时都带，并覆盖任何同名值；前置自己出错（例如项目闸门抛错，由它给出 500）时不带，这样会被判成先修前置，而不是反复只更新主 Worker。这些响应一律 `no-store`，探测每次换一个查询参数，避免读到缓存里的旧标识。每个域名（含 www）只认这个标识，不看主 Worker 是否健康，否则主 Worker 坏了时修它的发布会被卡住。跳转目标不算证明：旧主 Worker 也会把 www 跳到主域的同一地址。部署前置后，标识必须是本次提交，且连续 3 次通过才继续，次数用完时末次正常也不算；首次切换另要求主域健康接口返回 200，因为此时旧主 Worker 仍在服务。没有标识时停下，写明是哪个域名和三种可能：还没有切过来，稍后重跑；前置自身出错，修好后重跑；或该域名在 Cloudflare 跳转规则里先被跳走，按 `docs/07-infrastructure.md` §0 的顺序处理。

**接受的两个短窗口**，不为它们加机制：

- 边缘传播无法完全证明。逐域证明通过后，个别机房仍可能在短时间内把请求送到旧入口。
- 核对归属与 wrangler 写入之间隔着几秒，这期间域名被别人改走时仍会被接管。每次部署前都紧挨着重新核对，把它压到最短。

**不加外层监督进程**：脚本被强制杀死时，它启动的 wrangler 理论上仍可能写完。发布只在 GitHub Actions 里跑，取消时运行器先发中断，约 10 秒后结束整个进程树（[取消流程](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-cancellation)），作业收尾时再按环境变量 `RUNNER_TRACKING_ID` 清理遗留进程（官方文档没有写这一步，依据是[运行器源码](https://github.com/actions/runner/blob/main/src/Runner.Worker/JobExtension.cs)）；同环境的发布由并发组排队，[同一时间只有一个在跑](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)，所以重跑不会与旧写入争用。以上 2026-12-24 核对。脚本能收到的中断仍会转给 wrangler 的整个进程组。

**域名移动**：读 wrangler 4.146.0 源码可知，在流水线里（非交互）部署自定义域名会自动接管已归其他 Worker 的域名，也会覆盖同名 DNS 记录；配置里没有 `routes` 时则不改动已有域名。因此：

- 前置部署时域名自动移过来，新主 Worker 部署时不会把它抢回去。
- 主 Worker 配置若误留 `routes`，下一次部署会抢走域名，合并前检查必须拦住。
- 更新主 Worker 前，它不能有本次配置之外的自定义域名，同 Zone 也不能有路由指向它，否则停下并列出。workers.dev 与预览地址由新配置关闭，发布后核对。
- 部署前，前置产物的路由必须与配置逐条相同，每条只能是 `pattern` 加 `custom_domain: true`；旧结构产物的完整路由声明也与配置比较。产物里若写了 `account_id`，必须是本次使用的账号，因为 wrangler 优先用它。
- 当前归前置的域名必须全部在目标提交的配置里，缺一个就在任何写入前停止并列出，避免回退时只取回一部分域名。
- 读取到空正文、缺字段、类型不对或分页不完整（含后续页缺分页信息、与第一页对不上）时算读取失败，不当成「没有」。Worker 详情里可选的两个地址开关省略时按关闭处理。
- 部署前增加只读核对：域名只能归本项目的前置或主 Worker，归别的 Worker 或已有普通 DNS 记录时停止。[路由优先于同名的自定义域名](https://developers.cloudflare.com/workers/configuration/routing/routes/)，所以有路由与该域名相交并指向别的 Worker 时也停止，只列出规则并说明原因，不建议删除：它可能属于别的项目。`production-neon.md` 中「存在同名 DNS 记录时绑定失败」的说法只适用于交互部署，要一并改正。

**版本一致**：全部 Worker 用同一个提交构建。`/api/health` 的 `version` 仍为主 Worker 版本，另加 `front: { version, workerVersionId }`，由前置写入的内部头提供；没有经过前置时为 `null`。发布后核对：同一次健康请求里 HTTP 200、数据库可用、两个 `version` 都等于本次提交、两个版本 ID 与 Cloudflare 一致；jobs、限流计数、主 Worker 与前置各只有一个版本且占 100%；域名归前置；主 Worker 没有自定义域名、同 Zone 路由、workers.dev 与预览地址。

**失败处理**：

| 失败处 | 状态 | 处理 |
|---|---|---|
| 限流计数 Worker 部署失败 | 主 Worker 与前置都没动，网站照常 | 修好后重跑 |
| 主 Worker 部署或健康检查失败（日常） | 前置仍旧，主 Worker 可能已是新版本 | 停止，不部署前置；修好后重跑 |
| 前置部署失败（日常） | 主 Worker 新，前置可能仍旧 | 修好后重跑；前置证明不了时重跑会先修前置 |
| 首次切换时前置验证失败 | 主 Worker 未动，域名可能已部分归前置 | 修好后重跑 |
| 首次切换后主 Worker 失败 | 前置已接管 | 修好后重跑 |

wrangler 报错或超时不代表没有生效，所以失败后总是停下、不再写入，重跑时重新读取归属。一时修不好就重新发布上一个正常的提交，脚本的提示也这样写（首次上线没有可退的提交，只写重跑）。带域名的 Worker 部署失败时，另外提示检查该域名所在 Zone 的 Workers Routes 写入权限：发布前的只读核对查不出缺少写入权限。

**生产回退门禁**：门禁要回答的是「目标提交的代码能不能配合数据库里已经应用的迁移」，所以直接只读查询 drizzle 的迁移记录，不推断线上跑的是哪个提交。迁移成功而 Worker 没部署、手工部署过、健康接口返回 502 时，结论都准确。是否在目标里按迁移日志的 `when` 对应。比目标新的每一条，在 main 历史里找到内容哈希与数据库一致的那一份，带 `-- rollback-safe` 才放行；找不到、不一致、没有声明或读不到数据库都停。两边都有的也比内容，因为 drizzle 只比较时间，同一 `when` 的不同 SQL 会被当成同一条；只差整行注释与空行的放行，模板会给旧迁移补说明。目标里还没应用、`when` 却不晚于最新记录的会被永远跳过，也停下。记录表不存在即首次上线，放行。

**旧提交只从 main 发布**：推送标签时 GitHub 运行标签所指提交里的流程，旧流程只在手动触发时核对迁移。旧流程的验证步骤本来就从 main 的检出运行 `check-release.mjs`，所以在那里拦：流程文件与 main 不同就停，先于所有 CI 绕过，不需要改 GitHub 设置。从旧标签手动运行也不会漏：各版旧流程都从 main 的发布工具运行迁移核对，但没有传数据库连接，会停在这一步。最早一版（2026-10-15）的验证不检出 main，拦不住，生产手册写明旧提交一律走 main 的手动入口。

**预发重新发布旧提交**：`deploy-staging.yml` 的手动入口可以填目标提交，留空是 main 当前提交。目标必须是 main 历史里的完整提交，照常要求它有成功的 CI，绕过规则不变；检出、版本号、Sentry、健康核对与冒烟都用这个目标，发布工具仍取自 main。预发与生产用同一个迁移核对，每次发布都跑，因为重跑旧的自动发布同样会部署旧代码。目标在检出之前先验证是完整提交号，检出后再核对 HEAD，标签对象的编号会停在这里；发布策略脚本的子命令写死在工作流里，目标值不会被当成子命令。

**按实际目标认预发成功**：运行记录挂在 main 当时的最新提交上，连续合并时提交 A 的自动预发可能挂在 B 上，手动重发也一样，所以记录的 `head_sha` 不等于实际部署的提交。工作流不论怎么触发都把实际目标写进运行标题，正式发布的门禁有标题就只看标题：A 的成功算 A 的，不算 B 的。

- 除了挂在自己名下的记录，再按时间查：自动发布看提交时间起 7 天，手动重发从提交时间查到现在。提交时间取 Git 的提交者时间，不是合并进 main 的时间：保留原提交号、隔了 7 天以上才合并的提交，自动发布的记录会查不到。GitHub 对带条件的查询[最多返回 1000 条](https://docs.github.com/en/rest/actions/workflow-runs)，翻页因此有上界；查不到就拒绝，并提示从 main 补一次预发。
- 没有目标标题的只有升级前的旧记录，仍按 `head_sha` 认，否则升级后没法退回旧版本。依据是 `workflow_run` 用[默认分支最新提交](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)里的流程文件，手动入口只接受 main。重跑旧运行会沿用旧流程，它调用发布策略脚本时没有写子命令，会停在 CI 核对，不会多出没有标题的成功记录。撤回本次切换后，main 上的流程暂时不带标题，其间的记录同旧记录。以上 2026-12-28 核对。

回滚总是把前置和主 Worker 作为一对回到同一提交。跨越结构变更时，重新部署旧提交的主 Worker 即可取回域名；流水线对没有前置配置的旧提交跳过前置步骤。主 Worker 的 Durable Object 类不变，不碰平台「不能跨类变更回滚」的限制（[官方说明](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)）；限流计数的类因此单独放一个 Worker，退回时留着不动（第 14 节）。

### 6. 预发隔离与切换

合并到 main 就会改预发，所以实现放在集成分支 `front-worker`，各任务的合并请求以它为目标，切换时一次合并。之前只在账号里新增独立的 `web-front-staging`，绑定现有 `web-staging`，不改 `web-staging` 的代码、配置、密钥与域名；它的地址不同，因此不用于登录验收。

前置必须是新 Worker，`web-staging` 保留原名：改名会牵动 Durable Object 数据、密钥与流程绑定。

分两步切换：先把固定域名 `staging-app.ezarouter.cc` 绑到现有 `web-staging` 并更新 `APP_URL`、测试支付回调、文件桶跨域设置；确认正常后，再把域名交给前置。第二步与正式站将来的切换完全相同。

### 7. 预发验收

#### 7.1 三次连接失败

试验中 54 次前置请求有 3 次在加密握手阶段失败，直连 50 次没有失败。按两者失败率相同估算，出现这种差距的概率约 0.24，不能断定是前置造成；当时脚本没有保存错误原文，已无法追查。2026-12-24 从同一台电脑对预发、官方文档站和一个不存在的同账号地址各建 60 次新连接，180 次全部成功；这台电脑的流量都经过本机代理，代理仍是可能原因。

再测时每次新建连接并保存：起止时间、curl 退出码、失败阶段、curl 自己的错误信息（去掉地址里的用户信息和代理地址）、尝试的 IP、连接与握手时间、数据中心。不保存 curl 的原始连接过程，也不保存对方返回的原文；响应头只取格式合格的数据中心与执行机房。没有拿到状态码也算失败。被测地址、`web-staging` 与官方文档站轮流请求，每个地址每个网络至少 300 次，网络至少两个：本机和一台 GitHub 托管机器，另加一次绕过代理的本机抽样。

- 可进入预发切换：每个网络中，前置失败数最多比对照多 1 次。
- 可进入试点：任何一次新的加密连接失败都已查清原因；有一次没查清就不进入试点。
- 前置与对照一起失败：归为该网络问题，换网络重测。
- 只有前置失败且可重现：停止切换，带连接信息查证书、IPv6 与 HTTP 版本。

300 次全成功大约能排除 1% 以上的失败率，不能证明为零。

**结果**（任务 4.3，2026-12-25；对照为官方文档站）：**达到进入预发切换的标准**。

| 网络 | 前置失败 | `web-staging` 失败 | 对照失败 |
|---|---|---|---|
| GitHub 托管机器，各 300 次 | 0 | 0 | 0 |
| 本机经代理，各 300 次 | 4（握手 3、传输超时 1） | 6（握手） | 6（握手 4、超时 2） |
| 本机绕过代理，各 40 次 | 40（握手时被重置） | 40（同左） | 0 |

- 经代理的 13 次握手失败是同一种样子：几毫秒就连上本机代理，约 5 秒后断开，三个地址都有，集中在三四个时段。判断是代理到外网那一段的问题；这是从现象推断，没有查代理自己的日志，所以试验中那 3 次是否同因也不能断定。
- 绕过代理时，本地线路重置了全部 `workers.dev` 的握手，现有的 `web-staging` 也一样，所以这一项不能用来比较前置。固定域名启用后要补测一次。
- 进入试点的条件（每次失败都查清原因）未在这里判定，留到试点前。

#### 7.2 性能

比较三种状态：**甲** 现有单主程序；**乙** 前置加主 Worker，不放置；**丙** 前置加主 Worker，主 Worker 放到库旁边。甲对乙看首页，乙对丙看动态请求，甲对丙是访客最终感受到的变化。

同一个 Worker 不能同时处于两种位置，所以乙、丙在同一天同一时段按「乙→丙→乙→丙」切换部署，相邻两段成对比较。甲在切换前一天内按同一时段、同一脚本测。不直接与试验数字比较。

冷热分开：冷启动按 Cloudflare 的 `workersInvocationsAdaptive.startupCpuTimeUs` 与请求时间、数据中心对应判定，不凭首字节猜。每个地址先声明必经的 Worker，每个都要在该分钟找到唯一对应、计数有效的统计行；跨分钟、缺行、空值、多机房或多版本对不上，或同一分钟另有归属不明的采样经过同一 Worker 的，记「未知」，不计入冷热，统计迟到时用同一采样文件重跑。只测第一跳，状态码须等于该地址声明的预期值；数据库从休眠醒来的样本单独标出，不混入。首字节统一扣除连接时间。R 指当次测得的该城市到库所在地一个来回的时间，N 指任务 1.4 数出的串行查库次数，d 指放置后每次查库的时间。

**东京、首尔各自达标**，每格冷 ≥20 次、热 ≥50 次：

| 项目 | 比较 | 通过标准（中位数） |
|---|---|---|
| 首页 | 甲→丙 | 冷 ≤400 ms 且少 ≥500 ms；热增加 ≤20 ms；主 Worker 调用数不增加 |
| 定价页打开（服务端直出，价格随页面返回） | 甲、丙 | **不设通过标准，只记录**甲、丙的冷热耗时，与估算对照：热慢约一个 R，冷约多一个 R。定价页不参与「同首页」的提速标准，是主人 2026-12-29 的取舍：价格留在 HTML 里，让不执行脚本的爬虫也看得到 |
| 登录、注册、忘记密码页打开（预渲染） | 甲→丙 | 同首页；表单可用时间不晚于甲 + 100 ms |
| 登录提交（测试账号，控制在限流额度内，热 ≥20 次） | 乙→丙 | 少 ≥ 50%，且达到估算节省 (N−1)×R − N×d 的 70% |
| 工作台首屏：页面加首屏所需接口 | 乙→丙 | 同上 |

**其他项目**：

| 项目 | 样本 | 通过标准 |
|---|---|---|
| 前置真实启动 CPU | ≥50 次启动 | p75 ≤20 ms |
| 主 Worker 真实启动 CPU | ≥30 次启动 | p75 不高于基线 10% |
| 美国西部（本机出口）的首页、登录提交、工作台 | 前后各 ≥20 次 | 中位数增加 ≤20 ms |
| 法兰克福入口的首页与登录提交 | 前后各 ≥20 次 | 首页同上；登录提交不变慢 |

**从哪里测。** 2026-12-24 查过现有出口：本机从美国西部出网；自有服务器中一台在新加坡，另一台连不上。**没有东京或首尔出口。**

主人 2026-12-24 决定不租当地机器，所以预发只做机房级测量：在自己账号里放临时探针 Worker，分别放到东京（`aws:ap-northeast-1`，2026-10-03 与 2026-12-25 实测落在 NRT）和首尔（`aws:ap-northeast-2`，2026-12-25 实测落在 ICN），由它请求预发公开地址。探针须带一次性口令、只允许请求预发地址，不保存也不记录 Cookie，用完删除。

它能证明请求从东京、首尔机房进入后的全部耗时；**不能证明**访客到机房那一段和浏览器首屏。结论固定写「机房级已验证，真实日韩访客要到正式站试点才能确认」。探针不跑浏览器，「金额出现」「表单可用」由各段耗时加本机浏览器实测的脚本执行时间合成，并标明是合成值。新加坡服务器和本机只作旁证，不能代替东京、首尔。

不使用 Globalping 等会公开结果的测量服务，除非主人同意。

**预发数字不等于美东站点的数字**：预发库在美西，日韩到美西比到美东近，节省会偏小。预发证明做法有效并校准公式；正式站的秒数在试点时重测。

#### 7.3 功能

| 项目 | 做法 | 通过标准 |
|---|---|---|
| 静态与预渲染 | 首页、中英文、博客、中文地址、尾斜杠、`.html`、转义地址、HEAD、304 | 状态、跳转、缓存与安全头同基线；页面无 CSP 违规 |
| 不存在的脚本 | 两边都没有；仅主 Worker 有 | 404 `no-store`；200 且内容正确 |
| 客户端 IP | 真实请求，另带伪造的 `cf-connecting-ip`、`x-request-id` | 主 Worker 记录真实 IP；编号为前置新生成 |
| 限流 | 用 `harden-auth.spec.ts` 的逐个与并发用例触发登录限流，再到后台审计对照记录的 IP；另换一个出口 IP 对照 | 超额后能返回 429；审计 IP 是真实出口，不为空、不是 `2a06:98c0:3600::103`；两个 IP 互不影响。另在放置打开前后各从同一出口逐个尝试登录 26 次（上一次返回后再发下一次，同一分钟内）：打开后仍从第 11 次起返回 429。并发用例通过不能代替这一项。2026-12-28 第一次验收不通过：打开后 26 次全部放行，已改为 Durable Object 计数（第 14 节），须重测 |
| 登录 | 注册、邮箱验证码、退出、站外回跳、跨站 POST | 会话正常，多条 Set-Cookie 全部写入浏览器，跨站请求被拒 |
| 支付 | Stripe、PayPal 测试模式付款、重发回调、错误签名 | 验签、去重正常，错误签名被拒 |
| 上传与下载 | 小文件与接近现有上限的文件，走全程：申请上传 → 浏览器直传 R2 → `complete` → 下载 302 | 状态变为 `ready`，下载内容哈希一致；文件本体不经过两个 Worker |
| 流式对话 | 正常完成、中途断开 | 分段到达；断开后结算正确 |
| WebSocket | 连接、发消息、刷新、重新部署后重连；放置前建的旧对话与放置后建的新对话各一 | 101 原样返回；会话内容连续；分别记录消息往返耗时 |
| 运行位置 | 从至少两个入口机房请求健康接口 | 见第 11 节「核对」 |
| 分享卡片 | 中文卡片、重复请求、撤销 | 字形正确，缓存与撤销同基线 |
| 主 Worker 故障 | 本地停掉主 Worker | 预渲染页 200；动态请求 5xx、`no-store`、带编号。故障用例让绑定调用抛错；本地停掉进程时看到的 503 是 Wrangler 代理自己返回的，不作依据。业务 503 原样透传 |
| 绕过 | 旧地址、版本预览地址、控制面 | 均不可访问，无域名 |
| 发布与回滚 | 日常发布一次；退回旧结构一次；再次切换一次 | 期间每秒请求首页与健康接口，无 5xx；版本最终一致 |

任何一项不过就不算预发验收通过。

### 8. 需要改的位置

由 `git grep` 对 `run_worker_first`、`project-gate`、`staticFirst`、`web-staging`、`dist/server`、`workers_dev`、`worker-budget`、`workerVersionId`、`APP_URL` 与两个 Worker 的列举逐项整理。实施时再搜一遍，新增项同样处理。

| 类别 | 位置 |
|---|---|
| 入口与配置 | `apps/web/{wrangler.jsonc,wrangler.front.jsonc,package.json,turbo.json,tsconfig*.json}`、`vite.config.ts`、`scripts/{build-front,app-version,check-static-routing}.ts`、`src/env.d.ts` |
| 运行代码 | `apps/web/src/server.ts`、`src/front/*`、`src/security-headers.ts`、`src/server/{health,project-gate}.ts`、`src/server/cloudflare/{assets,env}.ts`；`packages/config`、`packages/platform` 的子入口与导出 |
| web 测试与脚本 | `security-entry.test.ts`、`assets.test.ts`、`scripts/{asset-headers.test,asset-cache.test,check-client-server-only,check-home-bundle,check-links,inline-critical-css,prerender-env,marketing-html,script-paths.test}`、`public/_headers`、各 Playwright 配置、`e2e/staging*`、`e2e/production`、`test/sentry-local/probe.node.ts` |
| 仓库检查 | `scripts/{check-worker-budget,check-plugins,check-deps,check-turbo-inputs}`、`worker-budget.json`、`check-deps.rules.json` 与对应测试 |
| 部署与门禁 | `scripts/deploy/{resources,resources-lib,cloudflare-api,verify-activation,wait-healthy,check-site-isolation,sentry-release.sh,files-cors.json}`；`scripts/production/{check-wrangler-envs,check-front-worker,check-production-domain,staging-presence,check-rollback,check-release}`；`scripts/staging/check-secrets.mjs`；各自测试与夹具 |
| 运行位置 | `apps/web/wrangler.jsonc` 各环境、`scripts/deploy/placement-regions.json`、`scripts/deploy/{resources,resources-lib,cloudflare-api,verify-activation}`、`scripts/production/check-front-worker`、`scripts/probes/latency`；`docs/01-architecture.md` 的延迟说明、`docs/07-infrastructure.md` §8、`docs/runbooks/{production-neon,staging-neon}.md` 的选区步骤 |
| 登录页预渲染、定价页直出 | `features/marketing/{prerender,pricing-live,pricing-loader.isomorphic,pricing-cache.server,pricing-snapshot,pricing-page}`、`routes/pricing.tsx`、`routes/(auth)/{login,register,forgot-password}.tsx`、`features/auth/options*`、`features/seo/structured-data`、`scripts/{vite-shared,pricing-snapshot,prerender-env,inline-critical-css,check-links-graph}`、`scripts/deploy/check-pricing-html.mjs`；相关 e2e（`seo`、`billing-pages`、`i18n-*`、`pvuv`、`harden-csp`、预发与生产冒烟） |
| CI | `.github/workflows/{ci,deploy-staging,deploy-production,nightly}.yml`、`scripts/ci/{plan,workflows.test}.mjs`、`.gitignore` |
| 生成与同步 | `scripts/create-project.mjs`、`selfhost-features.mjs`、`template-release.mjs`、`template-sync/{merge,infer}.mjs`、`lib/entry-fixture.mjs`、对应测试与真实副本验收 |
| 增长接入 | `scripts/growth/{provision,lib/targets,lib/fixture-repo}`、`steps/*`：地址与 `APP_URL` 仍取 web 配置，需用例证明写入 pvuv 后前置构建会带上 |
| 限流计数（第 14 节） | `apps/web/{wrangler.limiter.jsonc,src/limiter}`、`packages/platform/src/{capabilities.ts,cloudflare/index.ts,cloudflare/rate-limit-counter.ts}`、`scripts/deploy/limiter-binding.mjs`、`harden-auth.spec.ts`，以及上面各行里凡是列举 Worker 或 `RL_*` 绑定的位置 |
| 后台 Worker | `apps/jobs/wrangler.jsonc` 的预发 `APP_URL` |
| 文档 | `docs/{01-architecture,02-project-structure,04-auth-and-tenancy,06-ai,07-infrastructure,08-roadmap,analytics,ci,create-project,growth-sources,platform-capabilities,plugins,seo-internal-linking,share-cards,third-party}.md`、`AGENTS.md` 中「两个 Worker」的说法、`apps/web/src/features/seo/README.md` |
| 运行手册 | `docs/runbooks/{hyperdrive-tunnel,p2-payment-integration,production-neon,sentry,staging-acceptance,launch-gate,growth-provision}.md`；`p2-acceptance-*` 与 `docs/requirements` 是历史记录，只在当前操作说明处改地址 |
| 技能 | `.agents/skills` 与 `.claude/skills` 下的 `deploy-cloudflare`、`template-sync`、`quick-start` |
| 升级说明 | `docs/upgrades/<版本>.md` 与索引 |

**大小检查**：模板上限 gzip 20 KiB、本机启动 50 ms，复用现有 `check:worker-budget`。20 KiB 给最小前置留约 5 倍余量，又低于误带校验库时的 27.7 KiB。项目可在 `worker-budget.json` 调高并写明实测；例如一个多域名站现有闸门单独打包就有约 56 KiB，应先去掉重依赖再定值。

**衍生站升级步骤**：同步代码 → 把 `server/project-gate.ts` 的规则移到 `front/project.ts`，爬虫上报与 noindex 移到最终响应钩子 → 把域名从 web 配置移到前置配置 → 按数据库所在地填写放置地区 → 确认闸门用到的密钥（若有）已录入前置 → 本地双 Worker 验证 → 预算与构建检查 → 按首次切换发布 → 核对域名、版本和关键功能。每个站先单独取得批准。

### 9. 不设开关

- Cloudflare 只保留「前置 + 主 Worker」一种结构。想退出就回到旧版本，不在同一版本维护两套入口。
- `staticFirst` 取消。它的 `false` 用于「配置有误时整站报错」，而前置不持有主程序配置，静态页本就不受影响；配置错误由「主 Worker 健康后才部署前置」拦住。实际没有项目使用它。若未来某站必须在主程序故障时停掉静态页，可在项目闸门里自行返回错误。
- 自托管用 Node 入口，没有这种冷启动，也不使用项目闸门，因此不带前置文件，行为不变。

### 10. 为什么不用更简单的办法

| 办法 | 结论 |
|---|---|
| 瘦身主程序 | 已实测：486 → 479 ms，#794 撤回 |
| 首页直接由静态层返回，不经 Worker | 最省，但 www 跳转、多域名选页、爬虫上报与按页计算的 CSP 都会失效；试验中绕过 Worker 只再快约 13 ms |
| Workers Cache | 每次部署默认清空，原本免费的静态请求与服务绑定请求也会计费（[官方说明](https://developers.cloudflare.com/workers/cache/)）；首次请求仍要等主程序 |
| 只把整个主程序放到库旁边，不加前置 | 动态请求会变快，但静态页一起变远：现在所有页面都先进主程序，首页会从访客附近改到美东返回，日韩访客每次打开多一个跨洋来回，冷启动也照旧。所以两步要一起设计 |
| 只加前置，不放置 | 首页变快，登录和工作台照旧慢 |
| 只把登录另放一个 Worker | 见第 12 节 |
| 定时保温 | 只能暖到少数数据中心，还会产生持续请求，违背无人访问时数据库能休眠的要求 |
| 拆分整个主程序 | 改动和风险大得多；只为首页，一个转发入口已足够 |

### 11. 运行位置

**做法**：前置不设位置，留在访客附近；主 Worker 用 `placement.region` 固定在离数据库往返最短的地区。动态请求变成「访客附近的前置 → 跨洋一次 → 主 Worker 在库旁边连续查库 → 跨洋返回」。不用 Smart Placement：实测不起作用，官方也说明它需要多地持续流量。

**何时划算**：设一个来回为 R，放置后每次查库为 d，串行查库 N 次，变化约为 `R + N×d − N×R`。

| N | 现在 | 放置后 | 变化 |
|---|---|---|---|
| 0 | 0 | 0.18 秒 | 慢 0.18 秒 |
| 1 | 0.18 秒 | 0.2 秒 | 基本不变 |
| 5 | 0.9 秒 | 0.26 秒 | 快约 0.6 秒 |
| 25（xuanxue-saas 老用户 Google 登录的实测次数） | 4.5 秒 | 0.56 秒 | 快约 4 秒 |

这张表是**估算**：d 取实测的 15 ms；R 取 180 ms，由上文东京多约 105 ms 和洛杉矶到美东 95 ms 推出，没有直接测过。只算跨洋和查库，不含启动、外部接口和页面渲染。模板各操作的 N 见下。

**模板各操作的次数**（任务 1.4，2026-12-25 在本地隔离库上用真实构建产物数出；除注明外都是缓存已热时、**响应头发出前**的次数）：

| 请求 | 串行查库 N | 驱动实际往返 | KV 读／写 | 请求外部 | 估算变化 |
|---|---|---|---|---|---|
| 注册提交 | 18 | 33 | 1／2 | 1（人机验证） | 快约 2.8 秒 |
| 登录提交 | 6 | 12 | 1／2 | 1（人机验证） | 快约 0.8 秒 |
| `/app` 跳转（登录、注册后各一次） | 3 | 6 | 1／0 | 0 | 快约 0.3 秒 |
| 工作台页面 | 7 | 13 | 1／0 | 0 | 快约 1 秒 |
| 工作台的通知接口（页面脚本就绪后） | 4 | 8 | 0／0 | 0 | 快约 0.5 秒 |
| 模拟登录状态、`get-session`（页面脚本就绪后） | 各 1 | 各 2 | 0／0、1／0 | 0 | **慢约 15 ms** |
| 账单页面 | 18 | 34 | 1／0 | 0 | 快约 2.8 秒 |
| 新对话第一条，到开始回复 | 19 | 36 | 0／0 | 0（模型在开始回复后才答） | 快约 3 秒 |
| 同一对话再发一条，到开始回复 | 20 | 38 | 0／0 | 0（同上） | 快约 3.1 秒 |
| 定价页，缓存已热 | 0 | 0 | 2／0 | 0 | **慢约 0.18 秒** |
| 定价页，新启动的进程 | 1（只有公告；价目 0） | 2 | 2／0 | 0 | **慢约 15 ms** |
| 定价实时价格接口 | 0 | 0 | 0／0，新启动的进程 1／0 | 0 | **慢约 0.18 秒** |
| 登录页、注册页打开，缓存已热 | 0 | 0 | 1／0 | 0 | **慢约 0.18 秒**，第 13 节做成预渲染后不再经过主 Worker |

- 整套流程：登录从提交到工作台页面 N 共 16（6＋3＋7），三次请求合计快约 2.1 秒；注册共 28（18＋3＋7），合计快约 4.1 秒。工作台首屏连同通知接口快约 1.5 秒。
- 公告缓存过期或进程新启动时，页面多查一次公告，回填缓存的那次写 KV 不耽误响应：工作台为 8 次、15 次往返，账单为 18–19 次、34 次往返，登录页和注册页为 1 次、2 次往返（那一次慢约 15 ms）。KV 里没有会话副本时，`get-session` 为 2 次、4 次往返。
- 限流：登录、注册提交各调用 2 次，对话 1 次。注册另发 1 次队列消息，在响应头发出前等待。
- **正文发完后才需要做的只有**价目刷新：价目到期时，定价页另有 5 次串行查库、7 次往返、KV 读写各 1 次，响应不等它。例外是进程新启动、共享缓存又没有或读不到目录：响应最多等它 3 秒（第 13 节）。登录、注册没有这类工作。对话的模型调用和结算都在正文期间，结算有 8 次串行查库、14 次往返；这段不影响开始回复，结束时间另快约 1.3 秒。
- 实时价格接口在新启动的进程上单独请求过：只读一次 KV，不查库。

*统计办法*：`apps/web/test/front/rounds/run.mjs`，先 `pnpm build`，再在 `apps/web` 下执行 `node test/front/rounds/run.mjs`（需要 Docker 与 Chromium，3–6 分钟，看本机负载）。真浏览器从前置打开页面；数据库前的转发层让每次应答固定晚到，同时在路上的只算一轮，前后相接的才累加；主 Worker 外包一层记录，数 KV、外部请求和其他绑定。

- 按完成时间分三段：响应头前、正文期间、正文后。产品用 `background.waitUntil` 发起的工作，在统计用的副本里推迟到正文发完再开始，所以不会和渲染混在一起。
- 语句轮数只数执行了的语句，和驱动往返分开算。并行分支错开时可能多算 1 轮，账单页因此在三遍中为 18 或 19，表中取 18。
- 每步跑三遍：新启动的进程（KV 与进程内缓存都空；提交紧接着打开页面，用同一个进程）、缓存热、缓存热且延迟从 50 ms 加到 200 ms。除上面说的缓存差别外，各遍的语句轮数一致。后两遍响应时间之差除以延迟之差，应接近往返次数。完整跑了两次，主要请求多数差 2 轮以内；个别一次差 3 轮多（工作台 9.7 对 13，新对话 39.1 对 36），另一次分别是 13.6 和 36.5，判断是本机负载的波动。

*怎么读这些数*：

- 「驱动实际往返」约为 N 的两倍：每个请求新建连接，数据库驱动第一次用一条带参数的语句时先发解析、再发执行。线上经过 Hyperdrive，2026-12-25 实测**两次都到数据库**：六个执行机房里，带参数语句的首次耗时都是不带参数的 2 倍（西雅图 22 对 11 ms，东京 209 对 104 ms，首尔 300 对 150 ms），其他连接早已用过的语句也一样；同一连接上第二次执行只要一个来回。上表按每条查库只跨洋一次，因此偏保守；按两次算，R 不变时，注册提交约快 5.3 秒，登录提交约 1.8 秒，工作台页面约 2 秒，账单页面约 5.4 秒，新对话约 5.8 秒；上表里只查一次库、写着「慢约 15 ms」的，若那次查询带参数，实际会快约 0.15 秒。
- 人机验证和模型在本地是替身，只数次数，不计时间。没有数第三方登录、经 WebSocket 的对话和错误上报（本地关闭）。空间是新注册的个人空间；多成员、多个积分批次的空间，对话预扣和结算的次数会更多。

**文件桶的地区**：主 Worker 和 jobs 都绑定 `FILES`，桶名为 `files`（本地）、`files-staging`、`files-production`；数据库备份桶 `saas-production-backups` 不由主 Worker 读写。仓库的配置和文档都没有写地区，建桶命令也没有指定。2026-12-25 只读查到 `files-staging` 在美国西部（WNAM），与预发数据库同侧；模板账号里没有生产桶，正式站的桶在各自切换前再查。

**可以合并成一轮的串行查库**：只列位置，本 change 不改。按每个请求预计少几次排序；放置前每少一次省约 0.18 秒，放置后只省约 15 ms，所以放置之后再做收益很小。

| 位置 | 现状 | 预计少 |
|---|---|---|
| 账单：`features/billing/customer-data.ts` 的 `customerBilling` 与 `customerCatalog` | 权益 2 次、余额、订阅历史、当前订阅、积分汇总、付款、套餐、价格依次查，互不依赖 | 8 |
| 对话发起前的读取：`features/ai/chat.ts` 的 `startWorkspaceChat` | 权益 2 次、模型、余额依次查；续聊还有对话和历史 | 3，续聊最多 5；要保持现有报错的先后 |
| 对话预扣：`packages/credits/src/index.ts` 的 `hold` | 取锁后依次查成员、欠费、批次；再依次写预扣、扣批次、记分配 | 4，仍须在同一把锁内 |
| 所有 `/app` 页面：`features/workspace/workspace.functions.ts` 的 `getWorkspacePage` | 成员、订阅、免费套餐依次查 | 2 |
| 账单页的子请求：`server/middleware.ts` 的 `withWorkspace` | 外层布局已查过空间和成员，账单接口在同一请求里又查一遍 | 2 |
| 工作台页面的第二次会话读取：同上 `getWorkspacePage` | `withWorkspace` 读过会话后又读一次；有意重读的敏感操作不动 | 1 |
| 空间与成员：`server/workspace-context.ts` 的 `resolveWorkspaceBySlug`、`resolveDefaultWorkspace` | 先查空间再查成员，可用一条关联查询；工作台、通知、对话、`/app` 都受益 | 每个请求 1 |
| 注册建个人空间：`packages/auth/src/personal-workspace.ts` 的 `ensurePersonalWorkspace` | 写入空间后再读一次，可由写入直接返回；冲突时仍要读 | 1 |
| 注册来源：`features/analytics/server.ts` 的 `createSignUpRecorder` | 写来源与补会话的活跃空间互不依赖 | 1 |

表中 `features`、`server` 都在 `apps/web/src` 下。上述各项有重叠，不能直接相加。

**各类请求的变化**（日韩访客，已启动时）：

| 请求 | 变化 | 原因与办法 |
|---|---|---|
| 首页、博客、文档、法律页、指南，存在的脚本与图片 | 不变，冷启动变快 | 由前置在访客附近返回 |
| 登录页、注册页、忘记密码页打开 | 不变，冷启动变快；**前提是先做成预渲染**，否则每次打开慢约一个 R，冷启动照旧 | 原来都是动态页。做法与代价见第 13 节 |
| 定价页打开，连同金额 | **变慢**约一个 R，冷启动时约多一个 R | 保持服务端直出，价格随 HTML 返回；主人 2026-12-29 接受这个代价，见第 13 节 |
| 登录提交、注册提交、工作台、账单、后台、对话发起等多次查库的请求 | **变快** | N 越大越明显 |
| 只查一次库的接口 | 基本不变 | 跨洋一次换成另一种跨洋一次 |
| 重置密码、验证邮箱、接受邀请、分享页，以及开启后的候补与订阅确认页 | 变慢约一个 R；要多次查库的变快 | 地址带令牌或内容随请求变化，保持动态；一人一般只开一次，接受 |
| robots.txt、站点地图、404 页 | 变慢约一个 R | 访客很少直接等它们，接受 |
| 发版时前置没有、要问主 Worker 的脚本 | 变慢约一个 R | 只在新旧混用的短时间出现 |
| 会话、设置、模型等 KV 缓存 | 随请求变快或不变 | 主 Worker 的读写集中到同一地区，热数据更容易命中，改完后主 Worker 自己通常立即可见（官方不保证）。jobs 与 Durable Object 在别处写入时，仍可能晚 60 秒以上，与今天相同 |
| 上传、下载文件本体 | 不变 | 浏览器与 R2 直接传；只有申请、确认、跳转三次接口跨洋，其中查库多的会变快。文件桶在哪个地区要核对，本 change 不搬 |
| 主 Worker 自己读写 R2（分享图、同步图片） | 看桶的位置 | 桶在美国则变快；桶在亚洲则每次读写变远。预发桶在美国西部，见上 |
| 分享卡片 | 重复访问变慢约一个 R | 卡片缓存只在执行机房有效，今后集中到库旁边一份，命中率更高；社交平台抓取多来自美国（推断），接受 |
| 流式对话 | 首字通常变快，之后逐字速度不变 | 开始前的查库变快；每个字都晚同样的一段，不会累加。模型服务在亚洲的，首字多一段路，验收分服务商记录 |
| 新建的 WebSocket 对话 | 发起与结算变快，每条消息多一段路 | Durable Object 会建在主 Worker 附近，也就是库旁边；对话开始和结算都要多次查库 |
| 放置前已有的亚洲对话 | **变慢**，每条消息往返最多多约两个 R | 对象建好后不搬家，消息要先到美国再回亚洲。已连上的 WebSocket 是否一直绕行，官方没写，**未核实**，验收单独测。办法：不迁移旧对话，超过 0.5 秒的增加就提示开新对话或另行设计 |
| 限流 | 额度不变，改为精确计数；登录每次多约 60–80 ms（SEA 临时环境推算，旧键可能更慢） | 原生绑定放置后拦不住（衍生站逐个尝试 60 次、预发 26 次都没拦下），改用 Durable Object，见第 14 节。同一 IP 从不同机房进来，以前分开计数，今后合在一起。键按 IP、邮箱、用户、密钥或空间区分，不同访客不会互相挤占；只有取不到 IP 时会落到同一个键，所以验收要求审计 IP 不为空 |
| 支付回调 | 不变或变快 | 服务商服务器到公开域名由前置接收，请求体原样转发；处理要多次查库 |
| 发起付款、验证码校验、Google 换令牌 | 多数变快 | 由主 Worker 从美东发出，通常离服务商更近（推断）；访客 IP 仍取真实值 |
| 访客国家、入口机房 | 不变 | `request.cf` 仍是访客进入处的信息，不能用来判断执行位置 |
| 定时任务、队列、工作流 | 不变 | 放置只影响 `fetch` |

美国访客基本不变；欧洲访客多次查库的请求也会变快。主 Worker 集中在一个地区后，冷启动次数可能减少，这是推断，验收时记录，不计入收益。

**写在哪里**：

- `apps/web/wrangler.jsonc` 的 `env.<环境>.placement.region`，每个部署环境显式写。确实不要放置的写 `{ "mode": "off" }`，不允许漏写。生成器给新项目写占位值，合并前检查放行，发布前拦住，与现有生产域名占位的做法一致。顶层（本地开发）不写。
- `scripts/deploy/placement-regions.json` 记录「数据库地区 → 放置地区」以及实测机房、每次查库中位数和日期。首条为 `aws-us-east-2` → `aws:us-east-1`；模板预发为 `aws-us-west-2` → `aws:us-west-2`，见下表。**不能按同名地区推断**：美东就是反例，美西恰好同名。
- 前置配置不得出现 `placement`。

**检查**：

- 合并前（`scripts/production/check-front-worker.mjs`）：每个环境已显式写明；格式正确；前置没写；到主 Worker 的绑定没有具名入口；存在 `placement` 就必须有前置。模板生产资源已拆除，`env.production` 写占位值 `configure:database-region`：合并前放行，发布前拦住并说明该填什么。
- 发布前：资源解析已能读到 Hyperdrive。再从其 `origin.host` 认出 Neon 地区，与对照表比较；不一致或表里没有就停止，并写出实测办法。日志只写地区，不写主机名。认不出的自建数据库，须在对照表按环境写明地区。
- 数据库换地区时，对照表对不上会挡住发布，提醒重测。

**核对实际执行机房**：

1. 发布后读 Cloudflare 的[版本详情接口](https://developers.cloudflare.com/api/workers/versions/methods/get/)，本次版本的 `placement` 必须等于配置，不等就失败。原先设想的脚本设置接口官方已标为停用（2026-12-24 核对）。
2. 读公开健康接口的 `cf-placement` 响应头：`remote-IAD` 表示转到了 IAD，`local-IAD` 表示入口就在 IAD。从两个以上入口请求，机房都应与对照表一致。官方提醒这个头将来可能取消，经服务绑定后是否仍出现在公开响应也要在预发确认，所以发布时缺失或机房变化只警告。
3. 健康接口已有的 `db.latencyMs`：库已唤醒时，中位数应接近对照表。发布时超出只警告，验收时必须达标。
4. 头不可用时，用临时探针在 Worker 内读 `cdn-cgi/trace` 的 `colo`（`scripts/probes/latency` 的现有做法），不往线上请求里加这一步。

**关掉放置**：把该环境改为 `{ "mode": "off" }` 重新部署，前置不动。wrangler 4.146.0 此时上传的内容里不带 `placement` 字段，平台会据此清除旧设置（2026-12-25 用探针证实）：先放到 `aws:us-east-1`，20 次请求都在 IAD 执行；改成 `off` 重新部署后，版本详情不再有 `placement`，30 次请求都回到入口机房 LAX，响应也不再带 `cf-placement`。发布后仍由上面第 1 项核对。

**预发数据库的地区实测**（任务 4.4，2026-12-25）：临时探针只绑定预发 Hyperdrive（关缓存），从洛杉矶进入，每次请求新建连接，同一轮并发请求各处，分三批共 90 轮，540 次全部成功。

| 放置 | 执行机房 | 每次 `select 1` 中位数 | 新连接上的首次查库 | 带参数语句的首次 |
|---|---|---|---|---|
| **`aws:us-west-2`（选用）** | SEA | **11 ms** | 15 ms | 22 ms |
| `gcp:us-west1` | PDX | 15 ms（有一部分在 30 ms 上下） | 19 ms | 30 ms |
| `aws:us-west-1` | SJC | 31 ms | 36 ms | 62 ms |
| 不放置 | LAX | 37 ms | 41 ms | 75 ms |
| `aws:ap-northeast-1`（东京） | NRT | 104 ms | 115 ms | 209 ms |
| `aws:ap-northeast-2`（首尔） | ICN | 150 ms | 153 ms | 300 ms |

- 每处 90 个请求、450 次 `select 1`。第三批第一轮遇到数据库从休眠醒来，六处各有一次首次查库用了 0.4–1.2 秒，单独标出；是否计入都不改变中位数。
- 东京、首尔两行是今天日韩访客每次查预发库的代价，即预发的 R 约为 0.10 与 0.15 秒，比上文按美东估的 0.18 秒小，预发看到的节省也会相应偏小。
- 探针用完已删除。部署和删除前后，`web-staging` 的版本、绑定名、地址与放置都一致。

### 12. 与 xuanxue-saas「登录 Worker」的关系

xuanxue-saas PR #479（2026-12-24 仍未合并）把登录、注册、回调和发验证码转到另一个放在弗吉尼亚的 Worker，其余留在访客附近。

**本方案可以取代它的「登录 Worker」部分**：整个主 Worker 已在库旁边，登录不必再转一次。它不转发改资料、切换空间等接口，是因为在美国改写 KV 后访客附近最多 60 秒仍读到旧值；主 Worker 整体放置后读写在同一地区，这个限制随之解除，工作台也一起变快。它把密钥随请求带过去的做法也不再需要。

**不能取代、必须保留的**：中途断开也做完、登录后再发积分、下次登录自动补发、登录后先核对积分再读余额。这些是业务修复，与运行位置无关。

**过渡**：

1. 模板不引入登录 Worker。#479 可以照它自己的节奏先上线，不必等本方案。
2. xuanxue-saas 将来采用本方案时，在同一次改动里：主 Worker 设 `aws:us-east-1`，删除 `AUTH_NEAR_DB` 绑定、转发代码、配置生成脚本和对应发布步骤，保留上面四项业务修复。
3. 合并前检查拦住并存：主 Worker 设了放置又绑定 `AUTH_NEAR_DB` 就失败。
4. 「断开也做完」原本要求转发方与执行方都登记。换成前置后，只在主 Worker 登记是否足够**未核实**，迁移前要实测；不够时由前置对登录请求也登记后台延续。
5. 线上的登录 Worker 先留着：回滚到旧版本还要用它。确认不再回滚后再删，删除前取得同意。

另外两个站没有登录 Worker，按第 8 节的升级步骤直接采用，另加填写放置地区。

### 13. 哪些页面由前置返回

按 `features/marketing/prerender.ts` 的 `PRERENDERED_PREFIXES`、一次真实构建的产物和路由清单逐项核对：

| 页面 | 今天 | 本 change 之后 |
|---|---|---|
| 各语言首页、`/blog`、`/legal`、`/guides`，以及开启时的 `/docs` | 预渲染 | 前置返回 |
| `/pricing` | 动态 | 保持动态：价格与报价随 HTML 返回（主人 2026-12-29 定），由主 Worker 处理，前置只转发 |
| `/login`、`/register`、`/forgot-password` | **动态** | 四个前提满足后改为预渲染；不满足就保持动态 |
| `/reset-password`、`/verify-email`、`/accept-invitation`、`/s/*` | 动态 | 保持动态：地址带令牌，内容随请求变化 |
| `/waitlist`、`/newsletter` | 动态，未开启时 404 | 保持动态 |
| `/app/*`、`/account`、`/admin/*`、`/api/*`、`/agents/*` | 动态 | 保持动态 |
| robots.txt、站点地图、llms.txt、IndexNow 文件、分享卡片图、`/dev/*` | 动态 | 保持动态 |

`marketing.enabled=false` 的项目不预渲染任何页面，以上全部由主 Worker 返回。衍生站各有自己的清单（headbopcreator 有落地页与 `/examples`，xuanxue-saas 按域名和工具登记），前置只看文件是否存在，不另存一份。

#### 定价页：保持服务端直出

主人 2026-12-29 定：价格留在 HTML 里。预渲染的定价页只能有加载态，不执行脚本的抓取者（包括多数 AI 爬虫）看不到价格，与上线检查 `docs/runbooks/launch-gate.md` §1 的要求相反。所以 `/pricing` 不进预渲染清单，也不留可选项；首页、博客、文档、登录类页面的预渲染不变。

**价格从哪里来**：实例内存（60 秒）→ 共享缓存（最多等 0.5 秒）→ 本实例完全没有正式目录时等一次读库。共享缓存的条目没有过期时间，键也不随发版变化。

| 情况 | 目录从哪来 | HTML 里有没有价格 |
|---|---|---|
| 平时、目录满 5 分钟待刷新 | 内存或共享缓存，后台刷新，不等 | 有 |
| 发版、实例新启动 | 共享缓存（键不变） | 有 |
| 共享缓存过期 | 不会发生：条目不设过期时间 | — |
| 共享缓存读失败或超过 0.5 秒，实例手上有目录 | 手上的目录，哪怕较旧，不等 | 有 |
| 共享缓存读失败或超过 0.5 秒，实例没有目录 | 等读库，整次最多 3 秒 | 有 |
| 从没写过（新站、换了缓存命名空间） | 同上，读到后写进共享缓存 | 有 |
| 共享缓存没有或读不到，数据库也不可用或超过 3 秒 | 没有正式目录 | **没有**，显示加载态 |

规则：

- 3 秒从开始取目录算起，含读共享缓存。同一实例的并发请求共用一次读库，后来的请求不会各自再等满 3 秒。读库失败后的 60 秒内不读库也不等，直接给加载态。
- 到 3 秒仍没有时响应先返回，那次读库在后台继续，最多到第 5 秒，成功就写进内存与共享缓存。读库自己的截止因此从 3 秒放宽到 5 秒；管理员保存后的确认写仍在 10 秒后，留给旧写入的余量从约 6 秒变成约 4 秒。
- 加载态的响应带 `cache-control: no-store`，边缘和浏览器都不留。示例价不下发，加载态也不输出报价。
- 只在本实例完全没有目录时等，手上有旧目录从不等，所以公开页不依赖数据库：数据库不可用时最多晚 3 秒，页面照常显示标题、说明与常见问题。
- 打开后的快速重读只读缓存。读库次数不增加：原来这一次也读库，只是不等。爬虫与访客同一套规则，每个实例约 5 分钟最多读一次库，来得再勤也不会多读（production-neon §4）。

**代价**：刚启动的实例遇到共享缓存没有或读不到目录时，这一次打开最多慢约 3 秒。

**发布后检查** `scripts/deploy/check-pricing-html.mjs`：全部程序发布、健康检查与冒烟之后，用单独的任务取各语言 `/pricing`，不执行脚本，核对报价数据与可见金额一致。最多试 10 次、每次隔 10 秒，跨过读库失败后的 60 秒。访问本身会把目录写进共享缓存，首个访客就能看到价格。计费关闭（404）、还没有带价格的公开套餐、目标提交没有这项检查时，写明是跳过；其他情况看不到价格算失败。失败时网站已经发布，不自动退回，修好后只重跑这一项。自托管在 `deploy/selfhost/health.py` 里做同样的检查，在记录发布成功并释放锁之后，失败的退出码是 3。

| 核对项 | 结论 |
|---|---|
| 前置 Worker | 没有 `/pricing` 的静态文件，照常转发给主 Worker；响应头、`no-store` 原样返回 |
| 布局移动 | 加载态与真实内容共用布局，按套餐类型和构建快照里的卡片数、权益条数占位；读取失败时骨架留在原位。换成真实金额、失败和重试的累计布局移动都不高于 0.1，由 `e2e/pricing-layout.spec.ts` 检查 |
| 结构化数据 | 面包屑与套餐报价都在 HTML 里。报价只含页面上看得到的价格，与显示用同一套选价逻辑；没有目录时不输出报价 |
| 年付价格 | 年付默认收在切换里，不执行脚本时看不到，所以月付卡片下面同时写出年付价格 |
| 标题与套餐类型 | 目录到达前的标题由项目自有常量写明类型，与真实目录不一致时记警告 |
| 多语言、多站点 | 各语言地址都由服务端按请求处理，按域名的语言跳转照常；多站点项目不会共用一份页面 |
| `billing.enabled=false` | 主 Worker 返回 404 |
| 自托管 | 同一套代码与规则 |

**访客实际感受**（R 取 180 ms，**估算**，借用首页的冷启动实测）：

| | 单主程序（甲） | 前置加放置（丙） |
|---|---|---|
| 页面与金额出现，已启动 | 附近返回 | 慢约 0.18 秒 |
| 页面与金额出现，冷启动 | 约 1 秒 | 约 1.2 秒 |

#### 登录、注册、忘记密码页：可行，但有四个前提

页面只用到模板配置、验证组件的公开 key、是否配置了第三方登录凭据，以及「上次登录方式」Cookie。四个前提：

1. **第三方登录按钮不能来自构建环境。** 今天按线上密钥是否存在决定显示哪些按钮，构建时没有线上密钥，只有示例假值，实测会凭空显示 Google 按钮。改为按模板配置显示；发布前核对对应密钥名称在主 Worker 上存在，缺了就停止发布。只读名称，不读值。创建资源是发布里最早的线上写操作，所以 `resources.mjs` 在创建之前核对；没有资源要创建时，由紧接着的 `deploy-web.mjs check` 核对，仍在迁移之前。
2. **验证组件的公开 key 取自所选环境的配置。** 实测无环境构建写入的是测试 key。产物检查断言页面里的 key 等于该环境 `TURNSTILE_SITE_KEY`；生产构建出现官方测试 key 就失败。
3. **「上次使用」改为浏览器读取。** 该 Cookie 浏览器可读。表单本来就要等脚本就绪才可用，在同一时刻标出并选中上次的方式，访客开始输入后不再切换。
4. **地址里的 `error` 与 `redirect` 在脚本就绪后读取。** 登录失败的提示、回跳地址必须与今天一致；带查询串的地址用同一份页面，不单独生成。

实施时另外发现并处理了三点（1.6，2026-12-25）：

- 预渲染会沿页面里的链接继续抓取，`/login?redirect=…` 与 `/login` 写进同一个文件。带参数的登录类地址不抓取。
- 第三方登录失败后的去处原来写死为 `/login`，语言和目标都会丢。改为当前语言的登录页加合格的 `redirect`；登录库把错误码插在片段之前，所以片段也留得住。魔法链接例外：登录库会把失败去处写进邮件链接的查询串，验证时又多解码一次，带上去处会泄出片段、截断多段查询，所以只带语言，链接失效后要重新从原页面进入。
- 站内进入这三页时，读取选项是单独一次请求，只带路径，不带查询串与片段。
- 本机的 `.dev.vars` 与示例值会盖过所选环境的公开 key。配置里有值时以配置为准，产物检查再核对一遍。
- 主 Worker 还不存在时列不出密钥名称，首次上线同样停下，先录入密钥（wrangler 会建一个空的 Worker）再发布。

哪几份提前生成由项目自有清单 `features/auth/auth-pages.project.ts` 决定，页面取数、构建与产物检查共用：`undefined` 按启用的语言各一份，`[]` 全部动态，也可写完整路径。

**各站默认语言不同的多站点项目**：静态页在按域名跳转语言之前返回，同一地址各域名又共用一份，访客会少掉一次跳转、拿到另一站语言的页面。所以 `seo.linking.sites` 里有站点写了域名、而它的默认语言（`siteRouting`）与全局不同时，登录类页面的清单写 `undefined` 就全部保持动态，跳转与 0.27.1 相同；明确写了清单的按清单。首页、博客等本来就提前生成的页面，0.27.1 也是先返回静态文件再做语言跳转，前后一样，不在这里改。

**自托管保持动态**：镜像预先构建，凭据与人机验证的公开 key 启动时才从运行时环境读取，不能写进页面。已启用的登录方式缺凭据时程序启动失败；关掉一种登录方式要改模板配置并重新构建。所以这三页只在 Cloudflare 构建的清单里。

做成后，打开和表单可用都不等主程序，也不跨洋；冷启动 `/login` 今天约 1.5 秒（实测）。提交仍由主 Worker 处理。任何一个前提做不到，这三页就保持动态：日韩访客已启动时每次打开慢约 0.18 秒（估算），冷启动约 1.7 秒。

xuanxue-saas 的登录页按域名区分账户站点，采用前须单独核对。

### 14. 限流：每个键一个 Durable Object，放在独立的计数 Worker 里

**问题**：预发 2026-12-28 实测，不放置时逐个登录从第 11、12 次起返回 429；放到 `aws:us-west-2` 后 26 次全部放行。临时 Worker 复现同样结果：放置后同一个键一分钟内逐个 60 次、并发 60 次，原生绑定各只拦下 1 次。官方说明这个绑定的计数[按位置各自进行、有意不精确](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/#accuracy)。放置后同一个人的请求散到多个运行实例，每个实例都没到上限。登录、AI、公开 API、分享卡片与管理员 MCP 都经同一个入口，全部受影响，全部更换，没有留用原生绑定的策略。

**做法**：

- `createCloudflareRateLimiter` 改为按「策略 + 键」取一个 Durable Object（`RateLimitCounter`），调用 `hit(限额, 周期)`。业务代码、`RateLimiter` 契约、键的规范化与摘要都不变；限额与周期不变，和自托管共用 `defaultRateLimitPolicies`。自托管不变。
- 固定窗口，从窗口内第一次请求起算，与自托管一致。Durable Object 单线程处理，一个键一个实例，所以逐个与并发都精确。
- 计数写进存储再放行。[官方说明](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)：对象闲置约 10 秒就可能休眠，内存清空，只记在内存里 60 秒窗口会提前清零。写入没有落盘时，平台不会把结果发回调用方。被拒的请求只读内存，不写存储。
- 窗口结束由定时器清空全部数据，不保留过期内容（登记在 `docs/bulk-jobs.md`）。键里有 IP 时，用名字取对象会让平台[把名字随定时器保存](https://developers.cloudflare.com/durable-objects/api/id/#name)，所以先换成编号再取，平台只看得到摘要；日志只记策略名，不记键与异常正文。
- 直接换掉原生绑定，不双写、不留开关。`pnpm check` 拒绝任何环境再写 `ratelimits`；插件清单取消 `rate_limit` 绑定类型。

**出错与超时**：3 秒没有结果就返回 503，不放行。平时几十毫秒返回；平台会自己重试没有送达或连接中断的调用，[默认 10 秒后不再发起新的重试](https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/)（2026-12-28 核对），但首次尝试不会被这条规则取消，可能等得更久。登录等不了那么久，所以截在 3 秒，也不再叠加自己的重试。

- 超时只是不再等，已经发出的计数撤不回来：这次请求返回 503、业务不继续，但可能已占用一个名额，同一窗口里会少放行一次。窗口照常结束，下个窗口恢复。写入当场报错则不放行，也不占名额；写入排队后才落盘失败的，靠平台不把结果发回调用方来保证不放行，本地用例没有覆盖。
- 清理可能晚于窗口结束。放行只看窗口的到期时间，不等清理；旧定时器来晚时若已有新窗口，只改期、不清数据。
- 各入口保持 503。页面内部调用（server function）抛错时框架默认回 200、错误写在正文里，由 `src/start.ts` 统一改成 503；分享页文档渲染错误界面，框架给 500，由入口换成 503；分享卡片图片不解析、不渲染，直接 503。都不进缓存。智能体对话走 WebSocket，没有状态码，回错误代码。

**缺绑定时整站 500，不放宽**（取舍）：启动时的环境校验要求 `RATE_LIMITER`，缺了它所有动态请求都是 500，前置返回的静态页不受影响。改动前 `RL_AUTH` 与 `RL_AI` 同样必填，行为没有变差。两种情况分开看：

- 必填配置缺失：启动校验不通过，动态请求 500。常规发布走不到这一步：配置漏写由 `pnpm check` 拦下，绑定的计数 Worker 不存在时 Cloudflare 拒绝部署主 Worker（错误 10061，见下表）。
- 配置在、调用失败或超时：走上面的 503，不需要限流的请求照常。

以上只针对常规发布，不保证运行中计数 Worker 一定存在：Cloudflare [允许强制删除](https://developers.cloudflare.com/api/workers/legacy/scripts/methods/delete/)仍被引用的 Worker，连同它的对象数据一起删掉。删除后绑定是什么表现没有实测，以平台返回为准。

**为什么单独一个 Worker**：Cloudflare 拒绝部署或回滚到缺少已有 Durable Object 类的版本（[官方说明](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)）。预发要演练退回 `67cf06b95add4c2c87afb17b90982560ad952317`，衍生正式站也要能退回，而旧提交里没有新类。用临时 Worker 逐个演练的结果：

| 做法 | 结果 |
|---|---|
| 类放进主 Worker，再部署旧提交 | 拒绝，错误 10074；`wrangler rollback` 也拒绝，错误 10210 |
| 主 Worker 原本没有 Durable Object，直接加类而不写迁移 | 拒绝，错误 10064 |
| **类放进独立 Worker，主 Worker 用 `script_name` 绑定（采用）** | 旧 → 新 → 旧 → 重新部署计数 Worker → 新，全部成功；主 Worker 原有对象的数据与计数都还在 |
| 主 Worker 绑定的计数 Worker 不存在 | 拒绝，错误 10061，所以计数 Worker 总是最先部署 |

其他备选：放进 jobs，jobs 自己就退不回去；放进前置，前置绑主 Worker、主 Worker 又绑前置，首次部署互相等；借用智能体对话已有的类，插件可以停用，职责也混在一起；改用新的 `exports` 声明式配置，不能与旧提交里的 `migrations` 混用。

计数 Worker 每个环境一个（`web-limiter-staging`、`web-limiter-production`），互相隔离；没有公开地址、没有密钥、没有其他绑定，不写运行位置，对象由平台建在首次调用它的主 Worker 附近。限额由主 Worker 传入，改限额不用动它。退回没有它的旧提交时，发布脚本不部署也不删除它。它的压缩后体积上限 5 KiB、启动 50 ms。

**实测**（2026-12-28，临时 Worker 放在 `aws:us-west-2`，执行机房 SEA，限额 10 次，从本机请求）：

| 方式 | 结果 |
|---|---|
| Durable Object，逐个 60 次，两轮 | 每轮恰好 10 次放行、50 次 429，第一次 429 都在第 11 次 |
| Durable Object，并发 60 次，两轮 | 每轮恰好 10 次放行；一轮 50 次 429，另一轮 48 次 429、2 次本机连接失败（没有得到响应） |
| 原生绑定，逐个 60 次与并发 60 次各一轮 | 每轮都只有 1 次 429 |
| 用完 10 次后闲置 25 秒再请求 | 仍是 429；窗口结束后恢复 200 |
| 一次判断的耗时，两轮逐个 | 中位数 35 与 30 ms，p95 46 与 49 ms，最大 191 与 236 ms |

登录按 IP 与邮箱各判断一次，首字节因此多约 60–80 ms；对象不在内存里的第一次更慢，约 0.2 秒。这是由上表推算的，只适用于主 Worker 与对象都在 SEA 的情况，不是真实登录的实测。

**旧键可能更慢**：对象建在第一次调用它的地方附近，[建好后不搬家](https://developers.cloudflare.com/durable-objects/reference/data-location/)（2026-12-28 核对）。放置写 `off` 时，或换放置地区之前用过的 IP、邮箱和令牌，对象可能在别处；放置切换后每次判断都要跨区往返。窗口到期只清数据，官方没有承诺再用时重新选址，不能当作会搬家。额度不受影响。不为此给键加地区后缀：那会让同一个键有两份计数。放置切换后分别测旧键和新键（任务 6.4）。

**费用**（价格 2026-12-28 核对，都不计套餐包含额度；没有用账单核对，合并后按预发用量复查）。单价：[对象](https://developers.cloudflare.com/durable-objects/platform/pricing/)每百万次调用 0.15 美元、每百万行写入 1 美元、每百万 GB-秒 12.50 美元；[日志](https://developers.cloudflare.com/observability/pricing/)每 GB 摄入 0.25 美元，默认留 7 天约再加 0.02 美元。

| 每百万次（美元） | 对象调用 | 写入与清理 | 计算时长 | 日志（关掉调用日志后） | 合计 |
|---|---|---|---|---|---|
| 被拒的请求 | 0.15 | 0 | 约 0.02 | 0 | 约 0.17 |
| 旧键在窗口内放行 | 0.15 | 1（计数 1 行） | 约 0.02 | 0 | 约 1.17 |
| 每次都是新键（大量 IP 或伪造邮箱），最贵 | 0.30（加一次定时器） | 约 4（计数、设定时器各 1 行，清空约 2 行） | 约 0.03 | 0 | 约 4.3 |

- 假设：每次调用占用对象约 10 毫秒、按 128 MB 计；空闲且可休眠的时间[不计时长](https://developers.cloudflare.com/durable-objects/platform/pricing/)。平台变慢时时长按比例上升，每次都拖到 3 秒截止约为每百万次 4.7 美元，所以上表不是费用上限。定时器失败重试会另加调用。
- 不含主 Worker 自己的请求费（每百万次 0.30 美元）、CPU 与日志，那部分换计数方式前后一样。登录一次要判断两个键，按两次算。
- 单个键：对象被持续请求、整月不空闲，时长最多约 4.05 美元每月；登录键整月用满限额，调用与写入约 0.6 美元；管理员 MCP 令牌整月用满约 6 美元。
- 费用随请求量线性增长，平台没有按对象设的费用上限，更大的流量靠 WAF 与账号用量告警挡在前面。

**计数 Worker 不记调用日志**：主 Worker 每个请求都记，是因为要凭请求编号查单次请求。计数 Worker 的调用日志没有请求编号和策略名，查不出是谁，被拒的请求却每次都记一条；按每条 1–2 KB 估算，每百万次约 0.3–0.5 美元，比计数本身还贵。所以正式环境设 `invocation_logs: false`；不降采样率，以后代码自己写日志时仍完整保留。故障看主 Worker 的 `rate_limit.unavailable`，它带请求编号和策略名；调用量、报错数看平台指标，不依赖日志。官方没有写明关掉后未捕获异常是否还记录，所以不靠它排障。

**还没做**：预发上的真实登录复测、退回旧结构再切回的演练，要合并发布后才能做，列入任务 6.3 与 6.4。写入行数是按代码与价格说明推算，没有用账单核对。

## Risks / Trade-offs

- [前置成为全部请求的必经点] → 代码只有一条分流规则，无密钥无数据库；大小与启动有上限；回滚已演练才算验收。
- [线上请求头与本地模拟不同] → 客户端 IP、支付、流式、WebSocket 全部在预发实测，不以本地结果放行。
- [限流计数服务出问题时登录、对话与公开 API 返回 503] → 不放行是既定取舍；静态页不受影响；每键一个对象，一个键过载不影响别人；3 秒截止，日志 `rate_limit.unavailable` 可查。
- [前置与主 Worker 版本错开] → 静态文件双向可取；健康接口与控制面同时核对。
- [主 Worker 误开公开地址或误抢域名] → 合并前查配置，发布后查实际状态。
- [定价页每次都经主 Worker，日韩访客慢约一个 R] → 主人 2026-12-29 接受；首页与登录类页面不受影响。
- [刚启动的实例没有目录，共享缓存也没有或读不到] → 这一次最多等 3 秒读库，价格仍随 HTML 返回；等不到才给加载态，不缓存。发布后检查各语言定价页，见第 13 节。
- [登录页把构建环境的假配置写进页面] → 第 13 节的四个前提由构建和发布检查守住，不满足就保持动态。
- [放置地区出问题影响全部动态请求] → 平台会自动调整落点（官方说明）；静态页不受影响；可关掉放置或回滚。
- [放置后落到较远的机房] → 地区以实测为准，对照表与发布后核对；数据库搬家会挡住发布。
- [没有东京、首尔真实出口] → 只做机房级测量，结论写明真实访客要到试点才能确认。
- [衍生站忘记迁移闸门] → 构建检查发现旧文件 `server/project-gate.ts` 仍存在就失败，并写出迁移办法。
- [静态文件上传两份] → 主 Worker 需要字体与回退文件；增加的是部署上传量，不增加访客下载量。
- [合并后迟迟没有试点结论，模板发不了版] → 见 Migration Plan 的发版冻结；合并前先约好试点时间。
- [集成分支长期偏离 main] → 每个任务合并前先并入 main，切换前完整跑 CI 与 Nightly。

## Migration Plan

1. 静态文件 404 被缓存一年的修复（#798）随 0.27.0 发布，已并入集成分支。
2. 在集成分支完成代码、登录类页面预渲染、检查、文档和本地双 Worker 验证，预发不变。
3. 新建独立的预发前置，绑定现有 `web-staging`，复测连接与静态首页；用临时探针选定预发的放置地区。
4. 先让现有主程序使用 `staging-app.ezarouter.cc`，并更新测试环境的外部设置（#821，2026-12-28 完成）。
5. 合并集成分支，按首次切换部署，放置先写 `off`。退路是切换前最后一次成功发布的旧结构提交，完整编号与运行记录写在预发手册。
   - 切换失败、一时修不好：停止往 main 合并，从 main 手动运行 `deploy-staging.yml`，目标填这个提交；网站恢复后在 GitHub 上撤回那次合并，否则 main 上的下一次发布又会切换。逐步操作见 `docs/runbooks/staging-neon.md` §4「切换失败时退回」。
6. 静态与转发验收通过后，单独一次发布打开放置，再测动态请求。两步分开，出问题能分清是哪一步。
7. 跑完第 7 节全部项目，演练关掉放置、退回旧结构与再次切换。
8. 把结果交主人决定是否试点。任何正式站都不在本 change 内切换。

**发版冻结**：集成分支合并到 main 之后、试点结论出来之前，不发带新结构的模板版本，否则衍生站同步任何更新都得一起换结构。试点站用 `template-sync --to <提交>` 同步未发版的提交。

- 试点通过：发版，升级说明写明不兼容。
- 主人决定不试点或试点不通过：撤回合并，预发回到旧结构，再恢复正常发版。撤回后以旧 web 部署取回域名，多出的前置 Worker 删除前取得同意。
- 期间紧急修复：**不放宽发版门槛**。先撤回合并，预发回到旧结构；在 main 上修复，按现有门槛发版；再撤销那次撤回，重新合入新结构，并按首次切换重新部署。代价是多两次预发切换，撤回期间验收暂停、重新合入后受影响的项目重测。所以合并前先把试点时间约好，尽量缩短冻结期。

## 已定与待定

主人 2026-12-24 批准开工，并定下：

- **预发地址**：固定自定义域名 `staging-app.ezarouter.cc`，推翻此前「预发不绑域名」的决定。随之要给预发部署令牌增加该域名的 Workers 路由权限，并更新测试支付回调与文件跨域设置，在任务 5.1 执行。
- **日韩验收**：不租当地机器，只做机房级测量。
- **定价页**（2026-12-29）：「价格留在静态 HTML 里（改回服务端直出，首页和登录提速不变）」。推翻此前的预渲染方案，不留可选项；代价是日韩访客每次打开慢约一个 R，见第 13 节。
- **冻结期紧急修复**：不放宽发版门槛。

试点前再定，不挡本 change 的实施：

1. **试点。** 预发验收通过后，是否开始首个正式站试点。候选站的爬虫上报要移到前置，已有的上报密钥需要录入前置 Worker。不属于本 change。
