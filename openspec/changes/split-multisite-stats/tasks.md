## 0. 分批、依赖与并行

```
1 模板后端 + 配置 + 迁移 + MCP（本 PR 1）─┬─→ 2 模板前端 UI & 文案（PR 2，待设计稿）
                                         ├─→ 3 xuanxue-saas 同步与 90 天对账
                                         └─→ 4 saas-console 分站总览与路由（依赖 2/3）
                                               └─→ 5 发版与线上验收
```

- 批 1 严禁改动任何前端页面组件、CSS 或 `messages/`、`messages-admin/` 文案文件。
- 批 2 界面改动与文案合并前须经设计稿确认与 Neon 文案复审。

## 1. 模板后端能力与 MCP（saas-template，PR 1）

- [x] 1.1 通用多站配置：`packages/config/src/template.ts` 新增顶层可选 `sites` 声明与完整校验，导出 `UNASSIGNED_SITE`、`isMultiSite`、`configuredSiteIds`、`resolveSiteByHost`、`siteDisplayName`，补充单测。
- [x] 1.2 纯扩展数据库变更：`packages/db/src/schema/{auth,tenancy,metrics}.ts` 新增可空 `user.site`、`organization.site` 及分站汇总表 `metrics_daily_site`、`metrics_cohort_weekly_site`；生成纯扩展迁移 `0035_split_multisite_stats.sql` 与升级说明草稿 `docs/upgrades/split-multisite-stats-draft.md`，核实归类全为「扩展」且通过 squawk 与 `check-upgrade-sql`。
- [x] 1.3 注册与空间创建自动写 `site`：`packages/auth` 在多站模式下按请求 Host 自动写入 `user.site`、个人空间与团队空间 `organization.site`（保留已有非空值、忽略请求体伪造；单站保持 `null`），补充集成测试。
- [x] 1.4 分站统计查询与每日汇总：`packages/db/src/metrics.ts` 扩展 `SiteMetricScope` 与分站过滤；`apps/jobs/src/cron/metrics-daily.ts` 实现多站分站汇总/补算/漏斗/留存、`__unassigned__` 兜底与清理、单站完全跳过；同步更新 `apps/jobs/src/bulk-job-registry.ts` 与 `docs/bulk-jobs.md`，补充单站/2 站/3 站/测试账号隔离/未归属清理集成测试。
- [x] 1.5 后台服务与待处理拆分：`apps/web/src/features/plugins/contract.ts` 增加 `scope` 与可选 `site`；核心 `refunds`、Studio `studio-review`/`studio-reports` 标 `scope: 'site'`，`confirmations` 标 `scope: 'deployment'`；`dashboard.server.ts` 实现 `readAdminDashboard({ site })`、`readAdminPending` / `readAdminPendingScoped` 与单次可重复读快照 `readAdminDashboardBySite`；`metrics.ts`/`users.ts`/`workspaces.ts`/`audit.ts`/`billing/admin-data.ts` 支持可选 `site` 过滤与多站行字段。
- [x] 1.6 管理员 MCP 扩展与文档：新增 `sites.list`、`metrics.dashboard_by_site`；扩展 `metrics.dashboard`、`metrics.summary`、`ops.pending`、`orders.list`、`users.search`、`workspaces.list`、`audit.list`、`studio.works.list`、`credits.adjust` 的 `site` 校验与回显及跨站防护；同步更新 `docs/admin-mcp.md`，补全端到端与守卫测试。

## 2. 模板前端 UI 与图表配色（saas-template，PR 2，待设计稿）

- [ ] 2.1 `@saas/ui/charts` 与设计 token 补充 `--chart-3`、`--chart-4` 实色（浅深色均通过对比度检查），更新设计规范与 `pnpm ui:lock`。
- [ ] 2.2 站点后台 `/admin/` 概况页在多站模式下默认展示当前 Host 站点并提供站点切换器（含「全部站点」），单站模式零改动；补齐 `messages-admin/{en,zh}/admin-dashboard.json` 中英双语并完成 Neon 文案复审。
- [ ] 2.3 后台确认页 `plugins/admin-mcp/src/web/confirmations-display.tsx` 渲染 `credits.adjust` 待确认记录中的 `site` 字段，并补齐渲染测试与中英文案复审。

## 3. `xuanxue-saas` 采纳与收口（独立仓库）

- [ ] 3.1 同步包含批 1/2 的模板版本并修正 `.template-base.json`，将现有 `east`/`west` 接入模板顶层 `sites` 契约，删除 MCP `ALL_SITES = null` 特判。
- [ ] 3.2 将 `/admin/metrics` 与 `metrics.summary` 的 `bySite` 统一到分站汇总口径（保持返回兼容）。
- [ ] 3.3 核实生产 `metrics_daily` 已升级第 4 版后按「迁移 → jobs → web」上线，触发补算近 90 天分站行并只读核对 `east + west = 部署全量`、`__unassigned__ = 0`。

## 4. `saas-console` 分站总览与部署级共用隔离（独立仓库）

- [ ] 4.1 Worker 新增 `sites.list`、`metrics.dashboard_by_site` 白名单与缓存，`/api/overview` 按站展开并兼容旧单站回退，`/api/sites/:depId/read` 强校验回显 `site` 拦截静默错数。
- [ ] 4.2 总览页按站点展开展示并修复 3+ 站色块与图例一致（对齐 `seriesTone(i)` 与新增实色），部署级待确认按部署去重，多站部署断连合并单条提示。
- [ ] 4.3 保留 `/sites/:depId` 为部署总览与共用运维页，新增 `/sites/:depId/s/:siteId` 分站业务页与页头一键切换，单站 `/sites/memewhirl` 保持一级不变；完成桌面/手机与浅深色端到端验收。

## 5. 发版与线上验收

- [ ] 5.1 模板主分支 CI、预发部署、完整 Nightly 与 `pnpm test:create-project:verify` 全绿后发布新模板版本。
- [ ] 5.2 完成 `xuanxue-saas`、`saas-console` 与哥飞子引擎全链路线上验收并归档证据。
