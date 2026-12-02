## Why

服务端调用 Cloudflare Turnstile `siteverify` 时没有超时，出错也不记日志。网络错误、超时、非 2xx 和「令牌被拒」全部返回同一个 403 `TURNSTILE_FAILED`，提示用户「人机验证失败，请完成验证后重试」。
2026-12-03 的本地 e2e 调查（`~/.claude/codex-specs/saas-template/investigate/e2e-register-load-report.md` §2、§6.2）复现了两种后果：

- siteverify 一直不响应时，注册请求超过 2 分钟不返回，按钮一直停在「Creating account…」；
- siteverify 连不上时，用户看到「人机验证失败」，但重新完成验证也没用，运维从日志也看不出原因。

自托管（Node）部署到 `challenges.cloudflare.com` 的出口不稳定时，真实用户的注册、登录、发验证码、找回密码、等候名单/订阅表单和匿名举报都会遇到这个问题。

## What Changes

- siteverify 请求加 8 秒超时。
- 区分两类失败，任何情况下都不放行（fail closed 不变）：
  - **验证服务不可用**：超时、网络错误、非 2xx、响应无法解析、Cloudflare 返回 `internal-error`，以及我方密钥缺失或无效（`missing-input-secret`、`invalid-input-secret`）。返回 **503 `TURNSTILE_UNAVAILABLE`**，提示「验证服务暂时不可用，请稍后重试」。
  - **令牌被拒**：其余 `success: false`，仍返回 403 `TURNSTILE_FAILED`。
- 不可用时用 `@saas/shared/log` 记一条 warn `turnstile.siteverify.unavailable`，字段包括入口、原因、耗时、HTTP 状态和异常名，不含令牌、secret 或 IP。密钥配错时改记 error `turnstile.siteverify.misconfigured`，只带 error-codes 和入口。令牌被拒不新增日志。
- 所有调用 siteverify 的入口都采用同一套语义，各前端显示新的提示，并在用户重试时换新令牌：
  - Better Auth 认证入口：注册、各种登录、发验证码、找回密码、未登录发验证邮件；
  - 等候名单/订阅收集表单；
  - studio 匿名举报。
- **BREAKING（仅影响直接调用的代码）**：`@saas/auth` 不再导出返回布尔值的 `verifyTurnstile`，改为导出：
  - `requireTurnstile`：失败时抛出 403 或 503 的 `AppError`；
  - `checkTurnstile`：返回带分类的结果。

  直接调用旧函数的自有代码会在 typecheck 时报错，不会悄悄放行。
- 新增文案键 `auth_error_turnstile_unavailable`、`studio_report_turnstile_unavailable`（en、zh）。同步更新 `docs/04-auth-and-tenancy.md` §1，并写一篇升级说明。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `user-auth`：「认证入口防刷」增加以下内容：
  - siteverify 有超时上限；
  - 验证服务不可用与令牌被拒分开返回错误码；
  - 两种情况都 fail closed；
  - 不可用时记录日志。
- `content-moderation`：「举报」的匿名人机验证区分「验证服务不可用」和「验证失败」。
- `waitlist`：「加入等候名单」的人机验证区分两类失败。`newsletter` 的订阅表单走同一个接口实现，规格里没有写人机验证要求，所以不单独写 delta，由本 change 的测试覆盖。

## Impact

- 代码：
  - `packages/auth/src/protection.ts`（含导出）、`packages/auth/src/index.ts`；
  - `apps/web/src/features/growth/http.ts`、`apps/web/src/features/auth/errors.ts`；
  - `plugins/studio/src/web/reports-http.ts`、`plugins/studio/src/web/gallery/report-dialog.tsx`。
- 文案：`apps/web/messages/{en,zh}/auth-errors.json`、`plugins/studio/messages/{en,zh}/gallery.json`。
- 测试：
  - `packages/auth/test/protection.test.ts`；
  - `apps/web/test/growth.test.ts`；
  - studio 的 `reports-http` 与 `gallery-ui` 测试；
  - `apps/web/src/features/auth/errors.test.ts`；
  - e2e 夹具。
- 接口：上述入口新增 503 响应，错误体格式不变（`{ code, message }` 或 `{ error: { code, message } }`）。
- 文档：`docs/04-auth-and-tenancy.md` §1、`docs/third-party.md`（Turnstile 一行的「上次核对」），并在 `docs/upgrades/` 新增一篇。
- 衍生项目：经 template-sync 采纳。语言多于 en/zh 的项目（如 xuanxue-saas）需要补两条译文；缺译文时运行时回退到默认语言，不会阻断构建。product-res 关闭了 Turnstile，行为不变。
- 不涉及数据库迁移、配置项或密钥。
