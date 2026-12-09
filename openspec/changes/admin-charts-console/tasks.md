## 0. 分批、依赖与并行

每一批是一个合并请求（批 8、9 在 saas-console 仓库）。依赖：

```
1 数据与接口 ─┐
2 图表与 token ┼─→ 4 概况页
3 后台语言 ────┴─→ 4、5 导航、6 列表与文字、7 模型页（3 先合，4–7 都改后台文案）
1、2 ─→ 6；2 ─→ 7
1–7 合并 ─→ 10 发版与衍生站同步 ─→ 8 总控台
9 子引擎 pvuv_report：独立，随时可做
```

- 1、2、3 现在就能同时开工，互不改同一文件（1 不改界面文案；2 只改 packages/ui 与设计文档；3 搬文案目录、改 i18n 构建）。
- 4–7 在 3 合并后开工，彼此可并行：4 只改 `routes/admin/index.tsx`、`metrics.tsx` 与概况组件；5 改布局、`nav.ts`、插件契约；6 改列表页与 billing 查询；7 只改模型页。
- 迁移由协调方在批 1 开工前生成（列见 design 决策 1、2），worker 不生成迁移。
- 每批界面文字合并前交 Neon 复审；测试里不写死文案；证据写 `EVIDENCE_DIR`。
- 设计稿：design 决策 12 的对照表；协调方已定事项见 design 决策 13。新增页内标签条、模型编辑页、列表改动没有单独设计稿，按现有组件做，截图给设计师确认。

## 1. 数据与接口（母版后端，一个 PR）

- [x] 1.1 每日汇总写新列：`apps/jobs/src/cron/metrics-daily.ts` 按 design 决策 1 写收入四列、`paying_users`、`credits_granted`、`media_succeeded/failed`、`metrics_version=2`；同轮刷新近 90 天 `cohort_activated/cohort_paid`、重算近 12 周 `metrics_cohort_weekly`。同步改 drizzle schema（packages/db/src/schema/metrics.ts）。
  验收：`apps/jobs` 测试用种子覆盖一次性、订阅三种 kind、部分与全额退款、跨天退款、发出积分、图片视频成功失败、文字与 Agent 生成、漏斗三步、第 1–4 周留存（含未过完的周），逐项与手算一致；同一天跑两次结果相同。
- [x] 1.2 补历史：同一任务里按 design 决策 2 每轮最多 31 天、最早优先、时间防护（`@saas/shared/bulk-job`）；只写新列、media 列和版本号，不改 MRR、付费空间。登记 `docs/bulk-jobs.md`。
  验收：测试中准备 90 天旧版本行，跑 3 轮后全部为版本 2，MRR 历史值不变；第 4 轮不写任何行。
- [x] 1.3 `features/admin/dashboard.server.ts`：`readAdminDashboard(db, { range })` 与 `readAdminPending(db)`，返回结构按 design 决策 3；90 天按 ISO 周合并（比率先合并分子分母再除）；上期为 0 时涨跌为 null。旧 `readAdminMetrics` 的调用方（metrics.tsx、MCP metrics.summary）不动。
  验收：单测覆盖 7/30/90、周合并首尾不满 7 天、上期为 0、多币种、空库（全部 0 / null，不抛错）。
- [x] 1.4 插件待处理钩子的核心侧：`plugins/contract.ts` 增加 `adminPending`（design 决策 6，只加不删；`group` 的改动在批 5），`readAdminPending` 汇总核心「退款待审」与插件项，各项独立失败为 null；studio 提供「作品待审核」「投诉待处理」，admin-mcp 提供「待本人确认」。
  验收：单测：某插件计数抛错时其余照常；插件未启用时不出现。
