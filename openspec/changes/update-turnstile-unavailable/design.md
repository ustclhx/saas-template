# Design

## Context

动机见 proposal.md「Why」。下面只列与做法有关的现状（main 3c18a924，2026-12-03 核对）。

- `packages/auth/src/protection.ts` 的 `verifyTurnstile(secret, token, remoteIp): Promise<boolean>`：
  - `fetch` 没有 `signal`；
  - `!res.ok`、异常、`success !== true` 一律返回 `false`；
  - `catch {}` 不记日志。
- siteverify 一共有三个调用方：
  1. Better Auth 插件 `authProtection`（同一文件）。顺序是：IP 限流 → Turnstile → 邮箱限流。失败时抛 `APIError FORBIDDEN`，code 为 `TURNSTILE_FAILED`。同一个中间件里，限流后端不可用已经会转成 `APIError SERVICE_UNAVAILABLE`（503，code `CACHE_UNAVAILABLE`）。
  2. `apps/web/src/features/growth/http.ts` 的 `submitGrowth`，处理 `/api/waitlist`、`/api/newsletter`。顺序是：IP 限流 → 邮箱限流 → Turnstile。失败时抛 `AppError('TURNSTILE_FAILED', 403)`。
  3. `plugins/studio/src/web/reports-http.ts` 的 `handleStudioReport`，只在未登录时校验。顺序是：IP 限流 → 校验正文 → Turnstile。`verifyTurnstile` 可以经 deps 注入，测试靠这一点替换它。
- `AppError` 对 `expose: true` 的 503 保留 code（`toErrorResponse`），前端可以按 code 选择文案。
- 请求日志：每个请求输出一行 `http.request`，级别为 info，带 `status` 和 `durationMs`；只有抛出的异常才记 error 级别。
- 告警现状：
  - 仓库里**没有按 HTTP 状态统计的告警规则**。
  - Sentry 只上报未处理的异常，已经返回的 4xx/5xx 响应不会成为事件。
  - 外部探活只看 `/health`。
  - 运维能检索的是 Workers Logs 或容器日志中的 `level`、`event` 和 `http.request.status`。

## Goals / Non-Goals

**Goals:**

- siteverify 的等待时间有上限，所有入口都在可预期的时间内返回。
- 「服务不可用」和「令牌被拒」可以从错误码、文案和日志三方面区分开，并且仍然 fail closed。
- 三个入口共用同一个判定函数，保证语义一致。

**Non-Goals:**

- 不做服务端自动重试（也不用 `idempotency_key`），由用户换新令牌后手动重试。理由见 D2。
- 不给客户端请求加超时（理由见 D1），前端也不自动重试。
- 不新增 `action` / `hostname` 校验，不支持中国大陆专用端点 `challenges.cloudflare-cn.com`。前者是另一项加固；后者要求后端出口在中国大陆，属于新部署形态。
- 不修改 e2e 夹具的基础拦截。那一部分由另一个进行中的 PR 负责（见 D7）。本 change 只在它的基础上增加分支令牌。
- `GrowthForm` 至今是硬编码英文、直接显示服务端 `message`，本 change 不为它做多语言。

## Decisions

### D1 超时取 8 秒，两种运行时共用一个常量

在 `protection.ts` 定义常量 `TURNSTILE_SITEVERIFY_TIMEOUT_MS = 8_000`，用 `AbortSignal.timeout()` 生成 signal。同一个 signal 同时覆盖 `fetch` 和读取响应体（`res.json()`），避免响应头先到、响应体挂起。仓库已经在 `fal.ts`、`work-invalidation.ts` 等多处这样用，Workers 与 Node 都支持。

这个值不做成运行时设置，也不放进模板开关：它是对外部依赖的保护，不是业务参数。三层配置都不需要再加一项。以后如果 warn 日志显示超时很多，再调整常量。

**依据**

