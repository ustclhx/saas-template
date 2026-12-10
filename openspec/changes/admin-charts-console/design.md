# Design

## Context

动机见 proposal.md。合成过程（Claude 稿、Gemini 稿的对照与取舍）见协调方的 `~/.claude/codex-specs/saas-template/admin-charts/proposal-merged.md`。和设计相关的现状：

- `metrics_daily`（packages/db/src/schema/metrics.ts）只有 MRR 快照，没有一次性收入、订阅实收、退款、付款人数、发出积分；`media_succeeded/failed` 有列但 `apps/jobs/src/cron/metrics-daily.ts` 的 INSERT 没写。汇总挂在 `0 3 * * *`，按 UTC 日汇总前一天。`readAdminMetrics` 已返回逐日行。
- payment、subscription 只有 `workspace_id`，经 `member(role='owner')` 关联到人；purchase 有 `user_id`。payment.paid_at、payment_refund.created_at 没索引。
- 后台文案和公开页同在一个 Paraglide 工程（`apps/web/scripts/i18n-project.ts`），`i18n.enabled:false` 时只编译默认语言；后台语言随账号语言。
- 后台导航 `features/admin/nav.ts`（核心 16 项）+ 插件 `adminNav`（`AdminNavGroupId = 'people'|'billing'|'ai'|'operations'`，已有 `count` 钩子）。手机上侧栏整块堆在内容上方（`routes/admin/route.tsx:46-112`）。
- `DataTable`（packages/ui）只有分页、筛选；`FilterSelect` 空值时显示第一项（data-table.tsx:401），模型页 kind 选项缺「全部」（models.tsx:323）。
- 总控台 saas-console：React + Vite + 纯 CSS，无 Tailwind；`CACHED_TOOLS` 含 `orders.list`；子引擎 `src/worker/hub/server.ts` 无 `pvuv_report`。
- 约束：迁移由协调方生成、只做扩展；批量写入的后台任务按 `@saas/shared/bulk-job` 声明并登记；不加定时任务和轮询（Neon 缩到零，`docs/runbooks/production-neon.md` §4）；公开页面可用性不依赖后台。

## Goals / Non-Goals

**Goals:**
- 概况页、MCP 和总控台读同一份数据、同一个函数，口径只写一处。
- 页面只读预先汇总好的小表，打开概况时查询量固定，不随用户数增长。
- 后台语言改动不碰公开页的构建产物。
- 图表组件一份源码，母版后台和总控台都用。

**Non-Goals:**
- 不做实时指标；概况最新到前一个完整 UTC 日（待处理数是实时的）。
- 不做汇率换算、不按站点（同一部署内多域名）拆指标。
- 不改后台写操作的流程和权限。

## Decisions

### 1. 指标预计算进汇总表，页面只读

`metrics_daily` 加列：`revenue_one_time`、`revenue_subscription`、`refunds_one_time`、`refunds_subscription`（jsonb，币种 → 最小单位，默认 `{}`）、`paying_users` int、`credits_granted` bigint、`cohort_activated` int、`cohort_paid` int（默认 0）、`metrics_version`（见决策 2）；`media_succeeded/failed` 开始写。新表 `metrics_cohort_weekly(cohort_week date, week_offset smallint, cohort_size int, retained int, data_through timestamptz, computed_at timestamptz)`，主键 `(cohort_week, week_offset)`。索引 `payment(paid_at)`、`payment_refund(created_at)`。

