import { ACCOUNT_SWITCHED, assertAccountUser, deleteAccount, deleteTeamWorkspace } from '@saas/auth'
import { isPublicAppError } from '@saas/shared'
import { createShareCardInvalidator } from '@saas/storage'
import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseStatus } from '@tanstack/react-start/server'
import { z } from 'zod'
import { withRealSession } from '../../server/middleware.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { createBillingDeletionSteps } from '../billing/deletion.server.ts'

async function remove(
  sessionUserId: string,
  { accountUserId, workspaceId }: { accountUserId: string; workspaceId?: string },
) {
  const runtime = getWebRuntime()
  const db = runtime.db
  const options = {
    db,
    auth: runtime.auth,
    headers: getRequest().headers,
    clientIp: runtime.requestMeta.clientIp,
    kv: runtime.cache,
    ...(runtime.files?.available &&
      runtime.files.value.shareCards && {
        cleanupShareCards: createShareCardInvalidator(runtime.files.value.shareCards, runtime.cache)
          .cleanupWorkspaceShareCards,
      }),
    additionalSteps: createBillingDeletionSteps(runtime.config, db, runtime.cache),
  }
  try {
    // 另一标签页换了账号：不删新账号或它的空间（@saas/auth/account-user）
    assertAccountUser(sessionUserId, accountUserId)
    if (workspaceId)
      await deleteTeamWorkspace({
        ...options,
        workspaceId,
        multiTenant: templateConfig.tenancy.multiTenant,
      })
    else await deleteAccount(options)
    return { ok: true as const }
  } catch (error) {
    if (!isPublicAppError(error)) throw error
    // 503 与换号的 409 改响应状态；其余业务拒绝（如仍是团队唯一 owner）照旧 200 带结果
    if (error.status === 503 || error.code === ACCOUNT_SWITCHED) setResponseStatus(error.status)
    return {
      ok: false as const,
      code: error.code,
      message: error.message,
      deletionCompleted: error.details?.deletionCompleted === true,
      workspaces: (error.details?.workspaces ?? []) as { id: string; name: string; slug: string }[],
    }
  }
}
/** accountUserId：页面加载时的用户 id，与当前会话不一致时拒绝 */
export const removeAccount = createServerFn({ method: 'POST' })
  .middleware([withRealSession])
  .validator(z.object({ accountUserId: z.string().min(1) }))
  .handler(({ context, data }) => remove(context.user.id, data))
export const removeWorkspace = createServerFn({ method: 'POST' })
  .middleware([withRealSession])
  .validator(z.object({ accountUserId: z.string().min(1), workspaceId: z.uuid() }))
  .handler(({ context, data }) => remove(context.user.id, data))
