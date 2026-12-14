import { apiKey } from '@better-auth/api-key'
import { isMultiSite, isTestAccountEmail, type TemplateConfig } from '@saas/config'
import type { Database } from '@saas/db'
import * as schema from '@saas/db/schema'
import type { KeyValueStore, RateLimiter } from '@saas/platform'
import { newId } from '@saas/shared'
import { log } from '@saas/shared/log'
import { type BetterAuthOptions, betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-auth/api'
import {
  admin,
  emailOTP,
  lastLoginMethod,
  magicLink,
  organization,
  twoFactor,
} from 'better-auth/plugins'
import { eq } from 'drizzle-orm'
import { accountSettings, userSettingsFields } from './account-settings.ts'
import { accountUserCheck, accountUserGuard } from './account-user-guard.ts'
import { adminBootstrap } from './admin-bootstrap.ts'
import type { CleanupWorkspaceShareCards } from './ai-content-cleanup.ts'
import { authApiErrorOptions, authLogger, logAuthApiError } from './auth-log.ts'
import { type DeletionStep, deletionPlugin } from './deletion.ts'
import type { SendAuthEmail } from './email.ts'
import { emailVerificationOptions } from './email-verification.ts'
import { type AuthEnv, parseAuthEnv } from './env.ts'
import { freshSessionGuard } from './fresh-session.ts'
import { googleEmailOwnershipProven } from './oauth-email.ts'
import { EMAIL_OTP_EXPIRES_IN_SECONDS } from './otp-expiry.ts'
import { passwordHasher } from './password.ts'
import { personalWorkspaceHooks } from './personal-workspace.ts'
import { authProtection, TWO_FACTOR_SIGN_IN_PATHS } from './protection.ts'
import { sessionStorageOptions } from './session.ts'
import { signOutGuard } from './sign-out-guard.ts'
import { resolveRequestSite, resolveVerifiedSiteHost, SITE_HOST_MISMATCH_HEADER } from './site.ts'
import { type ResolveMaxSeats, teamWorkspaces } from './team-workspaces.ts'
import { dropTrustDeviceCookie, twoFactorGuard } from './two-factor-guard.ts'
import { verificationReservation } from './verification-reservation.ts'
import { workspaceLifecyclePlugin } from './workspace-lifecycle.ts'

// Better Auth 只支持从头解析 IP；入口包装会强制覆盖，客户端不能选择此值。
const CLIENT_IP_HEADER = 'x-saas-auth-client-ip'
const TWO_FACTOR_SIGN_IN_PATH_SET = new Set<string>(TWO_FACTOR_SIGN_IN_PATHS)

/**
 * emailOTP 插件自带的验证码找回 / 重置密码接口。没有邮箱密码登录（`auth.emailPassword` 关闭）时这组接口用不到，
 * 却能发事务邮件并写入密码，一并关闭（404）；`/email-otp/send-verification-otp` 的找回密码类型也不再发邮件。
 */
export const EMAIL_OTP_PASSWORD_RESET_PATHS = [
  '/forget-password/email-otp',
  '/email-otp/request-password-reset',
  '/email-otp/reset-password',
] as const

export interface CreateAuthDeps {
  readonly cache?: KeyValueStore | undefined
  readonly rateLimiter?: RateLimiter | undefined
  /** 可信运行时入口解析的本请求 IP。 */
  readonly clientIp?: string | null | undefined
  /** 可信运行时入口直接指定的已配置站点 ID（优先于请求 URL/Host 解析）。 */
  readonly site?: string | null | undefined
  readonly beforeUserCreate?: (user: { readonly email: string }, headers?: Headers) => Promise<void>
  /** 注册提交后调用；headers 缺失表示非浏览器请求。实现方自行兜底，抛错只记日志不影响注册。 */
  readonly onUserSignedUp?: (user: { readonly id: string }, headers?: Headers) => Promise<void>
  readonly deletionSteps?: readonly DeletionStep[]
  readonly cleanupShareCards?: CleanupWorkspaceShareCards
  /** 模板配置（`template.config.ts`），决定启用哪些登录方式与插件 */
  readonly config: TemplateConfig
  /** 认证邮件的发送点；由调用方注入（后续接 EMAIL_QUEUE），测试中用假实现 */
  readonly sendEmail: SendAuthEmail
  readonly resolveMaxSeats?: ResolveMaxSeats
  /** 仅测试注入 Turnstile siteverify 超时（默认 TURNSTILE_SITEVERIFY_TIMEOUT_MS）；业务调用方不传 */
  readonly turnstileTimeoutMs?: number | undefined
  /** Runs after verification is persisted, or after an already-verified registration's personal workspace.
   * Errors propagate; the caller must provide an idempotent callback and a claim endpoint for retries.
   */
  readonly onEmailVerified?: (user: {
    readonly id: string
    readonly email: string
  }) => Promise<unknown>
}

/**
 * 按请求创建 Better Auth 实例（design.md 决策 1）：每个请求传入该请求的 env 与 `createDb()` 实例，
 * 不要缓存到模块作用域。
 *
 * 登录方式按 `config.auth` 开关（specs/user-auth「可配置的登录方式」）：
 * - 邮箱密码关闭时注册 / 登录 / 找回密码接口返回错误；
 * - `emailOTP`、`magicLink`、`twoFactor` 关闭时不注册对应插件，其接口不存在（404）；
 *   邮箱密码关闭时 emailOTP 的验证码找回 / 重置密码接口同样 404（EMAIL_OTP_PASSWORD_RESET_PATHS）；
 * - 未启用的 OAuth 提供方不注册，以它发起登录会返回错误。
 * 数据库 schema 始终包含全部插件的表与字段（packages/db/src/schema/auth.ts），开关只影响接口。
 */
export function createAuth(env: AuthEnv, db: Database, deps: CreateAuthDeps) {
  const { config, sendEmail } = deps
  const vars = parseAuthEnv(env, config)
  const workspaceHooks = personalWorkspaceHooks(db, config)
  const bootstrapAdmin = adminBootstrap(db, vars.BOOTSTRAP_ADMIN_EMAILS)
  // 发验证邮件在人机验证前已核对过 ACCOUNT_USER_HEADER 的同一 HTTP 请求，accountUserGuard 不重复查库
  const verifiedAccountRequests = new WeakSet<Request>()

  const auth = betterAuth({
    appName: config.app.name,
    baseURL: resolveAuthBaseURL(config, vars.APP_URL),
    basePath: '/api/auth',
    // 禁用独立 OTP 校验；空间绑定与角色校验只经应用管理入口，原生 HTTP 接口不能绕过。
    disabledPaths: [
      '/email-otp/check-verification-otp',
      '/api-key/create',
      '/api-key/update',
      '/api-key/delete',
      '/api-key/get',
      '/api-key/list',
      // 「退出其他设备」与「设备列表」按缓存里的设备列表枚举会话：缓存写入失败时会漏登记，撤销时漏掉会话却返回成功。
      // 模板与衍生项目都没有页面用到，关闭（404）。要做设备管理，按数据库会话列出和撤销，不能直接重新打开这两个接口
      // （session-cache-failure.test.ts 守护）。改密码里的 revokeOtherSessions 参数走改密接口自己的撤销，不受影响。
      '/revoke-other-sessions',
      '/list-sessions',
      ...(config.auth.emailPassword ? [] : EMAIL_OTP_PASSWORD_RESET_PATHS),
    ],
    // 日志与接口异常只记固定错误类别，不带收件地址、验证码与 SQL 参数（auth-log.ts）
    logger: authLogger,
    onAPIError: authApiErrorOptions,
    secret: vars.BETTER_AUTH_SECRET,
    database: drizzleAdapter(db, { provider: 'pg', schema }),
    // 会话三层：Cookie 缓存 → KV → 数据库（session.ts）
    ...sessionStorageOptions(deps.cache, config.auth.sessionDays, {
      // 用查询构造器：后台封号等入口在事务里创建认证实例，传入的是事务对象（没有原始 SQL 客户端）
      exists: async (token) =>
        (
          await db
            .select({ id: schema.session.id })
            .from(schema.session)
            .where(eq(schema.session.token, token))
            .limit(1)
        ).length > 0,
    }),
    advanced: {
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      // 主键统一为 UUIDv7（design.md 决策 2），列类型为 uuid
      database: { generateId: () => newId() },
    },
    // 注册即创建个人空间，新会话默认以个人空间为活跃空间（personal-workspace.ts）
    databaseHooks: {
      ...workspaceHooks,
      user: {
        create: {
          before: async (
            user: { email: string; site?: string | null },
            context: { headers?: Headers | undefined; request?: Request | undefined } | null,
          ) => {
            const headers = context?.request?.headers ?? context?.headers
            await deps.beforeUserCreate?.(user, headers)
            const updates: Record<string, unknown> = {}
            // 测试邮箱域名的账号与建用户同一条写入标为测试账号：注册事件发送时据此不发，第一次就不计入
            // （exclude-test-accounts-from-metrics 决策 6）；后台代建账号同样经过这里
            if (isTestAccountEmail(user.email, config.admin.testEmailDomains))
              updates.testAccount = true
            // 多站模式下按可信站点/请求 URL 解析写入 user.site；调用方/插件已写入非空 site 时保留原值不覆盖
            if (isMultiSite(config) && !(typeof user.site === 'string' && user.site.trim())) {
              const site = resolveRequestSite(config, context?.request, context?.headers, deps.site)
              if (site) updates.site = site
            }
            if (Object.keys(updates).length > 0) return { data: { ...user, ...updates } }
          },
          after: async (user, context) => {
            await workspaceHooks.user.create.after(user, context)
            await bootstrapAdmin(user.id, 'user.create')
            // 后台代建账号带的是管理员的 Cookie，不能当作被创建用户的首触来源。
            if (deps.onUserSignedUp && !context?.path?.startsWith('/admin/')) {
              try {
                await deps.onUserSignedUp(
                  { id: user.id },
                  context?.request?.headers ?? context?.headers,
                )
              } catch (error) {
                log.warn('analytics.sign_up_failed', { error })
              }
            }
            // Better Auth defers create.after until registration commits. Keep the
            // injected callback outside the workspace hook's best-effort catch.
            if (user.emailVerified && deps.onEmailVerified) {
              const personal = await db.query.organization.findFirst({
                where: (o, { and, eq, isNull }) =>
                  and(eq(o.id, user.id), eq(o.isPersonal, true), isNull(o.deletedAt)),
              })
              if (personal) await deps.onEmailVerified({ id: user.id, email: user.email })
            }
          },
        },
        update: {
          // OTP 与 magic link 直接持久化验证标记，不经过 afterEmailVerification。
          after: async (user) => {
            if (user.emailVerified) await bootstrapAdmin(user.id, 'user.update')
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const workspace = await workspaceHooks.session.create.before(session)
            // 可信 auth.api 调用也不让传入 headers 决定会话 IP。
            return { data: { ...session, ...workspace?.data, ipAddress: deps.clientIp ?? null } }
          },
          after: async (session) => {
            await bootstrapAdmin(session.userId, 'session.create')
          },
        },
      },
    },
    user: {
      deleteUser: { enabled: false },
      // 用户设置中的语言与时区（tasks.md 5.2），取值由校验器限定；测试账号标记只给统计用，
      // 注册与资料更新不可写、会话与资料接口不返回（exclude-test-accounts-from-metrics 决策 1）
      additionalFields: {
        ...userSettingsFields(config),
        testAccount: {
          type: 'boolean',
          required: false,
          defaultValue: false,
          input: false,
          returned: false,
        },
        site: {
          type: 'string',
          required: false,
          input: false,
          returned: false,
        },
      },
    },
    emailAndPassword: {
      enabled: config.auth.emailPassword,
      requireEmailVerification: config.auth.requireEmailVerification,
      password: passwordHasher,
      // 经找回密码重置后与修改密码一样吊销全部会话（specs/user-auth「普通页面的吊销延迟」）
      revokeSessionsOnPasswordReset: true,
      // 不提供 sendResetPassword 时找回密码接口返回错误；关闭邮箱密码时找回密码一并关闭
      ...(config.auth.emailPassword && {
        sendResetPassword: async ({ user, url }) => {
          await sendEmail({ type: 'reset-password', to: user.email, url })
        },
      }),
    },
    emailVerification: {
      ...emailVerificationOptions(config, sendEmail),
      // Installed Better Auth names the post-update hook afterEmailVerification.
      // Verification remains committed if this callback fails: retry via the
      // authenticated claim entry, since replaying a verified link skips this hook.
      afterEmailVerification: async (user) => {
        await bootstrapAdmin(user.id, 'email.verify')
        await deps.onEmailVerified?.({ id: user.id, email: user.email })
      },
    },
    socialProviders: socialProviders(config, vars),
    plugins: [
      // 认证入口防刷：RL_AUTH 限流 + Turnstile（protection.ts）
      authProtection({
        rateLimiter: deps.rateLimiter,
        clientIp: deps.clientIp,
        turnstileSecret: config.auth.turnstile ? (vars.TURNSTILE_SECRET_KEY ?? null) : null,
        turnstileTimeoutMs: deps.turnstileTimeoutMs,
        checkAccountUser: accountUserCheck(db, verifiedAccountRequests),
      }),
      // 两步验证不接受「信任此设备」等参数（two-factor-guard.ts）
      twoFactorGuard(),
      // 敏感接口按数据库实时校验会话与封禁（fresh-session.ts）
      freshSessionGuard(db),
      // 退出登录一定删掉数据库会话，删不掉返回失败（sign-out-guard.ts）
      signOutGuard(db),
      // 旧标签页换号后不把修改写进新账号（account-user-guard.ts）
      accountUserGuard(db, verifiedAccountRequests),
      deletionPlugin(
        db,
        deps.cache,
        config.tenancy.multiTenant,
        deps.deletionSteps,
        deps.clientIp,
        deps.cleanupShareCards,
      ),
      verificationReservation(db),
      workspaceLifecyclePlugin(db, config.tenancy.maxWorkspacesPerUser, deps.clientIp),
      teamWorkspaces(db, config, sendEmail, deps.resolveMaxSeats, deps.clientIp, deps.site),
      // 用户设置：资料校验、修改密码时吊销其他会话（account-settings.ts）
      accountSettings(db, config, deps.clientIp),
      organization({
        // 团队空间的创建准入由 multiTenant 决定；个人空间由服务端创建（tasks.md 4.1）
        allowUserToCreateOrganization: config.tenancy.multiTenant,
        // organization 只软删、从不物理删除（docs/03-data-model.md §7）
        disableOrganizationDeletion: true,
        organizationHooks: {
          beforeCreateOrganization: async () => {
            throw APIError.from('FORBIDDEN', {
              code: 'USE_WORKSPACE_CREATION',
              message: 'Use authenticated team account creation',
            })
          },
          // Native server-only addMember cannot skip workspace admission.
          beforeAddMember: async () => {
            throw APIError.from('FORBIDDEN', {
              code: 'USE_WORKSPACE_INVITATION',
              message: 'Use the team account invitation flow',
            })
          },
        },
        schema: {
          organization: {
            additionalFields: {
              isPersonal: { type: 'boolean', required: true, defaultValue: false, input: false },
              site: { type: 'string', required: false, input: false },
              deletedAt: { type: 'date', required: false, input: false },
            },
          },
        },
        sendInvitationEmail: async ({ email, id, role, organization, inviter }) => {
          await sendEmail({
            type: 'invitation',
            to: email,
            invitationId: id,
            workspaceName: organization.name,
            inviterName: inviter.user.name,
            role,
          })
        },
      }),
      admin(),
      ...(config.auth.emailOtp
        ? [
            emailOTP({
              expiresIn: EMAIL_OTP_EXPIRES_IN_SECONDS,
              sendVerificationOTP: async ({ email, otp, type }) => {
                // 找回密码的验证码只能经已关闭的重置接口使用，不发邮件；接口照常返回成功，不暴露账号是否存在
                if (type === 'forget-password' && !config.auth.emailPassword) return
                await sendEmail({ type: 'otp', to: email, otp, purpose: type })
              },
            }),
          ]
        : []),
      ...(config.auth.magicLink
        ? [
            magicLink({
              sendMagicLink: async ({ email, url }) => {
                await sendEmail({ type: 'magic-link', to: email, url })
              },
            }),
          ]
        : []),
      ...(config.auth.twoFactor ? [twoFactor({ issuer: config.app.name })] : []),
      // 记住上次登录方式（只存方式名，不存邮箱），登录页据此标出「上次使用」并默认选中。
      // 必须注册在 twoFactor 之后，在 twoFactor 撤回第一步临时会话（setNewSession(null)）后再判断：
      // - 密码登录触发两步验证第一步时 newSession 已被清空，beforeStoreCookie 拦截，不提前写入；
      // - 两步验证第二步登录成功时（请求前无已有会话，ctx.context.session 为空）记录为 email；
      // - 已登录用户调用 /two-factor/verify-totp 开启两步验证时已有会话，不写入也不覆盖。
      lastLoginMethod({
        maxAge: config.auth.sessionDays * 24 * 60 * 60,
        customResolveMethod: (ctx) =>
          TWO_FACTOR_SIGN_IN_PATH_SET.has(ctx.path) && !ctx.context.session ? 'email' : null,
        beforeStoreCookie: (ctx) => ctx.context.newSession !== null,
      }),
      // 公开 API 的密钥按用户归属，workspace 记在 metadata 中（docs/03-data-model.md §1）
      ...(config.features.publicApi
        ? [
            apiKey({
              references: 'user',
              enableMetadata: true,
              rateLimit: { enabled: false },
              keyExpiration: { minExpiresIn: 1 / 1440 },
            }),
          ]
        : []),
    ],
  })
  // Better Auth 的 handler 与 fetch 是同一个请求处理函数，两者都走这里（入口头覆盖与异常脱敏）
  const handler = async (request: Request) => {
    // 在 Better Auth 内置限流与动态 baseURL 解析之前覆盖内部头；插件 onRequest 执行顺序太晚。
    const headers = new Headers(request.headers)
    headers.delete(CLIENT_IP_HEADER)
    headers.delete(SITE_HOST_MISMATCH_HEADER)
    if (deps.clientIp) headers.set(CLIENT_IP_HEADER, deps.clientIp)
    if (isMultiSite(config)) {
      // 清除转发主机头，统一由已核验的规范主机驱动 Better Auth 动态 baseURL（覆盖 www.、大小写、默认端口别名与冲突头）
      headers.delete('x-forwarded-host')
      const resolved = resolveVerifiedSiteHost(config, request, deps.site)
      if (resolved.mismatch) {
        log.warn('auth.site_host_mismatch', resolved.mismatch)
        headers.set(SITE_HOST_MISMATCH_HEADER, '1')
      }
      if (resolved.canonicalHost) {
        headers.set('host', resolved.canonicalHost)
      } else {
        headers.delete('host')
      }
    }
    dropTrustDeviceCookie(headers)
    try {
      const response = await auth.handler(new Request(request, { headers }))
      if (response.status === 500) logAuthApiError(request)
      return response
    } catch (error) {
      // onAPIError.throw 让未捕获异常抛到这里，只记固定错误类别（auth-log.ts）
      logAuthApiError(request, error)
      return new Response(null, { status: 500, statusText: 'Internal Server Error' })
    }
  }
  return { ...auth, handler, fetch: handler }
}

function resolveAuthBaseURL(config: TemplateConfig, appUrl: string) {
  if (!isMultiSite(config)) return appUrl
  const parsed = new URL(appUrl)
  const siteHosts = Object.values(config.sites).flatMap((decl) => decl.hosts)
  const allowedHosts = [...new Set([parsed.host, ...siteHosts])]
  return {
    allowedHosts,
    fallback: appUrl,
    protocol: (parsed.protocol === 'http:' ? 'auto' : 'https') as 'auto' | 'https',
  }
}

export type Auth = ReturnType<typeof createAuth>

function socialProviders(config: TemplateConfig, vars: ReturnType<typeof parseAuthEnv>) {
  const providers: NonNullable<BetterAuthOptions['socialProviders']> = {}
  for (const provider of config.auth.oauth) {
    if (provider === 'google' && vars.GOOGLE_CLIENT_ID && vars.GOOGLE_CLIENT_SECRET) {
      providers.google = {
        clientId: vars.GOOGLE_CLIENT_ID,
        clientSecret: vars.GOOGLE_CLIENT_SECRET,
        // 只有 Gmail 或带匹配 hd 的地址才算已验证，否则不按同邮箱并入已有账号（oauth-email.ts）
        mapProfileToUser: (profile) => ({ emailVerified: googleEmailOwnershipProven(profile) }),
      }
    }
    if (provider === 'github' && vars.GITHUB_CLIENT_ID && vars.GITHUB_CLIENT_SECRET) {
      providers.github = {
        clientId: vars.GITHUB_CLIENT_ID,
        clientSecret: vars.GITHUB_CLIENT_SECRET,
        // GitHub 的「已验证」是一次性的，证明不了邮箱现在仍归这个 GitHub 账号（oauth-email.ts）
        mapProfileToUser: () => ({ emailVerified: false }),
      }
    }
  }
  return providers
}