口径：
- 毛收入按 `payment.paid_at` 落在该 UTC 日；`kind='one_time'` 计一次性，`initial/renewal/adjustment` 计订阅。退款按 `payment_refund.created_at`，按原 payment 的 kind 归类；对账只更新了累计已退金额、明细未入库的差额（refunded_amount 减明细合计）记在该付款 updated_at 那天，明细到达时付款随之更新、差额归零。迟到的付款、退款与对账不逐条记录：每天汇总时把汇总日与此前共 35 个 UTC 日的可重算列（收入、退款、付款人数、发出积分、媒体成败）整段重算：整段在一个可重复读事务里，付款、退款、积分、媒体、付款人数各一条查询读完 35 天并按 UTC 日分组，再一条语句写回这些行（汇总日照常写全部列，其余天只写可重算列，不碰 MRR 与付费空间）；同一天的各指标、各天之间都出自同一快照，不会出现收入为空而付款人数为 1，也不会同一笔退款在两天各扣一次。写 `metrics_daily` 的事务（正常汇总、整段重算、漏斗刷新）第一条都先 `LOCK TABLE metrics_daily IN SHARE ROW EXCLUSIVE MODE`：与自身互斥、不挡概况页读取，同一汇总日两轮重叠时串行执行，不会因加行锁顺序不同而死锁；锁在快照之前取得，等锁的一方读到另一方已提交的结果。只有这个任务写这张表。重复跑结果相同；最迟在事件到达后的下一轮汇总对读取方可见。已知限制：超过 35 天才到的事件不再回写旧日；其中无明细的退款差额若已在 35 天外的某日扣过，明细在窗口内到达时会在明细日再扣一次（旧日不再重算），这笔退款在两天各扣一次、区间净收入偏低一次退款额，需人工核对时以订单现查为准。日期上下界在代码里按 UTC 零点构造，不依赖数据库会话时区。媒体任务成败按 `finished_at` 归日，缺失时退回 `updated_at`。
- `paying_users`：该日有净实付（amount > refunded_amount）的去重用户；一次性取 purchase.user_id，订阅取空间现任 owner（已知限制：付款不记录入账时的所有者，空间转让后转让前的付款按新所有者统计，概况口径说明写明）。区间付款人数不能把每天相加，由 `readAdminDashboard` 对区间现算去重（只扫区间内 payment，有索引）。
- `credits_granted`：credit_ledger 当日 delta > 0 的 grant/adjust 合计，不含管理员给自己个人空间的后台发放（`ref_type='admin'`，对应 `credits.adjust` 审计的操作人就是收款个人空间的所有者：个人空间 `id` 即用户 ID，`is_personal`）。口径变化时提升 `metrics_version`（此次为 3），近 90 天的旧版本行由补算重算。（自第 4 版起由 exclude-test-accounts-from-metrics 取代：管理员一律不计，不再单独判定自我发放。）
- 漏斗按注册日存：`cohort_activated` = 该日注册用户中至今有过一次成功生成（ai_task succeeded、ai_message 助手 completed、ai_agent_turn completed）的人数；`cohort_paid` = 至今有过一次净实付的人数。每次汇总刷新近 180 天这两列并把 `funnel_through` 记为本次截止时间（90 天及其上一段，比较上期付费转化时两段截止时间相同）；本期与上期用同一个覆盖检查：有汇总数据以来的每一天都有行、`funnel_through` 都不为空且截止时间相同，上期还须与本期截止时间相同；缺一天、有行从没刷新过或截止时间不一致时，该段转化为 null，不显示 0%。成功生成的时间优先取 ai_task.finished_at。各注册日人群互斥，区间直接求和，总控台跨站也能相加。
- 留存：ISO 周同期群，活跃 = 该周有 ai_task / ai_message(user) / ai_agent_turn / credit_ledger consume 任一记录。每次汇总重算近 12 个注册周 × 第 1–4 周，未过完的周不写行（页面留空）；四种活动先按用户与 UTC 周去重再与同期群汇总。概况显示最近 4 个已过完第 1 周的注册周，最早一行第 1–4 周都已过完，人数取留存表的同期群人数。

备选：打开概况时现查漏斗和留存（Claude 初稿）。不选：每次打开要扫生成记录和账本，用户多了变慢；总控台跨站相加也要多一轮。汇总在已有的 03:00 触发器里做，不新增唤醒。

### 2. 历史在汇总任务里分批补齐

