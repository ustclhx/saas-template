import { ensurePersonalWorkspace, findPersonalWorkspace } from '@saas/auth'
import {
  clearSignupBonusAutoEligible,
  grantSignupBonus,
  type SignupBonusResult,
  signupNetworkHash,
} from '@saas/billing'
import type { Database } from '@saas/db'
import type { BackgroundTasks } from '@saas/platform'
import { safeErrorSummary } from '@saas/shared'
import { log } from '@saas/shared/log'
import { templateConfig } from './template-config.ts'

/** 登录响应最多为补建空间和发放积分多等的时间；超过后先返回，剩下的在后台做完 */
export const ACCOUNT_SETTLE_WAIT_MS = 3_000

/**
 * 发放注册赠送：个人空间缺失先补建（注册中断或补建失败过），再按统一规则发放。
 * 登录后的自动补发（auto）与账户页的手动领取共用，同网络上限对两者一样生效。
 */
export async function claimSignupBonusFor(input: {
  db: Database
  userId: string
  clientIp: string | null | undefined
  secret: string
  auto?: boolean
}): Promise<SignupBonusResult> {
  const { db, userId, clientIp, secret, auto = false } = input
  const personal =
    (await findPersonalWorkspace(db, userId)) ?? (await ensurePersonalWorkspace(db, { id: userId }))
  if (personal.deletedAt) {
    await clearSignupBonusAutoEligible(db, userId)
    return { status: 'not_eligible' }
  }
  return grantSignupBonus({
    db,
    userId,
    // 没有启用积分等同赠送为 0
    config: templateConfig.credits.enabled ? templateConfig.billing : { signupBonusCredits: 0 },
    networkHash: await signupNetworkHash(secret, clientIp),
    auto,
  })
}

/**
 * 登录、注册、验证邮箱已有结果之后的附加处理：出错只记日志，由下次登录补上；
 * 最多等 waitMs，之后交给后台继续，不改变登录结果。
 */
export async function settleAfterAuth(
  run: () => Promise<unknown>,
  background: BackgroundTasks | undefined,
  waitMs = ACCOUNT_SETTLE_WAIT_MS,
): Promise<void> {
  const work = Promise.resolve()
    .then(run)
    .then(
      () => undefined,
      // 数据库异常的正文带 SQL 参数，只记错误类别
      (error) => log.error('auth.account_settle_failed', { ...safeErrorSummary(error) }),
    )
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), waitMs)
  })
  const outcome = await Promise.race([work, late])
  clearTimeout(timer)
  if (outcome !== 'late') return
  log.warn('auth.account_settle_deferred')
  background?.waitUntil(work)
}
