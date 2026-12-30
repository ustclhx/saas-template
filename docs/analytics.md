# 埋点、首触归因与发布串扰门禁

<!-- template-only:start -->
需求见 [analytics-plausible-geo](requirements/analytics-plausible-geo.md)。
<!-- template-only:end -->
本文记录实现约定。

## 1. 分工

| 系统 | 职责 |
|---|---|
| 自建 Plausible | 多站日更漏斗与产品事件，默认真相源 |
| pvuv | 可选的公开页流量统计 |
| 数据库 `payment` + `user_attribution` | 付款与归因的最终记录；Plausible 不可用时仍可查询 |
| GSC / Bing | 收录与查询词 |
| Sentry | 错误与性能，不被 Plausible 替代 |

`features.analytics` 选择产品漏斗工具（`'plausible' | 'posthog' | false`）。pvuv 和 Cloudflare Web Analytics 可作为附加的流量统计。

## 2. 事件字典

事件名与属性定义在 `packages/shared/src/analytics.ts`，前后端共用。

| 事件 | 上报方 | 触发点 |
|---|---|---|
| `page_view` | 浏览器 | 路由变化（Plausible 中显示为 `pageview`） |
| `sign_up` | **服务端** | Better Auth `user.create.after`，后台代建账号除外 |
| `upload` | 浏览器 | 媒体文件上传完成 |
| `generate_start` | 浏览器 | 提交对话或媒体任务 |
| `generate_success` / `generate_fail` | 浏览器 | 对话结束；媒体任务在详情页观察到状态转换 |
| `paywall_view` | 浏览器 | 定价页、账单页、额度或套餐不足的错误 |
| `checkout_start` | 浏览器 | 发起结账 |
| `payment_success` | **服务端** | 验签并提交后的支付事件（含后台重放） |

每个事件都带 `source`、`landing_path`、`locale`、`plan`、`device`，无值时为 `(none)`（转发到 pvuv 时省略值为 `(none)` 的 `landing_path`，见下文 pvuv 一节）。

浏览器统一调用 `trackEvent`（`apps/web/src/features/analytics/track.ts`），类型上不接受 `sign_up` 与 `payment_success`。

媒体任务的终态只在用户停留在详情页时才记录，离开页面后结束的任务不计入 `generate_success` / `generate_fail`。

服务端事件经 `EVENTS_QUEUE` 交给 jobs（`apps/jobs/src/notifications/analytics.ts`）：消息只带身份标识，消费者从数据库读取归因与套餐，发送前在 `analytics_delivery` 用主键占位，并发或重复的 Webhook 只发送一次，发送失败时释放占位并重试。占位后进程崩溃会少计一次，不会多计。实例长时间不可用时，事件重试到上限后丢弃并记日志 `analytics.dropped`，不进死信、不触发运营告警。`sign_up` 消息带 IP 与 UA，用于串联同一访客。

`payment_success` 没有用户的 IP 和 UA，Plausible 不会把它与同一访客的页面浏览串联，每次还会多算一个来源为 Direct / None 的访客。按渠道看付款请用事件属性 `source`，或用第 3 节的 SQL。实例丢弃事件时响应头带 `x-plausible-dropped`，记日志 `analytics.event_dropped`。

