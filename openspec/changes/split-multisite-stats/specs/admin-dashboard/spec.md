## ADDED Requirements

### Requirement: 分站每日汇总与按站概况读取
系统 SHALL 以纯扩展表 `metrics_daily_site(day, site)` 与 `metrics_cohort_weekly_site(cohort_week, week_offset, site)` 承载多站分站汇总，原 `metrics_daily` 与 `metrics_cohort_weekly` 主键与单站行为 MUST 保持不变。单站部署运行每日汇总时 MUST 完全跳过分站表；多站部署 MUST 对每个已配置站点独立计算与补算（账号/同期群按 `user.site`，空间/订阅/付款/退款/积分/超额/对话/媒体任务按 `organization.site`），仅在存在未归属计入行或既有 `__unassigned__` 行时维护 `__unassigned__`；标记单站测试账号 MUST 只使该站摘要变化，不触发其他站点重算。`readAdminDashboard` SHALL 支持可选 `site` 参数并回显 `site` 与 `unassignedHistory`；`readAdminDashboardBySite` SHALL 在单个可重复读只读事务中返回 `siteScopeVersion: 1`、全部已配置站点概况与分站待处理、部署合计概况与去重部署级待处理。

#### Scenario: 多站汇总逐日按币种与部署全量对平
- **WHEN** 构造 2 站或 3 站及未归属历史数据（含测试账号、管理员、跨天退款、无 `user_id` 积分发放、失败生成与第 1 周留存）并运行 `runMetricsDailyRound`
- **THEN** 各站与 `__unassigned__` 的分站日汇总逐日按币种之和等于 `metrics_daily`，且仅标记 A 站账号为测试账号时 B 站摘要不变

#### Scenario: 同快照批量读取一致性
- **WHEN** 调用 `readAdminDashboardBySite(db, { range })`
- **THEN** 各站 `dashboard` 与单站调用 `readAdminDashboard(db, { range, site })` 一致、与 `deploymentDashboard` 共享同一 `dataThrough`，且 `confirmations` 仅出现在 `deploymentPending` 中

#### Scenario: 后台概况页多站切换（PR 2）
- **WHEN** 多站部署管理员访问 `/admin/`
- **THEN** 默认按当前 Host 站点展示概况并可切换至其他站点或「全部站点」（中英双语）；单站部署无站点切换器
