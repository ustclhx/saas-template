import { getSignupBonusCredits, listDeletionRefundReminders } from '@saas/billing'
import { createServerFn } from '@tanstack/react-start'
import { withSession } from '../../server/middleware.ts'
import { templateConfig } from '../../server/template-config.ts'
import { loadAccount } from './account.ts'

/**
 * 设置页数据：会话与封禁状态以数据库为准，未登录或已失效时由 withSession 跳转登录页，登录后回到本页。
 * 修改操作直接调用 Better Auth 的接口（/api/auth/*），其中修改密码、两步验证同样按数据库实时校验。
 */
export const getAccount = createServerFn({ method: 'GET' })
  .middleware([withSession])
  .handler(async ({ context: { db, user } }) => {
    const reminders = templateConfig.billing.enabled
      ? await listDeletionRefundReminders(
          { db, actorUserId: user.id, workspaceIds: [user.id] },
          templateConfig.billing.refundWindowDays,
        )
      : { eligiblePaymentIds: [], pendingRequests: [] }
    const personal = await db.query.organization.findFirst({
      where: (o, { eq }) => eq(o.id, user.id),
      columns: { slug: true },
    })
    return {
      deletionRefunds: {
        eligibleCount: reminders.eligiblePaymentIds.length,
        pendingCount: reminders.pendingRequests.length,
        billingHref: personal ? `/app/${personal.slug}/billing` : '/app',
      },
      ...(await loadAccount(db, user, templateConfig)),
      supportEmail: templateConfig.app.supportEmail,
      signupBonusCredits: templateConfig.credits.enabled
        ? templateConfig.billing.signupBonusCredits
        : 0,
      signupBonusReceived: templateConfig.credits.enabled
        ? await getSignupBonusCredits(db, user.id)
        : null,
    }
  })
