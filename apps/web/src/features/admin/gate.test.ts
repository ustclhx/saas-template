import { describe, expect, it, vi } from 'vitest'
import type { WebRuntime } from '../../server/runtime.ts'
import { gateAdminRequest, isGatedAdminPath } from './gate.ts'

const guard = vi.hoisted(() => ({ requireAdmin: vi.fn() }))
vi.mock('./guard.ts', async (load) => ({ ...(await load<object>()), ...guard }))

// 读取 db / auth 即失败：未命中守卫的路径不得触碰认证与数据库
const runtime = new Proxy({} as WebRuntime, {
  get(_target, key) {
    throw new Error(`runtime.${String(key)} must not be read`)
  },
})

describe('admin 门禁只匹配 /admin 与 /admin/…（public-site-availability）', () => {
  it.each(['/admin', '/admin/users', '/admin/settings/announcement'])('%s 受守卫', (path) => {
    expect(isGatedAdminPath(path)).toBe(true)
  })

  // /zh/admin 的语言前缀由语言守卫与路由自身的 beforeLoad 处理，不在此处查库
  it.each(['/administrator', '/admin-x', '/zh/admin', '/blog/admin', '/admin/'])(
    '%s 不受守卫，也不读取会话或数据库',
    async (path) => {
      expect(isGatedAdminPath(path)).toBe(false)
      const request = new Request(`https://example.test${path}`)
      await expect(gateAdminRequest(request, runtime)).resolves.toBe(request)
    },
  )
})

describe('鉴权读不出（数据库连不上）', () => {
  const live = { db: {}, auth: {} } as unknown as WebRuntime

  it('不抛错，原样交给路由（路由守卫再查、显示可重试的错误页）', async () => {
    guard.requireAdmin.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
    const request = new Request('https://example.test/admin?range=7')
    await expect(gateAdminRequest(request, live)).resolves.toBe(request)
  })

  it('非管理员仍改写到不存在的路径', async () => {
    const { AppError } = await import('@saas/shared')
    guard.requireAdmin.mockRejectedValueOnce(
      new AppError('NOT_FOUND', 'Not Found', { status: 404 }),
    )
    const rewritten = await gateAdminRequest(new Request('https://example.test/admin'), live)
    expect(new URL(rewritten.url).pathname).toBe('/__not-found')
  })
})
