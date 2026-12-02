import { aiTask, scoped } from '@saas/db'
import { notFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { withBilling } from '@web/server/feature-gates.ts'
import { withWorkspace } from '@web/server/middleware.ts'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getWorkspaceMediaSubmitOptions } from '../submit.server.ts'

export const getMediaSubmitPage = createServerFn({ method: 'GET' })
  .middleware([withBilling, withWorkspace])
  .inputValidator(z.object({ slug: z.string().min(1).max(64) }))
  .handler(({ context }) => getWorkspaceMediaSubmitOptions(context, getRequest().headers))

/**
 * 任务详情页的存在性检查：详情由客户端轮询读取，首屏只确认本空间有这条任务，
 * 不存在（含其他空间的任务）时抛出路由 notFound，页面返回 404，与对话不存在一致。
 */
export const checkMediaTaskPage = createServerFn({ method: 'GET' })
  .middleware([withBilling, withWorkspace])
  .inputValidator(z.object({ slug: z.string().min(1).max(64), taskId: z.string() }))
  .handler(async ({ context, data }) => {
    // 非 UUID 的链接直接视为不存在，不进数据库
    if (!z.uuid().safeParse(data.taskId).success) throw notFound()
    const [task] = await scoped(context.db, context.workspace.id)
      .select(aiTask, { fields: { id: aiTask.id }, where: eq(aiTask.id, data.taskId) })
      .limit(1)
    if (!task) throw notFound()
    return null
  })
