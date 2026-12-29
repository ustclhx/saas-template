# 新站上线卡点

新站放开搜索引擎收录或对外发布前，逐条过完下面的清单，并把每条的核对结果写进上线验收记录（真账号数据放私有证据库，见 [AGENTS.md](../../AGENTS.md)）。这是仓库里唯一一份完整清单，其他文档只链接到这里。

状态：**模板已内置**＝生成项目后只需核对；**部分内置**＝模板有一部分，缺的在「怎么做」里写明；**项目自己做**＝模板没有，项目里配置或实现。`<域名>` 为生产主域。

## 0. 前置闸门：先定方案，再做本地 Demo，主人验收后才上生产

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| 立项方向经主人确认后、写本地 Demo 代码前，先由三个模型（Claude Opus 5.6、Codex Astra 6.3 非 fast 档、Gemini）各自独立出一份 Demo 方案，覆盖产品、技术、文案与合规，互不看对方的；合并复核并经主人定稿。定稿后交项目协调者排期，再按定稿开发本地 Demo | 项目自己做 | 给三方同一份立项原话与必要背景，不附草稿和倾向。留下三份原始方案（写明模型与日期）、一份合并稿（哪些一致、采纳与不采纳的理由）和主人定稿的原话与日期，放项目的私有证据库；缺任何一样不开工 |
| 本地跑通：核心交互、视觉布局、`390px` 手机宽度、首页 SEO 自检（1–5 词频、标题零跳级、示例图 `alt` 与宽高、零控制台报错与 `pageerror`） | 项目自己做 | 公开页用 `pnpm dev:demo`（不用数据库），登录后的功能用 `pnpm dev`，用浏览器逐项点测；词频脚本模板没有，需项目自备（或用 seo-density 方法），不要写不存在的命令 |
| 界面文字过 Gemini 4 Neon 复审；设计师看截图 | 复审由模板检查守着，看图项目自己做 | 合并请求「界面文字 Neon 复审」一栏由 `UI copy review recorded` 检查；设计师看图按 [设计规范](../design-system.md) 的设计关卡 |
| 本地 Demo 服务保持运行并记录精确 PID，只结束这个 PID，不按进程名强杀；把本地地址 `http://localhost:<port>` 与关键截图经协调者交主人体验 | 项目自己做 | 记录启动时的 PID；交付时附地址与截图 |
| 本地正式构建预览：`pnpm build` 后在 `apps/web` 运行 `pnpm preview`，打开首页、定价、登录与核心页面，确认生产构建与开发模式表现一致 | 项目自己做 | 新项目不带预发（线上只有正式环境），生产构建问题只能在这里先发现；构建失败或页面报错不进入下一步 |
| 本地队列与定时任务各跑通一次：`pnpm dev` 同时启动 web 与 jobs，触发一次会入队的操作（如注册发信），再用 `curl "http://localhost:$JOBS_PORT/__scheduled?cron=*/5+*+*+*+*"` 触发 Cron | 项目自己做 | 看 jobs 进程日志里队列消费与 Cron 任务完成；本地双进程说明见 [基础设施](../07-infrastructure.md) |
| 本地测试模式支付与回调：本地 web 经 Cloudflare quick tunnel 对外；Stripe 用接口建一个测试模式端点指向 tunnel 地址并带代码锁定的 `api_version`（`POST /v1/webhook_endpoints`；`stripe listen` 不能指定版本，推送的新版本事件会被拒收），PayPal 在 Sandbox App 登记同一 tunnel 地址；不用第三方接收器 | 启用支付时项目自己做 | 下单、回调入账、积分或套餐生效各核对一次；做法见 [支付联通](p2-payment-integration.md)。用完删除临时端点、停掉 tunnel |
| 主人明确说「本地 Demo 验收通过」后，才一次性配云资源、密钥、发信，过 Codex 审查并部署生产；主人当次明确要求跳过（如限时活动）的除外 | 项目自己做 | 通过后再走 [创建项目 · Cloudflare 部署](../create-project.md#cloudflare-部署)；本地迭代不反复走线上流水线 |

## 正式环境首次上线核对

新项目不带预发，本地演示覆盖不了的只能在正式环境首次发布后核对。首次正式发布在仓库变量 `RELEASE_PHASE` 为 `testing` 时进行。`testing` 只放宽发布门禁（可绕过 CI；Sentry 前置检查缺项只告警，但源码映射上传仍按下方「错误追踪」一行的三种情况处理），不会关掉站点上的任何功能，所以下面各条全部通过前：不配置 GitHub `production` environment 的 `INDEXNOW_KEY`（配了每次生产发布都会自动向搜索引擎提交新网址），不在 Search Console 等处提交站点地图，不开放收款（正式环境不设 `PAYMENT_MODE` 时结账与支付回调关闭），不对外发布。全部通过后把 `RELEASE_PHASE` 改为 `live`，再继续本文后面各节。

| 要做到 | 怎么做、怎么核对 |
|---|---|
| 正式资源齐全 | 首次发布前在本机运行 `pnpm deploy:resources --env production --apply --allow-production` 创建 KV、R2 桶与队列；Hyperdrive 按 [production-neon §3a](production-neon.md#3a-hyperdrive)。发布流水线「解析资源（只查找）」通过 |
| 密钥齐全 | `wrangler secret list --env production`（web、jobs 各一次；项目钩子用到密钥时，再加 `--config wrangler.front.jsonc` 查前置）名称与 `PROJECT_SETUP.md` 清单一致；GitHub `production` environment 的部署与迁移凭据，以及 `SENTRY_DSN`、`SENTRY_AUTH_TOKEN`、`SENTRY_ORG`、`SENTRY_PROJECT` 齐全（`live` 阶段四项缺一项，发布在迁移前就会停下；`testing` 阶段缺项时怎么处理见下面「错误追踪」一行的三种情况）。只核对名称，不打印值 |
| 迁移与版本 | 发布流水线迁移成功，「健康与完整 SHA」一步通过：`/api/health` 返回 200、`db.status=up`、`version`（主 Worker）与 `front.version`（前置）都是本次完整 SHA。「线上版本核对」一步通过：前置、主 Worker 与 jobs 各只有一个版本占 100%，域名归前置，主 Worker 没有公开地址 |
| 域名与站点归属 | 自定义域名 HTTPS 可访问，`APP_URL`、前置配置（`apps/web/wrangler.front.jsonc`）的 `routes` 与 `PRODUCTION_URL` 一致，每个域名的 `/api/health` 都带响应头 `x-front-commit`（说明由前置处理）；`node scripts/deploy/check-site-isolation.mjs production <URL>` 通过 |
| 数据库链路 | 登录、写入一条业务数据再读出，确认 Hyperdrive → Neon 的真实连接正常（本地 Postgres 测不到）；页面响应没有明显变慢；`/api/health` 响应头 `cf-placement` 的机房与 `scripts/deploy/placement-regions.json` 一致，正文的 `db.latencyMs` 接近表中的实测值 |
| 登录与发信 | 各 OAuth 应用已登记正式域名回调并能登录；Turnstile 使用正式站点密钥；注册或找回密码的邮件真实送达 |
| 文件存储 | 正式域名下上传、下载各一次（R2 预签名与 CORS） |
| 队列、Workflows 与定时任务 | jobs 日志或后台任务记录里，队列消费、Workflow（启用媒体时）与 Cron 各至少成功一次 |
| 支付 | 测试卡与测试回调只在本地验收（§0）；正式环境默认不收款。主人决定开放收款后，按 [计费 §8](../05-billing.md#8-支付模式与生产切换清单) 配 live 凭据与正式 webhook、切 `PAYMENT_MODE=live`，由主人指定的账号做一笔真实小额付款并退款，核对入账与退款记录 |
| 错误追踪 | Sentry 收到正式环境的一条事件，堆栈显示源码位置。GitHub `production` environment 的四项按实际状态处理：上传用的 `SENTRY_AUTH_TOKEN`、`SENTRY_ORG`、`SENTRY_PROJECT` 三项**都不配**时，`testing` 发布告警并跳过源码映射上传，堆栈看不到源码，三项配齐后在 `testing` 阶段重发一次再核对；三项**只配了一部分**时，上传步骤报错、发布失败（`testing` 也一样），补齐或全部删掉后重发；三项齐全、只缺 `SENTRY_DSN` 时，源码映射照常上传，前置检查只告警，切 `live` 前补上即可，不用为此重发。Worker 的 `SENTRY_DSN`（web、jobs 各一份）没配时收不到任何事件 |

## 1. 爬虫与搜索全链路

`/llms.txt`、`/sitemap.xml` 依赖营销站开启（`marketing.enabled`），关闭时不存在；`/pricing` 条目还要启用计费，或打开只读的预告价格（`marketing.pricingPreview`）。

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| Cloudflare 区域开启 Crawler Hints、Always Use HTTPS、0-RTT | 项目自己做 | 控制台对应域名的设置页；`curl -sI http://<域名>/` 应 301 到 https |
| 三类 AI 爬虫都放行：搜索索引（`OAI-SearchBot`、`Claude-SearchBot`、`PerplexityBot`、`Googlebot`、`Bingbot`、`DuckDuckBot`）、用户触发（`ChatGPT-User`、`Claude-User`、`Perplexity-User`）、预训练（`CCBot`、`GPTBot`、`ClaudeBot`、`Google-Extended`）。严禁随手打开 Cloudflare 的「禁止 AI 训练」一刀切开关，包括托管 `robots.txt`、Block AI Bots、AI Labyrinth；Bot Fight Mode 也关闭 | 项目自己做 | 各开关现在的名称、该选什么、怎么用接口核对，见 [成本基线 §4 的「AI 爬虫放行」](production-neon.md#ai-爬虫放行)；扫描类规则只按路径拦截，写法同见该节 |
| 不执行脚本也读得到：用 `CCBot/2.0`、`GPTBot/1.0`、`ChatGPT-User/1.0` 请求公开页都是 `200`，正文与 JSON-LD 直出；去掉脚本和隐藏内容后，产品定位、关键数字、对比表和完整价格表都还在。这些内容不能只放在图片、要靠脚本才展开的折叠面板或价格滑块里 | 检查脚本模板已内置，必含文字项目自己登记 | 先在 `apps/web/scripts/geo-facts.project.mjs` 按页面登记必须出现的文字（每个套餐的价格都列上），再运行 `pnpm --filter @saas/web check:geo https://<域名>`，缺哪条报哪条。上线前先对本地正式构建预览的地址跑一遍，上线后对正式域名再跑一遍：Cloudflare 改写 `robots.txt` 或拦爬虫只有在正式域名上才看得到。脚本只读，不接发布流水线；请求只是报上爬虫的名字，Cloudflare 对真爬虫的处理以控制台设置为准。一个部署服务多个站点时，必含文字按域名分开登记，每个域名各跑一遍。<br>脚本只看页面源码里的文字，不加载样式表：用样式类或响应式规则藏起来的内容它照样算有。所以再关掉浏览器的脚本，按桌面和手机宽度各看一遍登记过的页面，定位、数字、对比表和价格都要看得见 |
| `robots.txt` 逐个点名放行「三类 AI 爬虫都放行」一行列出的全部爬虫，私有路径对它们同样禁抓，分享页（`/s/`、`/share-card/`）可抓 | 模板已内置 | 名单只在 `apps/web/src/features/seo/named-crawlers.ts` 写一份。爬虫有了自己的分组就不再看 `*` 组，所以点名与 Disallow 写在同一组，不要另开分组。私有路径只在 `private-paths.ts` 写一份，项目自己的写进 `private-paths.project.ts`。`check:geo` 会逐个爬虫、逐种语言前缀核对，把私有路径重新放开的 `Allow`、误禁的分享页都会报出来，也会认出 Cloudflare 加进来的托管内容和 `Content-Signal: ai-train=no` |
| 排除非公开、认证、交互路由（`/login`、`/register`、`/account`、`/app`、`/admin`、`/api`，以及项目自己的 `/buy`、`/create` 等需登录入口）；这些路由返回 `X-Robots-Tag: noindex, nofollow`（含 302/307 首跳）和 meta `noindex, nofollow` | 模板已内置，项目自己的入口要登记 | 应用区、接口和全部登录类页面（含找回密码、验证邮箱、接受邀请）模板已处理：`robots.txt` 禁抓、响应头与页面标签都写 `noindex, nofollow`，含各语言前缀和跳转的第一跳。项目自己需登录的入口登记进 `apps/web/src/features/seo/private-paths.project.ts`，三处一起生效；按开头匹配，可索引页用了同样的开头（如 `/create-guide`、`/login-tips`）构建会失败，给页面改名或改登记。核对：`curl -sI https://<域名>/app`（看 302/307 首跳的响应头）、`curl -sIL https://<域名>/app`（看终点响应头），响应头都应含 `X-Robots-Tag: noindex, nofollow`；HEAD 看不到页面内容，meta 另发 GET：`curl -sL https://<域名>/app \| grep -io '<meta name="robots"[^>]*>'`，应为 `noindex, nofollow` |
| `/llms.txt`、`/llms-full.txt` 返回 `text/plain; charset=utf-8`；`/sitemap.xml` 返回 `application/xml; charset=utf-8` | `/llms.txt`、`/sitemap.xml` 模板已内置；`/llms-full.txt` 项目自己做 | `curl -sI https://<域名>/<文件>` 看 `content-type`；`/llms.txt` 规则见 [analytics.md §6](../analytics.md#6-llmstxtindexnow-与答案页) |
| `/sitemap.xml` 含 `/pricing`，不含 noindex、跳转页和带参数的网址；带参数 URL 的 canonical 指向干净无参页 | 部分内置 | 模板的站点地图排除分享页等 noindex 页，`/pricing` 仅在计费开启或打开预告价格时存在，canonical 指向自身；项目自己加的跳转页和带参页要自己核对。`curl -s https://<域名>/sitemap.xml`；`curl -s 'https://<域名>/pricing?x=1' \| grep canonical` |
| 公开页 JSON-LD（站点、组织、文章、产品与价格） | 模板已内置 | 页面源码里的 `application/ld+json`；上线要求：每个公开套餐的报价（Offer）都写明金额，直接在 `/pricing` 的页面源码里，与页面显示一致；定价页由服务端直出，每次发布后自动核对各语言页面。只公开预告价格的站相反，不能有报价，`check:geo` 按这条核对。`check:geo` 只核对至少有一条，各套餐的价格要逐条登记进必含文字 |
| 首页组织信息（Organization）的 `sameAs` 绑定官方社媒、GitHub 等可核实的主页 | 部分内置 | 长期变现站与后续新首站必须填。在 `template.config.ts` 的 `app.sameAs` 写完整 https 网址，默认空、不输出；只填自己的、打得开的账号。核对：`curl -s https://<域名>/ \| grep -o '"sameAs":[^]]*]'` |
| 公开的更新日志页 `/changelog` | 项目自己做 | 长期变现站与后续新首站必须有。做法见 [创建项目 · 更新日志页](../create-project.md#更新日志页)；只写真实发生过的更新，页面要在 `/sitemap.xml` 里 |
| 站点归属核对 | 模板已内置 | `node scripts/deploy/check-site-isolation.mjs <环境> <URL>` 只核对站点地图、robots、canonical、hreflang、统计 site 属于本站，不检查爬虫放行与 noindex，不能代替上面几条 |
| pvuv 前端统计和服务端爬虫上报都要装 | 前端模板已内置（默认关闭）；服务端项目自己做 | 前端：配置 `PVUV_SITES`，见 [analytics.md §8](../analytics.md#8-pvuv-页面统计)。服务端：先请主人批准建单站最小权限的 `Server reporting` 令牌（`PVUV_INGEST_TOKEN`），只存钥匙串和前置 Worker 的 secret（名称登记在 `apps/web/wrangler.front.jsonc` 的 `secrets.required`）；官方说明 <https://api.pvuv.ai/docs/crawler-sync.md>；在 `apps/web/src/front/project.ts` 的 `finalizeResponse` 里读最终状态码，用 `context.waitUntil` 异步上报 `crawler_hits`；站点标识这类公开配置写在同目录的 `config.project.ts`，钩子从 `context.config` 取；预渲染的 HTML、`.txt`、`.xml` 与动态页都经过它，不要写在主 Worker 或插件里，静态页到不了那里。自托管没有前置，要在自己的入口上报。核对：用伪装 UA（如 `ChatGPT-User/1.0`）请求公开页，在 pvuv 后台查到记录并看到「未验证」标记 |
| pvuv 站点与建站 | 模板已内置 | `pnpm growth:provision --only pvuv` 只列出拟建的站点，不创建；确认后加 `--apply` 才会建缺失的站点；要把站点 ID 写进 `PVUV_SITES` 与 `template.config.ts`，还需同时加 `--write-config`，三者缺一不可 |
| Google Search Console 网域属性、Bing Webmaster 提交 `sitemap.xml` | 模板已内置（自动接入） | 只做搜索验证用 `pnpm growth:provision --env production --only gsc,bing` 出计划，确认后加 `--apply`；不加 `--only` 且进程里有 `INDEXNOW_KEY` 时，`--apply` 会一并全量提交 IndexNow。自动不可用时手工验证，见 [增长接入手册](growth-provision.md) |
| IndexNow 密钥与上线当天首推 | 部分内置 | `INDEXNOW_KEY` 须手工配置到 web 运行环境和生产部署的 GitHub secret（两处相同），配好后打开 `https://<域名>/<密钥>.txt` 应显示密钥；未设置时 `growth:provision` 的 indexnow 步骤「不适用」，不会首推。手工首推：先把 `INDEXNOW_KEY` 注入当前进程环境，再执行 `node scripts/production/submit-indexnow.mjs full https://<域名>`，并检查提交结果；一个部署服务多个域名时，每个域名各执行一次（日常发版只自动提交主站）；日常发版不要重复全量提交，规则见 [analytics.md §6](../analytics.md#6-llmstxtindexnow-与答案页) |
| 首批外链 | 项目自己做 | 定型后尽快启动，选高 DR、免费、不要求挂徽章的站点 |

## 2. 首页 On Page SEO 体检

目标 95 分以上、冲 100，零不合格项。上线后用 seo.web.cafe 或同类工具复核。

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| Title 含核心主词且不超过 60 个字符；Description 自然含主词且不超过 160 个字符（绝不超 200、不漏主词） | 部分内置 | 标题宽度超过 60 不再追加站名（`apps/web/src/features/seo/page-title.ts`）；首页文字在 `home-copy.ts` 与文案文件，自己数字符、核对主词 |
| 唯一 H1（含主词，不超过 80 个字符）；标题层级 H1→H2→H3 零跳级 | 项目自己做 | 页面源码逐级核对；`curl -s https://<域名>/ \| grep -o '<h[1-6]' \| head -30` |
| 折叠线以下有真实实用的原创正文，目标 1200–1800 词；主词自然落在约 2.5%–3.5%，1–5 词频里核心 2、3、4、5 词组靠前；文案过 Neon 复审，不要长篇 AI 腔副标题，不要生硬堆砌 | 项目自己做 | 词频脚本模板没有，项目自备或用 seo-density 方法；复审见第 0 节 |
| 首页有真实 `<img>` 示例图（不只靠 `<canvas>`、`<svg>`），自然 `alt` 与显式 `width`、`height`；配齐 OG 分享图 | 部分内置 | 每个公开页的 `og:image` 模板已生成；首页示例图项目自己放。`curl -s https://<域名>/ \| grep -o '<img[^>]*>'` |

### 内容怎么写，AI 才会引用

首页、核心工具页、对比页和文章都按这几条写；上线前逐页读一遍，写法不合格的先改再上线。

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| 第一段第一句直接给结论：是什么、给谁用、关键参数是多少 | 项目自己做 | 只读首句就能回答「这是什么、能做到什么程度」；删掉「在当今时代」「我们致力于」这类开头。首句登记进 `geo-facts.project.mjs`，由 `check:geo` 确认它在页面源码里 |
| 用具体数字加适用场景，不用「极快」「最好」这类形容词 | 项目自己做 | 例：「50 MB 以内的照片 3 秒出图，适合电商上新」。数字要真实、查得到来源 |
| 第三方数据、评测的链接紧跟在它支持的那句话里 | 项目自己做 | 不集中放到页脚或文末；逐句看，引用了别人数据的句子里就有链接 |
| 严禁写把自己排第一的 Top 10 榜 | 项目自己做 | 对比页按使用场景分别写各家的长处，不设总排名，自己不占优的场景也照实写 |

## 3. 功能、登录、支付与发信

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| 核心功能尽量免登录就能体验到结果 | 项目自己做 | 无痕窗口走一遍 |
| 页面顶栏静态直出「登录」入口指向 `/login` | 模板已内置 | `curl -s https://<域名>/ \| grep -c 'href="/login"'` |
| `/pricing`、`/privacy`、`/terms` 直接返回 200（不接受跳转） | 部分内置 | 模板的法律页在 `/legal/privacy`、`/legal/terms`（另有 `/legal/refund`），没有根路径的 `/privacy`、`/terms`；项目要让这两个根路径直出页面内容，不用跳转。逐条核对：`for p in pricing privacy terms; do curl -s -o /dev/null -w "$p %{http_code}\n" https://<域名>/$p; done`，每条都应是 200。`/pricing` 仅在计费开启或打开预告价格时存在。`pnpm check` 的 `check-legal-placeholders` 拦占位文字 |
| 本站独立的 Google Cloud 项目与 OAuth 客户端，授权页只显示本站域名与隐私、条款链接，不借用其他站 | 项目自己做 | 步骤见 [第三方登记表](../third-party.md) |
| 本业务线独立的 Stripe 账号；未登录点购买，登录后直达所选套餐收银台 | 项目自己做 | 模板定价页的购买入口目前只跳 `/app`，不带所选套餐；由项目通过登录的 `redirect` 参数保留所选套餐，并用测试卡验收「登录后直达收银台」，参见 [Stripe 支付验收记录](p2-acceptance-stripe.md) |
| 事务邮件走 Cloudflare Email Sending，不占 Resend 免费域名名额，不走 newsletter | 部分内置 | 模板默认 `EMAIL_TRANSPORT=log`（只记录不发信）；jobs 设 `EMAIL_TRANSPORT=cloudflare` 与 `EMAIL_FROM` 并开通发件域名才生效；只适用于 Cloudflare Workers 部署，自托管（Node）不支持，设了会被配置校验拒绝（`packages/config/src/node-schema.ts`），自托管改用 `resend` 或 `smtp`，见[基础设施文档](../07-infrastructure.md)的邮件通道一节。验收：用真实邮箱收到验证邮件 |
| 开启邮箱验证码登录必须同时开启 Turnstile | 部分内置 | `auth.turnstile` 默认开启，但可以独立关闭，与邮箱验证码不联动：确认 `template.config.ts` 里 `auth.turnstile` 为 `true`、`TURNSTILE_SITE_KEY` 与 `TURNSTILE_SECRET_KEY` 已配置；验收：不带 Turnstile 令牌请求发送验证码，应被拒绝（403 `TURNSTILE_FAILED`），不发出邮件 |
| `390px` 手机宽度无横向溢出，首页主按钮与导航无 404，控制台与 `pageerror` 无报错 | 项目自己做 | 浏览器 390px 宽度逐页点，深色与浅色各看一遍 |
