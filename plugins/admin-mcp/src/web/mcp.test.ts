import { AppError } from '@saas/shared'
import { describe, expect, it, vi } from 'vitest'
import { respondToAdminMcp } from './mcp.ts'
import { verifyAdminApiToken } from './tokens.ts'

vi.mock('./tokens.ts', () => ({
  verifyAdminApiToken: vi.fn(async () => ({ id: 'token', adminId: 'admin', scopes: [] })),
  markAdminApiTokenUsed: vi.fn(),
}))

type McpRuntime = ReturnType<Parameters<typeof respondToAdminMcp>[1]>

const respond = (limit: () => Promise<{ success: boolean }>, headers?: Record<string, string>) =>
  respondToAdminMcp(
    new Request('https://example.test/api/admin/mcp', {
      method: 'POST',
      ...(headers && { headers }),
    }),
    () =>
      ({
        db: {},
        rateLimiter: { limit },
        config: { APP_URL: 'https://example.test' },
      }) as unknown as McpRuntime,
  )

describe('admin MCP 端点的限流（cache-rate-limit）', () => {
  it('限流服务出错或超时时返回 503，不放行', async () => {
    const response = await respond(
      async () => {
        throw new AppError('CACHE_UNAVAILABLE', 'Rate limit service unavailable', { status: 503 })
      },
      { authorization: 'Bearer token' },
    )
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { message: 'Service unavailable' } })
  })

  it('没有令牌时按 401 处理，不查令牌也不计数', async () => {
    vi.mocked(verifyAdminApiToken).mockClear()
    const limit = vi.fn(async () => ({ success: true }))
    const response = await respond(limit)
    expect(response.status).toBe(401)
    expect(verifyAdminApiToken).not.toHaveBeenCalled()
    expect(limit).not.toHaveBeenCalled()
  })
})
