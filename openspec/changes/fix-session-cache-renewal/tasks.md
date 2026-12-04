## 1. 实现与验证（一个 PR）

- [x] 1.1 `secondaryStorage.get` 命中会话副本时按数据库确认，不在则删副本、按未命中处理；数据库不可达不放行
- [x] 1.2 `session-cache-guard.test.ts`：删号、封号（两条会话）、用户撤销全部会话后清缓存失败，副本跨续期点都不被放行、不被续长；只看缓存的接口拒绝；访客请求不查库。`session.test.ts`、Node 认证集成测试：数据库不可达时返回 500 `FAILED_TO_GET_SESSION`、不清 Cookie、副本保留
- [x] 1.3 更新 `docs/04-auth-and-tenancy.md` 会话三层、撤销入口与吊销说明；升级说明写明数据库不可达时的行为变化
- [ ] 1.4 发布后在 xuanxue-saas 生产用只读脚本再比对一次缓存与数据库（不输出令牌）；同步 xuanxue 时 `get` 的数据库确认维持站点约束