`metrics_daily` 另加 `metrics_version smallint not null default 1`。写入与补算使用当前版本 `METRICS_VERSION`（收入等新列首次引入时为 2，发出积分不计管理员给自己个人空间的发放后为 3）；收入对比只要求行不低于第 2 版，第 3 版没有改变收入口径。每次汇总在整段重算最近 35 天后，找近 90 天内版本低于当前版本或缺行的天，从最早的开始补最多 31 天（锁表后在同一快照里选出，选中的天一次聚合；35 天窗口内的天每轮都整段重算，31 天上限只约束窗口以前的回填），只更新新列、media 两列和版本号（没有行的天按正常汇总补整行，MRR 与付费空间记 0 并在图上不画）。按 bulk-job 声明：每轮上限 31 天、最早优先、单轮时间防护；登记 docs/bulk-jobs.md。补满即停，无需人工操作。（自第 4 版起由 exclude-test-accounts-from-metrics 取代：补算同时看不计入名单，每轮上限改为 55 天即 35 天以前的全部、一轮补完，较上期要求两段每一天都是第 4 版且按现在的名单算过。）

备选：一次性回填脚本（Gemini 稿）。不选：衍生站跑在 Cloudflare 上，脚本要有人拿生产库连接串手跑，每个站都要做一次。

### 3. 一个读取函数供三处使用

`apps/web/src/features/admin/dashboard.server.ts`：`readAdminDashboard(db, { range: 7 | 30 | 90 }) → AdminDashboard`。

```ts
type Money = Record<string, number> // 币种 → 最小单位
interface AdminDashboard {
  range: 7 | 30 | 90
  bucket: 'day' | 'week'
  dataThrough: string | null      // 最新汇总日结束时刻 ISO
  firstMetricDay: string | null   // 有数据的第一天（总控台算「上线第 N 天」）
  kpis: {
    registrations: Kpi<number>; revenue: MoneyKpi; payingUsers: Kpi<number>
    paidConversion: Kpi<number | null>; creditsConsumed: Kpi<number>
  }                                // Kpi<T> = { value: T; previous: T; delta: number | null; spark: number[] }
                                   // delta 为 null：上期为 0，或本期 / 上期缺汇总日（收入还要求行已补到第 2 版及以后）
                                   // MoneyKpi = { value: Money; previous: Money; delta: Record<币种, number | null>; spark: Record<币种, number[]> }
  series: Array<{ start: string; end: string; registrations: number;
    revenueOneTime: Money; revenueSubscription: Money; refunds: Money;
    refundsOneTime: Money; refundsSubscription: Money;   // refunds 按原付款类型拆开，收入图先从同类扣
    creditsConsumed: number; creditsGranted: number;
    generationsSucceeded: number; generationsFailed: number }>
  funnel: { registered: number; activated: number | null; paid: number | null } // 未在整段区间核实时后两步为 null，与付费转化同一口径
  retention: Array<{ cohortWeek: string; size: number; weeks: (number | null)[] }> // 最近 4 个已过完第 1 周的注册周，4 个比例
  mrr: Money                       // 当天快照，保留给悬停说明
  overage: { total: number; byModel: Record<string, number> }
}
```

`readAdminPending(db) → Array<{ id: string; count: number | null; to: string }>`：核心提供退款待审，其余来自插件 `adminPending`（决策 6），各项独立 try，失败为 null。

后台概况 loader 用 `Promise.allSettled` 分别取两者。MCP：`metrics.dashboard { range }` 直接返回 `AdminDashboard`；`ops.pending {}` 返回 `{ items }`。`metrics.summary` 不动。`orders.list` 新增可选 `q`（邮箱、订单号或空间编号）、`status: 'paid'|'all'|'pending'|'refunded'|'failed'`（默认 `all`，与原行为一致）、`sort: 'time_desc'|'time_asc'|'amount_desc'|'amount_asc'`；每行加 `payerEmail: string | null`、`createdAt: string`。docs/admin-mcp.md 工具表同步（mcp.guard.test.ts 核对）。

### 4. 后台单独一个 Paraglide 工程

新工程 `apps/web/admin.inlang`，语言固定 `['en','zh']`、基准 en，产物 `src/paraglide-admin/`。核心后台文案从 `messages/{en,zh}/admin*.json` 移到 `messages-admin/{en,zh}/`；插件后台文案移到 `plugins/<id>/messages-admin/{en,zh}/`（studio-admin、admin-mcp、admin-mcp-confirmations）。后台用到的通用文案（common、theme、errors 中后台页面实际引用的键）复制成后台工程里的键，不跨工程引用。

