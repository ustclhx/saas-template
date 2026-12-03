# Design

## Context

- 前端：`apps/web/src/features/auth/turnstile.tsx` 的 `useTurnstile(siteKey, action?)` 把 `action` 传给 `turnstile.render`。调用点（main a4197077，2026-12-03 `git grep useTurnstile`）：
  - `routes/(auth)/register.tsx` `sign-up`；`routes/(auth)/login.tsx` `sign-in`、`send-otp`、`sign-in-otp`、`magic-link`；`routes/(auth)/forgot-password.tsx` `reset-password`；
  - `features/growth/forms.tsx` 传 `feature`（`waitlist` / `newsletter`）；
  - `plugins/studio/src/web/gallery/report-dialog.tsx` `studio_report`。
- 服务端：`packages/auth/src/protection.ts` 的 `checkTurnstile` 只看 `success`。调用方三处：`authProtection`（认证接口）、`apps/web/src/features/growth/http.ts`、`plugins/studio/src/web/reports-http.ts`。
- 受 Turnstile 保护的认证接口 9 个（`PROTECTED_AUTH_PATHS`）。其中 `/forget-password/email-otp`、`/email-otp/request-password-reset` 没有页面调用；`/send-verification-email` 只在已登录时由页面调用（免 Turnstile）。
- 本地、CI、staging 使用官方测试 site key 与测试 secret；生产使用真实 key。

## Goals / Non-Goals

**Goals:** 生产环境下每个入口只接受为它签发的令牌；本地与 staging 的测试 key 继续可用；前后端动作名不一致在合并前被测试拦住。

**Non-Goals:** 核对 hostname；为动作名不符新增日志或指标；改动任何入口的其他行为。

## Decisions

### D1 核对什么

siteverify 返回 `success: true` 后，`action` 必须严格等于该入口的期望值才放行。不符、缺失、类型不对都返回 `rejected`（403 `TURNSTILE_FAILED`），与令牌被拒相同、不记日志。

### D2 测试 secret 下何时跳过（核实结果）

- 官方文档（[Testing](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)，2026-12-03 核对）：「A successful validation with a test secret key always returns `example.com` as the `hostname`, and the response does not include `action` or `cdata`.」并建议用真实 key 测试 action 核对。
- 实际调用（2026-12-03，假令牌 `XXXX.DUMMY.TOKEN.XXXX`）：
  - `1x…AA`：`{"challenge_ts":"…","error-codes":[],"hostname":"example.com","metadata":{"result_with_testing_key":true},"success":true}`——没有 `action`；
  - `2x…AA`：`success: false`，`invalid-input-response`；`3x…AA`：`success: false`，`timeout-or-duplicate`。
- 判断条件：**我方配置的 secret 等于 `1x0000000000000000000000000000000AA`，且响应不含 `action` 字段**，才不核对。
  - 看 secret 而不看响应里的 `metadata.result_with_testing_key`：secret 由我方配置、确定；响应字段文档未写明，不作为放行依据。
  - 响应含 `action` 时即使是测试 secret 也照常核对（目前不会出现，出现时不放宽）。
  - 生产误用测试 secret 时 Turnstile 本来就形同关闭，不在本 change 处理。

### D3 动作名的定义与对应

- `TURNSTILE_ACTIONS`（`packages/auth/src/turnstile-actions.ts`，无依赖，经 `@saas/auth/turnstile-actions` 供浏览器代码只引入类型）：`sign-up`、`sign-in`、`send-otp`、`sign-in-otp`、`magic-link`、`reset-password`、`verify-email`、`waitlist`、`newsletter`、`studio_report`。沿用前端现有取值，不改名，避免生产 Turnstile 分析数据断档。
- 认证接口：`AUTH_TURNSTILE_ACTIONS` 按路径对应，类型上要求覆盖 `PROTECTED_AUTH_PATHS` 每一项。三个找回密码接口共用 `reset-password`；`/send-verification-email` 用 `verify-email`（当前无匿名页面，匿名调用必须带这个动作名的令牌）。
- growth 服务端以 `feature` 作为期望值，studio 举报为 `studio_report`。

### D4 接口

```ts
// @saas/auth
export const TURNSTILE_ACTIONS: readonly [...]
export type TurnstileAction = (typeof TURNSTILE_ACTIONS)[number]
export const AUTH_TURNSTILE_ACTIONS: Record<ProtectedAuthPath, TurnstileAction>
interface CheckTurnstileOptions { source; expectedAction: TurnstileAction; fetch?; timeoutMs? }
// apps/web
function useTurnstile(siteKey: string | null, action: TurnstileAction): TurnstileState
```

### D5 守卫

- 类型：`useTurnstile` 的 `action` 与 `expectedAction` 必填且限定为 `TurnstileAction`，漏传或拼错在 typecheck 报错。
- 扫描测试 `apps/web/src/features/auth/turnstile-actions.scan.test.ts`（对照「动作名合法但用错入口」，类型查不出）：
  - 认证表单：同一组件里调用的 authClient 方法 → 接口路径 → `AUTH_TURNSTILE_ACTIONS`，与 `useTurnstile` 的动作名比对；
  - 非认证入口：登记表 `OTHER_ENTRIES`（前端文件、服务端文件、动作名），服务端文件须含同样的 `expectedAction`；
  - 服务端出现 `requireTurnstile(` / `checkTurnstile(` 的文件必须已登记；
  - 每个服务端期望的动作名都有前端在用，`verify-email` 在 `SERVER_ONLY` 说明原因。
  - 报错信息写明三步改法。

## Risks / Trade-offs

- 本地与 staging 用 `1x…AA` 测试 secret，其成功响应不含 `action`，按 D2 免核对（响应若带 `action` 仍核对），所以动作名写错在这两处看不出来 → 由单元测试（生产 secret 的放行与拒绝两头）、认证集成测试与扫描测试覆盖；上线后生产冒烟注册一次即可确认。
- 衍生项目若有未传动作名的自有入口，同步后 typecheck 失败而不是生产静默 403。

## Rollback

回退本 PR 即可；无数据或配置变更。
