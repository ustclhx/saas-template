import { AppError, newId } from '@saas/shared'
import { isNotFound } from '@tanstack/react-router'
import { describe, expect, it, vi } from 'vitest'
import { adminRecordOr404 } from './record.ts'

describe('adminRecordOr404', () => {
  it('非 UUID 的链接直接按不存在处理，不读取数据', async () => {
    const load = vi.fn()
    await expect(adminRecordOr404('not-a-uuid', load)).rejects.toSatisfy(isNotFound)
    expect(load).not.toHaveBeenCalled()
  })

  it('记录不存在（NOT_FOUND）转为路由 notFound，其他错误原样抛出', async () => {
    const missing = () =>
      Promise.reject(new AppError('NOT_FOUND', 'User not found', { status: 404 }))
    await expect(adminRecordOr404(newId(), missing)).rejects.toSatisfy(isNotFound)
    const broken = new Error('db down')
    await expect(adminRecordOr404(newId(), () => Promise.reject(broken))).rejects.toBe(broken)
  })

  it('记录存在时返回读取结果', async () => {
    const id = newId()
    await expect(adminRecordOr404(id, async (value) => ({ id: value }))).resolves.toEqual({ id })
  })
})
