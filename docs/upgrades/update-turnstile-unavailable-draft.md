---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!--
升级说明草稿（update-turnstile-unavailable 任务 5.1）。草稿，发版时定稿：由协调者改名为 <version>.md，补齐版本号、
previous 与日期，并把索引表中本草稿的「待发布」一行改为正式版本行。
breaking 为 true：@saas/auth 删除了 verifyTurnstile 导出（1.0 之前提升 MINOR）。
-->

## 概要

MINOR，不兼容（仅影响直接调用 `verifyTurnstile` 的自有代码）。**人机验证服务不可用时的错误语义**（OpenSpec `update-turnstile-unavailable`）。

服务端调用 Cloudflare Turnstile `siteverify` 原来没有超时，所有失败都返回 403 `TURNSTILE_FAILED`。
siteverify 挂起时注册请求会超过 2 分钟不返回；连不上时用户看到「人机验证失败」，重新验证也没用，日志里也看不出原因。本版本：

1. **8 秒超时**：`TURNSTILE_SITEVERIFY_TIMEOUT_MS = 8_000`，同一个 signal 覆盖请求与读取响应体。整条请求最坏约 8.5 s 返回。
2. **区分两类失败，仍然 fail closed**：只有 siteverify 返回 2xx 且 `success === true` 才放行。
   - 令牌被拒 → 403 `TURNSTILE_FAILED`（行为与提示不变）：令牌缺失、为空或超过 2048 字符（不调用 siteverify），
     以及 `success: false` 且错误码为 `invalid-input-response`、`timeout-or-duplicate`、`bad-request` 等（含未知错误码）；
   - 校验服务不可用 → **503 `TURNSTILE_UNAVAILABLE`**：超时、网络错误、非 2xx、响应不是 JSON 或 `success` 不是布尔值、
     `internal-error`，以及我方密钥缺失或无效（`missing-input-secret`、`invalid-input-secret`）。
   - 响应体只有 `code` 与 `message`，不带 Cloudflare 的 error-codes。
3. **日志**（`@saas/shared/log`）：不可用记 warn `turnstile.siteverify.unavailable`（`source`、`reason`、`httpStatus`、`durationMs`、`errorName`）；
   密钥配错记 error `turnstile.siteverify.misconfigured`（只带 `source` 与 `errorCodes`）。令牌被拒不新增日志。不记令牌、secret、IP 或异常 message。
4. **覆盖的入口**：Better Auth 认证入口（注册、各种登录、发验证码、找回密码、未登录发验证邮件）、
   等候名单与订阅表单（`/api/waitlist`、`/api/newsletter`）、studio 匿名举报（`/api/studio/reports`）。
5. **前端提示**：认证页按 code 显示新文案 `auth_error_turnstile_unavailable`；举报对话框新增结果 `unavailable`，
   显示 `studio_report_turnstile_unavailable`。两处都在失败后换新令牌，用户再提交时一定使用新令牌。
   等候名单 / 订阅表单（`GrowthForm`，英文界面）直接显示服务端 message
   `Human verification is temporarily unavailable. Please try again later.`。
6. **API 变更**：`@saas/auth` 删除返回布尔值的 `verifyTurnstile`，改为导出：
   - `requireTurnstile(secret, token, remoteIp, { source })`：失败时抛出 403 `TURNSTILE_FAILED` 或 503 `TURNSTILE_UNAVAILABLE` 的 `AppError`；
   - `checkTurnstile(secret, token, remoteIp, { source })`：返回 `{ outcome: 'passed' | 'rejected' | 'unavailable' | 'misconfigured' }`；
   - `turnstileFailed()`：调用前置条件不满足（如未配置密钥）时用的 403 `AppError`；
   - `TURNSTILE_SITEVERIFY_TIMEOUT_MS`。

   没有原地把 `verifyTurnstile` 改成返回对象，因为未更新的 `if (!(await verifyTurnstile(...)))` 会因对象恒为真而静默放行；
   删除后未更新的调用会在 typecheck 时报错。
7. **本地 e2e 夹具**（只在 e2e 专用 Vite 配置的 dev 服务器中存在，生产构建不含；`scripts/check-payment-runtime.mjs`
   禁止生产入口导入 `e2e/` 下的模块）：
   - 本地 e2e 不再真实请求 Cloudflare siteverify：主 e2e、disconnect、subject-chat 的 dev 服务器在 Worker 内拦截
     siteverify（`apps/web/e2e/siteverify-worker.ts`）。测试假令牌 `XXXX.DUMMY.TOKEN.XXXX` 通过，其他令牌返回 403，
     注册与登录结果不再受网络或代理影响。需要连真实 Turnstile 时设置 `E2E_REAL_TURNSTILE=1`。
   - 拦截器认得四个分支令牌（`e2e/turnstile.ts` 的 `SITEVERIFY_BRANCH_TOKENS`），用来在 e2e 里制造校验服务故障：
     `E2E.SITEVERIFY.HANG`（挂起到服务端 8 s 超时）、`NETWORK`（连接失败）、`HTTP500`（返回 500）、`REJECT`（令牌被拒）。
     `stubTurnstile(page, { tokens: [...] })` 让浏览器桩先依次发出这些令牌、每次 `reset()` 换下一个，用完后恢复假令牌。
     `auth.spec.ts` 用它覆盖了注册页的 503 / 403 提示与换新令牌后注册成功。
   - `siteverifyFixtureResults()` 的元素由布尔值扩展为「布尔值或分支名」（如 `'network'`）。
   - 本地 e2e 的 dev 服务器日志（含开发邮件日志）从 `/tmp/p1-phase-e2e-auth.log` 等共用路径移到本 checkout 的
     `apps/web/test-results/` 下：主套件写 `e2e-auth.log`，smoke、disconnect、subject-chat、stripe 各用自己的文件名。
     同一台机器上多个 checkout 并行跑 e2e 时，不会再读到彼此的验证码或覆盖彼此的日志。日志在下一次运行开始时清空。
     显式设置 `E2E_AUTH_LOG` 的用法不变。
   - 夹具 `register()` / `login()` 等会先断言认证接口返回 200，失败信息写明状态码和错误码（例如
     `sign-up 503 TURNSTILE_UNAVAILABLE`），或写明接口无响应。

   衍生项目自己写的用例如果依赖旧的 `/tmp` 日志路径，改为从 `e2e/server-log.ts` 的 `serverLogPath()` 取路径；
   自己的 e2e 用 Vite 配置若要拦截 siteverify，加入 `e2e/siteverify-fixture.ts` 的插件（参照 `e2e/local.vite.ts`）。

