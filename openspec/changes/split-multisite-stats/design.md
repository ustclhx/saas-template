# Design

## 核心决策

### 决策 1：通用多站配置（`template.config.ts` `sites`）
- 在 `TemplateConfig` 顶层新增可选 `sites: Readonly<Record<string, SiteDeclaration>>`（默认 `{}` 为单站）。
- 站点键限制 `/^[a-z0-9][a-z0-9-]{0,31}$/`，禁止保留值 `'all'` 与 `'__unassigned__'`；若非空至少声明 2 个站点。
- 每个站点 `hosts` 非空、全部为小写裸主机名（与 `seo.linking.sites[].hosts` 同正则）、全局不重复且跨站规范化后（`normalizeSiteHost`）不冲突；`hosts[0]` 为规范域名。
- 不硬编码任何业务站点 ID；单站项目留空即完全保持原行为。

### 决策 2：纯扩展表结构与归属键
- 保留原有 `metrics_daily(day)` 与 `metrics_cohort_weekly(cohort_week, week_offset)` 主键与数据完全不变（避免 `DROP CONSTRAINT ..._pkey` 收缩迁移）。
- 新增 `metrics_daily_site(day, site)`（含索引 `(site, day)`）与 `metrics_cohort_weekly_site(cohort_week, week_offset, site)`。
- `"user"` 与 `organization` 以 `ADD COLUMN IF NOT EXISTS "site" text` 新增可空列，兼容已有 `NOT NULL` 列的衍生多站项目。
- 本期不给 `payment`、`credit_ledger`、`ai_*` 等明细表新增事件级 `site` 列，统一按两张核心归属键归站：
  - 账号、注册、漏斗人群、留存人群按 `u.site`；
  - 空间、订阅/MRR、付款、退款、积分流水、预扣超额、对话消息、媒体任务按关联的 `organization.site`（覆盖 `user_id IS NULL` 的发放与过期流水，并保证退款始终随原付款站点）。
- 多站模式下，注册钩子与个人/团队空间创建入口按请求 Host 经 `resolveSiteByHost` 自动写入 `site`（保留调用方已写入的非空值不覆盖；客户端请求体不可伪造）。单站模式始终写 `null`。

### 决策 3：分站每日汇总与未归属兜底
- `runMetricsDailyRound(db, day, appNow, options?)` 默认读取 `templateConfig.sites`（允许测试注入 `sites`）。
- 单站（`sites.length === 0`）：完全跳过分站表，零额外 SQL 与写入。
- 多站（`sites.length >= 2`）：先照常更新部署全量表，再对每个已配置站点依次执行 35 天重算、90 天补算（每轮每站上限 55 天、沿用 `checkBulkJobTime` 时钟防护）、180 天漏斗刷新与 12 周留存重算；写入 `metrics_daily_site` 前以 `LOCK TABLE metrics_daily_site IN SHARE ROW EXCLUSIVE MODE` 串行防死锁。
- `populationDigests` 按站点独立计算（`excludedUsers(sql, siteFilter)`），标记 A 站测试账号仅使 A 站摘要变化，不触发 B 站重算。
- 存在计入统计的未归属用户或空间（`site IS NULL` 或不在已配置站点中）时，额外维护 `site = '__unassigned__'`；若所有未归属源行已补标清零，重算将已有 `__unassigned__` 行归零而不新建行；无未归属数据时不写冗余行。

### 决策 4：防静默错数的 `site` 回显契约与同快照批量读取
- 旧上游 MCP 工具使用 `z.object` 可能静默丢弃未知 `site` 参数并把全量当分站返回。因此约定：
  - 所有支持可选 `site` 的 MCP 工具在单站部署或收到未配置站点（含 `'all'`、`UNASSIGNED_SITE`）时一律拒绝并报 `INVALID_TOOL_ARGUMENTS`；
  - 只要调用方传入了 `site`，响应必须回显 `site: <siteId>`，总控台强校验不符即报错。
- 新增 `metrics.dashboard_by_site`（`readAdminDashboardBySite`）：在单个 `repeatable read read only` 事务中同时读出 `deploymentDashboard`、所有已配置站点的 `dashboard` 及 `unassignedHistory`，返回 `siteScopeVersion: 1`，确保各站与部署合计共享同一数据库快照与 `dataThrough`；随后在事务外独立读取分站 `pending`（`scope: 'site'`）与去重后的 `deploymentPending`（`scope: 'deployment'`），兼顾快照一致与单插件故障隔离。
- `credits.adjust` 传入 `site` 时，在发起/预览（`resolveAdjustment`）与确认执行（`execute`）两次复检 `organization.site === site`，不匹配一律抛 `WORKSPACE_NOT_FOUND`（404），防止跨站探测或误操作。

### 决策 5：分批交付与并行边界
- **PR 1（本变更后端）**：配置、纯扩展迁移、注册/空间写 `site`、分站汇总与查询、后台服务、待处理拆分、MCP 工具与文档、OpenSpec；严禁改动任何前端页面组件、CSS 或文案文件。
- **PR 2（模板前端 UI，待设计稿确认）**：`@saas/ui/charts` 补 `--chart-3`/`--chart-4` 实色，`/admin/` 概况页多站切换器与中英双语文案（合并前走 Neon 文案复审）。
- **衍生站与总控台**：模板发版后先同步衍生多站项目并完成 90 天对账，再部署 `saas-console` 分站总览与 `/sites/:depId/s/:siteId` 路由。
