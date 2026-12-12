## MODIFIED Requirements

### Requirement: 插件待处理声明按站点或部署分级
`AdminPendingDecl` SHALL 支持可选 `scope?: 'site' | 'deployment'`（缺省为 `'deployment'`，避免未适配多站的旧插件被按站重复计数），其 `count` 回调 SHALL 接受可选第二参数 `site?: string`，且 `scope: 'site'` 项 MUST 声明 `countUnassigned(db, knownSites)` 统计未归属待处理数（必填，由 TypeScript 契约与批量概况汇总共同约束）。核心 `refunds` 与 Studio `studio-review`/`studio-reports` SHALL 显式声明为 `scope: 'site'` 并实现 `countUnassigned`；`admin-mcp` 的 `confirmations` SHALL 声明为 `scope: 'deployment'`，在按站查询与总控台多站汇总时不重复计入分站；单站部署批量查询 MUST 在 `deploymentPending` 中返回全部启用待处理项。

#### Scenario: 按站查询待处理不含部署级确认项
- **WHEN** 多站部署调用 `readAdminPending(db, plugins, { site: 'alpha' })` 或 `readAdminPendingScoped(db, { site: 'alpha' })`
- **THEN** `items` 只包含 `alpha` 站点的 `scope: 'site'` 计数，部署级 `confirmations` 仅出现在 `readAdminPendingScoped` 的 `deploymentItems` 中
