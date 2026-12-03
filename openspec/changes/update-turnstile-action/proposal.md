## Why

各人机验证入口的前端已经在渲染 Turnstile 小组件时传了动作名（action），但服务端只看 siteverify 的 `success`。在一个入口（例如等候名单表单）拿到的令牌可以拿去调用另一个入口（例如注册），动作名形同虚设。Cloudflare 服务端校验文档建议在指定了 action 时核对它（「Validate the action and hostname when specified」）。

## What Changes

- 服务端核对 siteverify 返回的 `action`：每个入口固定一个动作名，返回的 `action` 与之不同或缺失时按「令牌被拒」处理（403 `TURNSTILE_FAILED`，不记日志）。
- 唯一例外：使用 Cloudflare 官方「始终通过」测试 secret（`1x0000000000000000000000000000000AA`）且响应不含 `action` 时不核对——测试 secret 的成功响应本来就没有这个字段（官方文档写明，已实测）。判断依据是我方配置的 secret，不是响应里的字段。
- 动作名集中定义在 `packages/auth/src/turnstile-actions.ts`（`TURNSTILE_ACTIONS`）；认证接口按路径对应（`AUTH_TURNSTILE_ACTIONS`）。
- **BREAKING（仅影响直接调用的代码）**：
  - `checkTurnstile` / `requireTurnstile` 的 options 新增必填 `expectedAction`；
  - 前端 `useTurnstile(siteKey, action)` 的 `action` 改为必填，类型为 `TurnstileAction`。
  衍生项目自有的人机验证入口会在 typecheck 时报错，按报错补上动作名。
- 新增守卫测试 `apps/web/src/features/auth/turnstile-actions.scan.test.ts`：扫描全部 `useTurnstile` 调用与服务端校验调用，前端传的动作名与服务端期望的不一致、新入口未登记时报错并写明怎么改。
- 不核对 hostname，不新增观察日志。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `user-auth`：新增「人机验证动作名核对」要求，覆盖认证入口、等候名单与订阅表单、studio 匿名举报（三者共用同一判定函数）。

## Impact

- 代码：`packages/auth/src/{turnstile-actions,protection,index}.ts`、`packages/auth/package.json`（新增 `./turnstile-actions` 导出）、`apps/web/src/features/auth/turnstile.tsx`、`apps/web/src/features/growth/http.ts`、`plugins/studio/src/web/reports-http.ts`。
- 测试：`packages/auth/src/turnstile.test.ts`、`packages/auth/test/protection.test.ts`、`apps/web/test/growth.test.ts`、`plugins/studio/test/reports.integration.test.ts`、新增扫描测试。
- 文档：`docs/04-auth-and-tenancy.md` §1、`docs/third-party.md`。
- 行为：本地、CI 与 staging 使用测试 secret，行为不变；生产只有动作名与入口不符的令牌会被拒。模板自带的所有入口前端已传对应动作名。
- 衍生项目：经 template-sync 采纳；自有的 Turnstile 入口需要补动作名（typecheck 会指出）。product-res 关闭了 Turnstile，行为不变。
- 不涉及数据库迁移、配置项或密钥。
