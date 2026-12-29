import { requireFreshSession } from '@saas/auth'
import { isPublicAppError } from '@saas/shared'
import { describe, expect, it, vi } from 'vitest'

vi.mock('./local-demo.ts', () => ({ LOCAL_DEMO: true, LOCAL_DEMO_URL: 'http://localhost:3100' }))

import { readMarketingPricing } from '../features/marketing/pricing.server.ts'
import { createDemoRuntime, LOCAL_DEMO_ERROR } from './demo-runtime.ts'

const runtime = () => createDemoRuntime({ clientIp: null, requestId: 'demo' })
const demoError = expect.objectContaining({ code: LOCAL_DEMO_ERROR, status: 503 })

describe('本地演示的运行时', () => {
  it('漏掉的取库、认证与限流调用马上报出写明演示的错误', async () => {
    const { db, publicDb, auth, rateLimiter } = runtime()
    expect(() => db.select()).toThrow(demoError)
    expect(() => publicDb.query).toThrow(demoError)
    expect(() => auth.api).toThrow(demoError)
    await expect(rateLimiter.limit('auth', 'key')).rejects.toEqual(demoError)
    try {
      db.select()
    } catch (error) {
      expect(isPublicAppError(error)).toBe(true)
    }
  })

  it('平时登录留下的 Cookie 也按未登录处理，不去取库', async () => {
    const { db, auth } = runtime()
    const headers = new Headers({ cookie: 'better-auth.session_token=token.signature' })
    await expect(requireFreshSession({ db, auth, headers })).rejects.toMatchObject({
      code: 'SESSION_REQUIRED',
    })
  })

  it('认证接口返回 503', async () => {
    const response = await runtime().handleAuthRequest(new Request('http://localhost/api/auth/x'))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: LOCAL_DEMO_ERROR } })
  })

  it('定价页直接显示示例套餐，不能购买', async () => {
    const pricing = await readMarketingPricing(runtime())
    expect(pricing).not.toHaveProperty('snapshot')
    expect(pricing.plans.length).toBeGreaterThan(0)
    expect(pricing).toMatchObject({ purchaseClosed: true })
    expect(pricing.prices.some((price) => price.available)).toBe(false)
  })
})
