## ADDED Requirements

### Requirement: 多站配置声明与校验
`template.config.ts` SHALL 支持可选顶层字段 `sites`（默认 `{}`，表示单站部署）。当声明非空 `sites` 时，MUST 至少声明 2 个且至多声明 20 个站点（`MAX_CONFIGURED_SITES = 20`），站点键 MUST 匹配 `/^[a-z0-9][a-z0-9-]{0,31}$/` 且不得为 `'all'`、`'default'`（Studio 历史作品保留键）或 `'__unassigned__'`；每个站点的 `hosts` MUST 非空、全为规范小写裸主机名且全局不重复（跨站规范化后也不冲突），`name` 与可选 `names` 的每项值去空白后 MUST 非空。多站模式下若显式配置 `plugins.studio.sites`，其键 MUST 为顶层 `sites` 的子集且不得使用 `'default'`。`@saas/config` SHALL 导出 `UNASSIGNED_SITE`、`MAX_CONFIGURED_SITES`、`isMultiSite`、`configuredSiteIds`、`resolveSiteByHost` 与 `siteDisplayName`。认证入口在多站模式下 MUST 以 `request.url` 与 `Host` 一致为前提解析归属（冲突头拒绝写入归属并记录告警），并动态允许全部已配置站点作为 Better Auth `baseURL` 与 OAuth 回调域名；Studio 未显式配置 `plugins.studio.sites` 时 MUST 沿用模板顶层 `sites` 站点键。

#### Scenario: 单站默认配置
- **WHEN** `defineTemplateConfig` 省略 `sites` 或传入 `{}`
- **THEN** `isMultiSite(config)` 返回 `false`，`configuredSiteIds(config)` 返回 `[]`，`resolveSiteByHost` 返回 `null`

#### Scenario: 非法多站配置被拒绝
- **WHEN** `sites` 只声明 1 个站点、使用保留键 `'all'`/`'default'`/`'__unassigned__'`、`plugins.studio.sites` 在多站模式下使用 `'default'` 或未声明站点键、包含非法或重复主机名，或 `name` 为空白
- **THEN** `defineTemplateConfig` 抛出 `RangeError`（使用 `'default'` 时明确提示 `'default'` 是保留键，请换一个站点 ID）

#### Scenario: 多站注册与空间创建自动记录 site
- **WHEN** `isMultiSite(config)` 为 `true`，用户经已登记站点 Host 注册账号并创建个人或团队空间
- **THEN** `user.site` 与 `organization.site` 自动写入解析出的站点 ID（保留调用方已写入的非空值，忽略客户端请求体伪造）；单站模式下两列保持 `null`
