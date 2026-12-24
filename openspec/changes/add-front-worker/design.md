# Design

## Context

动机见 proposal.md。与方案有关的现状：

- `apps/web/src/server.ts` 是唯一入口，依次执行请求编号、环境校验、项目闸门、预渲染页查找、动态处理。首页虽是静态的，也要等整个入口的代码启动。
- 合并到 main 且 CI 通过后会自动部署预发，所以任何合并都会改变预发。
- 三个已有衍生站都是 `staticFirst = true`，没有项目用 `false`。它们的入口各有自己的改动：www 跳转、按域名选页、爬虫上报、整站 noindex。爬虫上报需要最终状态码，只有「请求前」的钩子不够用。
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
| 服务绑定不增加请求费，默认同机同线程执行；目标 Worker 须先存在 | [服务绑定](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) |
| `!` 排除规则优先；未排除且文件不存在时才进入 Worker | [run_worker_first](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/) |
| 单次全量部署也有新旧混用的几秒 | [版本混用](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/) |
| 关 `workers_dev` 不会关掉版本预览地址，须另设 `preview_urls: false` | [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) |

官方链接均于 2026-12-24 核对。线上转发时的客户端 IP、支付回调、流式、WebSocket 与分享卡片缓存**尚未在真实 Cloudflare 上验证**，列为切换后的必测项。

## Goals / Non-Goals

**Goals:**

- 冷启动时首页不等主程序；主程序出错或正在启动时，预渲染页照常可看。
- 动态功能的行为、权限与限流不变。
- 预发能完整演练切换、日常发布和回滚。

**Non-Goals:**

- 不加快登录后页面、接口或主程序自身的启动。
- 不改正式网站，不决定哪个站试点。
- 不改自托管结构，不做保温请求，不引入新的缓存产品。

## Decisions

### 1. 只有一条分流规则

前置收到请求后依次：生成请求编号 → 项目闸门 → GET/HEAD 且非 WebSocket 时查静态文件 → 命中即返回，否则把原请求转给主 Worker → 项目最终响应钩子 → 返回。前置不维护动态路径清单，新增路由不用改它。

| 内容 | 归属 | 说明 |
|---|---|---|
| `/assets/*`、`/og/*`、`/fonts/share-card/*` | 前置的静态层 | 存在时不执行 Worker 代码；不存在时见第 4 节 |
| 预渲染页、`favicon.ico` | 前置 | 先经闸门，再补安全头 |
| 尾斜杠、`.html`、`/index` | 前置 | 沿用现有 307 到规范地址，只对存在的预渲染页生效 |
| www 跳转、多域名选页 | 前置的项目闸门 | 选页只影响静态查找，未命中时转发原始请求 |
| 404 页面 | 主 Worker | 文案、语言与项目错误页都在主程序 |
| 静态目录下不存在的文件 | 主 Worker | 404、`no-store`，不渲染页面 |
| robots.txt、站点地图、IndexNow 密钥文件 | 主 Worker | 当前即动态生成 |
| 分享卡片与字体 | 主 Worker | 继续从自己的静态副本读取字体，不经前置绕回 |
| 登录、接口、支付、上传、对话、WebSocket、Durable Object、限流 | 主 Worker | 绑定与密钥全部留在主 Worker |
| 爬虫上报 | 前置的最终响应钩子 | 静态和动态都能拿到最终状态码；模板默认不做事 |
| 整站 noindex | 前置的最终响应钩子；robots.txt 仍由主 Worker | 响应头一处生效 |
| 静态 HTML 的 CSP 哈希 | 前置 | 复用 `withStaticSecurityHeaders` |
| 动态页的 CSP nonce | 主 Worker | 前置不改动已有安全头 |
| 请求编号 | 前置生成，主 Worker 沿用 | 见第 2 节 |
| 日志 | 主 Worker 照旧写 `http.request`；前置只写异常 | 与现状一致：静态命中今天也不写日志，不新增日志量 |

CSP 里的 Sentry 地址来自主 Worker 的密钥，前置拿不到。浏览器端并没有使用 Sentry（模板与三个衍生站都没有浏览器 SDK），而现有规范要求只列实际使用的来源，所以两边一起去掉该来源。其余公开值（分析、pvuv、R2 账号）在构建前置时从 web 已选定环境的配置读入，只有一份来源。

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

**请求编号**：前置总是新生成并覆盖访客传来的值；主 Worker 在值为合法 UUID 时沿用，否则自己生成。主 Worker 没有公开地址，所以这个头不能由访客直接送达。