语言解析（请求中间件，对 `/admin/*` 以及来自后台页面的服务端调用）：cookie `admin_locale` → `Accept-Language` 按权重取第一个 en 或 zh*（zh 任何变体 → zh；权重为 0 的跳过）→ en。只在服务端解析（`features/admin/admin-locale.ts`），结果随后台布局的管理员信息交给浏览器，浏览器不自行推断；只有管理员在后台语言切换中主动选择时才写 cookie，首次打开不写，不改 `user.locale`。服务端首屏按后台语言输出 `<html lang>`。后台响应 `Cache-Control: private, no-store` 并 `Vary: Cookie, Accept-Language`。

守卫：新增 `scripts/check-admin-copy.mjs`（接入 `pnpm check`）：`routes/admin/**`、`features/admin/**`、插件后台页面只许导入 `paraglide-admin`；公开工程的 messages 里不许出现 `admin_` 前缀的键；导入按语法树解析，公开入口（站点路由、根布局、客户端入口）沿 import 走到引用后台文案的模块也报错（第 5 批起没有例外：插件 `web.ts` 的菜单名按文案键登记）；后台路由的 `head` 不直接调用后台文案，标题在 `beforeLoad` 里经 `import()` 取。构建后 `check-home-bundle` 按 sourcemap 检查首页水合脚本里没有后台文案。e2e 站点文字用 `message('<键>')`，后台文字用 `adminMessage('<键>')`（缺省英文），不按前缀猜工程。插件后台文案目录固定为 `messages-admin`。

备选：把 zh 编进公开工程、只在路由层区分（Gemini 稿）。不选：每个文案函数都会带上 zh，公开页包体变大（玄学首页 JS 余量约 300 字节），而且路由、预渲染、站点地图、邮件语言校验都要分两套语言列表。

### 5. 导航：8 个栏目 + 页内标签，旧地址保留

`nav.ts` 改为栏目表：`overview | users | orders | review | models | settings | audit | developer`。每个栏目有入口地址和页内标签列表：

| 栏目 | 页内标签（现有地址） |
|---|---|
| 概况 | `/admin` |
| 用户 | 用户 `/admin/users`、空间 `/admin/workspaces`、积分 `/admin/credits`、候补名单 `/admin/waitlist` |
| 订单与退款 | 付款 `/admin/billing`、一次性购买 `/admin/billing/purchases`、订阅 `/admin/billing/subscriptions`、退款审核 `/admin/billing/refunds` |
| 作品审核 | `/admin/studio`（studio 插件声明的栏目） |
| 模型 | 模型 `/admin/models`、套餐可用模型 `/admin/billing/plans`、回复反馈 `/admin/feedback` |
| 设置 | `/admin/settings` |
| 操作记录 | `/admin/audit` |
| 开发者 | Webhook 事件 `/admin/billing/webhooks`、API 令牌 `/admin/api-tokens`、待本人确认 `/admin/confirmations` |

只有 `/admin/metrics` 跳到 `/admin`。页内标签条是一个共享组件 `AdminSectionTabs`，由布局按当前路径找到栏目后渲染，页面自己不写。栏目全部标签都关闭（如关计费）时栏目隐藏。侧栏栏目徽标显示该栏目下各标签 count 之和。手机（< md）：吸顶顶栏右侧 44px 菜单按钮打开从右侧滑出的 `Sheet`，关闭按钮与菜单按钮同位置、同为 44px（同一处开、同一处关），内含栏目（触屏行高 44、间距 8）、后台语言、深浅色、返回应用、登出；点链接关闭并把焦点还给按钮。页内标签条放不下时横向滑动，能向右滑时右缘渐隐，打开页面时把选中标签滚进可见区。

备选：合并成 `?tab=` 并重定向旧地址（Gemini 稿）。不选：要改 12 个路由和站内、总控台、MCP 返回里的链接，效果相同。