## 必须执行的动作

1. 自有代码中直接调用 `verifyTurnstile` 的，改为 `requireTurnstile`（失败抛 403/503 的 `AppError`）或 `checkTurnstile`（返回结果对象，只有 `outcome === 'passed'` 放行）。查找：`git grep -n verifyTurnstile -- apps packages plugins scripts`。模板内的调用点已全部改好，同步时如有冲突按模板版本处理：
   - `packages/auth/src/protection.ts`（`authProtection`，`source: 'auth'`，把 `AppError` 转成 Better Auth 的 `APIError`）；
   - `apps/web/src/features/growth/http.ts`（`source: 'growth'`）；
   - `plugins/studio/src/web/reports-http.ts`（`source: 'studio-report'`），deps 注入字段由 `verifyTurnstile` 改为 `checkTurnstile`；
   - `plugins/studio/test/reports.integration.test.ts`（注入改为返回 `{ outcome }` 的 `checkTurnstile`）。

## 配置变更

无。不新增配置项、模板开关或密钥；8 秒超时是代码常量。

新增文案键（en、zh 已提供）：`apps/web/messages/<locale>/auth-errors.json` 的 `auth_error_turnstile_unavailable`、
`plugins/studio/messages/<locale>/gallery.json` 的 `studio_report_turnstile_unavailable`。
语言多于 en/zh 的项目建议补齐译文；缺译文时运行时回退到默认语言，不阻断构建。参考译文：

| 语言 | `auth_error_turnstile_unavailable` | `studio_report_turnstile_unavailable` |
|---|---|---|
| es | La verificación humana no está disponible temporalmente. Inténtalo de nuevo en unos momentos. | La verificación humana no está disponible temporalmente y la denuncia no se envió. Inténtalo de nuevo más tarde. |
| ja | 人間確認が一時的に利用できません。しばらくしてから、もう一度お試しください。 | 人間確認が一時的に利用できないため、報告を送信できませんでした。しばらくしてから、もう一度お試しください。 |
| ko | 보안 확인을 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도해 주세요. | 보안 확인을 일시적으로 사용할 수 없어 신고가 전송되지 않았습니다. 잠시 후 다시 시도해 주세요. |
| zh-Hans | 验证服务暂时不可用，请稍后重试。 | 验证服务暂时不可用，举报没有提交成功，请稍后再试。 |
| zh-Hant | 驗證服務暫時無法使用，請稍後重試。 | 驗證服務暫時無法使用，檢舉沒有送出，請稍後再試。 |

## 数据库变更

无

## 部署顺序

无。部署后立即生效。

## 验证

1. `git grep -n verifyTurnstile -- apps packages plugins scripts` 无结果，`pnpm typecheck` 通过。
2. 启用 Turnstile 的环境用真实令牌完成一次注册，确认通过分支没有回退，日志里没有 `turnstile.siteverify.*` 事件。
3. 告警：仓库没有按状态码或 error 日志自动告警的规则。建议在 Workers Logs 或容器日志平台上按
   `event=turnstile.siteverify.misconfigured`（`level=error`）配置告警，用于发现密钥配错；按 `turnstile.siteverify.*` 检索不可用记录。
4. 自托管（Node）部署：服务器需要能访问 `https://challenges.cloudflare.com`。出口不稳定时用户会看到「验证服务暂时不可用」，
   容器日志里按 `turnstile.siteverify.unavailable` 检索，`reason=timeout` 且 `durationMs` 接近 8000 表示出口持续慢于 8 s。

衍生项目：

- **xuanxue-saas**（Cloudflare，Turnstile 开启，含 studio 插件）：2026-12-03 核对，项目自有代码没有直接调用 `verifyTurnstile`，
  只有模板自带的 growth 文件在调用，随同步更新即可。建议为 es、ja、ko、zh-Hans、zh-Hant 补两条译文（见上表）。
- **product-res**（自托管，Turnstile 关闭）：行为不变，没有必须执行的动作。

## 回滚

回退代码即可，没有数据或配置变化；旧代码回到「所有失败一律 403、siteverify 无超时」。

## 已知问题

- 自托管出口持续慢于 8 s 的部署会稳定返回 503；先按日志的 `durationMs` 确认，必要时再评估是否调整常量。
- 服务中断期间用户每次重试都会消耗认证入口的 IP 额度（每 IP 每分钟 10 次，之后 429）；等候名单 / 订阅表单同时消耗邮箱额度。
- Cloudflare 将来新增的未知错误码默认按令牌被拒（403）处理，仍然 fail closed，最坏是提示不够准确。
