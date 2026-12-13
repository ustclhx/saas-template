import { AppError } from '@saas/shared'
import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { getWebRuntime } from '../../server/runtime.ts'
import { readRequestSession } from '../i18n/session.server.ts'
import { executeAdminAuthAction } from './impersonation.server.ts'

export interface ImpersonationViewer {
  readonly userEmail: string
  readonly adminEmail: string
}

/**
 * 当前会话的模拟登录状态。只由横幅在水合后调用，响应属于当前会话：private, no-store，不进任何共享缓存。
 * 没有会话 Cookie 时在验签前返回 null，不读库。
 */
export const getImpersonation = createServerFn({ method: 'GET' }).handler(
  async (): Promise<ImpersonationViewer | null> => {
    setResponseHeader('cache-control', 'private, no-store')
    const runtime = getWebRuntime()
    const { db, auth } = runtime
    try {
      const fresh = await readRequestSession({
        auth,
        db,
        headers: getRequest().headers,
      })
      const adminId = fresh.session.impersonatedBy
      if (!adminId) return null
      const admin = await db.query.user.findFirst({
        where: (u, { eq }) => eq(u.id, adminId),
      })
      return { userEmail: fresh.user.email, adminEmail: admin?.email ?? adminId }
    } catch (error) {
      if (error instanceof AppError && [401, 403].includes(error.status)) return null
      throw error
    }
  },
)

export const stopAdminImpersonation = createServerFn({ method: 'POST' }).handler(async () => {
  const runtime = getWebRuntime()
  const response = await executeAdminAuthAction({
    db: runtime.db,
    runtime,
    headers: getRequest().headers,
    path: '/admin/stop-impersonating',
  })
  setResponseHeader('set-cookie', response.headers.getSetCookie())
  return { ok: true }
})
