import { describe, expect, it } from 'vitest'
import {
  defaultRateLimitPolicies,
  type RateLimiter,
  type RateLimitPolicies,
  type RateLimitPolicy,
} from '../src/index.ts'

type Create = (
  policies?: Partial<RateLimitPolicies>,
) => Promise<{ limiter: RateLimiter; close?: () => Promise<void> }>

/** 两种目标共用的限流用例（cache-rate-limit 规格）：Cloudflare 的计数 Worker 与自托管的 Valkey 行为要一致。 */
export function rateLimitContract(target: string, create: Create) {
  const allowed = (results: readonly { success: boolean }[]) =>
    results.filter(({ success }) => success).length
  const withLimiter = async (
    policies: Partial<RateLimitPolicies> | undefined,
    run: (limiter: RateLimiter) => Promise<void>,
  ) => {
    const { limiter, close } = await create(policies)
    try {
      await run(limiter)
    } finally {
      await close?.()
    }
  }

  describe(`限流契约：${target}`, () => {
    it('限额与周期', () => {
      expect(defaultRateLimitPolicies).toEqual({
        auth: { limit: 10, periodSeconds: 60 },
        ai: { limit: 20, periodSeconds: 60 },
        api: { limit: 60, periodSeconds: 60 },
        shareCard: { limit: 30, periodSeconds: 60 },
        'admin-mcp': { limit: 120, periodSeconds: 60 },
      })
    })

    it.each(Object.entries(defaultRateLimitPolicies) as [RateLimitPolicy, { limit: number }][])(
      '%s：并发与逐个都恰好放行限额',
      async (policy, { limit }) => {
        await withLimiter(undefined, async (limiter) => {
          const burst = await Promise.all(
            Array.from({ length: limit + 15 }, () => limiter.limit(policy, 'burst')),
          )
          expect(allowed(burst)).toBe(limit)
          const sequential: boolean[] = []
          for (let i = 0; i < limit + 3; i++)
            sequential.push((await limiter.limit(policy, 'sequential')).success)
          expect(sequential.indexOf(false)).toBe(limit)
          expect(sequential.slice(limit)).toEqual([false, false, false])
        })
      },
    )

    it('不同的键、不同的策略互不影响', async () => {
      await withLimiter({ auth: { limit: 1, periodSeconds: 60 } }, async (limiter) => {
        expect(await limiter.limit('auth', 'a')).toEqual({ success: true })
        expect(await limiter.limit('auth', 'a')).toEqual({ success: false })
        expect(await limiter.limit('auth', 'b')).toEqual({ success: true })
        expect(await limiter.limit('ai', 'a')).toEqual({ success: true })
      })
    })

    it('窗口从第一次请求起算，被拒的请求不延长它，到期后重新计数', async () => {
      await withLimiter({ auth: { limit: 2, periodSeconds: 1 } }, async (limiter) => {
        const started = Date.now()
        const hit = () => limiter.limit('auth', 'window')
        expect([await hit(), await hit(), await hit()].map((r) => r.success)).toEqual([
          true,
          true,
          false,
        ])
        await new Promise((done) => setTimeout(done, 600))
        // 机器太慢、窗口已过时不作判断
        const late = await hit()
        if (Date.now() - started < 950) expect(late).toEqual({ success: false })
        await new Promise((done) => setTimeout(done, 600))
        expect(await hit()).toEqual({ success: true })
      })
    })
  })
}
