import { type Auth, type AuthEnv, type CreateAuthDeps, createAuth } from '@saas/auth'
import type { Database } from '@saas/db'
import type { BackgroundTasks } from '@saas/platform'
import { claimSignupBonusFor, settleAfterAuth } from './signup-bonus.ts'
import { templateConfig } from './template-config.ts'
import { resolveWorkspaceMaxSeats } from './workspace-data.ts'

/** 中立认证工厂；发信、注册准入与删除外部能力由 composition root 注入。 */
export function createWebAuth(
  config: AuthEnv & { BETTER_AUTH_SECRET: string },
  db: Database,
  deps: Omit<CreateAuthDeps, 'config' | 'onAccountActive'> & {
    readonly background?: BackgroundTasks | undefined
  },
): Auth {
  const { background, ...authDeps } = deps
  // 认证钩子只记下账号；登录处理结束后统一补建个人空间、发放注册赠送。
  // 衍生项目挂在登录或邮箱验证上的奖励也加在这里，不要写回认证钩子。
  const active = new Set<string>()
  const auth = createAuth(config, db, {
    ...authDeps,
    config: templateConfig,
    resolveMaxSeats: deps.resolveMaxSeats ?? resolveWorkspaceMaxSeats,
    onAccountActive: ({ id }) => active.add(id),
  })
  const handler = async (request: Request) => {
    const response = await auth.handler(request)
    const userIds = [...active]
    active.clear()
    if (userIds.length > 0)
      await settleAfterAuth(async () => {
        for (const userId of userIds)
          await claimSignupBonusFor({
            db,
            userId,
            clientIp: deps.clientIp,
            secret: config.BETTER_AUTH_SECRET,
            auto: true,
          })
      }, background)
    return response
  }
  return { ...auth, handler, fetch: handler }
}