- [x] 1.5 订单与用户查询：`features/billing/admin-data.ts` 等付款、订阅、一次性购买、退款、回调查询加付款人邮箱（一次性用 purchase.user_id，其余经空间 owner）和时间字段、`q`（邮箱 / 订单号 / 空间编号）、`sort`（时间、金额）、一次性购买 `status` 默认已付成；用户查询加注册时间排序。`features/admin/list.ts` 列表参数加 `sort`、`q`。导出接口 `/admin/export/{orders|users}.csv`（design 决策 8），写操作记录 `admin.export`。
  一起改：`admin.functions.ts` 的筛选校验（原来只认 UUID 的 workspaceId 改为 q）。
  验收：集成测试：按邮箱搜到对应付款；排序正确；导出 10,001 行时只出 10,000 行并提示；`=1+1` 单元格被转义；BOM 存在；操作记录有一条且不含内容。
- [x] 1.6 MCP：`plugins/admin-mcp/src/web/tools/business.ts` 新增 `metrics.dashboard { range }`、`ops.pending {}`（admin:read）；`orders.list` 加 `q/status/sort` 与 `payerEmail/createdAt`，不传新参数时行与原来一致。同步 `docs/admin-mcp.md` 工具表。
  验收：`mcp.guard.test.ts` 通过；只读令牌能调新工具；`metrics.dashboard` 返回里没有邮箱和用户编号（测试断言）。
- [x] 1.7 两个索引 `payment(paid_at)`、`payment_refund(created_at)` 已在迁移里；确认汇总查询用上（本地 EXPLAIN 截图进证据）。

## 2. 图表组件与颜色 token（packages/ui，一个 PR）

- [x] 2.1 token：`packages/ui/src/styles/globals.css` 浅深两套 `--chart-*`（design 决策 7 表格取值）；`packages/ui/tools/contrast.mjs` 加系列色对卡片 ≥ 3:1、留存格文字 ≥ 4.5:1 检查。`docs/design-system.md` token 一节加图表色与「只用于图表」规则。
  验收：`pnpm check:ui` 通过；把某档留存字色改错时检查失败。
- [x] 2.2 组件：`packages/ui/src/charts/` 与 `charts.css`，导出 `@saas/ui/charts`、`@saas/ui/charts.css`（package.json exports）；组件与纯函数按 design 决策 7；不用 Tailwind 类名、不加依赖；文字全由调用方传；键盘可聚焦查看数值；空数据保留坐标框。运行 `pnpm ui:lock`。
  验收：`packages/ui` 单测：`bucketByWeek`、`niceMax`、`formatDelta`、空数据、SSR 不报错、键盘提示、减少动态效果下无动画；类型检查缺文案属性报错。守卫测试：`src/charts/` 中不出现 Tailwind 类名（检测 `className="` 内的 Tailwind 工具类模式）。
- [x] 2.3 DataTable：列 `sortKey`、`hideOnMobile`，表 `sort`、`onSortChange`、`toolbarActions`，横向滚动、表头不换行；`FilterSelect` 空值无空选项时显示占位、不提交（design 决策 8）。
  一起改：现有使用 FilterSelect 且没有「全部」选项的页面全部核一遍（`git grep FilterSelect`），行为改变的在 PR 说明列出。
  验收：单测：排序点击切换升降序；空值占位；窄屏隐藏列的类存在。
- [x] 2.4 `/dev/ui` 加「图表」一节（文案在 `messages/<locale>/ui-preview.json`），用示例数据渲染全部组件，浅深色、390 宽、空数据各一套。
  验收：截图与设计稿 Main / SiteDark / SiteMobile / SiteEmpty 对照，证据入库，设计师确认。
- [x] 2.5 设计稿入库：把 `/Users/hxlee/.orca/bots/bot-4/designs/admin-charts/project/` 与 png 复制到 `docs/design-system/prototypes/admin-charts/`，登记 `prototypes/README.md`。用设计师按已定 3 补改侧栏（第 8 项「开发者」）并重新导出的 PNG，不用旧图；新图未到时本项不勾。

## 3. 后台语言脱钩（apps/web，一个 PR，先合）

