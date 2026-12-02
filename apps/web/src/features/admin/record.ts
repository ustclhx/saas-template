import { AppError } from '@saas/shared'
import { notFound } from '@tanstack/react-router'
import { z } from 'zod'

/**
 * 后台按 id 打开的详情页：非 UUID 的链接与不存在的记录都抛出路由 notFound（页面 404），
 * 不当作参数错误或服务端错误（500）；其他错误原样抛出。
 */
export async function adminRecordOr404<T>(id: string, load: (id: string) => Promise<T>) {
  if (!z.uuid().safeParse(id).success) throw notFound()
  try {
    return await load(id)
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') throw notFound()
    throw error
  }
}
