import type { BetterAuthPlugin } from 'better-auth'
import { createAuthMiddleware } from 'better-auth/api'

/**
 * 登录成功或邮箱变为已验证时，同步通知仍带待补发标记（`user.signupBonusAutoEligible`）的账号，
 * 由调用方在登录响应确定之后统一补建个人空间、发放注册赠送。这里只通知，不查库、不等待：
 * 钩子里出错会改变登录结果，注册事务没提交时也查不到用户。
 *
 * 标记处理完即清，所以已有账号和处理过的账号不会通知，也没有额外查询。
 */
export type OnAccountActive = (user: { readonly id: string }) => void

/** 后台代建、封禁、模拟登录都走这些路径：不是用户本人的操作，用的也是管理员的网络 */
export const isAdminAuthPath = (path: string | undefined) => path?.startsWith('/admin/') ?? false

export function notifyAccountActive(notify: OnAccountActive | undefined, user: { id: string }) {
  const { signupBonusAutoEligible } = user as { signupBonusAutoEligible?: unknown }
  if (notify && signupBonusAutoEligible === true) notify({ id: user.id })
}

/**
 * 登录成功的判断：本次请求建立了会话。必须注册在 twoFactor 之后——第一步会先建临时会话再撤回，
 * 撤回后 `newSession` 为空，不通知；第二步通过才通知。不列登录路径，新增登录方式自动包含。
 */
export function accountActivePlugin(notify: OnAccountActive) {
  return {
    id: 'account-active',
    hooks: {
      after: [
        {
          matcher: (ctx) => !isAdminAuthPath(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const created = ctx.context.newSession
            if (!created) return
            const { impersonatedBy } = created.session as { impersonatedBy?: string | null }
            if (!impersonatedBy) notifyAccountActive(notify, created.user)
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}
