import { ACCOUNT_SWITCHED } from '@saas/auth'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { accountSwitched } from '../../server/account-user.ts'
import { withCredits } from '../../server/feature-gates.ts'
import { withSession } from '../../server/middleware.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { claimSignupBonusFor } from '../../server/signup-bonus.ts'

/**
 * Identity and verification are resolved from the database, never from browser input.
 * accountUserId 只用来核对：页面加载时的用户与当前会话不一致（另一标签页换了账号）时不发放（@saas/auth/account-user）。
 */
export const claimSignupBonus = createServerFn({ method: 'POST' })
  .middleware([withCredits, withSession])
  .validator(z.object({ accountUserId: z.string().min(1) }))
  .handler(({ context, data }) => {
    if (accountSwitched(context.user.id, data.accountUserId))
      return { status: 'account_switched' as const, code: ACCOUNT_SWITCHED }
    const { config, requestMeta } = getWebRuntime()
    return claimSignupBonusFor({
      db: context.db,
      userId: context.user.id,
      clientIp: requestMeta.clientIp,
      secret: config.BETTER_AUTH_SECRET,
    })
  })
