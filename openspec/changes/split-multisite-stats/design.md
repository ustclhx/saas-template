# Design

## 核心决策

### 决策 1：通用多站配置（`template.config.ts` `sites`）
- 在 `TemplateConfig` 顶层新增可选 `sites: Readonly<Record<string, SiteDeclaration>>`（默认 `{}` 为单站）。
- 站点键限制 `/^[a-z0-9][a-z0-9-]{0,31}$/`，禁止保留值 `'all'`、`'default'`（Studio 历史作品保留键）与 `'__unassigned__'`；若非空至少声明 2 个站点，且多站模式下 `plugins.studio.sites` 的键须为顶层 `sites` 的子集并同样禁止 `'default'`。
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
- `runMetricsDailyRound(db, day, appNow, options?)` 默认读取 `templateConfig.sites`（允许测试注入 `sites`）；顶层已配置站点上限为 `MAX_CONFIGURED_SITES = 20`。
- 单站（`sites.length === 0`）：完全跳过分站表，零额外 SQL 与写入。
- 多站（`sites.length >= 2`）：先照常更新部署全量表，再通过按站分组聚合的多站步骤依次执行 35 天重算、90 天补算（每轮每站上限 55 天、沿用 `checkBulkJobTime` 时钟防护）、180 天漏斗刷新与 12 个 ISO 注册周（含进行中注册周，仅完整结束的活动周写留存格）留存重算；写入 `metrics_daily_site` 前持 `LOCK TABLE metrics_daily_site IN SHARE ROW EXCLUSIVE MODE`，刷新周留存前持 `LOCK TABLE metrics_cohort_weekly_site IN SHARE ROW EXCLUSIVE MODE` 防止并发 `40001`。
- 资格剔除（`populationCtes`）全局统一，不按站点截断，避免跨站管理员或测试账号活动被重新计入。摘要接口（单站 `populationDigests(sql, from, to, siteFilter?)` 与多站 `populationDigestsBySite(sql, from, to, knownSites, includeUnassigned)`）按「受该站影响的全局剔除账号」与「按 `(site, 注册日)` 预聚合后窗口累计的计入用户/空间指纹」计算：无跨站依赖时标记 B 站测试账号不使 A 站摘要变化，有跨站依赖或补标 `site` 时仅受影响站点摘要变化。
- 存在计入统计的未归属源数据（账号、空间、积分流水/预扣超额、对话消息、媒体任务、付款及 `payment_refund` 退款明细中 `site IS NULL` 或不在已配置站点中）或历史未归属汇总行时，额外维护 `site = '__unassigned__'`；全部源数据补标后重跑会清零旧 `__unassigned__` 行的可重算列（保留已采集的 `paid_workspaces` 与 `mrr_by_currency` 快照），且不为无未归属数据的日期新建行。

### 决策 4：防静默错数的 `site` 回显契约与同快照批量读取
- 旧上游 MCP 工具使用 `z.object` 可能静默丢弃未知 `site` 参数并把全量当分站返回。因此约定：
  - 所有支持可选 `site` 的 MCP 工具在单站部署或收到未配置站点（含 `'all'`、`UNASSIGNED_SITE`）时一律拒绝并报 `INVALID_TOOL_ARGUMENTS`；
  - 只要调用方传入了 `site`，成功响应必须回显 `site: <siteId>`，错误响应不回显，总控台强校验不符即报错。
- 新增 `metrics.dashboard_by_site`（`readAdminDashboardBySite`）：在单个 `repeatable read read only` 事务中同时读出 `deploymentDashboard`、所有已配置站点的 `dashboard`、`unassignedHistory`，以及在同一只读事务内经保存点（保留 `$client` 原始查询能力）隔离执行的分站 `pending`（`scope: 'site'`）、部署级 `deploymentPending`（`scope: 'deployment'` 或缺省）与未归属 `unassignedPending`（`scope: 'site'` 声明在类型上强制提供 `countUnassigned`），返回 `siteScopeVersion: 1`。
- 多站截止日对齐：只在「有过行」的范围（部署 + 非空已配置分站）间求都有行的最大日期（≤ 昨天）作为共同 `to`，空站列入 `laggingSites` 且不拖垮其余范围；凡 `dataThrough` 为 `null` 的范围（空站、非空范围间无共同日，或单站尚无汇总行）其 `dashboard` / `deploymentDashboard` 载荷整体返回 `null`（同时保留站点 ID、`dataThrough: null`、`laggingSites`、`partialCoverage`），绝不以 0 代替未知总数；同时核对共同日 `funnelThrough` 水位一致，不一致的范围漏斗与付费转化返回 `null`。
- `credits.adjust` 传入 `site` 时，在发起/预览（`resolveAdjustment`）与确认执行（`adjustAdminCredits`）两次复检 `organization.site === site`（锁顺序统一为 `adjustmentId` 咨询锁 → `lockWorkspaceCredits` → `organization FOR SHARE` → 批次行锁，避免与正常积分发放发生死锁），不匹配一律抛 `WORKSPACE_NOT_FOUND`（404），防止跨站探测或并发换站误操作。

### 决策 5：分批交付与并行边界
- **PR 1（本变更后端）**：配置、纯扩展迁移、注册/空间写 `site`、分站汇总与查询、后台服务、待处理拆分、MCP 工具与文档、OpenSpec；严禁改动任何前端页面组件、CSS 或文案文件。
- **PR 2（模板前端 UI，待设计稿确认）**：`@saas/ui/charts` 补 `--chart-3`/`--chart-4` 实色，`/admin/` 概况页多站切换器与中英双语文案（合并前走 Neon 文案复审）。
- **衍生站与总控台**：模板发版后先同步衍生多站项目并完成 90 天对账，再部署 `saas-console` 分站总览与 `/sites/:depId/s/:siteId` 路由。
