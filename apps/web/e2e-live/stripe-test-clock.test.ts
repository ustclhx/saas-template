import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACCEPTANCE_CLOCK_NAME_PREFIX,
  acceptanceClockName,
  cleanupStaleAcceptanceClocks,
  deleteTestClock,
  staleAcceptanceClocks,
  type TestClock,
  withTestClocks,
} from './stripe-test-clock.ts'

// 替身 fetch：不发出任何真实 Stripe 请求
const fetchMock = vi.fn<typeof fetch>()
const FAKE_SECRET = 'sk_test_fake_secret_value'

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', FAKE_SECRET)
  vi.stubEnv('STRIPE_ACCEPTANCE_DEBUG', '1')
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const clock = (id: string, name: string | null, status: TestClock['status'] = 'ready') => ({
  id,
  name,
  status,
  frozen_time: 0,
  created: 0,
})

describe('staleAcceptanceClocks', () => {
  const now = 10_000
  it('只选本验收前缀、租期已过且不在推进中的时钟', () => {
    const clocks = [
      clock('expired', acceptanceClockName('a', now - 1)),
      clock('expired-advancing', acceptanceClockName('b', now - 1), 'advancing'),
      clock('in-lease', acceptanceClockName('c', now + 60)),
      clock('legacy-no-lease', `${ACCEPTANCE_CLOCK_NAME_PREFIX}old`),
      clock('other', 'someone else'),
      clock('unnamed', null),
    ]
    expect(staleAcceptanceClocks(clocks, now).map((c) => c.id)).toEqual(['expired'])
  })
})

describe('deleteTestClock', () => {
  it('404 resource_missing（另一轮刚删掉）视为已删', async () => {
    fetchMock.mockResolvedValueOnce(
      json(404, { error: { code: 'resource_missing', message: 'No such clock' } }),
    )
    await expect(deleteTestClock('clock_gone')).resolves.toBeUndefined()
  })

  it('其他失败报错只带时钟 ID、HTTP 状态和安全错误码，不带响应正文', async () => {
    fetchMock.mockResolvedValueOnce(
      json(500, { error: { code: 'api_error', message: `leaked ${FAKE_SECRET}` } }),
    )
    const error = await deleteTestClock('clock_1').then(
      () => undefined,
      (e: unknown) => e as Error,
    )
    expect(error?.message).toContain('clock_1')
    expect(error?.message).toContain('HTTP 500 api_error')
    expect(error?.message).toContain('Subscriptions → Simulations → End simulation')
    expect(error?.message).not.toContain('leaked')
    expect(error?.message).not.toContain(FAKE_SECRET)

    fetchMock.mockResolvedValueOnce(json(404, { error: { code: 'Weird Code <b>' } }))
    await expect(deleteTestClock('clock_2')).rejects.toThrow(/clock_2 was NOT deleted \(HTTP 404\)/)
  })
})

describe('cleanupStaleAcceptanceClocks', () => {
  it('两轮并发清同一个旧时钟：后删的遇到 404 不中止', async () => {
    const list = {
      data: [clock('clock_old', acceptanceClockName('a', 1))],
      has_more: false,
    }
    let deletes = 0
    fetchMock.mockImplementation(async (_url, init) => {
      if (init?.method === 'GET') return json(200, list)
      deletes += 1
      return deletes === 1
        ? json(200, { id: 'clock_old', deleted: true })
        : json(404, { error: { code: 'resource_missing' } })
    })
    await expect(
      Promise.all([cleanupStaleAcceptanceClocks(), cleanupStaleAcceptanceClocks()]),
    ).resolves.toEqual([1, 1])
    expect(deletes).toBe(2)
  })
})

describe('withTestClocks', () => {
  const created = (id: string) => json(200, clock(id, acceptanceClockName('x', 9e9)))

  it('建钟后主体失败（如建 customer 出错）也会删掉时钟，并原样抛出原失败', async () => {
    const original = new Error('customer create failed')
    fetchMock
      .mockResolvedValueOnce(created('clock_a'))
      .mockResolvedValueOnce(json(200, { deleted: true }))
    await expect(
      withTestClocks(async (clocks) => {
        await clocks.create('a')
        throw original
      }),
    ).rejects.toBe(original)
    expect(fetchMock.mock.calls.at(-1)?.[1]?.method).toBe('DELETE')
  })

  it('原失败与删除失败同时发生时两份信息都保留', async () => {
    const original = new Error('assertion failed')
    fetchMock
      .mockResolvedValueOnce(created('clock_b'))
      .mockResolvedValueOnce(json(500, { error: { code: 'api_error' } }))
    const error = await withTestClocks(async (clocks) => {
      await clocks.create('b')
      throw original
    }).then(
      () => undefined,
      (e: unknown) => e as AggregateError,
    )
    expect(error).toBeInstanceOf(AggregateError)
    expect(error?.errors[0]).toBe(original)
    expect(error?.message).toContain('assertion failed')
    expect(error?.message).toContain('clock_b was NOT deleted')
  })

  it('主体成功但删除失败时报错', async () => {
    fetchMock
      .mockResolvedValueOnce(created('clock_c'))
      .mockResolvedValueOnce(json(500, { error: { code: 'api_error' } }))
    await expect(
      withTestClocks(async (clocks) => {
        await clocks.create('c')
        return 'ok'
      }),
    ).rejects.toThrow('clock_c was NOT deleted')
  })
})