- [x] 3.1 后台 Paraglide 工程：`apps/web/admin.inlang`（固定 en、zh），产物 `src/paraglide-admin/`（gitignore）；`scripts/i18n-project.ts` 同时编译两个工程，公开工程语言列表不变。缺失文案检查对后台工程按 en、zh 两种检查。
- [x] 3.2 文案搬家：`messages/{en,zh}/admin*.json` → `messages-admin/{en,zh}/`；插件 `studio-admin.json`、`admin-mcp.json`、`admin-mcp-confirmations.json` → `plugins/<id>/messages-admin/{en,zh}/`；后台页面引用的通用键复制为后台工程的键。后台代码（`routes/admin/**`、`features/admin/**`、插件后台页面、`features/admin/copy.ts`）全部改为从 `paraglide-admin` 导入。
  一起改：`features/billing` 中只给后台用的文案（如 admin-refund-messages、admin-display）；e2e 新增 `adminMessage()` 帮助函数只读后台键（缺省英文），`message()` 只读站点键；`scripts/check-test-copy.mjs` 认后台工程的键。
- [x] 3.3 语言解析与切换：请求中间件对 `/admin/*` 和来自后台的服务端调用按 cookie `admin_locale` → Accept-Language → en（design 决策 4）；后台侧栏底部常驻语言切换（只写 cookie，不改 user.locale）；后台响应 `private, no-store` 与 `Vary`。
- [x] 3.4 守卫：`scripts/check-admin-copy.mjs` 接入 `pnpm check`：后台代码只许导入 `paraglide-admin`；公开工程 messages 不许有 `admin_` 前缀键；报错写明该搬到哪个目录。带自测（`node --test`）。
  验收（整批）：`i18n.enabled:false`（复制 MemeWhirl 的 i18n 配置跑一次构建）时 `/zh` 404、预渲染和站点地图不变、首页 JS 体积与 main 相同（e2e 或构建断言；首页静态脚本已持平，水合闭包仍多约 2.6KB，移交 5.4 处理，5.4 完成前不发模板版本）；中文浏览器打开 /admin 为中文，切英文刷新保持，账号语言不变；`zh-TW` 浏览器为中文；`pnpm typecheck`、`pnpm test`、后台全部 e2e 通过。

## 4. 概况页（依赖 1、2、3）

- [x] 4.1 `routes/admin/index.tsx` 按设计稿 Main（浅）、SiteDark（深）、SiteMobile（手机）、SiteEmpty（新站）重做：时间范围（地址参数 `range`，默认 30）、待处理一排、5 个数字卡（算法进悬停提示）、4 张图、漏斗、留存、页脚写「数据到 MM-DD 08:00（北京时间），每天 11:00 更新」（design 决策 9）；付费转化按漏斗口径（已定 1）；去掉 Shortcuts。loader `Promise.allSettled` 取 dashboard 与 pending，失败区块用 `ErrorState` + 重试。不加轮询。
  文案：新文件 `messages-admin/{en,zh}/admin-dashboard.json`。
- [x] 4.2 `/admin/metrics` 改为跳转 `/admin`（保留超额按模型分布：放进积分卡片悬停说明或积分图的提示），删掉旧页面内容；`admin-audit-metrics.spec.ts` 相应改写。
  验收：e2e：种子数据下数字与图表与 dashboard 返回一致；7/30/90 切换；90 天悬停显示周起止；空库显示空状态；模拟读取失败时区块报错、侧栏可用、公开首页 200；静置 3 分钟无新请求。截图（浅、深、390、空库）对照设计稿，设计师确认。
  设计验收：设计师第 2 轮确认重拍的 28 张可以合并（2026-12-09，截图在私有证据库 batch4-overview）。单坐标点：概况的图按范围每天或每周一个点，页面上不会只有一个坐标，单点画法以图表组件测试为证据。
  验收（截图补齐）：截图还须包含 7 天与 90 天两档、中文手机深色、深色下手机点按图表的数值提示、提示框翻到参考线左侧、提示超长文字换行、折线图只有一个点；这些（批 2 看图时未覆盖）到图之前本批不算通过。