### 6. 插件契约

```ts
// 只导入类型；只收不带参数的文案键（带参数的键按键取字会缺参数）
type AdminMessageKey = NoInputKeys<typeof import('paraglide-admin/messages.js').m>
type AdminSectionId = 'users' | 'orders' | 'models' | 'settings' | 'audit' | 'developer'
interface AdminPluginSections {} // 插件用 declare module 登记自建栏目 id
type AdminPluginSectionId = Exclude<keyof AdminPluginSections, AdminSectionId | 'overview'>
interface AdminNavEntry { section: AdminSectionId | AdminPluginSectionId; to; search?; matches?: `/admin/${string}`[]; label: AdminMessageKey; order?; count? }
interface AdminSectionDecl { id: AdminPluginSectionId; label: AdminMessageKey; order: number }
interface AdminPendingDecl { id: string; label: AdminMessageKey; order: number; to; search?; visible?: () => boolean; count: (db) => Promise<number> }
interface WebPluginModule { adminNav?; adminSections?: readonly AdminSectionDecl[]; adminPending?: readonly AdminPendingDecl[]; ... }
```

菜单名写文案键而不是函数（第 5 批 5.4）：插件 `web.ts` 经 `plugins.gen.ts` 进公开页的脚本，导入后台文案会把它和后台语言运行时带进首页；浏览器端按键取字又要把全部后台文案打进后台包。所以由 `getAdminViewer` 在服务端按后台语言把键换成文字（`navLabels`），切换后台语言会整页刷新、随之重取。栏目入口是它的第一个标签，栏目徽标是各标签 `count` 之和，不另设 `to` 与 `count`。

`group` 字段删除（**BREAKING**），`section` 只收核心栏目与已登记的插件栏目，写旧分组名时类型检查报错，`scripts/check-plugins.mjs`（与 web 扩展单测同一规则，`@saas/config/admin-sections`）报出对应新栏目；插件自建栏目不能与核心栏目或其他插件同名。`matches` 登记不在列表地址之下的详情页路径前缀，与核心后台页面、其他标签的地址或 matches 相同时插件检查与导航单测按插件原始登记报错（写明插件、别名与冲突对象），运行时该条不生效（同长时真实地址优先）。docs/plugins.md 写对照：people→users、billing→orders、ai→models、operations→developer 或 audit。studio 声明栏目 `review` 并提供待处理两项：作品待审核（pending + hidden，进待审核标签）、投诉待处理（有未处理举报的作品数，进被举报标签）。admin-mcp 把 API 令牌、待本人确认挂到 `developer`，并提供待处理「待本人确认」。

### 7. 图表组件不依赖 Tailwind

`packages/ui/src/charts/`，导出 `@saas/ui/charts` 与 `@saas/ui/charts.css`：`KpiCard`、`Sparkline`、`StackedBarChart`、`DualLineChart`、`FunnelCard`、`RetentionTable`、`PendingStrip`、`RangeTabs`，纯函数 `bucketByWeek`、`niceMax`（纵轴上限留空后取整）、`formatDelta`。样式只用 CSS 变量（`--chart-*` 与现有 `--card`、`--foreground` 等），类名带 `sc-` 前缀；文字全部由调用方传入（没有默认英文）。不引第三方图表库。

新 token（packages/ui/src/styles/globals.css，取自设计稿 Main.dc.html）：

| token | 浅 | 深 |
|---|---|---|
| `--chart-1`（蓝） | `#257de0` | `#338ced` |
| `--chart-2`（橙） | `#f47230` | `#e76624` |
| `--chart-spark` | `#8f8f8f` | `#8a8a8a` |
| `--chart-grid` | `rgb(23 23 23 / 0.08)` | `rgb(245 245 245 / 0.1)` |
| `--chart-guide` | `rgb(23 23 23 / 0.4)` | `rgb(245 245 245 / 0.4)` |
| `--chart-ramp-1..6` | `#cce3fd #9dc8f7 #6aabf1 #338ced #1b64be #0e3d7e` | 同左 |

