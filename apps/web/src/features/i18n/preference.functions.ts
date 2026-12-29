import { ACCOUNT_SWITCHED, type SESSION_REQUIRED, type USER_BANNED } from '@saas/auth'
import { AppError, isPublicAppError } from '@saas/shared'
import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseStatus } from '@tanstack/react-start/server'
import { isLocale } from '../../paraglide/runtime.js'
import { accountSwitched } from '../../server/account-user.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { readRequestSession } from './session.server.ts'

/**
 * 手动选择也应用于已登录账号。
 * 不带 accountUserId（公开页）：没有有效会话时只由浏览器记 Cookie，匿名切换照常成功。
 * 带 accountUserId（帐户页、应用区等显示某个账号的页面，features/auth/page-account.ts）：按数据库实时会话核对，
 * 会话已失效 401 SESSION_REQUIRED、封禁 403 USER_BANNED、与当前会话不一致（另一标签页换了账号）409 ACCOUNT_SWITCHED，
 * 都不改任何账号的语言，页面提示后保持原语言。
 */
export const saveLanguagePreference = createServerFn({ method: 'POST' })
  // 入参写成对象类型：旧的 saveLanguagePreference({ data: 'zh' }) 在类型检查时就报错；运行时仍逐项校验
  .validator((input: { locale: string; accountUserId?: string }) => {
    if (!templateConfig.i18n.enabled) throw new AppError('NOT_FOUND', 'Not found', { status: 404 })
    const { locale, accountUserId } = (input ?? {}) as { locale?: unknown; accountUserId?: unknown }
    if (!isLocale(locale)) throw new TypeError('Unsupported locale')
    if (accountUserId !== undefined && (typeof accountUserId !== 'string' || !accountUserId))
      throw new TypeError('Invalid account')
    return { locale, accountUserId: accountUserId as string | undefined }
  })
  .handler(async ({ data }) => {
    const { db, auth } = getWebRuntime()
    let userId: string
    try {
      userId = (await readRequestSession({ auth, db, headers: getRequest().headers })).user.id
    } catch (error) {
      if (!(isPublicAppError(error) && (error.status === 401 || error.status === 403))) throw error
      if (data.accountUserId === undefined) return { ok: true as const }
      setResponseStatus(error.status)
      return {
        ok: false as const,
        code: error.code as typeof SESSION_REQUIRED | typeof USER_BANNED,
      }
    }
    if (data.accountUserId !== undefined && accountSwitched(userId, data.accountUserId))
      return { ok: false as const, code: ACCOUNT_SWITCHED }
    await auth.api.updateUser({ headers: getRequest().headers, body: { locale: data.locale } })
    return { ok: true as const }
  })
