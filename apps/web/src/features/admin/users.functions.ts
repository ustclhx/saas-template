import { createServerFn } from '@tanstack/react-start'
import { getRequest, setResponseHeader } from '@tanstack/react-start/server'
import { z } from 'zod'
import { getWebRuntime } from '../../server/runtime.ts'
import { adminAction } from './action.server.ts'
import { adminMiddleware } from './admin.functions.ts'
import { executeAdminAuthAction } from './impersonation.server.ts'
import { ADMIN_SORTS, TEST_ACCOUNT_FILTERS } from './list.ts'
import { adminRecordOr404 } from './record.ts'
import { adminUserDetail, listAdminUsers, setTestAccounts } from './users.ts'

export const getAdminUsers = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .validator(
    z.object({
      offset: z.number().int().min(0).max(100_000),
      q: z.string().max(200).optional(),
      sort: z.enum(ADMIN_SORTS).optional().catch(undefined),
      test: z.enum(TEST_ACCOUNT_FILTERS).optional().catch(undefined),
    }),
  )
  .handler(({ context, data }) => listAdminUsers(context.db, data))

export const getAdminUser = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .validator(z.object({ id: z.string() }))
  .handler(({ context, data }) =>
    adminRecordOr404(data.id, (id) => adminUserDetail(context.db, id)),
  )

export const setAdminUserBan = createServerFn({ method: 'POST' })
  .middleware([adminMiddleware])
  .validator(
    z.object({ userId: z.uuid(), banned: z.boolean(), reason: z.string().trim().min(1).max(2000) }),
  )
  .handler(async ({ context, data }) => {
    await executeAdminAuthAction({
      db: context.db,
      runtime: getWebRuntime(),
      headers: getRequest().headers,
      path: data.banned ? '/admin/ban-user' : '/admin/unban-user',
      body: { userId: data.userId, banReason: data.reason },
    })
    return { ok: true }
  })

export const setAdminUserTestAccount = createServerFn({ method: 'POST' })
  .middleware([adminMiddleware])
  .validator(z.object({ userId: z.uuid(), testAccount: z.boolean() }))
  .handler((input) =>
    adminAction(
      'user.test_account.set',
      async ({
        data,
        ...scope
      }: Parameters<typeof setTestAccounts>[0] & {
        data: { userId: string; testAccount: boolean }
      }) => {
        await setTestAccounts(scope, { userIds: [data.userId], testAccount: data.testAccount })
        return { ok: true }
      },
      (data) => [data.userId],
    )(input),
  )

export const startAdminImpersonation = createServerFn({ method: 'POST' })
  .middleware([adminMiddleware])
  .validator(z.object({ userId: z.uuid() }))
  .handler(async ({ context, data }) => {
    const response = await executeAdminAuthAction({
      db: context.db,
      runtime: getWebRuntime(),
      headers: getRequest().headers,
      path: '/admin/impersonate-user',
      body: data,
    })
    setResponseHeader('set-cookie', response.headers.getSetCookie())
    return { ok: true }
  })
