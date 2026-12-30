# 04 · 认证与多租户

## 1. 认证（Better Auth）

### 登录方式（由 `template.config.ts` 开关）
- 邮箱 + 密码。**默认不强制验证邮箱**（`auth.requireEmailVerification = false`）：注册后即可登录使用，注册时不发送验证邮件；用户在「个人资料与安全」页主动验证邮箱或领取注册赠送积分时才发送验证邮件（验证后自动发放，见 05-billing §4「注册赠送防刷」）。设为 `true` 时注册即发送验证邮件，未验证不能登录。第三方登录的邮箱只在下文「第三方登录与同邮箱关联」的条件下视为已验证。
  - 「发送验证邮件」入口：`POST /api/auth/send-verification-email`（`{ email, callbackURL }`，客户端为 `authClient.sendVerificationEmail`），「个人资料与安全」页与领取注册赠送积分都用它；已登录时只能为自己的邮箱发送，免 Turnstile，但与其他发信入口一样按 IP + 邮箱限流。
  - 强制验证时，未验证账号的密码登录返回 403 `EMAIL_NOT_VERIFIED`，并自动重发一封验证邮件（`sendOnSignIn`）；点击链接后自动登录。实现见 `packages/auth/src/email-verification.ts`。
- 邮箱验证码（`emailOTP` 插件，开关 `auth.emailOtp`），有效期 `packages/auth/src/otp-expiry.ts`（插件 `expiresIn`、登录页与邮件文案共用）。插件自带的验证码找回 / 重置密码接口（`/forget-password/email-otp`、`/email-otp/request-password-reset`、`/email-otp/reset-password`）跟随 `auth.emailPassword`：关闭邮箱密码时这三个接口返回 404，`/email-otp/send-verification-otp` 的 `forget-password` 类型照常返回成功但不发邮件（`packages/auth/src/auth.ts` 的 `EMAIL_OTP_PASSWORD_RESET_PATHS`）。
- 魔法链接（`magicLink` 插件，开关 `auth.magicLink`）；两者可同时开启
- OAuth：Google、GitHub（可扩展其他 provider）
  - **第三方登录与同邮箱关联**：Better Auth 会把提供方标为已验证的邮箱用于三件事：新用户的邮箱验证标记，按同邮箱把新的第三方身份自动并入本站已有账号并直接登录该账号，以及已关联账号登录时更新验证状态。为防止邮箱换了主人后被拿来接管旧账号，只认能证明邮箱「现在」归该第三方账号控制的情况（`packages/auth/src/oauth-email.ts`，由 `packages/auth/test/oauth-email-linking.test.ts` 守着）：
    - Google：Google 返回 `email_verified=true`，且邮箱是 `@gmail.com` / `@googlemail.com`，或 ID token 的 `hd`（Workspace 托管域）与邮箱域名一致。Google 说明其他地址的 `email_verified` 只表示建号时验证过，该邮箱之后可能已换主人（[出处](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)，核对于 2026-12-15）。Workspace 用户用组织的次要域名邮箱时 `hd` 与邮箱域名不同，也按未验证处理。
    - GitHub：一律按未验证处理。GitHub 的已验证标记同样是一次性的，没有类似 `hd` 的当前归属证明。
    - 按同邮箱并入旧账号还要求本站旧账号本身已验证邮箱（Better Auth 默认 `requireLocalEmailVerified`，模板未覆盖）。
    - 不满足条件时（例如非 Gmail 且没有匹配托管域的 Google 账号）：邮箱已有本站账号的，不关联、不登录，回到登录页提示改用注册时的方式登录（错误码 `account_not_linked`）；全新用户照常注册登录，邮箱记为未验证，需要已验证邮箱的流程（注册赠送积分、接受团队邀请、管理员引导）照常先走邮箱验证。
    - 已经关联过的第三方身份按提供方用户标识登录，不受这条规则影响，站内邮箱不变；验证状态只在一种情况下改变：Google 证明邮箱归属、返回的邮箱与站内邮箱相同，而站内账号未验证时，登录把它标为已验证（GitHub 保持原值；邮箱不匹配或无法证明归属时同样保持原值）。每次登录都会独立检查账号是否符合管理员名单（邮箱已验证且在配置名单里），符合就提升为管理员，与登录方式无关。本站旧账号未验证时，新的第三方身份不并入，旧账号保持未验证。
- 可选：两步验证（开关 `auth.twoFactor`，默认关，只作用于密码登录，见下文「两步验证」）、Passkey（后续）

### 登录类页面
<!-- cloudflare-only:start -->
Cloudflare 上，登录、注册、忘记密码页在构建期生成，由前置 Worker 直接返回，打开时不等主程序；提交仍由主 Worker 处理。静态 HTML 对所有访客相同，所以：
- **显示哪些登录方式只看模板配置**，不看有没有凭据。发布前核对主 Worker 上有对应的密钥名称，缺了停止发布（[基础设施 §4](07-infrastructure.md)）。
- **人机验证的公开 key** 取自 `apps/web/wrangler.jsonc` 所选环境的 `TURNSTILE_SITE_KEY`，本地 `.dev.vars` 不影响构建出的页面。构建后 `apps/web/scripts/check-auth-html.mjs` 核对页面与清单、模板配置和该环境一致；正式环境的页面里出现官方测试 key 时构建失败。改 key 要重新构建发布。
- **哪些页面生成**写在项目自有的 `features/auth/auth-pages.project.ts`。登录页按域名区分账户站点等不适合共用一份的，从清单里去掉，保持动态。`seo.linking.sites` 里有站点按自己的域名使用另一种默认语言时，没写清单就全部保持动态，照常按域名跳转语言。带令牌的重置密码、验证邮箱、接受邀请页始终动态。

<!-- cloudflare-only:end -->
**「上次使用」与 `?error=`** 在页面脚本就绪后由浏览器读取（`features/auth/visitor-hints.ts`），与表单可用是同一时刻，之后不再变化；`?redirect=` 在点击登录时读取。第三方登录失败后的去处用 `signInErrorURL()`，保留语言、合格的目标与片段；魔法链接的失败去处会写进邮件，只带语言（`loginHref(getLocale())`），链接失效后要重新从原页面进入（`sign-in-outcome.test.ts` 检查）。

