## ADDED Requirements

### Requirement: 多站查询工具与 site 回显契约
管理员 MCP SHALL 新增只读工具 `sites.list`（返回 `{ multiSite, sites }`）与 `metrics.dashboard_by_site`（入参 `range`，在单个可重复读只读事务中返回同快照分站与部署合计数据、统一截止日水位 `dataThrough`、`laggingSites`、`partialCoverage` 与 `unassignedPending`；任一范围 `dataThrough` 为 `null` 时其 `dashboard` / `deploymentDashboard` 整体返回 `null` 而非 0 值总数，同时保留站点 ID、`dataThrough: null`、`laggingSites` 与 `partialCoverage`）。`metrics.dashboard`、`metrics.summary`、`ops.pending`、`orders.list`、`users.search`、`workspaces.list`、`audit.list`、`studio.works.list` 与 `credits.adjust` SHALL 支持可选参数 `site`。单站部署传入任意 `site` 或多站部署传入未配置站点（含 `'all'`、`'default'` 与 `'__unassigned__'`）MUST 一律返回 `INVALID_TOOL_ARGUMENTS`；只要传入了合法 `site`，成功响应 MUST 回显 `site: <siteId>`（错误响应如 `WORKSPACE_NOT_FOUND` 不回显）。`ops.pending` 传入 `site` 时 SHALL 返回 `{ site, items, deploymentItems }`，省略时保持 `{ items }`。`credits.adjust` 传入 `site` 时 MUST 在发起/预览以及确认执行（先取积分空间锁再对 `organization FOR SHARE` 复检的事务内，即「积分空间锁 → organization FOR SHARE」）两次复检 `organization.site === site`，不匹配返回 `WORKSPACE_NOT_FOUND`。

#### Scenario: 拒绝非法或单站 site 参数
- **WHEN** 单站部署调用 `metrics.dashboard({ site: 'alpha' })`，或多站部署调用 `users.search({ site: 'unknown' })`
- **THEN** MCP 返回错误码 `INVALID_TOOL_ARGUMENTS`

#### Scenario: credits.adjust 跨站拦截
- **WHEN** 多站部署下调用 `credits.adjust({ workspace: wsBeta, site: 'alpha', ... })`，或确认执行前目标空间被改到其他站点
- **THEN** 返回或执行失败为 `WORKSPACE_NOT_FOUND`（404），不修改目标空间积分
