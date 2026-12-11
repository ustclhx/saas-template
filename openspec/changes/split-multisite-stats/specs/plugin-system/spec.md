## MODIFIED Requirements

### Requirement: 插件待处理声明按站点或部署分级
`AdminPendingDecl` SHALL 支持可选 `scope?: 'site' | 'deployment'`（默认 `'site'`），其 `count` 回调 SHALL 接受可选第二参数 `site?: string`（向后兼容仅接收 `(db)` 的旧实现）。核心 `refunds` 与 Studio `studio-review`/`studio-reports` SHALL 声明为 `scope: 'site'` 并在传入 `site` 时按站点过滤；`admin-mcp` 的 `confirmations` SHALL 声明为 `scope: 'deployment'`，在按站查询与总控台多站汇总时不重复计入分站。

#### Scenario: 按站查询待处理不含部署级确认项
- **WHEN** 多站部署调用 `readAdminPending(db, plugins, { site: 'alpha' })` 或 `readAdminPendingScoped(db, { site: 'alpha' })`
- **THEN** `items` 只包含 `alpha` 站点的 `scope: 'site'` 计数，部署级 `confirmations` 仅出现在 `readAdminPendingScoped` 的 `deploymentItems` 中