**登录后回到原页**：需要登录的页面（`/app` 各级、`/account`、`/app` 下的插件页）在会话缺失或失效时都由 `withSession`（`apps/web/src/server/middleware.ts`）转到登录页，新页面挂上 `withSession` 或 `withWorkspace` 就有，不用自己写跳转：
- 直接打开时由服务端按本次请求的地址带 `?redirect=`（路径与查询参数），`#` 之后的部分由浏览器在跳转时自己保留；站内跳转时服务端只看得到函数地址，由 `withSession` 的浏览器端按地址栏补上。登录页地址统一由 `features/auth/login-href.ts` 的 `loginReturnHref` 生成，带当前语言。
- 目标只收 `/account`、`/app`、`/app/…` 与插件声明的公开页，由 `safeAppDestination` 校验（站外地址、`//`、反斜杠、控制字符与编码分隔符拒绝）；不合格时不带，登录后去 `/app`。
- 登录后照常检查权限：没有权限与不存在的空间都是同一个 404。
- `/admin` 对未登录与非管理员一律 404，不跳登录页。
- 密码、邮箱验证码、第三方登录、魔法链接与两步验证成功后都回到原页；魔法链接失败时只保留语言。认证库验证魔法链接时会把回调地址多解码一次，发送入口先多编码一次 `%`，查询值里的 `&`、`#` 才不会被拆开。从登录页点「忘记密码」「注册」只带空间邀请（见下），其他目标不带。
- 原地址带令牌（临时对话、支付回跳等，按[带令牌的地址](analytics.md#带令牌的地址)判断）或编码后的登录页地址超过 2,000 字符时不带，登录后去 `/app`（`login-href.ts` 的 `pageLoginHref`）。邀请页，以及停留在页面上提交时会话失效的跳转（`redirectToLogin`），不受这条限制。
- 空间邀请：没登录打开邀请时进同一语言的登录页，登录、注册、找回密码、重置密码、验证邮箱结果页之间互相跳转，以及验证和重置邮件里的链接，都带着这份邀请，完成后回到同一语言的邀请页。只认「已启用的语言前缀 + `/accept-invitation` + `?id=编号`」一种写法（`sign-in-destination.ts` 的 `invitationDestination`）；其他去处不带到这几页，也不进邮件。在这几页切换语言时，邀请换成新语言的地址，错误码保留，其余参数不带；重置密码的令牌有意不带，免得再随一次页面请求进访问日志（`language-query.ts`）；保存语言等服务端函数请求的来源地址也不含令牌（`server-fn-fetch.ts`）。已知边界：登录、注册、忘记密码页预先生成，页面脚本加载完之前点它们之间的链接（「注册」「忘记密码」「返回登录」）不会带上邀请，收件人要重新打开一次邀请邮件；不为此让这类访问改由主程序逐次生成。邀请邮件的正文与页面用同一种语言：收件人的语言本站支持时用它，否则用默认语言（`server/auth-email.ts`）。

自托管的这三页始终动态，凭据与人机验证的公开 key 从运行时环境读取：
- 换成新的凭据或 key：更新部署目录的 `.env` 或密钥文件，再按[只换配置或密钥](./runbooks/selfhost-deploy.md#只换配置或密钥版本不变)重新创建 web 与 jobs 容器，沿用现有镜像，不用重新构建。只执行 `docker compose restart` 不会读到 `.env` 的新值。
- 显示哪些登录方式由 `template.config.ts` 的 `auth` 决定。启用了的第三方登录或人机验证缺凭据时，程序启动失败（日志 `node.web.start_failed` 列出缺的变量名），不会只是少一个按钮。
- 关掉一种登录方式：改模板配置并重新构建镜像，同时清掉 `deploy/selfhost/compose.yaml` 里它的环境变量、密钥挂载和密钥定义，见[步骤](./runbooks/selfhost-deploy.md#关掉一种登录方式或人机验证)。

### 插件
| 插件 | 用途 |
|---|---|
| `organization` | Workspace、成员、邀请、角色 |
| `admin` | 平台角色（user/admin）、封禁、模拟登录（impersonate） |
| `apiKey` | 公开 API 的密钥（`features.publicApi=true` 时启用） |
| `emailOTP` | 邮箱验证码登录（`auth.emailOtp`） |
| `magicLink` | 魔法链接登录（`auth.magicLink`） |
| `twoFactor` | 两步验证：验证器验证码与备用码（`auth.twoFactor`） |

### 认证日志与错误上报
- Better Auth 的库日志与接口未捕获异常只记固定错误类别（`packages/auth/src/auth-log.ts`）：库日志为 `auth.library_log`（错误类型、数据库 SQLSTATE 错误码、错误名），接口异常为 `auth.api_error`（路径与同样的类别），请求 ID 等由结构化日志上下文带上；不记录原始异常 message、SQL 参数和 cause 链，因此数据库失败时收件地址、明文验证码与会话令牌不会进日志。为此开启了 `onAPIError.throw`：未捕获异常由 `createAuth` 返回的 `handler` 记录后返回空体 500（`fetch` 与 `handler` 是同一个入口），APIError 仍按原状态码返回。
- 结构化日志（`redact`）与 Sentry 的 `beforeSend`（`sentryBeforeSend`）对数据库查询异常（Drizzle 查询异常或带 SQLSTATE 的驱动异常，出现在异常本身、`cause` 链或 `AggregateError.errors` 里都算，`packages/shared/src/safe-error.ts`）同样只保留错误类型、错误码与调用栈；关联异常超过 32 个查不完时按可能含数据库异常处理，只记 `unchecked_error`；其他异常照旧。

### 跨运行时适配要点
- 每个请求创建 `auth` 实例（`createAuth(env, db, deps)`），env 仅含标量配置；`deps.cache`、`deps.rateLimiter`、`deps.clientIp` 由可信入口注入。内部用本请求的 Drizzle facade（Drizzle adapter，provider `pg`）；Node facade 借用进程池，CF 使用请求客户端。
- web 认证与空间入口通过 `getWebRuntime()` 获取认证、数据库和请求元数据；CF adapter 在 `apps/web/src/server.ts` 装配。Node 装配与持久邮件队列接入由后续任务负责。入口签名与其他模块迁移指引见 [平台能力与交接](platform-capabilities.md)。
- **登录保持**（`template.config.ts` 的 `auth.sessionDays`，默认 30）：会话有效期为 `sessionDays` 天，同一浏览器期间内访问过就滚动续期（`updateAge` 1 天，即每天最多续一次）。应用读会话走 `requireFreshSession`（只查库不写回），续期由已登录页面挂载时的 `renewSession()`（`features/auth/auth-client.ts`，每 12 小时最多一次）调用 `get-session` 触发；超过 `sessionDays` 天未访问才需重新登录。Better Auth `lastLoginMethod` 插件同期在 Cookie `better-auth.last_used_login_method` 中记住上次的登录方式（只存 `email`、`email-otp`、`magic-link`、`google`、`github` 等方式名，不存邮箱），登录页在服务端读取后给对应入口标出「上次使用」，邮箱类方式默认展开；退出登录后仍保留。管理员敏感操作仍按 `admin.stepUpMinutes` 要求重新验证。
- **会话读取的分层**（`packages/auth/src/session.ts`）：
  1. `session.cookieCache`（签名 Cookie，`maxAge` 5 分钟）：普通 Better Auth 会话读取可不读 KV、不查库；应用页面使用下述实时守卫。
  2. `secondaryStorage` 接 KV（绑定 `CACHE`，键前缀 `auth:`）：cookie 缓存过期后读 KV；KV 命中的会话副本再按数据库确认这条会话还在（`select 1 from session where token=…`），查无会话时按未命中处理，并尝试删掉副本（持续删不掉时等它随缓存自行过期），数据库不可达时不放行；KV 未命中时回退查库。Better Auth 读会话时 KV 命中就直接采信、续期也只看 KV 副本，不确认的话，清 KV 失败留下的副本会被放行，并在每个续期点被续长。这次确认查库只在 KV 命中会话副本时发生，没带会话的请求不因此增加查库。
  3. 同时保留数据库中的 session 表（`session.storeSessionInDatabase`），作为吊销与审计的事实来源。
  - 吊销必须经 Better Auth，它同时删除数据库行与 KV 副本。撤销入口：用户撤销单条会话、撤销全部会话、退出登录、改密码（撤销其他会话）、找回密码重置、改邮箱等账号变更后的会话换发、删号（`/deletion/account`）、后台封号、结束模拟登录；Better Auth 的后台独立撤销接口（`/admin/revoke-user-session(s)`）与按缓存设备列表工作的 `/revoke-other-sessions`、`/list-sessions` 在模板里保持关闭（404）。其中撤销单条会话先清 KV 再删数据库：会话副本只放宽删除失败、设备列表（`active-sessions-<用户>`）放宽写入与删除失败：只记错误日志 `auth.session_cache_write_failed`（不带令牌）、按成功返回，数据库照常删除（缓存持续失败时另发运营通知 `cache.failing`，见运营通知运行手册）；设备列表因此可能漏登记会话，按它枚举会话的「退出其他设备」（`/revoke-other-sessions`）与「设备列表」（`/list-sessions`）两个接口关闭（404），要做设备管理须改为按数据库会话列出和撤销；以上都以 KV 会话副本按数据库确认（A）为前提，其他键（验证值等）和会话副本自身的写入失败照旧抛错（遇到这类未放宽的错误时撤销单条会话返回错误）。退出登录由模板自己处理（`packages/auth/src/sign-out-guard.ts`，在 Better Auth 原生退出之前执行并代替它返回）：Better Auth 的原生退出删库前要先读 KV 里的会话副本与设备列表，读失败就跳过删库，还会吞掉删除异常、照样清 Cookie 返回成功。模板按以下顺序处理：① 按签名 Cookie 里的会话令牌直接删一次数据库会话，这是唯一一次权威删除；删不掉返回 500（`SIGN_OUT_FAILED`）且不清 Cookie，前端提示退出失败，可再点一次。② 删除成功后尝试删 KV 会话副本，失败只记日志 `auth.sign_out_cache_cleanup_failed`，不改变退出结果；设备列表不在退出时更新，残留条目只影响已关闭的两个设备接口，随 TTL 过期。③ 清会话 Cookie 并返回成功。退出相关日志只记固定错误类型与数据库错误码（`packages/shared/src/safe-error.ts`），不带含令牌的原始异常。按用户撤销全部会话的入口（撤销全部、封号、找回密码等）先删数据库、提交后清 KV，清 KV 失败只记日志（删号不同：按原逻辑返回错误并记清单重试），留下的副本由上面的数据库确认拒绝，读到时尝试删除，持续删不掉或读不到的随会话 TTL 过期。只在数据库中删除会话行（如手写 SQL）留下的 KV 副本同样不会被放行。
  - 数据库不可达时，KV 副本无法确认：Cookie 缓存过期后，或请求跳过 Cookie 缓存时（前端续期 `renewSession()` 即如此），取会话等接口返回 500（`FAILED_TO_GET_SESSION`），不再由副本兜底；不清 Cookie，已打开的页面不被踢出，数据库恢复后照常。
  - 验证码、魔法链接、重置密码等验证值只从数据库签发、读取并原子消费（`verification.storeInDatabase`）。删除插件排除 secondaryStorage 的 `verification:` 键，防止旧缓存验证码绑定到同邮箱重新注册的账号；历史 KV 验证值不再读取，按原 TTL 到期。会话缓存仍保留。
  - Better Auth 1.7.7 的 OTP / 魔法链接单次消费预留使用非 UUID 主键，不能直接写入本项目的 UUID 列。`verificationReservation` 在请求执行前替换内部预留方法：按原始 identifier 获取事务锁，未过期预留只允许一个请求成功，新行用 UUIDv7；过期预留可重新使用。真实未验证邮箱的 OTP / 魔法链接登录保留 Better Auth 的凭据清理行为，不通过预先设置已验证来绕过。
  - 业务 TTL 向上取整为至少 1 秒；CF adapter 按 KV 约束提升至至少 60 秒，Node Valkey 保留秒级 TTL。两端共用 `auth:` 键前缀，Node 环境/用途命名空间由 cache adapter 隔离。
  - Better Auth 自带的 rateLimit 改用 isolate 内存，不存 KV：每个请求写同一个键会触发 KV「同一键每秒最多写 1 次」的限制，且计数最终一致。认证入口的限流以 `auth` 策略为准（见下文）。
- **旧标签页换号**（`packages/auth/src/account-user.ts`）：帐户页的写入（资料、语言与时区、发验证邮件、改密码、两步验证、领取注册积分、删号）、删除团队空间，以及帐户页与应用区的全局语言菜单带上页面加载时的用户 id（全局语言菜单经 `features/auth/page-account.ts` 取当前页面的账号）。Better Auth 接口经请求头 `x-saas-account-user`（前端 `accountAuthClient(user.id)`，`account-user-guard.ts` 按数据库会话核对，带标记的请求必须通过实时核对），server function 经入参 `accountUserId`（`assertAccountUser`）；与当前会话用户不一致时返回 409 `ACCOUNT_SWITCHED`，页面提示刷新。各入口在会话缺失或封禁时的状态：Better Auth 接口与全局语言菜单（`saveLanguagePreference` 带 `accountUserId` 时）返回 401 `SESSION_REQUIRED` / 403 `USER_BANNED`，页面按本页渲染时的语言（`usePageLocale`）提示后保持原状态（语言不切换）；经 `withSession` / `withRealSession` / `withWorkspace` / `withEntitlement` 的 server function 区分打开页面（GET）与提交写入（POST）——打开页面时 401/403 转到本页语言的登录页并在登录后回到原页（见上文「登录后回到原页」），提交写入（如删号、删团队空间、领取注册积分、账单、退款、通知、对话）时 401 转到本页语言的登录页并在登录后回到本页同一节（`features/auth/session-end.ts`），403 封禁在重定向目标带上 `?error=USER_BANNED`，由客户端按钮留在本页显示封禁提示。公开页的语言切换不带标记，匿名切换照常。`usePageAccount` 每次登记单独撤销：外层布局与子页可同时登记同一账号，子页卸载不影响外层布局；模板的帐户页与应用区布局已登记，自己的页面不在这两处布局内、又显示某个账号的数据时才需要自行登记。帐户页组件不得引入 `authClient`（`account-writes.scan.test.ts` 检查）。
- **吊销不是即时的**：应用页面按数据库即时判断；KV 副本也按数据库确认，但签名 Cookie 缓存在 `maxAge` 内不读 KV 也不查库，改密码 / 封禁 / 撤销会话后，仍带有效 Cookie 缓存的普通 Better Auth 接口最多还认旧会话约五分钟（退出登录同样如此：退出已清掉浏览器 Cookie；退出前复制出去的完整 Cookie，在缓存有效期内调用默认的 `/api/auth/get-session` 仍可能返回旧会话信息。这是有意保留的：会话缓存就是为了不每次查库，「旧会话被拒」守的是应用页面、server function 与下列写入，它们都立即拒绝）。可接受的场景照常使用；以下**敏感操作不走缓存，直接查库**校验会话与 `user.banned`：
  - 修改资料与偏好（`/update-user`）、修改密码 / 邮箱 / 2FA、删除账号
  - 带页面账号标记（`x-saas-account-user`）的 Better Auth 请求：未登录或会话失效 401、封禁 403、账号不一致 409
  - 计费操作（结账、取消订阅、门户）、成员与角色管理、创建 API Key
  - `/admin` 下的所有请求
- **实时校验的实现**（`packages/auth/src/fresh-session.ts`）：`requireFreshSession({ auth, db, headers })` 只从签名 Cookie 取会话 token（校验 HMAC 签名），会话与用户直接查库；会话不存在或已过期返回 401 `SESSION_REQUIRED`，用户被封禁（`banned` 且 `banExpires` 为空或未到）返回 403 `USER_BANNED`。业务代码（计费、`/admin`、成员管理的 server function 等）在 handler 开头调用它。Better Auth 自带的敏感接口（`/change-password`、`/change-email`、`/two-factor/*`、`/delete-user`、`/revoke-*`、`/admin/*`、`/api-key/create`、organization 的成员与邀请管理）由同文件中的插件在执行前做同样的校验（登录第二步的两个接口例外，见下文「两步验证」）——Better Auth 的 `sensitiveSessionMiddleware` 只绕过 Cookie 缓存，仍会读 KV。

### 两步验证（`auth.twoFactor`，默认关）

开关打开后，用户在「个人资料与安全」页绑定验证器并保存备用码。之后**只有密码登录要求第二步**（Better Auth 1.7.7 源码 `dist/plugins/two-factor/index.mjs` 只匹配 `/sign-in/email`、`/sign-in/username`、`/sign-in/phone-number`，2026-12-11 核对；除第三方登录外由 `packages/auth/test/two-factor-sign-in.test.ts` 经真实接口验证）：

| 方式 | 是否要求第二步 |
|---|---|
| 邮箱 + 密码 | 要求 |
| 邮箱验证码、魔法链接 | 不要求，直接登录 |
| 验证邮件里的链接（验证后自动登录） | 不要求，直接登录 |
| Google / GitHub | 不要求，由提供方负责 |
| 找回密码 | 只重设密码并吊销会话，不登录；之后用密码登录仍要求 |

因此开了两步验证的账号，能进其邮箱的人仍可用邮箱验证码（模板默认开启）等方式直接登录。

- **登录第二步**：密码通过后接口返回 200 与 `twoFactorRedirect`，**没有会话**，只有 10 分钟有效的第二步 Cookie。登录页在原位显示第二步（`features/auth/two-factor-sign-in.tsx`），提交 `/two-factor/verify-totp` 或 `/two-factor/verify-backup-code` 后才建立会话，去往的地址与普通登录相同。
- **不提供「信任此设备」**（`packages/auth/src/two-factor-guard.ts`）：`/two-factor/verify-*` 的请求体只要带 `trustDevice` 或 `disableSession`（不论取值、是否已登录）就返回 400，接口不执行（Better Auth 只收 JSON，表单格式在解析时返回 415）。前者会发一份改密码也收不回的 30 天免第二步凭据，后者不建会话就返回用户资料、绕过封禁检查。请求里已有的 `trust_device` Cookie 在进入 Better Auth 前去掉，密码登录仍要求第二步。
- **登录成功只在一处判断**：所有登录、注册调用的返回都交给 `finishSignIn`（`features/auth/sign-in-outcome.ts`），确有会话才跳转，否则调用方必须处理第二步或未登录。由 `sign-in-outcome.test.ts` 按 `signIn.email(…)`、`twoFactor.verifyTotp(…)` 这类「对象.方法」的调用写法检查（先取 client 或解构出来再调用也认得）；把方法赋给变量、用方括号取方法名、先自行跳转再调用 `finishSignIn`、`onPending` 传空函数的写法拦不住，靠审查。
- **会话例外**：`/two-factor/*` 其余接口都要求已登录；上面两个接口（`TWO_FACTOR_SIGN_IN_PATHS`）允许不带会话，由 Better Auth 核对第二步 Cookie。带着已失效会话、被封禁或模拟登录的请求仍被拒绝。
- **防刷**：两个接口未登录时与登录入口一样按 IP 限流并要求 Turnstile（动作名 `two-factor`）；请求不含邮箱，不扣邮箱额度。已登录（绑定验证器时）免 Turnstile。Better Auth 另有两层：一次登录最多错 5 次，之后要重新输入密码；同一账号**连续**错 10 次（跨多次登录、验证码与备用码合计）锁定 15 分钟，第二步成功一次就清零，只输对密码不清零。锁定只影响第二步，期间仍可重设密码。验证码与备用码不进日志。
- **已知限制**（Better Auth 原有行为，未改）：
  - 同一个验证码在有效时间内可以重复用于登录，登录用过的码也还能再通过一次后台重新验证（后台重新验证自身会拒绝重复的码）。对管理员来说，密码加一个被截获的验证码就能登录并通过后台验证。
  - 改密码不会作废已经通过密码步骤的第二步，10 分钟内仍可用有效的验证码或备用码完成登录。

### 密码哈希（2.4 实测，2026-10-04）

**结论：改用 PBKDF2。** Better Auth 默认的 scrypt（N=16384、r=16、p=1，workerd 中走 `node:crypto` 原生实现）在本地 workerd 中单次约 36 ms，注册 / 登录约 47–49 ms（p95 超过 50 ms），修改密码要算两次，约 81 ms，超过 design.md 设定的 50 ms 阈值。改为 Web Crypto 的 PBKDF2-HMAC-SHA256（100,000 次迭代，`packages/auth/src/password.ts`）后，注册 / 登录 / 修改密码约 16–21 ms。哈希格式为 `pbkdf2-sha256$<迭代次数>$<salt>$<hash>`，校验时兼容 scrypt 格式的旧哈希。

测量方法：`pnpm --filter @saas/auth probe:cpu`（`packages/auth/probe/`），在 vitest-plugin 的 workerd 中经 `auth.handler` 执行完整流程，每项 20 次（另有 3 次预热），共 3 轮；关闭 Turnstile 与限流。单位 ms，三轮 p50 的范围（p95 的范围）：

| 项目 | scrypt | PBKDF2（100k） |
|---|---|---|
| 哈希原语 | 37（39–45） | 7（7–8） |
| 校验原语 | 37（38–52） | 6–7（7） |
| 注册 | 49–71（54–95） | 16–21（22–25） |
| 登录 | 47–64（51–91） | 16–25（27–41） |
| 登录（密码错误） | 42–61（44–71） | 11–13（12–15） |
| 修改密码 | 81–84（90–117） | 20–24（22–28） |

对照：绕过 Cookie 缓存的 `get-session`（KV 命中）与单次 `select 1` 的 p50 均为 0 ms（p95 ≤ 7 ms），因此流程耗时几乎全是 CPU，可作为本地 CPU 时间的上限。第 2 轮整体偏高，是本机同时有其他负载。

**本地测量与线上的差异**：
- 本地 workerd 的时钟在纯计算期间会推进，可以在 Worker 内计时；线上 Workers 的时钟只在 I/O 后推进，Worker 内无法这样测 CPU 时间，需看 Workers 日志 / Tail 的 `cpuTime`。
- 本机为 Apple M4，线上边缘服务器单核性能通常更低，同样的哈希会更慢；scrypt 本地已超阈值，线上只会更高。
- 计时是墙钟时间，含本地 PG 与 Miniflare KV 往返（对照组显示不到 1 ms）；线上 CPU 时间不含 I/O 等待。
- Cloudflare 文档规定 Workers 的 PBKDF2 最多 100,000 次迭代，本地 workerd 并不限制（实测 100,001 次被接受），因此迭代次数取 100,000，不随本地结果调高。100,000 次低于 OWASP 对 PBKDF2-SHA256 的建议（600,000），是 Workers 平台上限下的折中；迭代次数随哈希保存，平台放宽后可调高，已有哈希不受影响。
- staging 实测（2026-10-04，Wrangler tail 的单次样本，非 p95）：成功注册 `cpuTime` 为 85 / 54 ms、墙钟为 6966 / 5347 ms；成功密码登录为 40 ms / 2682 ms，错误密码登录为 60 ms / 390 ms。已使用 PBKDF2；注册 CPU 仍高于本地测量，样本不足以作为稳定基准。远程浏览器验收将等待预算设为 30 秒，避免沿用本地 5 秒断言时截断尚未完成的跨地域请求；业务断言不变。
- Cookie：`SameSite=Lax`、`Secure`；使用自定义域名，web 与 API 同源，避免跨站 Cookie 问题。
- **防刷**（`packages/auth/src/protection.ts`）：注册（`/sign-up/email`）、登录（`/sign-in/email`、`/sign-in/email-otp`、`/sign-in/magic-link`）、登录第二步（`/two-factor/verify-totp`、`/two-factor/verify-backup-code`）、发送验证码（`/email-otp/send-verification-otp`）、找回密码（`/request-password-reset`、`/forget-password/email-otp`、`/email-otp/request-password-reset`）以及发送验证邮件（`/send-verification-email`）在接口执行前依次检查：
  1. 平台 `rateLimiter.limit('auth', key)` 按可信入口注入的客户端 IP 限流（CF 入口取 `cf-connecting-ip`，Node 入口按 TCP peer / trusted CIDR 解析，不读取客户端伪造的 CF/XFF 头）；
  2. 带页面账号标记（`x-saas-account-user`）的 `/send-verification-email` 请求，在人机验证之前先由 `accountUserCheck`（`packages/auth/src/account-user-guard.ts`）按数据库实时核对会话，未登录/会话失效 401 `SESSION_REQUIRED`、封禁 403 `USER_BANNED`、换号 409 `ACCOUNT_SWITCHED`，不误报 `TURNSTILE_FAILED`；同一 HTTP 请求核对通过后不再由 `accountUserGuard` 重复查库，不带该请求头或其他受保护路径行为不变；
  3. Turnstile（`auth.turnstile=true` 时）：请求头 `x-turnstile-token`，服务端经 `requireTurnstile`（`@saas/auth`）调用 siteverify（带 `remoteip`），等待上限 8 s（`TURNSTILE_SITEVERIFY_TIMEOUT_MS`，同一 signal 覆盖读取响应体）。只有 siteverify 返回 2xx、`success === true` 且返回的 `action` 等于该入口的动作名时才放行，其余一律拒绝（fail closed）；已登录用户调用 `/send-verification-email` 与两个登录第二步接口时免检。失败分两类，响应体只有 `code` 与 `message`，不带 Cloudflare 的 error-codes：
     - 令牌被拒 → 403 `TURNSTILE_FAILED`：令牌缺失、为空或超过 2048 字符（不调用 siteverify），`success: false` 且错误码为 `invalid-input-response`、`timeout-or-duplicate`、`bad-request` 等（含未知错误码），以及动作名不符或缺失。不新增日志。
     - 动作名：每个入口固定一个，前端 `useTurnstile(siteKey, action)` 渲染小组件时传入（必填），服务端 `requireTurnstile` 的 `expectedAction` 传同一个值，取值见 `packages/auth/src/turnstile-actions.ts`。认证接口按路径对应（`AUTH_TURNSTILE_ACTIONS`）：注册 `sign-up`、密码登录 `sign-in`、发验证码 `send-otp`、验证码登录 `sign-in-otp`、登录第二步的两个接口 `two-factor`、魔法链接 `magic-link`、三个找回密码接口 `reset-password`、未登录发验证邮件 `verify-email`（当前没有匿名页面）；等候名单与订阅表单分别为 `waitlist`、`newsletter`，studio 匿名举报为 `studio_report`。这样在一个入口拿到的令牌不能拿去调用另一个入口。不核对 hostname。前后端是否一致由 `apps/web/src/features/auth/turnstile-actions.scan.test.ts` 检查。
     - 测试 secret：官方始终通过的测试 secret（`1x0000000000000000000000000000000AA`）的成功响应不含 `action`（官方文档写明，2026-12-03 实测相同），只有用这个 secret 且响应不含 `action` 时才不核对动作名；判断看我方配置的 secret，不看响应里的字段，生产 secret 下响应缺少 `action` 一律拒绝。出处：[Turnstile 测试](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)、[小组件参数 action](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/widget-configurations/)（最多 32 个字母、数字、`_` 或 `-`），2026-12-03 核对。
     - 校验服务不可用 → 503 `TURNSTILE_UNAVAILABLE`：超时、网络错误、非 2xx、响应不是 JSON 或 `success` 不是布尔值、`internal-error`，记 warn `turnstile.siteverify.unavailable`（字段 `source`、`reason`、`httpStatus`、`durationMs`、`errorName`）；我方密钥缺失或无效（`missing-input-secret`、`invalid-input-secret`）同样回 503，改记 error `turnstile.siteverify.misconfigured`（只带 `source` 与 `errorCodes`）。日志不含令牌、secret、IP 或异常 message。
     - 仓库没有按状态码或 error 日志自动告警的规则；运维可在 Workers Logs 或容器日志上按 `event=turnstile.siteverify.misconfigured`（`level=error`）配置告警，按 `turnstile.siteverify.*` 检索不可用记录。自托管服务器需要能访问 `https://challenges.cloudflare.com`。
     - 前端按 code 显示不同提示，并在任何失败后换新令牌，重试一定使用新令牌（超时时旧令牌可能已被核销）。等候名单/订阅（`apps/web/src/features/growth/http.ts`）与 studio 匿名举报（`plugins/studio/src/web/reports-http.ts`）使用同一判定。
     - 出处：[Turnstile 服务端校验](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)（错误码、令牌最长 2048 字符、「Set reasonable timeouts」），2026-12-03 核对。
  4. `auth` 策略按邮箱（规范化后 SHA-256）限流。
  验证码消费（`/email-otp/verify-email`、`/email-otp/reset-password`）与令牌重置密码（`/reset-password`）只检查 IP 与邮箱额度，不要求 Turnstile；`/sign-in/email-otp` 已属于登录入口，保留原 Turnstile 行为。所有入口共用 `auth:ip:<可信 IP>` 与 `auth:email:<规范化邮箱 SHA-256>`，切换端点不会获得新额度。令牌重置请求不含邮箱时仍检查 IP，验证码消费请求的邮箱由端点 schema 强制要求。
  未使用的 `/email-otp/check-verification-otp` 已加入 `disabledPaths`，HTTP 请求直接返回 404，不读取或修改验证码。Better Auth 1.7.7 的三个 OTP 消费入口通过数据库原子消费并重建递增计数，默认每个验证码最多三次有效猜测；独立实例并发错误猜测的 Postgres 集成测试验证累计尝试预算不会被竞争重置，耗尽后正确验证码也失效。该原子预算与平台限流分别负责单个验证码与入口流量。
  超限返回 429 `RATE_LIMITED`；限流服务出错或超时（Cloudflare 计数超过 3 秒、Node Valkey 不可达）返回脱敏 503 `CACHE_UNAVAILABLE`，不放行或退回内存。Turnstile 校验服务不可用时只扣 IP 额度（邮箱额度在其后检查）。关闭 Turnstile 时无需 secret/site key、不校验令牌，但保留 IP/邮箱限流。不通过时接口本身不执行，不会创建用户或发送邮件；服务端直接调用 `auth.api.*` 不经过这些检查。两种目标的限额都取自 `packages/platform` 的 `defaultRateLimitPolicies`（`auth` 为每个 key 每 60 秒 10 次）。
- 本地开发与测试：Turnstile 使用 Cloudflare 官方测试 secret（`1x0000000000000000000000000000000AA` 始终通过、`2x0000000000000000000000000000000AA` 始终失败，见 `apps/web/.dev.vars.example`）。动作名只在用 `1x…AA` 且成功响应不含 `action` 时免核对（见上方防刷第 3 条），官方测试 secret 的响应都不含 `action`，所以动作名写错在本地与 staging 看不出来，由上面的扫描测试守住；集成测试按官方文档的行为模拟 siteverify，不访问外部服务。`CACHE` 与限流的 Durable Object 在本地 workerd 里运行。
- Cloudflare 上每个「策略 + 键」由一个 Durable Object 精确计数（独立的计数 Worker，`apps/web/wrangler.limiter.jsonc`），窗口从第一次请求起算，到期清空全部数据。
  不用平台的原生限流绑定：它按运行实例各自计数，主 Worker 放到数据库旁边后请求分散到多个实例，超额也拦不住（2026-12-28 在预发实测）。限流只用来防刷和削峰，额度与积分以 Postgres 事务为准。

### 邮件
验证邮件、OTP、重置密码、邀请邮件均只入队 `EMAIL_QUEUE`，由 jobs 按 `EMAIL_TRANSPORT`（log、resend、cloudflare，自托管另有 smtp）异步发送，没有同步直发入口；通道配置见 [基础设施 §4](07-infrastructure.md)。

## 2. 平台角色 vs 空间角色

| 层级 | 角色 | 能力 |
|---|---|---|
| 平台（`user.role`） | `user` | 普通用户 |
| | `admin` | 进入 `/admin`：用户管理、订单、积分调整、模型配置、系统设置、模拟登录 |
| 空间（`member.role`） | `owner` | 全部权限，含账单、删除空间、转让 |
| | `admin` | 成员管理、使用 AI、查看账单 |
| | `member` | 使用 AI、查看自己的用量 |

权限判断统一在 `packages/entitlements` 的 `can(ctx, action)` 中实现，同时考虑：空间角色、套餐权益、空间状态（是否欠费/被封）。

### 后台重新验证（step-up）

会话 Cookie 被盗用时，持有者不应能直接执行退款、积分调整、封禁、模拟登录、创建管理员令牌或改密钥设置。
因此敏感后台操作要求**当前会话**在最近 `admin.stepUpMinutes` 分钟内（`template.config.ts`，默认 10，
1–60）重新验证过一次。设计见 openspec change `add-admin-step-up`（design.md 决策 1–5）。

**敏感清单的登记方式**：全部后台写操作的动作名登记在 `apps/web/src/features/admin/actions.registry.ts`，
每项声明 `stepUp`：`'always'`、`'never'`，或按已校验输入判定的函数（如 `setting.update` 只在密钥项实际改变时敏感、
`ai.model_save` 只在新建或定价变化时敏感、`billing.refund_review` 只在通过时敏感）。插件用
`defineAdminActions(owner, group)` 追加登记，键重复即报错。`adminAction` / `withAdminAction` /
`withDelegatedAdminAction` 与原生管理员入口只接受登记过的动作名，未登记即类型检查失败；
守卫测试（`apps/web/test/admin-step-up-guard.test.ts`）逐项确认敏感入口未验证时被拒、`never` 项不受影响，
并静态扫描调用点与登记表双向一致。

**检查点**：包装在开启事务、产生任何副作用之前调用 `assertStepUp`（`features/admin/step-up/check.ts`）：
敏感且当前会话没有未过期的 `admin_step_up` 记录时抛 403 `STEP_UP_REQUIRED`，`details.methods` 列出该账号可用的方式。
MCP 等无会话的调用一律不能以「无会话」绕过（AI 发起的敏感操作改走管理员确认，见 [管理员 MCP](./admin-mcp.md)）。
后台界面的写操作调用点统一经 `useStepUpCall`（`features/admin/step-up/step-up-provider.tsx`）：收到
`STEP_UP_REQUIRED` 时在后台布局根部弹出验证（`StepUpDialog`），通过后用同一份参数重试一次，取消时返回
`STEP_UP_CANCELLED` 且表单保持原样。新增后台写操作的界面入口时同样经它调用，否则管理员在该入口只会看到失败。

**验证方式与优先级**（`packages/auth/src/admin-step-up.ts`，按账号已有手段取最强者，不允许降级）：

| 账号状态 | 可用方式 |
|---|---|
| 已开启两步验证 | TOTP 或备用码（备用码用后即消耗）；密码与邮箱验证码被拒 |
| 未开启两步验证、邮箱已验证 | 邮箱验证码；有密码另可用密码 |
| 救援开关开启且邮箱在 `BOOTSTRAP_ADMIN_EMAILS` 内 | 常规方式没有邮箱验证码的账号额外可用救援验证码（方式记为 `rescue`） |

- 全部方式在当前会话内完成：不创建、不替换会话，也不写 Cookie。
- 邮箱验证码自建（不复用 emailOTP 插件）：6 位、10 分钟、最多 3 次、只能用一次、只对申请它的会话有效；
  存 `verification` 表（identifier `admin-step-up:<sessionId>`，只存加盐 SHA-256），60 秒内不重发；
  邮件模板 `admin-step-up-code`，经 EMAIL_QUEUE 发往数据库中已验证的邮箱。
- 同一 TOTP 时间窗的验证码在同一账号的所有会话中只接受一次（记录在 `admin_step_up.last_totp_step`）。
- 限流与锁定：发码与校验经 `auth` 策略按 IP 与账号限流；连续失败 5 次（5 分钟窗口）锁定该账号的重新验证 15 分钟，
  写审计 `admin.step_up.locked`。成功写审计 `admin.step_up.verified`（方式与来源 IP）。
- 验证状态：表 `admin_step_up` 按会话一行，有效期自验证起计算、不随使用延长；会话退出、被吊销时级联删除。
  换浏览器（另一个会话）需重新验证。
- 入口：`features/admin/step-up/step-up.functions.ts` 的 `getStepUpStatus`、`sendStepUpCode`、`verifyStepUp`，均经 `requireAdmin`。
- 应急：丢失验证器与备用码时按 [救援 runbook](./runbooks/admin-step-up-rescue.md) 开启 `ADMIN_STEP_UP_RESCUE`；
  每次救援验证写审计并发运营通知 `admin.step_up.rescue`，后台持续显示警示条，问题解决后删除开关。

**Better Auth 核对结论**（better-auth 1.7.7 安装包源码，核对日期 2026-11-25）：

- `session.freshAge` 只看会话创建时间，恢复「新鲜」只能重新登录（产生新会话），不适合做 step-up。
  出处：[Session Management](https://www.better-auth.com/docs/concepts/session-management)。
- emailOTP 的用途是固定枚举、magicLink 与社交登录校验即新建会话，都不能用于「只验证」。
  出处：[Email OTP](https://www.better-auth.com/docs/plugins/email-otp)、[Magic Link](https://www.better-auth.com/docs/plugins/magic-link)。
- 2FA 插件已登录分支（`dist/plugins/two-factor/verify-two-factor.mjs`）不计失败、不锁定；`/two-factor/verify-totp`
  不返回命中的时间窗，且在绑定未完成时会新建会话并删除旧会话（`dist/plugins/two-factor/totp/index.mjs`）。
  因此 step-up 不调用这些端点，而是用 `better-auth/crypto` 的 `symmetricDecrypt` / `symmetricEncrypt` 与
  `auth.$context.secretConfig` 直接读写 `two_factor` 行，算法同插件默认值（HOTP-SHA1、6 位、30 秒、窗口 ±1，
  备用码 `encrypted` 存储），由 `packages/auth/test/admin-step-up.test.ts` 经插件真实接口绑定 2FA 后锁定兼容性。
  出处：[Two-Factor Authentication](https://www.better-auth.com/docs/plugins/2fa)、同窗重放 [issue #10387](https://github.com/better-auth/better-auth/issues/10387)。
- 密码校验使用本模板的 `passwordHasher.verify`（`packages/auth/src/password.ts`，兼容 Better Auth 默认 scrypt），
  直接比对 `account`（`provider_id = 'credential'`）的哈希，不经 Better Auth 端点。

**新增后台动作时的要求**：

1. 在 `actions.registry.ts`（插件在自己的清单中经 `defineAdminActions`）登记动作名、`stepUp` 与理由；
   涉及资金、他人身份或访问、长期凭据、密钥、套餐权益的写操作登记为敏感，按输入判定时写清条件。
2. 写入口用 `adminAction` / `withAdminAction` / `withDelegatedAdminAction` 并传登记的动作名（按输入判定的写成 `{ name, input }`），
   不要绕过包装直接写库。
3. 在守卫测试的用例表中为新的敏感入口加一行（静态扫描会提示缺失）。
4. 后台界面的调用经统一的 step-up 调用包装（验证后用原参数重试一次），表单内容不丢失。

## 3. 多租户：「个人空间」模型

### 核心规则
1. **所有业务数据归属 Workspace**（`organization`），从不直接归属用户。
2. 用户注册成功后（Better Auth `databaseHooks.user.create.after`）自动创建个人空间：`is_personal=true`，用户为 `owner`，并设为 `active_organization_id`。 个人空间的 id 与用户 id 相同，使补建在并发下保持幂等。
3. 计费主体是 Workspace：订阅、积分、订单都挂在 Workspace 上；积分流水额外记录 `user_id`。

### 开关行为

| 行为 | `multiTenant=false` | `multiTenant=true` |
|---|---|---|
| 个人空间 | ✅ 自动创建 | ✅ 自动创建 |
| 创建团队空间 | ❌ | ✅（受 `maxWorkspacesPerUser` 与套餐权益限制） |
| 邀请成员 | ❌ | ✅（仅团队空间） |
| 空间切换器 UI | 隐藏 | 显示 |
| URL | `/app/$slug/...` | `/app/$slug/...` |
| 席位计费 | — | 可选（权益 `maxSeats`） |

实现方式：代码路径完全一致，开关只影响 **UI 可见性** 与 **创建/邀请接口的准入校验**。关闭开关后已有的团队空间保持只读可访问（避免数据丢失）。

**URL 统一为 `/app/$slug/...`**：个人空间注册时自动生成 slug（如 `u-` + 短随机串，用户可改）。不为 `multiTenant=false` 单独做一套不带 slug 的路由——两套路由会让「代码路径完全一致」不成立，而且中途打开开关会让已分享出去的链接全部失效。`/app` 本身只做重定向：跳到 `active_organization_id` 对应空间（没有则跳个人空间）。

### 团队准入与邀请（P1）
- `teamWorkspaces` 对原生 organization 写接口统一校验数据库会话、成员角色和开关；owner 锁按用户 ID 排序，再取空间事务锁。创建与转让均检查团队 owner 数量上限，团队 slug 不能使用保留字或个人空间的 `u-` 前缀。关闭多租户后团队只读，个人空间仍可修改名称。
- owner / admin 可以邀请和管理普通成员，授予或撤销 owner 角色仅允许 owner；不能移除、退出或降级最后一个 owner。转让先把目标设为 owner，再把发起者降为 admin。个人空间的成员关系不可修改。
- 接受邀请必须匹配当前数据库中的收件邮箱，并且该邮箱已经验证；全局允许未验证邮箱登录不等于允许接受邀请。未验证收件人返回 403 `INVITATION_EMAIL_UNVERIFIED`，成员和邀请不发生变更；签名 Cookie 中旧的验证状态不能覆盖数据库。邀请页面在验证前不展示空间名称或角色，提供真实验证邮件入口并回到原邀请 URL。

### 当前空间的解析
- 优先级：URL 中的 `$slug` → session.active_organization_id → 用户的个人空间（后两者只用于 `/app` 的重定向）。
- `withWorkspace` 中间件解析后**每次请求查库**校验成员身份（不使用会话缓存中的数据，避免被移出的成员在缓存有效期内仍可访问），把 `{ workspace, member }` 注入上下文。

### 席位
- 接受邀请、新增成员时与 AI 任务提交一样，先取空间级事务锁 `pg_advisory_xact_lock(hashtextextended('ws:' || $ws, 0))`，再在同一事务内检查 `count(member) < maxSeats` 并插入，避免并发接受邀请导致超员。
- P1 的 `ResolveMaxSeats(workspaceId, sql)` 提供同一事务读取本地权益的接入点；web 共用 `resolveWorkspaceMaxSeats`，当前返回 `null`（不限席位），有限套餐数据由 P2 接入。接受邀请与直接新增成员共用锁和计数，测试验证最后一个席位并发时仅一人成功。
- 降级到席位更少的套餐时不自动移除成员：超员期间禁止新增成员，并在「账户设置」页提示 owner 处理。

### 数据隔离
- **共享库 + 共享表 + `workspace_id` 列**。
- `scoped(db, workspaceId)`（`@saas/db`）返回预绑定过滤条件的查询工具：`select` / `count` / `findById` / `insert`（自动填入空间 id）/ `update` / `delete` / `updateById` / `deleteById` / `transaction`；按 id 访问其他空间的记录与访问不存在的记录一样抛出 `NOT_FOUND`（404），不泄露记录是否存在。
- 禁止绕过：Biome GritQL 插件 `packages/db/lint/no-unscoped-workspace-query.grit` 在 `apps/web/src/features/**` 与 `apps/jobs/src/**`（不含测试）中拦截对带空间列的表的直接 `db.select().from(t)` / `insert` / `update` / `delete` / `db.query.t`，随 `pnpm check` 在 CI 中执行。新增带 `workspace_id` 的表时须同步插件中的表清单（有测试对照 schema 校验）。确需跨空间的系统任务用 `// biome-ignore lint/plugin: <理由>` 显式豁免。
- Postgres RLS 作为**可选加固**：事务内 `SET LOCAL app.workspace_id = ...` + 策略。Hyperdrive 以事务为单位复用连接，`SET LOCAL` 在事务内安全（待验证）；默认不启用以降低复杂度。
- R2 对象 key 以 `ws/{workspaceId}/...` 为前缀，下载一律经服务端鉴权后签发短期 URL。

## 4. 删除账号与空间

财务与审计数据必须保留，因此删除一律是「软删 + 匿名化」，不物理删除 `user` / `organization` 行（外键策略见 03-data-model §7）。

应用页面的 `withSession` 也直接调用 `requireFreshSession` 后再解析空间；上文缓存延迟仅适用于普通 Better Auth `getSession` 读取。个人空间补建在 owner 锁内检查封禁与软删，不会重新加入已删除空间。

**P1 已实现的删除流程**（`packages/auth/src/deletion.ts`）：
- `POST /api/auth/deletion/workspace` 仅允许团队 owner；实时查库验证会话、权限和空间状态，在事务中软删空间、取消 pending 邀请、移除全部成员、禁用空间 API Key，并清空指向该空间的活跃会话。`workspace.deleted` 审计记录保存 `originalOwnerUserIds`。
- `POST /api/auth/deletion/account` 要求十分钟内的真实登录；用户仍是团队唯一 owner 时拒绝并返回空间列表。个人空间软删、退出团队，用户邮箱改为 `deleted+{id}@invalid`，清空姓名、头像、语言和时区，删除密码/OAuth、会话、2FA、API Key 和属于该用户的验证值，永久封禁匿名账号。同一邮箱可重新注册全新账号。
- 删除钩子 `registerDeletionStep` 分为事务前的外部检查与事务内数据库执行；失败不会绕过检查，事务内失败回滚数据库变更。审计和财务引用继续指向原 user/organization 行。

删除事务同时把待失效的会话键写入专用 `verification.identifier=deletion-cleanup:<id>` 临时清理记录，保留 24 小时。KV 操作在事务提交后执行；失败明确返回 `deletionCompleted=true`，不会把已经完成的删除误报为回滚。jobs 的 `CACHE` 与 web 共用命名空间，由 jobs 的定时任务在保留期内尽力重试；成功移除记录，过期记录丢弃，缓存本身按会话 TTL 到期。原会话在数据库已吊销，应用和敏感操作立即拒绝；Better Auth 自带接口在签名 Cookie 缓存（约五分钟）过期后拒绝（KV 副本按数据库确认，不会被续期）。清理记录不含验证码键，不影响同邮箱新账号的验证值，也不写入永久审计日志。

**P1 恢复与到期清理**（`packages/auth/src/workspace-lifecycle.ts`）：
- `workspaceLifecyclePlugin(db, config.tenancy.maxWorkspacesPerUser)` 由 `createAuth` 挂载，提供 `POST /api/auth/admin/restore-workspace`（`{ workspaceId }`）；函数 `restoreWorkspace` 同样使用签名 Cookie 的数据库会话。仅当前平台 admin 可以恢复，拒绝模拟登录；事务内再次校验并锁住管理员会话和用户行，封禁、吊销或降权立即生效。
- 默认保留 30 天，期限从 `organization.deleted_at` 计算；到期即拒绝恢复，即使每日清理还未运行。按排序后的原 owner ID 获取 owner 锁，再获取空间锁。只恢复删除审计中仍有效的原 owner；已匿名化、永久封禁或仍在临时封禁期的 owner 不恢复，没有有效 owner 则拒绝。团队恢复遵循 `maxWorkspacesPerUser`，任何有效原 owner 达到上限时整体拒绝；个人空间不计团队上限。其他成员须重新邀请，旧邀请、API Key 和活跃会话不会恢复。
- jobs 每天 03:00 UTC（北京时间 11:00）执行 `cleanupExpiredWorkspaces`；每五分钟心跳先重试删除后的凭据缓存失效，再记录健康时间；失败会保留工作并在下一次心跳重试。P1 实际存在的空间内容表只有 `notification` 与 `invitation`，到期后删除这两类记录，永久保留 user、organization、全部 audit_log。事务内 `workspace.cleanup.completed` 审计关联本次 `workspace.deleted` 的 ID，重复运行不重复清理，已经清理的删除周期不能恢复。

**退款决策与后续阶段**：删除默认不退款。P1 删除确认文案说明默认不退款，并通过配置的支持邮箱引导用户联系客服；P1 没有付款查询或 `refund_request` 创建接口。P2 在 billing change 中实现续费订阅检查、个人订阅立即取消、积分 revoke 流水、按 `refundWindowDays` 提示先申请退款及 `refund_request`；已提交申请须继续保留并使用申请时的联系邮箱。注册赠送积分的邮箱哈希去重也属于 P2。P3/P4 在实际新增对话、AI 任务、文件和 R2 对象后接入运行中任务检查与到期内容清理，P1 不操作尚未存在的表或存储对象。

## 5. 后续扩展
- 租户自定义域名：Cloudflare for SaaS（Custom Hostnames）。
- 空间级 SSO / 审计导出：面向 B2B 时再做。