留存格 1–4 档深字、5–6 档白字。`packages/ui/tools/contrast.mjs` 加：系列色对卡片 ≥ 3:1，留存格文字 ≥ 4.5:1。总控台按站分色目前只有两个站，用蓝、橙两色；第三个站的颜色以后再补（已定 7），本次不做。

总控台复用：saas-console 加 `scripts/sync-charts.mjs`，从本地母版复制 `packages/ui/src/charts/` 与图表 token 到 `src/web/charts/`，文件头写来源提交；测试比对副本哈希与记录一致，防止手改。

备选：把 @saas/ui 发成私有包。不选：要给总控台本地和 CI 配读包令牌、给母版加发包流水线，只为一个消费者。

### 8. 表格与导出

DataTable 增量：列 `sortKey?`、`hideOnMobile?`；表 `sort?`、`onSortChange?`、`toolbarActions?`；外层横向滚动、表头不换行。排序写在地址参数 `sort=paidAt.desc`，服务端排序；`features/admin/list.ts` 的列表参数加 `sort` 与 `q`。`FilterSelect` 值为空且无空值选项时显示占位、提交时不带该参数。

导出：`GET /admin/export/{orders|users}.csv?<当前筛选>`，服务端流式生成，上限 10,000 行，UTF-8 BOM，`= + - @` 开头加 `'`，写操作记录（动作 `admin.export`，记录筛选条件与行数，不记内容）。

### 9. 时间显示

`template.config.ts` 加 `admin: { timeZone: string }`（模板默认 `'Asia/Shanghai'`，衍生站随模板同步；不在北京时间运营的站自行改，如 `'UTC'`）。`features/admin/ui.tsx` 的 `formatDateTime` 改为按此时区输出「MM-DD HH:mm」（非今年加年份），服务端与客户端用同一个函数；后台所有时间显示改调它。汇总按 UTC 日切分（已定 2），概况页脚写「数据到 MM-DD 08:00（北京时间），每天 11:00 更新」，日期取 `dataThrough` 按 `admin.timeZone` 换算；`admin.timeZone` 不是北京时间的站按同一句式换成该时区的时刻。

### 10. 总控台

- Worker `/api/overview?range=7|30|90`（默认 30）：并行对各站调 `metrics.dashboard` 与 `ops.pending`，单站 5 秒超时；失败的站从汇总剔除并在结果里列出，页面顶部提示「X 暂时连不上，汇总不含它」。总览不再拉作品列表。`metrics.dashboard` 进缓存（15 分钟），`ops.pending` 不缓存，`orders.list` 移出 `CACHED_TOOLS`。
- 总览：全部站点 / 单站切换 + 时间范围 + 待处理汇总（每项各站相加）+ 5 个数字 + 4 张图（新注册、收入按站点分色；积分、生成次数按两站合计，分用掉/发出、成功/失败，与设计稿一致）+ 各站对比表（站点、状态、新注册、收入、付费转化、积分用掉、生成成功率、待处理；`firstMetricDay` 晚于区间起点时标「上线第 N 天」，点站名进单站概况）+ 页脚口径。
- 单站概况复用同一套组件；订单页邮箱和时间、默认只看已付成、时间金额排序、手机隐藏编号；设置页中文说明当标题、程序名进提示；作品审核补「上一页」，所有列表超过 50 条分页；页脚浅色 / 深色 / 跟随系统三档，首屏前脚本防闪。
- 多币种：按币种分别相加；只有一种币种时直接显示，否则图表按币种切换，不换算。

### 11. 子引擎 pvuv_report

在 `src/worker/hub/server.ts` 加工具 `pvuv_report`，参数与哥飞主引擎同名工具一致：`{ site, report, params? }`，report 取值 `overview|realtime|timeseries|breakdown|quality|vitals|funnels|funnel|crawlers|ai_referrals|experiments|experiment|event_inventory`。`site` 按现有子引擎站点解析；对应站的 PVUV 站点 ID 来自站点登记（`src/shared/sites.ts` 加 `pvuvSiteId`），令牌复用增长 bot 已有的 PVUV 全站点只读令牌（钥匙串 `growth-pvuv-token`），作为总控台 Worker 的 secret 写入，不新签令牌（已定 6）。返回 PVUV 原样结果；站点没接 PVUV 时返回 `not_supported` 并说明。工具列表与说明同步到子引擎 `engine_status` 的能力清单。

