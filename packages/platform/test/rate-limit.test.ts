import {
  env,
  evictDurableObject,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test'
import { AppError } from '@saas/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCloudflareRateLimiter } from '../src/cloudflare/index.ts'
import type { RateLimitCounter } from '../src/cloudflare/rate-limit-counter.ts'
import { rateLimitContract } from './rate-limit-contract.ts'

let run = 0
rateLimitContract('Cloudflare', async (policies) => {
  // 每个用例用自己的键，互不占用额度
  const prefix = `contract-${run++}:`
  const limiter = createCloudflareRateLimiter(env.RATE_LIMITER, { ...(policies && { policies }) })
  return { limiter: { limit: (policy, key) => limiter.limit(policy, prefix + key) } }
})

const counterOf = (policy: string, key: string) =>
  env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(`${policy}:${key}`))

afterEach(() => vi.restoreAllMocks())

describe('Cloudflare 的计数对象', () => {
  it('窗口内被驱逐后继续原来的计数', async () => {
    const limiter = createCloudflareRateLimiter(env.RATE_LIMITER)
    for (let i = 0; i < 10; i++) {
      expect(await limiter.limit('auth', 'evicted')).toEqual({ success: true })
      if (i === 4) await evictDurableObject(counterOf('auth', 'evicted'))
    }
    await evictDurableObject(counterOf('auth', 'evicted'))
    expect(await limiter.limit('auth', 'evicted')).toEqual({ success: false })
  })

  it('被拒的请求不写存储', async () => {
    const limiter = createCloudflareRateLimiter(env.RATE_LIMITER, {
      policies: { auth: { limit: 1, periodSeconds: 60 } },
    })
    await limiter.limit('auth', 'denied')
    const writes = await runInDurableObject(counterOf('auth', 'denied'), async (counter, state) => {
      const put = vi.spyOn(state.storage.kv, 'put')
      const setAlarm = vi.spyOn(state.storage, 'setAlarm')
      expect(await counter.hit(1, 60_000)).toBe(false)
      return put.mock.calls.length + setAlarm.mock.calls.length
    })
    expect(writes).toBe(0)
  })

  it('窗口结束后清空数据；触发时已有新窗口则推迟', async () => {
    const counter = counterOf('auth', 'cleanup')
    const stored = () =>
      runInDurableObject(counter, async (_, state) => ({
        entries: [...state.storage.kv.list()].length,
        alarm: await state.storage.getAlarm(),
      }))
    await counter.hit(5, 60_000)
    expect(await runDurableObjectAlarm(counter)).toBe(true)
    expect(await stored()).toEqual({ entries: 1, alarm: expect.any(Number) })
    await counter.hit(5, 60_000)
    await runInDurableObject(counter, async (_, state) => {
      state.storage.kv.put('window', { count: 2, resetAt: Date.now() - 1 })
    })
    await evictDurableObject(counter)
    expect(await runDurableObjectAlarm(counter)).toBe(true)
    expect(await stored()).toEqual({ entries: 0, alarm: null })
  })

  it('旧窗口的定时器来晚了，不会擦掉刚开的新窗口', async () => {
    const counter = counterOf('auth', 'stale-alarm')
    await counter.hit(2, 1)
    await new Promise((done) => setTimeout(done, 5))
    // 旧窗口已过、它的定时器还没清理，先来了新请求；中途被驱逐也一样，窗口从存储读回
    expect(await counter.hit(2, 60_000)).toBe(true)
    await evictDurableObject(counter)
    await runInDurableObject(counter, (instance) => instance.alarm())
    expect(await counter.hit(2, 60_000)).toBe(true)
    expect(await counter.hit(2, 60_000)).toBe(false)
  })

  // 只覆盖写入当场抛错；写入排队后才落盘失败由平台扣住结果，本地替身模拟不了，这里不作证明
  it('写入当场抛错时不放行，恢复后不多扣名额', async () => {
    const counter = counterOf('auth', 'write-failure')
    await runInDurableObject(counter, async (instance, state) => {
      const put = vi.spyOn(state.storage.kv, 'put').mockImplementation(() => {
        throw new Error('disk')
      })
      await expect(instance.hit(1, 60_000)).rejects.toThrow('disk')
      put.mockRestore()
    })
    expect(await counter.hit(1, 60_000)).toBe(true)
    expect(await counter.hit(1, 60_000)).toBe(false)
  })

  it('窗口到期后恢复全部额度，不等清理', async () => {
    const counter = counterOf('auth', 'recovery')
    expect(await counter.hit(2, 60_000)).toBe(true)
    expect(await counter.hit(2, 60_000)).toBe(true)
    expect(await counter.hit(2, 60_000)).toBe(false)
    // 直接把到期时间改到过去，不靠等待；移出内存后从存储读回
    await runInDurableObject(counter, async (_, state) => {
      state.storage.kv.put('window', { count: 2, resetAt: Date.now() - 1 })
    })
    await evictDurableObject(counter)
    expect(await counter.hit(2, 60_000)).toBe(true)
    expect(await counter.hit(2, 60_000)).toBe(true)
    expect(await counter.hit(2, 60_000)).toBe(false)
  })

  it('平台拿不到键：对象里没有名字', async () => {
    const limiter = createCloudflareRateLimiter(env.RATE_LIMITER)
    await limiter.limit('auth', 'auth:ip:203.0.113.9')
    const ids = await listDurableObjectIds(env.RATE_LIMITER)
    const id = counterOf('auth', 'auth:ip:203.0.113.9').id.toString()
    expect(ids.map(String)).toContain(id)
    const seen: (string | undefined)[] = []
    const spied = new Proxy(env.RATE_LIMITER, {
      get(target, property) {
        if (property === 'get')
          return (used: DurableObjectId) => {
            seen.push(used.name)
            return target.get(used)
          }
        const value = Reflect.get(target, property)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    await createCloudflareRateLimiter(spied).limit('auth', 'auth:ip:203.0.113.9')
    expect(seen).toEqual([undefined])
  })
})

describe('计数对象不可用时不放行', () => {
  /** 只替换计数调用，取编号的方法不变 */
  const failing = (hit: () => Promise<boolean>) =>
    ({
      idFromName: (name: string) => env.RATE_LIMITER.idFromName(name),
      idFromString: (id: string) => env.RATE_LIMITER.idFromString(id),
      get: () => ({ hit }),
    }) as unknown as DurableObjectNamespace<RateLimitCounter>
  const rejection = (promise: Promise<unknown>) => promise.catch((error: unknown) => error)

  it.each([
    ['抛错', () => Promise.reject(new Error('internal key 203.0.113.9'))],
    ['一直没有结果', () => new Promise<boolean>(() => {})],
  ])('%s：503，日志不含键与异常正文', async (_, hit) => {
    const lines: unknown[] = []
    for (const method of ['log', 'warn', 'error', 'info'] as const)
      vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args))
    const limiter = createCloudflareRateLimiter(failing(hit), { timeoutMs: 50 })
    const error = await rejection(limiter.limit('auth', 'auth:ip:203.0.113.9'))
    expect(error).toBeInstanceOf(AppError)
    expect(error).toMatchObject({ code: 'CACHE_UNAVAILABLE', status: 503 })
    expect(JSON.stringify(lines)).toContain('rate_limit.unavailable')
    expect(JSON.stringify(lines)).not.toContain('203.0.113.9')
  })

  it('计数在 503 之后才到：业务不继续，只多扣一个名额', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const policies = { auth: { limit: 2, periodSeconds: 60 } }
    let deliver = () => {}
    const held = new Promise<void>((done) => {
      deliver = done
    })
    let arrived: Promise<boolean> | undefined
    const late = failing(() => {
      arrived = held.then(() => counterOf('auth', 'late').hit(2, 60_000))
      return arrived
    })
    const business = vi.fn()
    const error = await rejection(
      createCloudflareRateLimiter(late, { policies, timeoutMs: 20 })
        .limit('auth', 'late')
        .then(business),
    )
    expect(error).toMatchObject({ code: 'CACHE_UNAVAILABLE', status: 503 })
    deliver()
    expect(await arrived).toBe(true)
    expect(business).not.toHaveBeenCalled()

    const limiter = createCloudflareRateLimiter(env.RATE_LIMITER, { policies })
    expect(await limiter.limit('auth', 'late')).toEqual({ success: true })
    expect(await limiter.limit('auth', 'late')).toEqual({ success: false })
  })

  it('没有绑定：503', async () => {
    const error = await rejection(createCloudflareRateLimiter(undefined).limit('auth', 'k'))
    expect(error).toMatchObject({ code: 'CAPABILITY_UNAVAILABLE', status: 503 })
  })
})
