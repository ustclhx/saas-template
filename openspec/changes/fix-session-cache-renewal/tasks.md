## 1. 实现与验证（一个 PR）

- [x] 1.1 `secondaryStorage.get` 命中会话副本时按数据库确认，不在则删副本、按未命中处理；数据库不可达不放行
- [x] 1.2 `secondaryStorage.delete` 失败时记 `deletion-cleanup:` 清单，由 jobs 现有任务重试
- [x] 1.3 `session-cache-guard.test.ts`：删号、封号、后台踢下线三种入口修前能续、修后不能续；封号重试前后状态；访客请求不查库；`session.test.ts` 改为数据库不可达时不放行
- [x] 1.4 更新 `docs/04-auth-and-tenancy.md` 会话三层与吊销说明
- [ ] 1.5 发布后在 xuanxue-saas 生产用只读脚本再比对一次缓存与数据库（不输出令牌）