## 5. 导航与手机抽屉（依赖 3）

- [x] 5.1 `features/admin/nav.ts` 改为 8 栏目表（design 决策 5 表格），`AdminSectionTabs` 由布局渲染；栏目徽标 = 下属 count 之和；全部标签关闭时栏目隐藏。
- [x] 5.2 插件契约 **BREAKING**：`AdminNavEntry.group` 删除改 `section`，新增 `adminSections`；studio 声明 `review` 栏目，admin-mcp 挂 `developer`。更新 `docs/plugins.md`（旧分组 → 新栏目对照）。
  一起改：`plugins/*/src/web/web.ts`、`extensions.ts` 的 `pluginAdminNav`、`scripts/check-plugins.mjs` 若检查分组名。
- [x] 5.3 手机抽屉：`routes/admin/route.tsx` < md 时顶部菜单按钮 + `Sheet`（栏目、后台语言、深浅色、返回应用、登出），点链接关闭并还焦点。
  验收：e2e：桌面侧栏 8 项（启用 studio 与 admin-mcp）；关计费时无「订单与退款」；每个旧地址可打开且对应栏目和标签高亮；390 宽首屏无整块导航，抽屉开合与焦点返回；`touch-targets.spec.ts` 通过；深色截图。
- [x] 5.4 首页水合脚本去掉后台文案运行时（**模板发版阻断项**，第 3 批遗留）：第 3 批后后台布局标题（`routes/admin/route.tsx` 的 `head`）、核心后台导航（`features/admin/nav.ts`、`copy.ts`）与插件 `adminNav` 菜单名引用 `paraglide-admin`，它们在不拆分的路由代码里，单语言构建的首页水合闭包比 main 多 1 个文件、约 2.6KB gzip（衍生站首页预算余量约 300 字节）。随 5.1、5.2 改为：插件按文案键登记菜单名（`web.ts` 不再导入 `paraglide-admin`，同时从 `check-admin-copy.mjs` 的临时例外表 `TEMPORARY_SITE_EXCEPTIONS` 删去，例外表清空），后台布局的标题与导航文字只在拆分的后台分包里取。
  验收：单语言构建（MemeWhirl 的 `i18n.enabled:false` 配置）与第 3 批合并前的基点 `ea2ab0a1` 各构建一次（不与当时的 main 比：main 已含第 3 批的增量），首页静态脚本与水合闭包的文件数和 gzip 合计与基点持平（差异只来自分包哈希与 5.4 之前已合并的其他改动，逐项说明，±50 B 以内），水合闭包里没有后台文案运行时；比对记录放私有证据库。未通过时不发模板版本。

## 6. 列表与文字（依赖 1、2、3）

- [x] 6.1 订单与退款四页、Webhook 事件页：付款人邮箱与时间列，编号进详情，搜索框支持邮箱，时间金额排序，一次性购买默认只看已付成（可切换），工具条「导出表格」（付款、一次性购买）；用户页注册时间排序与导出。
- [x] 6.2 人话徽标：新建 `features/admin/labels.ts`，集中把付款类型、订阅状态、退款状态、计费方式、积分来源、操作记录动作与目标类型映射为后台文案并配 Badge 色调；后台所有列表与详情改用它。文案 `messages-admin/{en,zh}/admin-labels.json`。
  一起改：`git grep` 后台里直接渲染枚举值的地方（`one_time`、`per_call`、`refunded`、`admin.mcp.call` 等）全部替换。
- [x] 6.3 时间：`template.config.ts` 加 `admin.timeZone`（模板类型与默认值在 packages/config），`formatDateTime` 按 design 决策 9；后台所有 `toISOString()`、`toLocaleString()` 显示改用它（`git grep` 列全）。
- [x] 6.4 指标说明文字（如「Platform overage absorbed」「Paid conversion = …」）改为指标名 + 悬停提示。
- [x] 6.5 守卫：在 `scripts/check-ui.mjs`（或新脚本）加检查：`routes/admin/**` 中禁止 `toISOString()` / `toLocaleString()` 用于显示，报错提示改用 `formatDateTime`；存量为 0。
  验收：e2e：邮箱搜索、排序、导出下载；操作记录、付款、积分页看不到裸枚举和 ISO 时间；390 宽用户列表不截列。