**防绕过**：主 Worker 每个环境都不写 `routes`，`workers_dev: false`，`preview_urls: false`。`check-wrangler-envs` 在合并前检查；发布后再从 Cloudflare 读取实际状态，确认主 Worker 没有域名、没有公开地址。即使误开了地址，客户端 IP 仍由边缘写入，登录与权限也由主 Worker 自己校验，不会因此失守。

不用共享密钥：它会多一份要轮换的凭据，而没有公开地址已经足够。不用绑定的 `ctx.props`：官方说明目标启用远端放置时该值不会传递，会挡住以后让主程序靠近数据库的选择。

### 3. 构建

- 前置源码在 `apps/web/src/front/`：`index.ts`（模板）与 `project.ts`（项目自有）。
- 配置在 `apps/web/wrangler.front.jsonc`：名称、域名、静态规则、到主 Worker 的绑定、版本元数据。没有密钥、数据库、KV 或队列。
- 主程序的 Vite 构建不变；之后单独打包前置，写出 `dist/front/index.js` 和已选定环境的 `dist/front/wrangler.json`。两者用同一份 `dist/client`。
- 需要轻量子入口 `@saas/config/analytics` 与 `@saas/platform/cloudflare/request-metadata`，避免带入校验库。

不用 Cloudflare Vite 插件的附属 Worker：该插件只给入口 Worker 配静态资源（[官方说明](https://developers.cloudflare.com/workers/vite-plugin/reference/static-assets/)），而主 Worker 必须保留自己的静态副本；源码里也只搬运入口 Worker 引用的资源。单独打包影响最小。

本地开发仍是 `vite dev` 只跑主程序。前置在构建产物上验证：wrangler 4.146.0 在一个进程里同时跑两个带静态资源的 Worker 时，读取另一份资源会返回 500，换成两个进程后正常，所以测试脚本固定用两个进程。

### 4. 静态文件与新旧混用

前置和主 Worker 都带同一次构建的静态文件，使用同一组规则：

- `html_handling: "none"`；`run_worker_first` 只列必须先进 Worker 的内容：`/*.html`、`/favicon.ico`，以及 ASCII 转义写法 `/*%2*` 到 `/*%7*`。转义写法若直接进静态层，会先 307 到真实文件名，绕开闸门。
- 不再使用 `"/*"` 加 `"!/assets/*"`。排除路径即使文件不存在也归静态层，而 `_headers` 按路径生效，于是 404 会带上一年缓存。做法与 xuanxue-saas #477 一致。
- 前置查不到就问主 Worker；主 Worker 也没有，才返回 404 `no-store`。
- 前置把 `/about/`、`/about.html`、`/index.html` 规范到无后缀地址；静态层返回的 `.html` 跳转地址同样去掉后缀，不能露给访客。

| 时间窗 | 页面与脚本 | 结果 |
|---|---|---|
| 主 Worker 已新、前置仍旧 | 旧首页配旧脚本 | 都在前置，正常 |
| 同上 | 新动态页要新脚本 | 前置没有，主 Worker 有，正常 |
| 前置部分节点已新 | 新首页的脚本请求落到旧节点 | 主 Worker 已有新文件，正常 |
| 前置已新，访客还开着旧页 | 旧脚本两边都没有 | 与今天一样取不到，但 404 不再被记住一年 |
| 回滚中 | 先回主 Worker，再回前置 | 静态文件规则相同；新页面调用旧接口的短暂不匹配与今天的回滚相同 |

构建后检查：列出 `dist/client` 的每个文件，不在直出目录的必须命中 `run_worker_first`，直出目录不得有 `!` 规则。新增静态文件漏登记会直接失败。

### 5. 部署、核对与回滚

**日常发布**：资源解析 → 构建三个 Worker → 数据库迁移 → jobs → 主 Worker → 前置 → 核对。预发保持现有「迁移在构建之前」的顺序。前置的绑定要求目标先存在，且新脚本需要先在主 Worker 就位，所以主 Worker 在前。

**首次切换**：先部署前置，再部署新主 Worker。旧主 Worker 自己能处理闸门和静态页，前置接上它即可工作；反过来，新主 Worker 已不含闸门，会在域名移走前短暂直接面对访客。发布脚本只读查询域名当前归谁：仍归主 Worker 就按首次切换执行，归前置或还没有归属（新项目首次上线，前置绑定的主 Worker 还不存在）就按日常顺序执行。这也覆盖「退回旧结构后再次切换」。

**域名移动**：读 wrangler 4.146.0 源码可知，在流水线里（非交互）部署自定义域名会自动接管已归其他 Worker 的域名，也会覆盖同名 DNS 记录；配置里没有 `routes` 时则不改动已有域名。因此：

- 前置部署时域名自动移过来，新主 Worker 部署时不会把它抢回去。
- 主 Worker 配置若误留 `routes`，下一次部署会抢走域名，合并前检查必须拦住。
- 部署前增加只读核对：域名只能归本项目的前置或主 Worker，归别的 Worker 或已有普通 DNS 记录时停止。`production-neon.md` 中「存在同名 DNS 记录时绑定失败」的说法只适用于交互部署，要一并改正。

**版本一致**：三个 Worker 用同一个提交构建。`/api/health` 的 `version` 仍为主 Worker 版本，另加 `front: { version, workerVersionId }`，由前置写入的内部头提供。发布后核对：两个 `version` 都等于本次提交；三个 Worker 各只有一个版本且占 100%；健康接口回报的版本 ID 与 Cloudflare 一致；域名归前置；主 Worker 无公开入口。

**失败处理**：

| 失败处 | 状态 | 处理 |
|---|---|---|
| 主 Worker 部署或健康检查失败（日常） | 前置仍旧 | 停止，不部署前置；按现有流程回滚主 Worker |
| 前置部署失败（日常） | 前置旧、主 Worker 新 | 页面可用；修复后重跑，或把主 Worker 回到上一版本 |
| 首次切换时前置验证失败 | 主 Worker 未动 | 重新部署旧提交的主 Worker，域名回到它 |
| 首次切换后主 Worker 失败 | 前置已接管 | 同上，整体回到旧结构 |

回滚总是把前置和主 Worker 作为一对回到同一提交。跨越结构变更时，重新部署旧提交的主 Worker 即可取回域名；流水线对没有前置配置的旧提交跳过前置步骤。主 Worker 的 Durable Object 类不变，不碰平台「不能跨类变更回滚」的限制（[官方说明](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)）。

### 6. 预发隔离与切换

合并到 main 就会改预发，所以实现放在集成分支 `front-worker`，各任务的合并请求以它为目标，切换时一次合并。之前只在账号里新增独立的 `web-front-staging`，绑定现有 `web-staging`，不改 `web-staging` 的代码、配置、密钥与域名；它的地址不同，因此不用于登录验收。

前置必须是新 Worker，`web-staging` 保留原名：改名会牵动 Durable Object 数据、密钥与流程绑定。

推荐分两步切换：先把固定域名绑到现有 `web-staging` 并更新 `APP_URL`、测试支付回调、文件桶跨域设置；确认正常后，再把域名交给前置。第二步与正式站将来的切换完全相同。

### 7. 预发验收

#### 7.1 三次连接失败

试验中 54 次前置请求有 3 次在加密握手阶段失败，直连 50 次没有失败。按两者失败率相同估算，出现这种差距的概率约 0.24，不能断定是前置造成；当时脚本没有保存错误原文，已无法追查。2026-12-24 从同一台电脑对预发、官方文档站和一个不存在的同账号地址各建 60 次新连接，180 次全部成功；这台电脑的流量都经过本机代理，代理仍是可能原因。

再测时每次新建连接并保存：时间、curl 退出码与错误原文、解析 IP、连接与握手时间、数据中心。被测地址、`web-staging` 与官方文档站轮流请求，每个地址每个网络至少 300 次，网络至少两个：本机和一台 GitHub 托管机器，另加一次绕过代理的本机抽样。

- 通过：每个网络中，前置失败数最多比对照多 1 次。
- 前置与对照一起失败：归为该网络问题，换网络重测。
- 只有前置失败且可重现：停止切换，带连接信息查证书、IPv6 与 HTTP 版本。

300 次全成功大约能排除 1% 以上的失败率，不能证明为零。

#### 7.2 性能

基线在切换前一天内用同一脚本、同一网络重测，不直接与试验数字比较。冷启动按 Cloudflare 的 `workersInvocationsAdaptive.startupCpuTimeUs` 与请求时间、数据中心对应判定，不凭首字节猜。首字节统一扣除连接时间。

| 项目 | 样本 | 通过标准 |
|---|---|---|
| 本机冷启动首页 | 前后各 ≥20 次 | 中位数 ≤400 ms，且比基线少 ≥500 ms |
| 多地区首页 | 欧洲、北美东西部、亚洲、南美，每地前后各 ≥20 次 | 每地冷启动中位数低于基线；整体中位数少 ≥400 ms |
| 前置真实启动 CPU | ≥50 次启动 | p75 ≤20 ms |
| 主 Worker 真实启动 CPU | ≥30 次启动 | p75 不高于基线 10% |
| 已启动首页、`/api/health`、`/login` | 前后各 ≥50 次 | 中位数增加 ≤20 ms |
| 只访问首页 | 连续 20 次 | 主 Worker 调用数不增加 |

多地区优先用 Globalping 的 HTTP 测量（[项目说明](https://github.com/jsdelivr/globalping)，2026-12-24 核对支持按地区发 HTTP 请求），使用前核对额度；请求只含预发公开地址，不带账号信息，测量结果可能公开可查。额度不足时减少每轮次数、分多天补足样本；仍补不足的地区如实标为未测，不能算通过。

#### 7.3 功能

| 项目 | 做法 | 通过标准 |
|---|---|---|
| 静态与预渲染 | 首页、中英文、博客、中文地址、尾斜杠、`.html`、转义地址、HEAD、304 | 状态、跳转、缓存与安全头同基线；页面无 CSP 违规 |
| 不存在的脚本 | 两边都没有；仅主 Worker 有 | 404 `no-store`；200 且内容正确 |
| 客户端 IP | 真实请求，另带伪造的 `cf-connecting-ip`、`x-request-id` | 主 Worker 记录真实 IP；编号为前置新生成 |
| 限流 | 同一 IP 连续请求，对比直连基线 | 计数对象与现状一致；原生限流的已知不准不算本次缺陷 |
| 登录 | 注册、邮箱验证码、退出、站外回跳、跨站 POST | 会话正常，跨站请求被拒 |
| 支付 | Stripe、PayPal 测试模式付款、重发回调、错误签名 | 验签、去重正常，错误签名被拒 |
| 上传与下载 | 小文件与接近现有上限的文件 | 内容哈希一致 |
| 流式对话 | 正常完成、中途断开 | 分段到达；断开后结算正确 |
| WebSocket | 连接、发消息、刷新、重新部署后重连 | 会话内容连续 |
| 分享卡片 | 中文卡片、重复请求、撤销 | 字形正确，缓存与撤销同基线 |
| 主 Worker 故障 | 本地停掉主 Worker | 预渲染页 200；动态请求 5xx、`no-store`、带编号 |
| 绕过 | 旧地址、版本预览地址、控制面 | 均不可访问，无域名 |
| 发布与回滚 | 日常发布一次；退回旧结构一次；再次切换一次 | 期间每秒请求首页与健康接口，无 5xx；版本最终一致 |

任何一项不过就不算预发验收通过。

### 8. 需要改的位置

由 `git grep` 对 `run_worker_first`、`project-gate`、`staticFirst`、`web-staging`、`dist/server`、`workers_dev`、`worker-budget`、`workerVersionId`、`APP_URL` 与两个 Worker 的列举逐项整理。实施时再搜一遍，新增项同样处理。

| 类别 | 位置 |
|---|---|
| 入口与配置 | `apps/web/{wrangler.jsonc,wrangler.front.jsonc,package.json,turbo.json,tsconfig*.json}`、`vite.config.ts`、`vite.front.config.ts`、`src/env.d.ts` |
| 运行代码 | `apps/web/src/server.ts`、`src/front/*`、`src/security-headers.ts`、`src/server/{health,project-gate}.ts`、`src/server/cloudflare/{assets,env}.ts`；`packages/config`、`packages/platform` 的子入口与导出 |
| web 测试与脚本 | `security-entry.test.ts`、`assets.test.ts`、`scripts/{asset-headers.test,asset-cache.test,check-client-server-only,check-home-bundle,check-links,inline-critical-css,prerender-env,marketing-html,script-paths.test}`、`public/_headers`、各 Playwright 配置、`e2e/staging*`、`e2e/production`、`test/sentry-local/probe.node.ts` |
| 仓库检查 | `scripts/{check-worker-budget,check-plugins,check-deps,check-turbo-inputs}`、`worker-budget.json`、`check-deps.rules.json` 与对应测试 |
| 部署与门禁 | `scripts/deploy/{resources,resources-lib,cloudflare-api,verify-activation,wait-healthy,check-site-isolation,sentry-release.sh,files-cors.json}`；`scripts/production/{check-wrangler-envs,check-production-domain,staging-presence,check-rollback,check-release}`；`scripts/staging/check-secrets.mjs`；各自测试与夹具 |
| CI | `.github/workflows/{ci,deploy-staging,deploy-production,nightly}.yml`、`scripts/ci/{plan,workflows.test}.mjs`、`.gitignore` |
| 生成与同步 | `scripts/create-project.mjs`、`selfhost-features.mjs`、`template-release.mjs`、`template-sync/{merge,infer}.mjs`、`lib/entry-fixture.mjs`、对应测试与真实副本验收 |
| 增长接入 | `scripts/growth/{provision,lib/targets,lib/fixture-repo}`、`steps/*`：地址与 `APP_URL` 仍取 web 配置，需用例证明写入 pvuv 后前置构建会带上 |
| 后台 Worker | `apps/jobs/wrangler.jsonc` 的预发 `APP_URL` |
| 文档 | `docs/{01-architecture,02-project-structure,04-auth-and-tenancy,06-ai,07-infrastructure,08-roadmap,analytics,ci,create-project,growth-sources,platform-capabilities,plugins,seo-internal-linking,share-cards,third-party}.md`、`AGENTS.md` 中「两个 Worker」的说法、`apps/web/src/features/seo/README.md` |
| 运行手册 | `docs/runbooks/{hyperdrive-tunnel,p2-payment-integration,production-neon,sentry,staging-acceptance,launch-gate,growth-provision}.md`；`p2-acceptance-*` 与 `docs/requirements` 是历史记录，只在当前操作说明处改地址 |
| 技能 | `.agents/skills` 与 `.claude/skills` 下的 `deploy-cloudflare`、`template-sync`、`quick-start` |
| 升级说明 | `docs/upgrades/<版本>.md` 与索引 |

**大小检查**：模板上限 gzip 20 KiB、本机启动 50 ms，复用现有 `check:worker-budget`。20 KiB 给最小前置留约 5 倍余量，又低于误带校验库时的 27.7 KiB。项目可在 `worker-budget.json` 调高并写明实测；例如一个多域名站现有闸门单独打包就有约 56 KiB，应先去掉重依赖再定值。

**衍生站升级步骤**：同步代码 → 把 `server/project-gate.ts` 的规则移到 `front/project.ts`，爬虫上报与 noindex 移到最终响应钩子 → 把域名从 web 配置移到前置配置 → 确认闸门用到的密钥（若有）已录入前置 → 本地双 Worker 验证 → 预算与构建检查 → 按首次切换发布 → 核对域名、版本和关键功能。每个站先单独取得批准。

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
| 调整运行位置 | 影响离数据库的远近，不减少启动 CPU |
| 定时保温 | 只能暖到少数数据中心，还会产生持续请求，违背无人访问时数据库能休眠的要求 |
| 拆分整个主程序 | 改动和风险大得多；只为首页，一个转发入口已足够 |

## Risks / Trade-offs

- [前置成为全部请求的必经点] → 代码只有一条分流规则，无密钥无数据库；大小与启动有上限；回滚已演练才算验收。
- [线上请求头与本地模拟不同] → 客户端 IP、支付、流式、WebSocket 全部在预发实测，不以本地结果放行。
- [前置与主 Worker 版本错开] → 静态文件双向可取；健康接口与控制面同时核对。
- [主 Worker 误开公开地址或误抢域名] → 合并前查配置，发布后查实际状态。
- [首页很快但登录仍慢] → 属预期；冷启动 `/login` 约 1.5 秒不在本次改善范围，汇报时写明。
- [衍生站忘记迁移闸门] → 构建检查发现旧文件 `server/project-gate.ts` 仍存在就失败，并写出迁移办法。
- [静态文件上传两份] → 主 Worker 需要字体与回退文件；增加的是部署上传量，不增加访客下载量。
- [集成分支长期偏离 main] → 每个任务合并前先并入 main，切换前完整跑 CI 与 Nightly。

## Migration Plan

1. 在集成分支完成代码、检查、文档和本地双 Worker 验证，预发不变。
2. 新建独立的预发前置，绑定现有 `web-staging`，复测连接与静态首页。
3. 主人确认预发地址后，先让现有主程序使用新地址并更新测试环境的外部设置。
4. 合并集成分支，按首次切换部署；失败立即重新部署旧提交。
5. 跑完第 7 节全部项目，演练退回与再次切换。
6. 清理试验 Worker，发布模板版本，把结果交主人决定是否试点。任何正式站都不在本 change 内切换。

## 需要主人拍板

1. **预发地址。** 推荐固定自定义域名，例如 `staging-app.ezarouter.cc`：能演练正式站同样的域名交接，以后也不再变。代价是推翻此前「预发不绑域名」的决定，并给预发部署令牌增加该域名的 Workers 路由权限，还要更新测试支付回调与文件跨域设置。另一选项是新的 `web-front-staging.*.workers.dev`：不用改权限，外部设置照样要改，但演练不到域名交接。
2. **试点。** 预发验收通过后，是否开始首个正式站试点。候选站的爬虫上报要移到前置，已有的上报密钥需要录入前置 Worker。

前一项只挡住 tasks 第 5 组及之后，不影响先实现；后一项不属于本 change。