1. **Cloudflare 官方文档**：[Server-side validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)，2026-12-03 核对。
   - 「Best practices → Performance」要求 “Set reasonable timeouts. Do not wait indefinitely for Siteverify responses”，同时要求 “Monitor your API latency”。
   - 文档**没有给出 siteverify 的延迟 SLO 或建议的超时值**。示例代码取 10 秒：JS `TurnstileValidator` 默认 `timeout = 10000`，Python `timeout=10`，PHP 连接 5 秒、总计 10 秒。
   - 令牌有效期 300 秒、只能使用一次。重复校验在首次成功 5 秒后至少有 99% 会被拒绝（`timeout-or-duplicate`）。
2. **实测**（调查报告 §4，本机经代理）：
   - 复用 TLS 连接时约 170 ms；新建连接合计约 0.85–1 s。
   - 拥塞时出现过 7.6 s 但最终成功的长尾。
   - 代理拨号失败在 5.0 s 断开。

   取 8 秒可以保住 7.6 s 的成功长尾；5 秒会把这类慢而可用的出口误判成不可用，自托管且出口在境外绕行时尤其明显。
3. **与整条请求链的关系**：认证请求中 siteverify 以外的部分在负载 55–60 时不超过 0.45 s，所以最坏情况下整条请求约 8.5 s 返回。
   - e2e 的 `register()` 对 URL 最多等 15 秒，余量足够。
   - 取 10 秒时最坏约 10.5 s，留给用户和 e2e 的余量更小，而相比 8 秒也保不住更多实测中的请求。
   - 下游各层的超时都远大于 8 秒，因此应用自己的超时是实际生效的上限：

   | 下游层 | 超时 |
   |---|---|
   | Cloudflare 边缘（橙云 / Tunnel），首字节 | 100 s（524） |
   | Node undici 连接 | 10 s |
   | Node undici 响应头 / 响应体 | 300 s |
   | Node http server `requestTimeout` | 300 s |

**Workers 与 Node 的差别**

