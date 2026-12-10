import { ACCOUNT_SWITCHED } from '@saas/auth'
import { AppError } from '@saas/shared'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { isLocale } from '../../paraglide/runtime.js'
import { accountSwitched } from '../../server/account-user.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { readRequestSession } from './session.server.ts'

/**
 * 手动选择也应用于已登录账号；没有有效会话时只由浏览器记 Cookie。
 * accountUserId：帐户页、应用区等显示某个账号的页面上，页面加载时的账号（features/auth/page-account.ts）。
 * 与当前会话不一致（另一标签页换了账号）时 409 ACCOUNT_SWITCHED，不改新账号的语言。公开页不传。
 */
export const saveLanguagePreference = createServerFn({ method: 'POST' })
  .validator((input: unknown) => {
    if (!templateConfig.i18n.enabled) throw new AppError('NOT_FOUND', 'Not found', { status: 404 })
    const { locale, accountUserId } = (input ?? {}) as { locale?: unknown; accountUserId?: unknown }
    if (!isLocale(locale)) throw new TypeError('Unsupported locale')
    if (accountUserId !== undefined && (typeof accountUserId !== 'string' || !accountUserId))
      throw new TypeError('Invalid account')
    return { locale, accountUserId: accountUserId as string | undefined }
  })
  .handler(async ({ data }) => {
    const { db, auth } = getWebRuntime()
    let userId: string | null = null
    try {
      userId = (await readRequestSession({ auth, db, headers: getRequest().headers })).user.id
    } catch (error) {
      if (!(error instanceof AppError && [401, 403].includes(error.status))) throw error
    }
    if (userId === null) return { ok: true as const }
    if (data.accountUserId !== undefined && accountSwitched(userId, data.accountUserId))
      return { ok: false as const, code: ACCOUNT_SWITCHED }
    await auth.api.updateUser({ headers: getRequest().headers, body: { locale: data.locale } })
    return { ok: true as const }
  })
