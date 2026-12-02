# Tasks: update-turnstile-unavailable

- 第 1 组完成后，第 2、3 组可以并行；第 4 组依赖第 1 组，以及另一个为主 e2e 加 siteverify 拦截的 PR 合并。
- 验收方式标注：〔本地〕〔staging〕。
- 分类、状态码与文案以 design.md 的 D2、D3、D6 为准。

## 1. 服务端判定与日志（packages/auth，Claude：涉及 fail closed 语义）

- [ ] 1.1 修改 `packages/auth/src/protection.ts`：
  - 新增 `TURNSTILE_SITEVERIFY_TIMEOUT_MS = 8_000`；
  - 新增 `checkTurnstile`：按 D2 返回四类结果，同一个 `AbortSignal` 覆盖请求和读取响应体，令牌缺失、为空或超过 2048 字符时直接判为 `rejected`；
  - 新增 `requireTurnstile`：非 `passed` 时抛 403 `TURNSTILE_FAILED` 或 503 `TURNSTILE_UNAVAILABLE` 的 `AppError`；
  - 不可用记 warn `turnstile.siteverify.unavailable`（字段：`source`、`reason`、`httpStatus`、`durationMs`、`errorName`）；密钥配错记 error `turnstile.siteverify.misconfigured`（字段：`source`、`errorCodes`）；
  - 删除 `verifyTurnstile`，`packages/auth/src/index.ts` 改为导出 `checkTurnstile`、`requireTurnstile`。

  〔本地〕`pnpm typecheck` 通过，且仓库内没有遗留的 `verifyTurnstile` 引用（`git grep verifyTurnstile` 只在升级说明中出现）。
- [ ] 1.2 修改 `authProtection`：改用 `requireTurnstile`（`source: 'auth'`），把 `AppError` 转成 `APIError`：403 → `FORBIDDEN`，503 → `SERVICE_UNAVAILABLE`，code 与 message 不变。〔本地〕现有 `packages/auth/test/protection.test.ts` 中令牌缺失、令牌无效、令牌通过的用例保持通过。
- [ ] 1.3 在 `packages/auth/test/protection.test.ts` 按 design D7 补用例：
  - 超时（注入 `timeoutMs`）、网络错误（替换原来断言 403 的用例）、非 2xx（500、429）、`success:false`；
  - `internal-error`、`invalid-input-secret`、非 JSON 或非布尔的 `success`、超长令牌；
  - 所有失败分支都断言：不创建用户、不发邮件、不消耗邮箱额度，日志的分类与字段正确，序列化后的日志不含令牌、secret、IP。

  〔本地〕`pnpm --filter @saas/auth test` 通过。
- [ ] 1.4 更新 `docs/04-auth-and-tenancy.md` §1「防刷」第 2 条：写明 8 s 超时、403 与 503 的划分、两个日志事件名，以及可以按 `event=turnstile.siteverify.misconfigured` 配置告警。更新 `docs/third-party.md` 中 Turnstile 一行的「上次核对」，并注明核对的官方页面。〔本地〕`pnpm check` 通过。

## 2. growth 与 studio 服务端（依赖第 1 组）

- [ ] 2.1 `apps/web/src/features/growth/http.ts` 改用 `requireTurnstile`（`source: 'growth'`）。`TURNSTILE_SECRET_KEY` 缺失时仍回 403，与现状相同，因为这时根本没有调用 siteverify。在 `apps/web/test/growth.test.ts` 增加用例：不可用 → 503 加英文 message，被拒 → 403。〔本地〕growth 测试通过。
- [ ] 2.2 `plugins/studio/src/web/reports-http.ts`：deps 注入字段由 `verifyTurnstile` 改为 `checkTurnstile`，判定改用 `requireTurnstile`（`source: 'studio-report'`）。在 `plugins/studio/test/reports.integration.test.ts` 改写注入，并增加用例：不可用 → 503 且不计入举报。〔本地〕studio 集成测试通过（需要隔离测试库）。

## 3. 前端与文案（依赖第 1 组；可以和第 2 组并行）

- [ ] 3.1 `AUTH_ERROR_MESSAGES` 增加 `TURNSTILE_UNAVAILABLE`。在 `apps/web/messages/{en,zh}/auth-errors.json` 增加 `auth_error_turnstile_unavailable`，译文按 D6。在 `apps/web/src/features/auth/errors.test.ts` 增加 503 映射用例。〔本地〕`pnpm typecheck`（生成文案）与该测试通过。
- [ ] 3.2 `report-dialog.tsx` 的 `reportOutcome` 增加 `unavailable`（503 `TURNSTILE_UNAVAILABLE`），显示 `studio_report_turnstile_unavailable` 并换新令牌；已登录时与 `turnstile` 一样走 `onSessionLost`。在 `plugins/studio/messages/{en,zh}/gallery.json` 增加该键。在 `gallery-ui.test.tsx` 增加映射、提示和已登录分支的用例。〔本地〕studio 前端测试通过。

## 4. e2e（依赖第 1–3 组，以及主 e2e 的 siteverify 拦截 PR 合并）

- [ ] 4.1 在主 e2e 的 siteverify 拦截器里增加分支令牌 `E2E.SITEVERIFY.HANG`、`NETWORK`、`HTTP500`、`REJECT`，行为按 D7；HANG 遵从 `init.signal`。让 `stubTurnstile(page, { token })` 第一次回调指定令牌，`reset()` 后恢复为通过令牌。〔本地〕现有 e2e 不受影响：`auth.spec.ts`、`smoke.spec.ts` 通过。
- [ ] 4.2 在 `apps/web/e2e/auth.spec.ts` 增加两个注册用例，按 D7 断言：
  - NETWORK 与 HTTP500 → 503，显示不可用文案，按钮恢复；REJECT → 403，显示原文案；之后用新令牌注册成功；
  - HANG → 9 s 内得到 503。

  〔本地〕经 heavy.sh 运行这两个用例通过，证据写入 `EVIDENCE_DIR`。

## 5. 发布与集成验证

- [ ] 5.1 新增 `docs/upgrades/<版本>.md`，`breaking: true`，原因是删除了 `verifyTurnstile` 导出。内容按 design「Migration Plan」写：
  - 必须执行的动作，以及模板内所有调用点；
  - 衍生项目补译文的建议（附 D6 的译文表）；
  - 自托管的出口要求和日志检索方式。

  同时更新升级索引。〔本地〕`template-release.mjs check` 通过。
- [ ] 5.2 全量检查。〔本地〕`pnpm check`、`pnpm typecheck`、`pnpm check:deps`、`pnpm test` 通过。
- [ ] 5.3 合并后在 staging 用真实令牌完成一次注册冒烟，确认通过分支没有回退，且日志里没有出现 `turnstile.siteverify.*` 事件。〔staging〕结果写入私有证据库。