| | Cloudflare Workers | Node（自托管） |
|---|---|---|
| 没有超时时 | 子请求没有单独的时间上限，客户端连着就一直等（[Workers limits → Duration / Subrequests](https://developers.cloudflare.com/workers/platform/limits/)，2026-12-03 核对）。等待不计 CPU 时间。客户端断开后，这次调用的任务可能被取消 | undici 默认连接 10 s、响应头 300 s、响应体 300 s（[undici Client](https://github.com/nodejs/undici/blob/main/docs/docs/api/Client.md)，2026-12-03 核对）。客户端断开**不会**取消服务端的 fetch，连接和内存会一直占用到 undici 超时 |
| 出问题的概率 | 低（siteverify 在 Cloudflare 网络内） | 取决于服务器到 `challenges.cloudflare.com` 的出口，境内主机或代理链路会间歇失败 |
| 加上 8 s 后 | 用户最多等约 8.5 s，然后看到明确提示 | 同左；此外每个挂起的请求最多占用 8 s，不会再占用 300 s |

**与前端的关系**

- 各入口的提交按钮在请求期间显示 pending 文字并禁用（`SubmitButton` 或 `busy`），请求返回后恢复。服务端超时决定了按钮最多禁用多久。
- 客户端请求本身没有超时：Better Auth 客户端设了 `disableDefaultFetchPlugins`，没有重试；growth 和 studio 用的是普通 `fetch`。本 change 不加客户端超时：服务端已经保证 8 s 左右一定返回；客户端超时如果更短，会在服务端还没下结论时误报，如果更长又没有意义。

### D2 结果分为四类，只有「通过」放行

新增 `checkTurnstile(secret, token, remoteIp, options?)`，返回带分类的结果：

| 分类 | 条件 | 对外 | 日志 |
|---|---|---|---|
| `passed` | HTTP 2xx，JSON 的 `success === true` | 放行 | 无 |
| `rejected` | HTTP 2xx，`success === false`，error-codes 不含下面两行的码（如 `invalid-input-response`、`timeout-or-duplicate`、`bad-request`、`missing-input-response`，或没有 error-codes）；调用前发现令牌缺失、为空或超过 2048 字符时也归入此类，且不调用 siteverify | 403 `TURNSTILE_FAILED` | 不新增（`http.request` 已有一行 403） |
| `unavailable` | 超时（`AbortSignal` 触发）、网络异常、非 2xx、响应体不是 JSON 或 `success` 不是布尔值、error-codes 含 `internal-error` | 503 `TURNSTILE_UNAVAILABLE` | warn `turnstile.siteverify.unavailable` |
| `misconfigured` | error-codes 含 `missing-input-secret` 或 `invalid-input-secret` | 503 `TURNSTILE_UNAVAILABLE` | error `turnstile.siteverify.misconfigured` |

- 判定优先级：`misconfigured` > `unavailable`（`internal-error`）> `rejected`。
- 令牌长度上限 2048 取自官方文档的 Token characteristics。超长令牌由调用方完全控制，提前拒绝可以省一次子请求，并且确保它落在 403 分支。
- `requireTurnstile(...)` 在 `checkTurnstile` 的基础上，对非 `passed` 的结果抛出 `AppError`：
  - 403 `TURNSTILE_FAILED`，message 为 `Human verification failed`；
  - 503 `TURNSTILE_UNAVAILABLE`，message 为 `Human verification is temporarily unavailable. Please try again later.`。

  growth 和 studio 直接用它。`authProtection` 捕获这个 `AppError`，再转成 Better Auth 的 `APIError`（`FORBIDDEN` / `SERVICE_UNAVAILABLE`，code 与 message 不变），做法与现有 `allow()` 处理限流 503 一样。
- `checkTurnstile` 的 `options` 只给测试用，可以注入 `fetch` 和 `timeoutMs`。业务调用方不传，使用默认值。

**`internal-error` 归入不可用**（协调者 2026-12-03 确认）：Cloudflare 文档对它的处理是 “Retry the request”，属于 Cloudflare 侧故障，换新令牌重试可能恢复。

**我方密钥配错：两种做法**（协调者 2026-12-03 选 B，供审阅）：

| | A：对用户回 403 `TURNSTILE_FAILED`，记 warn | **B：对用户回 503 `TURNSTILE_UNAVAILABLE`，记 error（选用）** |
|---|---|---|
| 用户看到 | 「人机验证失败，请完成验证后重试」：误导用户以为是自己的问题，重新验证也不会好 | 「验证服务暂时不可用，请稍后重试」：至少不把问题归到用户身上 |
| 运维发现 | 只有 warn 日志，与正常的令牌被拒混在 4xx 里 | error 级别日志加 5xx 状态。按 `level=error` 检索或配置平台告警时能立刻看到。注意：仓库目前没有按状态码或 error 日志自动告警的规则（见 Context），在 Workers Logs、容器日志或运维自己的告警上能看到 |
| 安全 | fail closed | fail closed；密钥只由我方控制，攻击者无法触发这一分支 |

两者都只记 error-codes，不记 secret。

**不做服务端重试**：每次重试都要再等一轮超时，最坏会超出前端可以接受的时长。如果第一次其实已经核销了令牌，同一令牌重试还会得到 `timeout-or-duplicate`；要做重试就必须引入 `idempotency_key`。用户手动重试时前端已经会换新令牌，路径更简单。

### D3 状态码用 503

| 候选 | 语义 | 限流计数 | 监控 / 日志 | 前端重试 | CDN / 代理 |
|---|---|---|---|---|---|
| 403（现状） | 客户端无权限 | 与状态码无关（见下） | 落在 4xx，和真正的令牌被拒、爬虫混在一起，看不出依赖故障 | 文案让用户重做验证，但没用 | 无影响 |
| 502 | 网关从上游收到无效响应 | 同上 | Caddy、Nginx、Cloudflare 自己也会产生 502，看日志时难以区分是应用还是代理的问题 | 同 503 | 与代理自身的故障混淆 |
| 504 | 网关等待上游超时 | 同上 | 只对应超时一个分支；与代理产生的 504、Cloudflare 的 524 混淆 | 同 503 | 同 502 |
| **503（选用）** | 服务暂时不可用，稍后重试 | 同上 | 落在 5xx，表示依赖故障；与同一中间件已有的 `CACHE_UNAVAILABLE` 一致 | 前端按 code 显示文案，用户手动重试 | POST 响应不被缓存；503 也不在启发式可缓存的状态码里 |

- **限流计数**：计数在发起请求时就发生，与响应状态码无关。
  - 认证入口：IP 额度在 Turnstile 之前扣减，邮箱额度在之后。所以不可用时只扣 IP 额度，与今天的 403 相同。
  - growth：IP 和邮箱额度都在 Turnstile 之前扣减。
  - studio：IP 额度在 Turnstile 之前扣减。

  服务中断期间，用户反复重试最多 10 次/分钟/IP（`RL_AUTH`），之后得到 429。这同时限制了打到 siteverify 的请求量，可以接受。
- **监控**：`http.request` 行的 `status: 503` 加上 warn/error 事件，可以按 event 名检索。503 不是异常，不会进 Sentry，这与现状一致。
- **不加 `Retry-After`**：浏览器不会据此自动重试 POST。同一中间件里现有的 503 也没有加，保持一致。
- **不选 429**：429 表示调用方自己太频繁，会被前端显示成「尝试次数过多」，而且 `authErrorMessage` 对所有 429 一律显示限流文案。

### D4 入口清单与前端提示

所有前端在任何失败后都已经调用 `turnstile.reset()` 换新令牌：

- `useAuthRequest` 在 `finally` 里调用；
- `GrowthForm` 在 `finally` 里调用；
- 举报对话框在 `result !== 'ok'` 和 `catch` 里调用。

新令牌就绪前提交按钮保持禁用（`!turnstile.ready`），因此「重试」就是等小组件重新出令牌后再点一次，**一定会使用新令牌**。必须换新令牌，是因为超时发生时 siteverify 可能已经核销了旧令牌；再用旧令牌会得到 `timeout-or-duplicate`（403）。

**Better Auth 认证入口**（`authProtection`，提示经 `authErrorMessage` 按 code 选文案）：

| 入口（端点） | 前端位置 | 现在的提示（不可用时） | 改后的提示 | 能否重试 |
|---|---|---|---|---|
| 注册 `/sign-up/email` | `routes/(auth)/register.tsx` | 403：「人机验证失败，请完成验证后重试」；挂起时按钮一直停在「Creating account…」 | 503：「验证服务暂时不可用，请稍后重试」，约 8 s 内返回，按钮恢复 | 能，等小组件出新令牌后重新提交；用户未创建 |
| 密码登录 `/sign-in/email` | `login.tsx` `PasswordSignIn` | 同上（「Signing in…」） | 同上 | 能 |
| 发登录验证码 `/email-otp/send-verification-otp` | `login.tsx` `OtpSignIn` | 同上 | 同上 | 能；邮件未发送 |
| 验证码登录 `/sign-in/email-otp` | `login.tsx` 验证码输入步骤 | 同上 | 同上 | 能；验证码未被消费，仍然有效 |
| 魔法链接 `/sign-in/magic-link` | `login.tsx` `MagicLinkSignIn` | 同上 | 同上 | 能；邮件未发送 |
| 找回密码 `/request-password-reset` | `routes/(auth)/forgot-password.tsx` | 同上 | 同上 | 能；邮件未发送 |
| 找回密码（验证码）`/forget-password/email-otp`、`/email-otp/request-password-reset` | 模板前端没有使用，只作为 API 存在 | API 返回 403 | API 返回 503 `TURNSTILE_UNAVAILABLE` | 调用方换新令牌后重试 |
| 发送验证邮件 `/send-verification-email` | `settings/account-sections.tsx`、`billing/signup-section.tsx`、`(auth)/accept-invitation.tsx` | 这几处都在已登录时调用，免 Turnstile，不受影响；未登录调用只有 API | 已登录：无变化。会话恰好失效时：accept-invitation 经 `authErrorMessage` 显示新文案，signup-section 显示服务端 message | 能 |

只受限流保护的接口（`/email-otp/verify-email`、`/email-otp/reset-password`、`/reset-password`）和 OAuth 登录不调用 siteverify，不受影响。

**其他入口**：

| 入口 | 前端位置 | 现在 | 改后 | 能否重试 |
|---|---|---|---|---|
| 等候名单 `/api/waitlist`、订阅 `/api/newsletter` | `features/growth/forms.tsx` `GrowthForm`（硬编码英文，显示服务端 `error.message`） | 403，显示 `Human verification failed`；挂起时按钮停在「Submitting…」 | 503，显示服务端 message `Human verification is temporarily unavailable. Please try again later.` | 能；邮箱额度已扣（D3） |
| studio 匿名举报 `/api/studio/reports` | `plugins/studio/src/web/gallery/report-dialog.tsx` | 403 → outcome `turnstile`，显示「请先完成人机验证」（误导） | 503 → 新 outcome `unavailable`，显示 `studio_report_turnstile_unavailable` | 能；举报未计数 |

举报对话框的已登录分支：已登录用户不需要 Turnstile。如果打开时判定已登录、提交时会话已失效，现在收到 `TURNSTILE_FAILED` 会调用 `onSessionLost()` 切换到人机验证。改后收到 `TURNSTILE_UNAVAILABLE` 也走同一路径。

代码中找到的 siteverify 调用点只有上面三处。另外三个插件（admin-mcp、agents、media）不调用。

### D5 安全

- **fail closed 不变**：只有 `passed` 放行。超时、异常、非 2xx、无法解析的响应、字符串 `"true"` 等非布尔值，全部落入 503 或 403。没有任何分支在拿不到 Cloudflare 明确的 `success: true` 时继续执行接口。
- **人为制造超时能否绕过**：不能。攻击者最多让自己的请求得到 503，接口本身照样不执行。攻击者也不能影响我方服务器到 Cloudflare 的链路，除非整体 DDoS 这条出口，那属于可用性问题，不是绕过。超时还降低了资源占用：Node 上每个挂起的请求由最多 300 s 降为 8 s，并发量仍受 IP 限流约束。
- **能否借错误码探测令牌状态**：
  - 403 与 503 的区别取决于 siteverify 是否可用，与令牌是否有效无关。
  - 攻击者能控制的输入（令牌内容、长度、重放）只会得到 `invalid-input-response`、`timeout-or-duplicate`、`bad-request` 等码，统一回 403，响应体不带 Cloudflare 的 error-codes。所以攻击者区分不了「伪造的令牌」「过期的令牌」「重放的令牌」。
  - `internal-error` 和密钥错误由 Cloudflare 或我方状态决定，攻击者无法稳定触发。
  - 503 本身只透露「本站验证服务暂时出了问题」，这时请求仍被拒绝，攻击者拿到这个信息也无法利用。
- **超时后重放同一令牌**：令牌可能已被核销，重放会得到 `timeout-or-duplicate` 的 403 或再次 503，不会放行。
- **日志不泄露**：
  - 记录的字段：`source`（`auth` / `growth` / `studio-report`）、`reason`（`timeout` / `network` / `http_status` / `invalid_response` / `internal_error`）、`httpStatus`、`durationMs`、`errorName`（仅异常类名）。密钥错误时额外记 `errorCodes`。
  - 不记录：令牌、secret、`remoteip`、异常 message（可能带 URL 或上游返回的内容）、响应体原文。
  - 字段名避开 `redact` 的敏感键，测试断言序列化后的日志不含令牌、secret 和 IP。
- **删掉布尔版 `verifyTurnstile`**（协调者 2026-12-03 确认）：如果把它原地改成返回对象，未更新的 `if (!(await verifyTurnstile(...)))` 会因为对象恒为真而静默放行。删掉导出后，未更新的调用会在 typecheck 时报错。

### D6 文案

规范：按功能拆分为 `<locale>/<feature>.json`，键名为带功能前缀的 snake_case。缺失的翻译在运行时回退到默认语言，构建日志会列出缺失项（specs/i18n「文案回退」）。模板只有 en 和 zh。

| 键 | 文件 | en | zh |
|---|---|---|---|
| `auth_error_turnstile_unavailable` | `apps/web/messages/<locale>/auth-errors.json` | Human verification is temporarily unavailable. Please try again in a moment. | 验证服务暂时不可用，请稍后重试。 |
| `studio_report_turnstile_unavailable` | `plugins/studio/messages/<locale>/gallery.json` | Human verification is temporarily unavailable, so the report wasn't sent. Please try again later. | 验证服务暂时不可用，举报没有提交成功，请稍后再试。 |

- `AUTH_ERROR_MESSAGES` 增加 `TURNSTILE_UNAVAILABLE`。
- 服务端 message 为英文 `Human verification is temporarily unavailable. Please try again later.`，只在 `GrowthForm`（英文界面）和未映射的调用方中直接显示。
- 现有 `auth_error_turnstile_failed` 的文案不变：它现在只在令牌确实被拒时出现，原文案正好合适。

供衍生项目参考的其他语言译文（xuanxue-saas 现有 es、ja、ko、zh-Hans、zh-Hant，措辞沿用各自 `auth_error_turnstile_failed` 的叫法）：

| 语言 | `auth_error_turnstile_unavailable` | `studio_report_turnstile_unavailable` |
|---|---|---|
| es | La verificación humana no está disponible temporalmente. Inténtalo de nuevo en unos momentos. | La verificación humana no está disponible temporalmente y la denuncia no se envió. Inténtalo de nuevo más tarde. |
| ja | 人間確認が一時的に利用できません。しばらくしてから、もう一度お試しください。 | 人間確認が一時的に利用できないため、報告を送信できませんでした。しばらくしてから、もう一度お試しください。 |
| ko | 보안 확인을 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도해 주세요. | 보안 확인을 일시적으로 사용할 수 없어 신고가 전송되지 않았습니다. 잠시 후 다시 시도해 주세요. |
| zh-Hans | 验证服务暂时不可用，请稍后重试。 | 验证服务暂时不可用，举报没有提交成功，请稍后再试。 |
| zh-Hant | 驗證服務暫時無法使用，請稍後重試。 | 驗證服務暫時無法使用，檢舉沒有送出，請稍後再試。 |

### D7 测试

**单元测试与集成测试**（不访问外部服务，siteverify 一律通过 mock 或注入的 `fetch` 提供）：

- `packages/auth/test/protection.test.ts`，经 `auth.handler` 走注册接口：
  1. 超时：注入的 `fetch` 在 `signal` 触发前不返回，`timeoutMs` 取 50 ms。断言 503 `TURNSTILE_UNAVAILABLE`、耗时有上限、warn 日志的 `reason=timeout`。
  2. 网络错误：`fetch` 抛 `TypeError`。断言 503 和 `reason=network`。这条替换现有的「siteverify 不可达时按失败处理」，后者原本断言 403。
  3. 非 2xx：分别返回 500 和 429。断言 503 和 `reason=http_status`，`httpStatus` 正确。
  4. `success: false` 加 `invalid-input-response`：断言 403 `TURNSTILE_FAILED`，不记不可用日志。
  5. 补充分支：`internal-error` → 503；`invalid-input-secret` → 503 加 error 日志；响应体不是 JSON 或 `success: "true"` → 503，不放行；令牌超长 → 403 且不调用 siteverify。
  6. 所有失败分支共同断言：不创建用户、不发邮件、不消耗邮箱额度，序列化后的日志不含令牌、secret、IP。
- `apps/web/test/growth.test.ts`：不可用 → 503 加英文 message；被拒 → 403。
- `plugins/studio/test/reports.integration.test.ts`：注入改为 `checkTurnstile`。不可用 → 503 且不计入举报，被拒 → 403。
- `plugins/studio/src/web/gallery/gallery-ui.test.tsx`：`reportOutcome` 把 503 `TURNSTILE_UNAVAILABLE` 映射为 `unavailable` 并显示新文案、换新令牌；已登录时走 `onSessionLost`。
- `apps/web/src/features/auth/errors.test.ts`：`{ status: 503, code: 'TURNSTILE_UNAVAILABLE' }` 映射到新文案。

**e2e 与夹具**：另一个进行中的 PR 正在为主 e2e 的 dev 服务器在 Worker 内拦截 siteverify，参照 `smoke-payment-runtime.ts` 按令牌判定结果、禁止对外请求。本 change 在合并该 PR 之后：

- 在同一个拦截器里增加约定的分支令牌（常量放在 `e2e/turnstile.ts`）：
  - `E2E.SITEVERIFY.HANG`：不返回，`init.signal` 触发时以 AbortError 拒绝，从而走真实的 8 s 超时；
  - `E2E.SITEVERIFY.NETWORK`：抛 `TypeError`；
  - `E2E.SITEVERIFY.HTTP500`：返回状态 500；
  - `E2E.SITEVERIFY.REJECT`：返回 `success:false` 加 `invalid-input-response`。

  其余令牌保持该 PR 的语义（假令牌通过）。
- 允许 `stubTurnstile(page, { token })` 让桩的第一次回调发出指定令牌，`reset()` 之后恢复为通过令牌。这样可以测到「失败 → 换新令牌 → 成功」。
- `e2e/auth.spec.ts` 增加一个注册用例，依次使用 NETWORK、HTTP500、REJECT 三个令牌，断言：
  - 前两个：响应 503，页面显示不可用文案，按钮恢复；
  - REJECT：响应 403，显示原来的验证失败文案；
  - 之后用通过令牌重新提交，进入 `/app`。
- HANG 单独一个用例：断言 9 s 内得到 503，按钮不再停在 pending。这是全套 e2e 里唯一需要等 8 s 的地方。
- 如果该 PR 在实施时尚未合并，e2e 任务等它合并后再做；单元测试先行合并不受影响。

## Risks / Trade-offs

- [自托管出口持续慢于 8 s 的部署会稳定返回 503] → warn 日志带 `durationMs` 和 `reason=timeout`，运维能看出来。升级说明写明出口要求，必要时再评估是否调整常量。
- [密钥配错时 503 的告警依赖运维在平台上配置] → 仓库没有按状态码自动告警的规则。升级说明和 docs/04 §1 写明可以按 `event=turnstile.siteverify.misconfigured`、`level=error` 配置告警。
- [Cloudflare 将来新增 error-code] → 未知码默认归为 `rejected`（403）。fail closed 不变，最坏是提示不够准确。
- [删掉 `verifyTurnstile` 是 API 变更] → 编译期报错，不会静默放行。升级说明列出模板里所有调用点和替换方式。
- [服务中断期间用户重试会消耗 IP 额度] → 每 IP 每分钟 10 次后得到 429，可以接受，并且限制了打到 siteverify 的请求量。

## Migration Plan

- 没有数据库迁移、配置项或密钥变更。部署后立即生效。回滚就是回退代码；旧代码回到「一律 403」，不影响数据。
- 发布按 template-release 流程写升级说明，`breaking: true`，原因是 `@saas/auth` 删除了导出。「必须执行的动作」写：

  > 自有代码中直接调用 `verifyTurnstile` 的，改为 `requireTurnstile`（失败抛 403/503）或 `checkTurnstile`（返回结果对象）。

  同时列出模板内的调用点：
  - `packages/auth/src/protection.ts`（`authProtection`）；
  - `apps/web/src/features/growth/http.ts`；
  - `plugins/studio/src/web/reports-http.ts`，含 deps 注入字段由 `verifyTurnstile` 改为 `checkTurnstile`；
  - `plugins/studio/test/reports.integration.test.ts`。
- 衍生项目：
  - **xuanxue-saas**（Cloudflare，Turnstile 开启，6 种语言，含 studio 插件）：经 template-sync 采纳。2026-12-03 核对，项目自有代码没有直接调用 `verifyTurnstile`，只有模板自带的 growth 文件在调用。应为 es、ja、ko、zh-Hans、zh-Hant 补两条译文（见 D6）；不补也能运行，会回退到 en。
  - **product-res**（自托管，Turnstile 关闭）：行为不变，同步时只是合入代码，没有必须执行的动作。
- 自托管部署：这是主要受益方。升级说明写明三点：
  - 服务器需要能访问 `https://challenges.cloudflare.com`；
  - 出口不稳定时用户会看到「验证服务暂时不可用」；
  - 容器日志中按 `turnstile.siteverify.*` 检索。
