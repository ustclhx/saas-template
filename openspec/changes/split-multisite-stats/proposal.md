# Proposal

## Why

同部署多站点（如一套部署按 Host 服务两站或多站）目前在模板统计与总控台中只能按整个部署合并查看，无法分开查看各站的注册、收入、付款人数、积分消耗、生成次数、漏斗与留存，也无法在列表与积分调整中按站隔离排查。同时总控台图表与待处理项在 3 站及以上时存在配色撞色和部署级待确认重复计数问题。

需要在模板层提供通用的多站统计与运营查询能力（不写死任何业务站名，单站零行为变化），让现有与未来所有同部署多站项目都能自动按站汇总并被总控台分开展示。

## What Changes

- **通用多站配置（`@saas/config`）**：`template.config.ts` 新增可选顶层字段 `sites`（单站默认 `{}`，多站至少声明 2 个站点，含裸主机名 `hosts`、展示名 `name`/`names`），导出 `UNASSIGNED_SITE`、`isMultiSite`、`configuredSiteIds`、`resolveSiteByHost`、`siteDisplayName`。
- **纯扩展数据库结构（`@saas/db`）**：`"user"` 与 `organization` 以 `ADD COLUMN IF NOT EXISTS` 新增可空 `site` 列；保留原有 `metrics_daily` 与 `metrics_cohort_weekly` 不变，新增纯扩展表 `metrics_daily_site(day, site)` 与 `metrics_cohort_weekly_site(cohort_week, week_offset, site)`。多站模式下注册与空间创建自动按 Host 记入 `site`。
- **分站每日汇总（`@saas/db` & `apps/jobs`）**：单站跳过分站表；多站按站点独立计算与补算（账号/同期群按 `user.site`，空间/付款/退款/积分/超额/对话/媒体任务按 `organization.site`），未归属历史数据记入 `__unassigned__`，单站标记测试账号不影响其他站点摘要。
- **后台服务与待处理拆分（`apps/web` & 插件）**：`AdminPendingDecl` 新增 `scope?: 'site' | 'deployment'`（`refunds`/`studio-*` 按站，`confirmations` 为部署级）；`readAdminDashboard` 支持可选 `site` 并回显 `site` 与 `unassignedHistory`；新增单次可重复读快照的 `readAdminDashboardBySite`；用户/空间/订单/审计/指标服务支持可选 `site` 筛选与多站行字段。
- **管理员 MCP 扩展（`plugins/admin-mcp` & `plugins/studio`）**：新增 `sites.list` 与 `metrics.dashboard_by_site`；`metrics.dashboard`、`metrics.summary`、`ops.pending`、`orders.list`、`users.search`、`workspaces.list`、`audit.list`、`studio.works.list`、`credits.adjust` 支持可选 `site` 并强制回显实际查询范围，拦截单站或未知站点及跨站积分调整。
- **前端界面（PR 2，待设计稿确认）**：`@saas/ui/charts` 补充 `--chart-3`/`--chart-4` 实色 token；站点后台 `/admin/` 概况页在多站模式下提供站点切换（中英双语，合并前经 Neon 复审）。
- **衍生站采纳与总控台展示（独立仓库）**：衍生多站项目同步模板并收口既有 `bySite` 口径；总控台按站点分开展示总览、新增 `/sites/:depId/s/:siteId` 分站业务页并保留 `/sites/:depId` 为部署管理页。

## Capabilities

### New Capabilities
- `multisite-config`: 同部署多站点的顶层声明、校验规则、Host 解析与展示名读取。

### Modified Capabilities
- `admin-dashboard`: 每日汇总与后台概况支持按站点独立统计、未归属兜底、同快照批量读取与多站切换。
- `admin-mcp`: 新增 `sites.list` 与 `metrics.dashboard_by_site`，为业务只读工具与 `credits.adjust` 增加可选 `site` 参数校验、回显与跨站防护。
- `plugin-system`: `AdminPendingDecl` 支持 `scope: 'site' | 'deployment'` 与可选 `site` 参数，区分分站待处理与部署级待处理。

## Impact

- 数据库：1 份纯扩展迁移 `0035_split_multisite_stats.sql`（新建两张分站汇总表 + 可空 `user.site` / `organization.site`），无任何收缩语句，兼容上一版本代码与已有 `site` 列的衍生项目。
- 代码：`packages/config`、`packages/db`、`packages/auth`、`apps/jobs`、`apps/web`、`plugins/admin-mcp`、`plugins/studio`（PR 1 后端）；`packages/ui` 与 `apps/web` 后台概况 UI/文案（PR 2 前端）。
- 文档：`docs/admin-mcp.md`、`docs/bulk-jobs.md`、`docs/upgrades/split-multisite-stats-draft.md`。
- 成本与可用性：单站零额外 SQL；多站仅在既有每日汇总与按需打开后台/MCP 时查库，不新增定时任务或轮询，保持 Neon 缩容到零基线。
