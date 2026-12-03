# Tasks: update-turnstile-action

- 小改动，单个 PR 完成。验收方式标注：〔本地〕〔生产〕。

## 1. 服务端核对

- [x] 1.1 新增 `packages/auth/src/turnstile-actions.ts`（`TURNSTILE_ACTIONS`、`TurnstileAction`）与包导出 `./turnstile-actions`；`checkTurnstile` / `requireTurnstile` 增加必填 `expectedAction`，按 design D1、D2 判定；`authProtection` 按 `AUTH_TURNSTILE_ACTIONS` 取期望值。〔本地〕`pnpm typecheck` 通过。
- [x] 1.2 growth（`expectedAction: feature`）与 studio 举报（`'studio_report'`）传入期望值。〔本地〕growth 与 studio 举报集成测试通过。
- [x] 1.3 单元与集成用例：生产 secret 下动作名一致放行（不误拒绝）；动作名属于别的入口、为空、缺失、非字符串、响应自称测试 key 时拒绝（不误跳过）；测试 secret 不含 action 时放行、含不符 action 时拒绝；认证接口拿别的入口令牌被拒且不建用户、不发邮件；growth 两个表单不能互用令牌。〔本地〕`packages/auth` 的 turnstile 与 protection 测试、`apps/web/test/growth.test.ts`、studio 举报集成测试通过。

## 2. 前端与守卫

- [x] 2.1 `useTurnstile` 的 `action` 改为必填 `TurnstileAction`。〔本地〕`pnpm typecheck` 通过，现有调用点无需改动。
- [x] 2.2 新增扫描测试 `apps/web/src/features/auth/turnstile-actions.scan.test.ts`（design D5）。〔本地〕通过；把登录页 `sign-in` 改成 `sign-up` 时失败并给出改法。

## 3. 文档

- [x] 3.1 更新 `docs/04-auth-and-tenancy.md` §1 防刷第 2 条与本地测试说明、`docs/third-party.md` Turnstile 核对记录。〔本地〕`pnpm check` 通过。

## 4. 上线验收

- [ ] 4.1 〔生产〕衍生项目同步并上生产后，在生产注册页完成一次注册（或其他入口提交一次），确认不被 403 拒绝。（归档时未完成：模板本身没有生产实例，随衍生项目同步上线后验收，协调者 2026-12-03 安排归档）