### 12. 设计稿对应

| 页面 | 设计稿（`docs/design-system/prototypes/admin-charts/`） |
|---|---|
| 后台概况 桌面浅色 | Main |
| 后台概况 桌面深色 | SiteDark |
| 后台概况 手机（含抽屉菜单按钮、表头不换行） | SiteMobile |
| 后台概况 新站无数据 | SiteEmpty |
| 总控台总览 浅 / 深 | Console / ConsoleDark |
| 侧栏 8 栏目 | Main 侧栏，按清单文字：第 8 项是「开发者」，没有单独「积分」（已定 3，设计师补改设计稿） |
| 列表、模型页、页内标签条 | 无单独设计稿：按 design-system 现有组件做，属较小布局改动，由设计师看截图确认 |

设计稿源码副本与 PNG 从 `/Users/hxlee/.orca/bots/bot-4/designs/admin-charts/` 入库并登记原型索引；设计师按已定 3 补改侧栏，并把含三处小改（纵轴上限留空、留存浅色格深字、手机表头不换行）的图重新导出后再入库。

### 13. 已定（协调方，2026-12-09）

1. 付费转化 = 这段时间注册的人里，至今付过钱的比例（与漏斗第 3 步一致，不超过 100%）。
2. 按 UTC 日汇总；单条时间显示北京时间；页脚写「数据到 08:00（北京时间），每天 11:00 更新」。
3. 导航第 8 项按清单用「开发者」，积分并进「用户」；设计师补改设计稿并重新导出三处小改后的图。
4. 作品待审核 = 待审核 + 已隐藏；投诉待处理 = 有未处理举报的作品数；各进各的标签页，不去重。
5. 总控台用同步脚本复制图表组件（决策 7），不发私有包。
6. pvuv_report 复用增长 bot 已有的 PVUV 只读令牌，不新建。
7. 总控台第三个站的颜色以后再补。

## Risks / Trade-offs

- [后台语言拆工程波及所有后台文件] → 单独一个合并请求先合；守卫脚本防回退；全量 e2e；公开首页包体断言不变。
- [插件契约破坏性改动] → 类型检查报错指向新栏目；docs/plugins.md 与升级说明给对照；模板发 MINOR。
- [汇总任务变重] → 仍是每天一次：最近 35 天可重算列整段重算（一个快照、五条按日分组的查询，走 paid_at、退款 created_at、付款 updated_at、积分 created_at 与媒体 updated_at 索引），漏斗刷新近 180 天两个计数，留存只算 12 周并先按用户与周去重；首次补历史每轮 31 天并有时间防护；新增的时间索引随迁移 0032。上线后看一次 03:00 那轮的耗时。
- [订单邮箱进入总控台] → `orders.list` 移出缓存并加测试；`metrics.dashboard` 不含个人信息。
- [净收入为负的天] → 柱子从 0 画，悬停写明，口径在页脚说明。
- [设计稿栏目与清单不一致] → 已定按清单做，设计师补改设计稿。

## Migration Plan

1. 协调方按批次 1 的列表生成一个扩展迁移（首行 rollback-safe 注释）。
2. 母版按 tasks 合并 1–7 批，发 template MINOR，升级说明写：迁移、插件分组对照、`admin.timeZone`、后台文案目录搬迁（衍生站自己加过的后台语言文件如 `zh-Hans/admin*.json` 删除）、历史会在 3 天内自动补齐。
3. MemeWhirl 先同步：预发迁移、部署、看概况与中文后台 → 生产。再 xuanxue。
4. 两站生产补满 90 天后，总控台上线；pvuv_report 可独立上线。
5. 回滚：Worker 退到上一版本；迁移只加不删，旧代码不读新列，不做反向 SQL。