测试账号与管理员不发服务端事件：`sign_up` 看注册账号，`payment_success` 看付款人（与后台收入同一归属规则，见[后台统计口径](#9-后台统计口径)），在占投递位之前判断。注册时自动标记的账号第一次就不发；已发出的历史事件不撤回，取消标记后也不补发。浏览器事件不受影响。

路径中的空间 slug 与 UUID 替换为 `:slug` / `:id`，URL 查询参数只保留 UTM。

### 带令牌的地址

分享页 `/s/…` 与分享卡片 `/share-card/…` 的令牌在路径里，前缀之后整段换成 `:token`（`/zh/s/sample/令牌` → `/zh/s/:token`），带语言前缀、大小写与编码写法都认；编码斜杠、连续斜杠等对不齐段的写法整条换成 `/:token`。页面地址、首触 Cookie、注册归因、浏览器与 jobs 发送的 `landing_path` 都经过 `packages/shared/src/analytics.ts` 的 `analyticsPath`；读取旧 Cookie 与发送前再过一遍，规则生效前写下的原始路径也不会发出去，不需要迁移数据。

另一些页面的令牌在查询参数里：重置密码 `?token=`、空间邀请 `/accept-invitation?id=`、登录与注册 `redirect=` 里套着的这些地址、临时对话 `/app/…/chat/context?token=`、PayPal 回跳 `?token=`（订阅另有 `subscription_id=`、`ba_token=`）、Stripe 回跳 `?providerRef=`。Plausible 的地址本来就只留 UTM，pvuv 不进这些页面；会自己读完整地址的脚本用同一判定（`route-path.ts` 的 `isTokenAddress`，包含上面的分享路径）处理：

| 来源 | 会带什么 | 在带令牌的地址上 |
|---|---|---|
| Plausible | 我们传入的页面地址；脚本自带 `document.referrer` | 页面地址已脱敏；来源只有域名（见下） |
| pvuv | 当前地址、上一页、首触来源 | 不加载；脚本已在运行时整条丢弃，作来源时折叠（§8） |
| Cloudflare Web Analytics | 当前地址、`document.referrer`，没有脱敏设置（[字段说明](https://developers.cloudflare.com/speed/observatory/rum-beacon/)，2026-12-23 核对） | 不输出脚本，在这种地址打开的文档之后站内跳到哪里都不再加载。已输出过脚本的文档不刷新，由脚本标签前的守门代码（`features/analytics/head.ts` 的 `cloudflareGuardScript`）让脚本读不到配置，不启动、不上报，离开这种地址后也不恢复。预渲染页带着 `?token=` 打开时 HTML 里已有脚本，也由守门代码停住 |
| Clarity（默认关闭） | 当前地址、`document.referrer`；自己监听地址变化，一变就重新采集 | 文档水合后到过这种地址就不再启动（水合前的例外见下）；已启动的当场停掉，不再采集、不积压待发记录，它自己安排的重启与晚到的脚本也不再运行；插入脚本前装好的出站闸把发往 `clarity.ms` 的上报全部丢弃（都在 `clarity-gate.ts`） |
| PostHog（默认关闭） | SDK 自带当前地址 | 文档水合后到过这种地址就不再启动或停止采集（水合前的例外见下）；加载回调、同意状态事件与发送前都即时检查地址 |
| Sentry（只在服务端） | 出错请求的地址与来源页地址（`Referer`） | web 与 jobs 共用 `packages/shared/src/log.ts` 的 `sentryBeforeSend`：两个地址都去掉查询参数，遮掉分享路径，以及文件分享 `/api/files/shared/…`、重置密码邮件链接 `/api/auth/reset-password/…` 里的令牌。自托管的 Node 事件不含请求地址 |

普通页装了这些脚本后，站内进入公开页面里带令牌的地址（含只变查询参数、水合前后退）时只就地停止，不刷新页面，重置密码、登录、注册表单照常填写和提交。停下后站内再跳到哪里都不恢复，直到下一次整页打开（打开新地址或刷新）。已插入 Clarity 的页面站内进入应用区（`/app`、`/account`、`/admin`）时仍整页刷新，目标地址带令牌参数（如临时对话）也一样。

一种例外：页面水合前后退到这种地址、又在水合前前进回普通页的，Cloudflare 一直停着，Clarity 与 PostHog 水合后会在普通页正常启动。它们只看到普通页的地址，来源只有域名，不含令牌。

全站的来源策略是 `strict-origin`（`apps/web/src/security-headers.ts`，预渲染页同样带这个响应头；不经过 Worker 的静态资源由 `apps/web/public/_headers` 的 `/*` 规则补上）：不论从哪一页离开，下一页读到的来源只有域名，站外来源的归因不变。服务端函数请求在 `apps/web/src/server-fn-fetch.ts` 单独要求完整的同源来源，语言仍按来源页判断；来源页地址带令牌时只给路径，分享页路径里的令牌换成 `:token`；新增代码要读来源页地址的，也要在请求里单独指定。

以上只管模板自己接入的脚本。Cloudflare 后台添加代理的域名后，默认自动注入 Web Analytics（[说明](https://developers.cloudflare.com/web-analytics/get-started/)，2026-12-23 核对），不经过这里的控制；有带令牌地址的站要在后台改成手动安装或关闭。

邮件验证、魔法链接、订阅确认与退订、候补名单的链接都是 `/api/…` 接口，不是页面，不加载任何统计脚本；出错上报时查询参数已去掉。

新增路径里带令牌的公开页面时，把前缀加进 `route-path.ts` 的 `PVUV_SHARE_PATHS`；新增查询参数带令牌的页面时，参数用 `token` 这个名字就已覆盖（模板另认支付回跳的 `providerRef`、`subscription_id`、`ba_token`），用别的名字时，把参数名登记到项目自有的 `packages/shared/src/token-params.project.ts`（template-sync 不覆盖，与模板自带的参数合并生效；名字不合格式，或与统计保留的参数（`utm_source`、`utm_medium`、`utm_campaign`、`utm_term`、`utm_content`、`__pvhp`，不区分大小写）重名时，构建与测试报错：统计会照常记录这些参数的值，令牌要换参数名），不改 `route-path.ts`。守门代码把 `isTokenAddress` 在页面里重写了一遍（水合前没有应用代码可用），两边由 `features/analytics/head.test.ts` 逐条比对。端到端见 `playwright.token-address.config.ts`。

## 3. 首触归因

1. 首次进站时，浏览器写第一方 Cookie `saas_ft`（180 天，已存在则不覆盖）：UTM、来源主机名、落地路径、设备。公开页可能是静态预渲染，所以由客户端写入。
2. 注册时，服务端读取并校验 Cookie，写入 `user_attribution`，之后不再更新。
3. 付款归因到空间所有者：个人空间即付款人，团队空间由最早的所有者代表。

设置了 DNT 或 GPC 的访客不写 Cookie、不上报事件，注册时服务端同样检查 `DNT` / `Sec-GPC` 请求头。`features.analytics=false` 时同样关闭。隐私政策模板已说明这个 Cookie；面向欧盟等要求事先同意的地区上线前，请确认是否需要同意流程。

**GEO 流量必须带 UTM**：AI 助手常常不传 referrer，发布到这些渠道的链接统一带 `utm_source=chatgpt`（或对应渠道名）与 `utm_medium=geo`。来源优先取 `utm_source`，其次是外站主机名，最后是 `direct`。

回答「谁付」的查询：

```sql
select a.source, a.medium, a.campaign, a.landing_path, count(*) as payments, sum(p.amount) as amount, p.currency
from payment p
join member m on m.organization_id = p.workspace_id and m.role = 'owner'
join user_attribution a on a.user_id = m.user_id
where p.status = 'succeeded'
group by 1, 2, 3, 4, p.currency
order by payments desc;
```

团队空间有多个所有者时，这个查询会重复计数；需要精确时按 `member.created_at` 取最早的所有者。

## 4. Plausible 接入

共用一个自建实例，默认一站一 site；一个部署按访问域名服务多个站点时见下文「多站」。

社区版（实测 v3.2.1）的限制：

- **没有漏斗和收入目标**。`payment_success` 的 `revenue` 字段会被静默丢弃，事件本身和自定义属性正常保存。收入看第 3 节的 SQL；看流失时对比各目标的转化数，可按属性 `source` 筛选。
- 不按数据中心 IP 过滤，Webhook 来源的事件不会因此被丢弃。

| 变量（公开，非密钥） | 含义 |
|---|---|
| `PLAUSIBLE_DOMAIN` | 本环境的 site_id：生产 `<项目名>`；带预发的项目 staging 用 `<项目名>-staging` |
| `PLAUSIBLE_HOST` | 自建实例地址，如 `https://plausible.example` |

- Cloudflare：写在 `apps/web/wrangler.jsonc` 与 `apps/jobs/wrangler.jsonc` 对应环境的 `vars`，两者须一致；jobs 还需要 `APP_URL`。
- selfhost：写在 `.env`。预渲染页面在镜像构建时生成，读不到运行时环境，取自 `template.config.ts` 的 `analytics.plausibleDomain/plausibleHost`（生成器写入），与 `APP_URL` 的预渲染行为一致；同一镜像跑多个环境时公开页会带构建时的 site，会被门禁拦下。

两个变量任一为空时不注入脚本，也不发送服务端事件。首触归因不依赖它们，仍然写库。

<!-- template-only:start -->
模板仓库自身的 staging 已接入 `https://stats.ganjiday.com`（site `saas-template-staging`），production 两个变量为空，不启用。
<!-- template-only:end -->

### 多站（按访问域名选择 site）

一个部署（同一 Worker 或同一 selfhost 实例）按访问域名服务多个站点、且要分开统计时，额外配置可选变量 `PLAUSIBLE_SITES`。未配置时行为与单站完全相同。

| 变量 | 含义 |
|---|---|
| `PLAUSIBLE_SITES` | 访问域名到 site_id 的映射，格式 `host=site,host=site`，如 `ganjiday.com=ganjiday.com,arcanumber.com=arcanumber.com` |
| `PLAUSIBLE_DOMAIN` | 多站时只作未登记域名的兜底，可留空；留空表示未登记的地址不统计 |

- 映射的域名比较时转小写，并去掉端口、结尾的点和开头的 `www.`；任一项缺少 `=`、域名或 site 为空、同一域名出现两次都视为格式错误，运行时整体不启用，`pnpm check` 会拒绝。
- 写法与单站变量相同：Cloudflare 写在 web 与 jobs 对应环境的 `vars`（两者须一致）；selfhost 写在 `.env`，预渲染取 `template.config.ts` 的 `analytics.plausibleSites`（默认空串）。生成器不提供参数，也不继承映射，需要时手工配置。
- 所有站点共用一个 `PLAUSIBLE_HOST` 实例，CSP 不变。

**页面事件与预渲染**：预渲染 HTML 被所有访问域名共用，构建时不知道访客从哪个域名进来。多站时 head 不再输出带 `data-domain` 的脚本，而是输出一段不执行的内联配置 `<script type="application/json" id="saas-plausible">`，内容为 `{ sites, fallback, scriptUrl }`。首次 `trackEvent` 前，浏览器按 `location.hostname` 解析出 site，再插入一次 `script.manual.js` 并带上对应的 `data-domain`；脚本加载前的事件留在 `window.plausible` 队列中，加载后补发。解析不出 site 时不插入脚本，并清空队列。

**服务端事件的站点归属**：

- 注册钩子按上面的规则规范化请求的 `Host`，写入 `user_attribution.signup_host`，同时放进 `sign_up` 队列消息的 `host`。没有首触 Cookie 时不写归因行，但消息仍带 `host`。
- jobs 发送时，`sign_up` 取消息中的 `host`，`payment_success` 取空间所有者归因行的 `signup_host`。该域名在映射中登记过时，site 用映射值，事件 URL 用 `https://<该域名><路径>`；未登记或缺失时退回 `PLAUSIBLE_DOMAIN` 与 `APP_URL`，兜底也为空时不发送。`Host` 可以伪造，所以只认映射中登记过的域名，影响仅限统计口径。
- `signup_host` 的口径：只有带首触 Cookie 注册的用户才有归因行，所以清过 Cookie 的用户以及引入该列之前注册的老用户都没有它，他们的付款会退回兜底 site（兜底为空时不进 Plausible）。为了不扩大隐私面，不另外记录，也不回填。按站点看付款的准确数字用 SQL：

```sql
select coalesce(a.signup_host, '(unknown)') as site_host, count(*) as payments, sum(p.amount) as amount, p.currency
from payment p
join member m on m.organization_id = p.workspace_id and m.role = 'owner'
left join user_attribution a on a.user_id = m.user_id
where p.status = 'succeeded'
group by 1, p.currency
order by payments desc;
```

团队空间有多个所有者时同样会重复计数，处理方式同第 3 节。

回滚：删除 `PLAUSIBLE_SITES` 即退回单站行为，`signup_host` 列可以保留不用。

### 新站开通

首次部署成功后，运行 `pnpm growth:provision --only plausible` 查看计划，核对环境和 site 后用同一命令加 `--apply`。命令只处理 `wrangler.jsonc` 中实际存在的环境（新项目只有 production）；带预发的项目只开通一个环境时同时指定 `--env production` 或 `--env staging`。 [凭据与步骤](runbooks/growth-provision.md#plausible)

SSH 或 RPC 不可用时，按以下步骤在 Plausible 实例后台手工开通。

1. 为已配置的生产 site ID（带预发时另有 staging）分别添加站点。 [添加站点](https://plausible.io/docs/add-website)（2026-12-02 核对）
2. 在 Goals 中添加 `sign_up`、`upload`、`generate_start`、`generate_success`、`generate_fail`、`paywall_view`、`checkout_start`、`payment_success`。添加后事件目标才会显示在仪表盘。 [目标](https://plausible.io/docs/goal-conversions)（2026-12-02 核对）
3. 在 Site settings 启用 `source`、`landing_path`、`locale`、`plan`、`device` 五个自定义属性。 [自定义属性](https://plausible.io/docs/custom-props/introduction)（2026-12-02 核对）

### 开关

| 站类型 | 配置 |
|---|---|
| 新词站（默认） | `features.analytics: 'plausible'`，生成时默认 `--analytics plausible` |
| 长期词站（可关） | `features.analytics: false`，或生成时 `--analytics off`；改配置后需重新部署 |

## 5. 串扰门禁

| 检查 | 时机 | 内容 |
|---|---|---|
| `scripts/production/check-wrangler-envs.mjs` | `pnpm check` | 带预发的项目：staging 与生产不得共用 `APP_URL` / `PLAUSIBLE_DOMAIN`，也不得共用 `PLAUSIBLE_SITES` 映射中的任一 site（含对方的兜底）；映射必须能解析；web 与 jobs 的站点变量（含 `PLAUSIBLE_SITES`）一致 |
| `scripts/deploy/check-site-isolation.mjs <环境> <URL>` | 部署后，失败则阻断发布 | sitemap（含子地图）、robots、canonical、hreflang、`og:url`、favicon 都属于本环境 `APP_URL` 且可访问（刚部署时可能有机房还没有新文件，返回 404 会重试，合计最多 60 秒，仍是 404 才失败）；期望的 site 按被检查 URL 的域名在映射中查找，未登记时取 `PLAUSIBLE_DOMAIN`。单站页面比较脚本的 `data-domain`；多站页面读取内联配置 `#saas-plausible`，校验它为本域名解析出的 site 与 `scriptUrl` 的实例地址。期望为空时页面不得出现脚本或内联配置 |

pvuv 同样由 `check-wrangler-envs` 校验映射格式和环境间 site ID 隔离。`check-site-isolation` 按访问域名核对 `#saas-pvuv` 解析出的 site，期望为空时不得有该配置，同一页面发现两个 pvuv 脚本时也报错。

新项目不带预发。用 `--staging on` 重新生成（只供 template-sync 保护老项目）时 staging `APP_URL` 默认是 `https://staging.<域名>`，部署前改成实际地址，否则门禁会失败。selfhost 的部署流程尚未接入这个脚本（它从 `wrangler.jsonc` 读取期望值）。

## 6. llms.txt、IndexNow 与答案页

- `/llms.txt`：由公开页面清单生成，只列默认语言，门禁校验其中链接属于本站。关闭营销站时不存在。
- IndexNow：`INDEXNOW_KEY` 配置在 web 运行环境（Cloudflare 用 `wrangler secret put`，selfhost 写 `.env`）和生产部署的 GitHub secret，两处相同（首尾空白会去掉）；不要写进仓库。密钥须为 8–128 位字母、数字或连字符，且不能是 `indexnow`、`llms-full`、`security` 这几个公开文件名（不分大小写），不合要求按未配置处理。站点在根目录的 `/<密钥>.txt` 公开它，这是协议强烈推荐的位置，提交时 `keyLocation` 指向这里；文件名与密钥逐字相同才返回，大小写或编码变体、别的文件名、未配置时都是 404。旧地址 `/indexnow.txt` 保留，返回同一密钥。应用请求日志和错误上报把这类地址记作 `/{key}.txt`，`/llms-full.txt` 这类公开的固定文件名照原样记（新增名字符合密钥格式的根目录 `.txt` 时，加进 `packages/config/src/indexnow.ts` 的 `RESERVED_NAMES`）；Cloudflare 平台自带的调用日志仍会记录原始地址，代码管不到。[协议文档](https://www.indexnow.org/documentation)（2026-12-23 核对）
- 一个部署服务多个域名时，全部域名共用 `INDEXNOW_KEY`，每个域名都在自己的 `/<密钥>.txt` 返回它。不同域名可以共用一把密钥（[Yandex 说明](https://yandex.com/support/webmaster/en/indexnow/key)：“you can reuse the same key on two or more domains”）；同一域名下的各子域名，官方建议各用各的密钥（同页与 [FAQ](https://www.indexnow.org/faq)），模板目前不支持分开。协议正文只要求密钥文件放在被提交的主机上，没有写共用会被拒。以上 2026-12-23 核对。
- 生产发布只给主站（`deploy-production.yml` 里的 `PRODUCTION_URL`）自动提交；同一部署的其他域名不会自动提交，新增和更新的网址靠搜索引擎自己抓取站点地图发现。这些域名上线当天可手动全量提交一次，见下方「全量提交」。
- 只提交给 `api.indexnow.org` 一个端点，不再另外提交必应：协议规定参与的搜索引擎自动共享收到的网址，FAQ 要求从端点里只选一个提交，必应自己的说明页也用 `api.indexnow.org` 举例（[协议文档](https://www.indexnow.org/documentation)、[FAQ](https://www.indexnow.org/faq)、[必应说明](https://www.bing.com/indexnow/getstarted)，2026-12-23 核对）。
- 提交时机：生产发布只提交这一版新增和内容改过的网址。部署前 `scripts/production/submit-indexnow.mjs snapshot` 记下线上站点地图的地址与 lastmod，部署并通过只读冒烟后 `changed` 读取新站点地图对比，提交新增的地址和 lastmod 变了的地址。没有 lastmod 的地址只在新增时提交；前后都有日期且不同、或从没有日期变为有日期，算改动；从有日期变为没有不算。给已有页面首次补上 lastmod 的那一版会把这些页面各提交一次，仍受每站 50 个的上限约束，排在新增和日期变化的地址之后；下一版两侧都有日期，不会重复提交。对比前，部署前快照和部署后读到的站点地图都经过同一个校验：根和每个本站子地图必须返回 HTTP 200（206 等一律不认）、按 XML 语法严格校验通过（闭合标签不带属性、`&` 只能开始预定义实体或合法数字引用），子地图必须是非空的 urlset，每条都有一个本站绝对网址的 `loc`，lastmod 是真实存在的日历日期和时间（越界月日、闰日、时分秒都拒绝），快照文件的结构和类型都符合预期，子地图清单前后逐项一致。任何一处不符合，该站本次提交 0 个，日志写明是哪一份子地图、什么问题。新增或下线语言子地图的那一版因此整站不提交，下一版起恢复对比，不要为此手动全量补交。候选并发打开确认可索引：返回非 200、响应头 `X-Robots-Tag` 或 meta robots 含 noindex 的不提交（按 HTML 属性语法解析，属性值按 HTML 规则解码完整的命名字符引用，以线上页面的实际输出为准），项目不用另列排除清单。每站读图、逐页确认和发送共用 90 秒时限，逐页确认给发送留出时间；到时还没发出就记 0，发出后没等到回复记为结果未知；两个工作流步骤另有 5 分钟兜底时限。格式完全合法、状态 200 但少了条目的地图无法从地图本身识别（模板没有发布版本对应的条目清单），这种情况靠下面的上限兜底：最多误交 50 个已有网址。普通修复发版应提交零个或个位数；每站最多 50 个，超出只提交前 50 个，防止误判时又全量推；其余地址以后的发布不会自动补交（再次变化时除外），有地址因此没提交时日志才告警，写明个数（分已确认可索引和还没检查的）和补交命令：先核对站点地图的 lastmod 是否异常变化，确认是真实改动再按「全量提交」手动补交一次。日志每站固定一行 `indexnow: <域名> result: submitted N URLs (a new, b updated; …)`，未提交时括号里写明哪一步（snapshot、read-after-deploy、compare、check-pages、submit）和原因，提交请求没等到回复时记为 `submission result unknown`；提交成功时另列出地址。未配置密钥时跳过，失败只告警，不挡发版。staging 不提交。
- 全量提交：`node scripts/production/submit-indexnow.mjs full <站点地址>`（或 `pnpm growth:provision --only indexnow`）提交站点地图里的全部本站地址，只用于两种情况，各一次：新站上线当天；某一版的真实改动超过 50 个，补交没提交的部分（没有只提交剩余地址的命令，会连同未变的网址一起提交）。先把 `INDEXNOW_KEY` 注入当前进程环境。IndexNow 要求只提交新增、更新或删除的网址，不要反复提交未变的网址（[FAQ](https://www.indexnow.org/faq)，2026-12-04 核对），其他时候不要运行。selfhost 发布流程未接入增量提交，发版前后可手动运行 `snapshot` 与 `changed`。
- 站点地图 lastmod：只取内容文件 frontmatter 的真实更新日期——法律页与答案页的 `updatedAt`、博客的 `updatedAt`（未写取 `date`）、文档的可选 `updatedAt`；静态页、列表页、标签页与分页没有内容文件，不输出 lastmod，也不用构建时间顶替。项目在 `pages.project.ts` 注册的页面可自行设 `lastmod`。
- 正文写法（答案页的置顶结论、来源链接等）按[上线卡点 §2](runbooks/launch-gate.md#2-首页-on-page-seo-体检)的内容规范。
- 答案页：`features.guides` 开启后，`apps/web/content/guides/<locale>/<slug>.mdx` 自动预渲染并进入站点地图和 `llms.txt`。frontmatter 必填 `title`、`answer_summary`（置顶结论）、`faq[]`（`q`、`a`，同时生成 FAQ JSON-LD）、`kind`（`how-to` / `is-it-free` / `trends`）、`updatedAt`。示例都是占位文案，上线前替换。

## 7. Clarity（默认关闭）

在 `template.config.ts` 设置 `analytics.clarityProjectId` 后才加载，只在公开页面运行（水合后到过带令牌地址的文档除外），遵守 DNT / GPC；站内导航进入应用区时整页刷新以卸载脚本（目标地址带令牌参数也一样），进入公开页面里带令牌的地址时就地停掉、不刷新。Clarity 会录制会话，启用前须更新隐私政策；它不产生漏斗事件，不作为转化真相源。

PostHog、Clarity 与 Cloudflare Web Analytics 没在 `template.config.ts` 启用时，代码不进浏览器生产包（`apps/web/scripts/client-analytics.ts`，构建时按配置裁掉；启用条件与运行时一致，选了 PostHog 但没填 key 也算没启用）。启用或关闭后要重新构建。开发服务器不裁。

## 8. pvuv 页面统计

pvuv 默认关闭。在 web 的对应环境配置下列公开值，Cloudflare 写在 `apps/web/wrangler.jsonc` 的 `vars`，自托管写在 `.env`。自托管的预渲染页面在构建时取 `template.config.ts` 的 `analytics.pvuvSite` 和 `analytics.pvuvSites`。这些变量仅用于 web。

| 配置 | 含义 |
|---|---|
| `PVUV_SITE` / `analytics.pvuvSite` | 单站的 site ID。多站时作为未登记域名的兜底，留空则未登记的域名不统计。 |
| `PVUV_SITES` / `analytics.pvuvSites` | 多站映射，格式为 `host=siteId,host=siteId`。域名比较规则沿用 Plausible，转小写并去掉端口、末尾的点和开头的 `www.`。 |

浏览器按实际访问域名选 site。应用区、后台与接口路径，以及地址里带令牌或回跳地址的认证页与分享页（重置密码、接受邀请、登录、注册、找回密码、邮箱验证、分享页 `/s/…`、分享卡片 `/share-card/…`，含语言前缀）不加载脚本或上报；这些地址返回 404 时（如 `/s`、`/s/sample`、`/share-card/sample/…`、`/zh/app/…`、非管理员访问 `/admin/…`）服务端按访客实际请求的路径判断，同样不输出 pvuv 配置，普通不存在的公开地址照常输出。判断前路径先反复解码、还原编码斜杠（`%2F`）与点段、忽略大小写与语言前缀（`packages/shared/src/route-path.ts` 的 `pvuvRouteKeys`），只用于判断，正常路径上报时保留原样。pvuv 的脚本会上报完整地址，模板在加载它之前改写发往上报地址的请求：本站地址只保留 origin、路径（分享页 `/s/…` 与分享卡片 `/share-card/…` 前缀之后整体、UUID、长串标识、JWT 与含 `@` 的段折叠为 `:token`，应用区只留前缀）和 `utm_*` 参数（另保留 pvuv 识别机器人用的 `__pvhp=1`），去掉 hash，外站地址只留 origin。脚本已在运行时客户端跳进应用区、上面这些认证页、分享页与分享卡片（含语言前缀、编码与大小写变体）或无法解码的地址时，这一页的事件整条丢弃（与是否加载脚本同一判定，`route-path.ts` 的 `isPvuvBlockedPath`），下一页把它当来源时只留到敏感前缀，前缀后的段一律不保留（`/login/…` 记成 `/login/:token`，分享页 `/s/:token`、分享卡片 `/share-card/:token`、应用区只留前缀；编码斜杠、多重编码这类按段对不齐的写法整条记成 `/:token`）。自定义事件的首触落地路径 `landing_path` 只记路径；没有首触记录（缺省值 `(none)`）时不发送这个字段。其他字段里出现地址时，删除该字段或丢弃这一条事件，丢弃次数记在页面的 `window.__pvuvDropped` 中。改写规则在 `apps/web/src/features/analytics/pvuv-rewrite.ts`，敏感前缀默认取 `route-path.ts` 的 `PVUV_SENSITIVE_PATHS`；改写或门禁传入自定义 `sensitivePaths` 时替换默认列表，但分享页 `/s` 与分享卡片 `/share-card` 两个分享前缀（`PVUV_SHARE_PATHS`）仍然生效。含地址的事件属性在 `pvuv-loader.ts` 的 `pvuvRewrite` 中配置。关闭 `features.analytics`（设为 `false`）或访客开启 DNT / GPC 时也不加载。

符合条件的公开页会等浏览器空闲再加载统计，避免与首屏渲染和首次交互争抢主线程。浏览器支持 `requestIdleCallback` 时设置 4 秒超时，否则在页面加载完成后延迟 1.5 秒。到时才下载 `pvuv-loader.ts`，先安装上报改写闸，确认生效后再插入一次 `f.js`。未配置 pvuv 时，传输闸与改写规则不进入任何页面的水合包。

等待期间站内跳转不会重复加载。下载前和插入前都会重新检查当前路径。如果跳到了应用区或敏感页，初始化会停止，返回公开页时可以重试。`f.js` 从启动时所在的页面开始统计，不补报之前浏览的页面，浏览器没有保留的早期交互也不会计入 INP。

从安排初始化起，`trackEvent` 转发的客户端自定义事件沿用同一队列，脚本就绪前最多保留 100 条。分包加载或传输闸安装失败时不插入 `f.js`，丢弃排队事件并停止转发。保留事件名不会转发，上报不发送用户标识。

配置 pvuv 后，CSP 才在 `script-src` 放行 `https://www.pvuv.ai`，在 `connect-src` 放行 `https://in.pvuv.ai`。配置为空时页面和 CSP 沿用原输出。只建议配置 `PVUV_SITES` 映射：`PVUV_SITE` 兜底会让所有未登记的访问域名（预览地址、别名）都计入该 site。建站或查询 site ID 可用 `pnpm growth:provision --only pvuv`。 [接入步骤](runbooks/growth-provision.md#pvuv) · [pvuv 浏览器接入](https://api.pvuv.ai/docs/tracking.md)（2026-12-02 核对）

## 9. 后台统计口径

后台概况、管理员 MCP 的 `metrics.summary` 与 `metrics.dashboard`、总控台都读每日汇总（`apps/jobs/src/cron/metrics-daily.ts`）。谁计入、数据归谁只写在 `packages/db/src/metrics.ts`。

**谁不计入**：标为测试账号的账号，以及当前角色是管理员的账号（升降管理员后，其全部历史按新身份重算）。测试账号有两个来源：

- 注册时自动标记：邮箱域名（去首尾空白、转小写、去一个结尾的点）等于或属于 `example.com`、`example.net`、`example.org`、`.test`、`.example`，或 `template.config.ts` 的 `admin.testEmailDomains`。改配置只影响之后的注册，已有账号用下面的办法补标。
- 管理员在后台用户详情，或用 MCP `users.set_test_account` 标记与取消。按域名补标：先 `users.search { emailDomain: "<域名>" }` 找出账号（域名相等或是子域，与自动标记同一规则；不用 `q`，它会命中姓名和前缀相同的其他域名），翻完所有页、核对每个地址，再批量标记。

标记只影响统计，用户自己看不到，注销后保留。订单、退款、积分流水、用户列表与对账不过滤。

**数据归谁**：有操作用户的（生成、积分消耗、超额）归该用户；只有空间的（空间数、发放、订阅）归空间的代表所有者，即个人空间的本人（注销后没有成员行也认得出）、团队空间最早加入的现任所有者（同时加入按成员记录先后），只在 `workspaceOwner` 一处定义，外部统计的付款归因也用它；付款归付款人（一次性购买为下单用户，订阅为代表所有者），退款随原付款。没有所有者的空间计入。

**历史重算**：`metrics_daily.population_digest` 记下算这一行时的不计入名单摘要。每日汇总（UTC 03:00）发现名单变了就重算，不论标记来自后台、MCP、迁移还是直接改库：近 35 天每轮都重算，其余过期的天最早优先一次补完（每轮上限 55 天，正好是 35 天以前的全部），一晚补完近 90 天。限制：

- 文字回复、图片视频生成次数与超额吸收依赖对话、消息和媒体任务，这些内容删空间、删号后按保留期清理。这几列只在这一天的名单或指标版本变了时重写，没变的天保留原值；必须重写时，已清理的内容补不回来，按剩下的算。漏斗的激活人数：近 35 个注册日每晚按现有数据重算并覆盖，内容清理后可能变少；近 90 天内名单变了、要补算的注册日同样重算；其余注册日保留历史值（近 90 天以前名单变了也不改，那段的漏斗显示为缺值）。留存人数在名单与人群人数都没变时保留原值，变了才按现有数据重算覆盖，已清理的部分补不回来。
- 积分消耗、超额吸收、每日赠送与发出积分按 64 位整数精确求和后存储；后台与 MCP 读出时转成 JavaScript 数字，单日合计超过 2^53 − 1（约 9×10^15）后末位可能不准。

- 每月订阅收入与付费空间数是每天的快照，不回算。指标页的付费转化用同一次快照记下的空间数（`snapshot_workspaces`）当分母，不用随名单重算的总空间数；同一次快照还记下付费空间数（`snapshot_paid_workspaces`），`paid_workspaces` 与它不相等（被旧版本任务覆写过）时，那天的付费转化为空。
- 空间转让后，转让前的付款与发放按新所有者统计，只有近 35 天会跟着改。
- 「较上期」要求两段里首个用户注册以来的每一天都有汇总行、是第 4 版、且按现在的名单算过（付款人数也一样，人数本身从付款记录去重现算）；名单刚变还没重算时不显示，升级后（或标记一个更早注册的账号后）约 90 天内 90 天区间不显示涨跌。
- 漏斗后两步与付费转化要求分子分母出自同一次刷新、同一份名单（`funnel_digest` 核实标记），确认不了显示为缺值。两段分开核实：只有上一段缺天时，本期的漏斗与付费转化照常显示，只是没有较上期。

**衍生项目**：自己统计用户时（如按站点分用户数）一律用 `@saas/db` 的共用判定，不另写规则，否则各站之和对不上用户总数：

```ts
import { countedUser, user, userAttribution } from '@saas/db'

await db
  .select({ host: userAttribution.signupHost, users: count() })
  .from(user)
  .leftJoin(userAttribution, eq(userAttribution.userId, user.id))
  .where(countedUser())
  .groupBy(userAttribution.signupHost)
```

postgres.js 查询用 `populationCtes`（不计入的账号与空间）和 `paymentExcluded`，内存里判断用 `isCountedUser`。
