# 新站上线卡点

新站放开搜索引擎收录或对外发布前，逐条过完下面的清单，并把每条的核对结果写进上线验收记录（真账号数据放私有证据库，见 [AGENTS.md](../../AGENTS.md)）。这是仓库里唯一一份完整清单，其他文档只链接到这里。

状态含义：**模板已内置**表示生成项目后不用再写代码，只需核对；**项目自己做**表示模板没有，需要在项目里配置或实现。`<域名>` 为生产主域。

## 0. 先做本地 Demo，主人验收后再上生产

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| 核心交互、视觉、390px 手机宽度、首页 SEO 自检全部在本地跑通 | 项目自己做 | `pnpm dev` 启动，用浏览器打开本地地址逐项点测；改动都在本地迭代 |
| 界面文字交 Gemini 4 Neon 复审并记录 | 模板已内置检查 | 合并请求说明的「界面文字 Neon 复审」一栏，由 `UI copy review recorded` 检查守着 |
| 主人明确确认「本地 Demo 验收通过」之前，不配云资源、密钥、发信，不部署生产 | 项目自己做 | 本地服务保持运行，把本地地址与关键截图交给主人；确认后再走 [创建项目 · Cloudflare 部署](../create-project.md#cloudflare-部署) |

## 1. 爬虫与搜索全链路

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| Cloudflare 区域开启 Crawler Hints、Always Use HTTPS、0-RTT | 项目自己做 | Cloudflare 控制台对应域名的设置页；用 `curl -sI http://<域名>/` 应 301 到 https |
| 不拦搜索与大模型爬虫：关闭 Block AI Bots、AI Labyrinth、Bot Fight Mode；扫描类规则只按路径拦截 | 项目自己做 | 规则写法见 [成本基线 §4](production-neon.md#4-项目设置与预算)；核对见下一行 |
| 公开页对主流爬虫返回 200 且直出正文 | 项目自己做（页面直出由模板保证） | `curl -s -o /dev/null -w '%{http_code}\n' -A 'GPTBot/1.0' https://<域名>/`，再换 `ChatGPT-User/1.0`、`ClaudeBot`、`PerplexityBot`、`Bingbot`；正文里能 `grep` 到 H1 与 JSON-LD |
| `robots.txt` 放行爬虫，并排除非公开路由 | 部分内置 | `/robots.txt` 对所有爬虫放行，只禁抓 `/app`、`/account`、`/admin`、`/api`（含各语言前缀）；应用区页面带 `noindex, nofollow`。登录、注册、找回密码等认证页和这些路由的 `X-Robots-Tag` 响应头模板没有，项目自己加（`apps/web/src/features/seo/crawlers.ts`、`metadata.ts` 的 `privateMeta`） |
| `/llms.txt` | 模板已内置 | `curl -sI https://<域名>/llms.txt`，类型为 `text/plain`；规则见 [analytics.md §6](../analytics.md#6-llmstxtindexnow-与答案页) |
| `/llms-full.txt` | 项目自己做 | 模板只生成 `/llms.txt` |
| `/sitemap.xml` 含 `/pricing`，不含 noindex 与分享页；canonical 指向自身 | 模板已内置 | `curl -s https://<域名>/sitemap.xml`；发布流水线的 `scripts/staging/check-site-isolation.mjs` 核对站点地图、robots、canonical、hreflang |
| JSON-LD（站点、组织、文章、产品与价格） | 模板已内置 | 查看页面源码里的 `application/ld+json`；价格取自套餐目录 |
| 前端页面统计（pvuv） | 模板已内置，默认关闭 | 在 `PVUV_SITES` 配置域名与 site ID，规则见 [analytics.md §8](../analytics.md#8-pvuv-页面统计)；`pnpm growth:provision --only pvuv` 建站或查询 |
| pvuv 服务端爬虫上报 | 项目自己做 | 官方说明 <https://api.pvuv.ai/docs/crawler-sync.md>。要点：令牌只放 Workers secret，在 Worker 入口用 `ctx.waitUntil` 异步上报；预渲染的 HTML、`.txt`、`.xml` 也要经过 Worker（模板的 `run_worker_first` 已让它们都经过）；上线后用 `ChatGPT-User/1.0` 请求公开页，在 pvuv 后台确认记到访问 |
| Google Search Console 网域验证、Bing Webmaster 提交 `sitemap.xml` | 模板已内置（自动接入） | `pnpm growth:provision` 看计划，确认后加 `--apply`；手工兜底见 [增长接入手册](growth-provision.md) |
| IndexNow 密钥与首次全量提交 | 模板已内置 | 发布流水线按版本增量提交；新站上线当天补交一次 `pnpm growth:provision --only indexnow`，规则见 [analytics.md §6](../analytics.md#6-llmstxtindexnow-与答案页) |
| 首批高质量外链 | 项目自己做 | 定型后启动，不依赖模板 |

## 2. 首页 On Page SEO 体检

目标分数 95 以上，零不合格项。上线后用 seo.web.cafe 或同类工具复核。

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| Title 含核心主词且不超过 60 个字符；Description 自然含主词且不超过 160 个字符 | 部分内置 | 标题宽度超过 60 不再追加站名（`apps/web/src/features/seo/page-title.ts`）；首页文字改在 `home-copy.ts` 与文案文件，自己数字符、核对主词 |
| 唯一 H1（含主词，不超过 80 个字符），标题层级 H1→H2→H3 不跳级 | 项目自己做 | 浏览器控制台或页面源码逐级核对 |
| 折叠线以下有 1200–1800 词的原创正文，主词密度约 2.5%–3.5%，文案过 Neon 复审 | 项目自己做 | 本地跑词频脚本；文案复审见第 0 节 |
| 首页有真实 `<img>` 示例图，自然 `alt` 与显式 `width`、`height`；配齐分享图 | 部分内置 | 页面 `og:image` 由模板为每个公开页生成；首页示例图项目自己放 |

## 3. 功能、登录、支付与发信

| 要做到 | 状态 | 怎么做、怎么核对 |
|---|---|---|
| 核心功能尽量免登录就能体验到结果 | 项目自己做 | 用无痕窗口走一遍 |
| 页面顶栏静态直出「登录」入口，指向 `/login` | 模板已内置 | 在预渲染的 HTML 里 `grep 'href="/login"'` |
| `/pricing`、`/legal/privacy`、`/legal/terms` 返回 200 | 模板已内置 | `pnpm check` 里的 `check-legal-placeholders` 拦占位文字；上线后逐个 `curl -sI` |
| 本站独立的 Google Cloud 项目与 OAuth 客户端，授权页只显示本站域名与隐私、条款链接 | 项目自己做 | 按[第三方登记表](../third-party.md)里 Google OAuth 的说明；不借用其他站的项目 |
| 本业务线独立的 Stripe 账号；未登录点购买，登录后直达所选套餐收银台 | 项目自己做 | 用测试卡走一遍，见 [staging 支付验收](p2-acceptance-stripe.md) |
| 事务邮件默认走 Cloudflare Email Sending | 模板已内置，需开通 | jobs 设 `EMAIL_TRANSPORT=cloudflare` 与 `EMAIL_FROM`，开通发件域名，步骤见[基础设施文档](../07-infrastructure.md)的邮件通道一节 |
| 开启邮箱验证码登录必须同时开启 Turnstile | 模板已内置 | 生成时 `--turnstile` 默认开启；填 `TURNSTILE_SITE_KEY` 与 `TURNSTILE_SECRET_KEY` |
| 390px 手机宽度无横向溢出，首页按钮与导航无 404，控制台无报错 | 项目自己做 | 浏览器 390px 宽度逐页点；深色与浅色各看一遍 |
