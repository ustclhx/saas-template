import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'

/**
 * 不提供「信任此设备」（docs/04 §1「两步验证」）。Better Auth 的第二步接口接受两个我们不用的参数：
 * - `trustDevice`：发一份 30 天免第二步的凭据，改密码、重开两步验证都收不回；
 * - `disableSession`：不建会话就返回用户资料，绕过建会话时的封禁检查。
 * 请求体里只要出现就返回 400，接口不执行。按前缀匹配，没有启用的 `/two-factor/verify-otp` 也接受 trustDevice。
 */
const VERIFY_PREFIX = '/two-factor/verify-'
const REJECTED_FIELDS = ['trustDevice', 'disableSession']

export function twoFactorGuard() {
  return {
    id: 'two-factor-guard',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path?.startsWith(VERIFY_PREFIX) ?? false,
          handler: createAuthMiddleware(async (ctx) => {
            const body: unknown = ctx.body
            if (typeof body !== 'object' || body === null) return
            if (!REJECTED_FIELDS.some((field) => field in body)) return
            throw APIError.from('BAD_REQUEST', {
              code: 'TWO_FACTOR_OPTION_NOT_ALLOWED',
              message: 'This two-factor option is not available',
            })
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}

/** 去掉请求里的 `trust_device` Cookie：以前发出的凭据也不能让密码登录跳过第二步 */
export function dropTrustDeviceCookie(headers: Headers): void {
  const cookie = headers.get('cookie')
  if (!cookie?.includes('trust_device')) return
  const kept = cookie
    .split(';')
    .filter((part) => !part.split('=', 1)[0]?.trim().endsWith('.trust_device'))
  headers.set('cookie', kept.join(';').trim())
}