## 7. 模型页（依赖 2、3）

- [x] 7.1 `/admin/models` 只留表格（类型筛选加「全部」并默认），「新建模型」进 `/admin/models/new`，点行进 `/admin/models/$id` 编辑页（沿用现有表单组件与 adminAction，保存后回列表）。
  一起改：`admin-models.spec.ts`、`admin-model-params.spec.ts` 改走新页面；MCP `models.*` 不受影响。
  验收：e2e：默认筛选「全部」显示所有类型，点「应用」不加 kind；编辑保存成功并有操作记录；页面高度不再随模型数线性增长。

## 8. 总控台（saas-console 仓库，依赖 10 完成两站上线）

- [ ] 8.1 `scripts/sync-charts.mjs` 复制图表组件与 token，记录来源提交，测试比对哈希（design 决策 7）。
- [ ] 8.2 Worker：`/api/overview?range=` 调 `metrics.dashboard` + `ops.pending`，5 秒超时剔除并上报；`READ_TOOLS` 加两工具；`orders.list` 移出 `CACHED_TOOLS`（加测试）；`metrics.dashboard` 缓存 15 分钟。
- [ ] 8.3 总览（设计稿 Console / ConsoleDark）：全部 / 单站、时间范围、待处理汇总、5 个数字、4 张图（新注册、收入按站分色；积分、生成次数按两站合计：用掉/发出、成功/失败，设计师 12-10 确认）、各站对比表（含「上线第 N 天」）、口径页脚；单站概况用同一套组件。
- [ ] 8.4 订单页邮箱和时间、默认已付成、排序、手机隐藏编号；设置页中文说明当标题；作品审核「上一页」；所有列表 50 条分页；页脚浅 / 深 / 跟随系统，首屏防闪。
  验收：两站数字与各自后台概况一致；断开一站时顶部提示、其余照常；`orders.list` 不进缓存；深浅色刷新不闪；手机订单表不截列；类型检查、测试、构建、部署后线上核对。

## 9. 子引擎 pvuv_report（saas-console 仓库，独立）

- [ ] 9.1 `src/worker/hub/server.ts` 加 `pvuv_report { site, report, params? }`（design 决策 11）；`src/shared/sites.ts` 加 `pvuvSiteId`；令牌复用增长 bot 已有的 PVUV 全站点只读令牌（钥匙串 `growth-pvuv-token`），写成总控台 Worker secret，不新签；`engine_status` 能力清单同步。
  验收：经主引擎对 xuanxue、MemeWhirl 各调一次 `overview` 与 `timeseries` 返回真实数据；未登记 PVUV 的站返回 `not_supported` 说明；单测覆盖参数透传与错误。

## 10. 发版与衍生站同步（协调方）

- [ ] 10.1 1–7 合并、主分支部署成功后写升级说明（迁移、插件分组对照、`admin.timeZone`、后台文案目录搬迁与删除衍生站自加的后台语言文件、历史 3 天内自动补齐），发 template MINOR（`test:create-project:verify` 按发版规则跑）。
- [ ] 10.2 MemeWhirl 同步 → 预发迁移部署、核对中文后台和概况 → 生产；设 `admin.timeZone: 'Asia/Shanghai'`。
- [ ] 10.3 xuanxue 同步（多语言站，核对后台中文与前台语言互不影响、无 studio 时待处理只有两项）→ 预发 → 生产。
- [ ] 10.4 两站生产 3 天后核对近 90 天图表完整、03:00 那轮汇总耗时、Neon 用量仍能缩到零；然后放行批 8。
