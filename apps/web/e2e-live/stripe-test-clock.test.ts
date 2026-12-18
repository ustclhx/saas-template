import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createClockCustomer,
  deleteTestClock,
  stripeApi,
  type TestClock,
  withTestClocks,
} from './stripe-test-clock.ts'

// 替身 fetch：不发出任何真实 Stripe 请求
const fetchMock = vi.fn<typeof fetch>()
const FAKE_SECRET = 'sk_test_fake_secret_value'

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', FAKE_SECRET)
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const clock = (id: string, status: TestClock['status'] = 'ready') => ({
  id,
  status,
  frozen_time: 0,
})
/** 响应正文里带假凭据，任何报错都不能出现它 */
const leaky = (status: number, code: string) =>
  json(status, { error: { code, message: `leaked ${FAKE_SECRET}` } })

describe('stripeApi 报错', () => {
  it('只带方法、路径首段、HTTP 状态与安全错误码，不带响应正文', async () => {
    fetchMock.mockResolvedValueOnce(leaky(400, 'parameter_invalid'))
    const error = await stripeApi('POST', 'customers').then(
      () => undefined,
      (e: unknown) => e as Error,
    )
    expect(error?.message).toBe(
      'Stripe acceptance POST customers returned HTTP 400 parameter_invalid',
    )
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
    fetchMock.mockResolvedValueOnce(leaky(500, 'api_error'))
    const error = await deleteTestClock('clock_1').then(
      () => undefined,
      (e: unknown) => e as Error,
    )
    expect(error?.message).toContain('clock_1')
    expect(error?.message).toContain('HTTP 500 api_error')
    expect(error?.message).toContain('Subscriptions → Simulations → Finish simulation')
    expect(error?.message).not.toContain('leaked')
    expect(error?.message).not.toContain(FAKE_SECRET)

    fetchMock.mockResolvedValueOnce(json(404, { error: { code: 'Weird Code <b>' } }))
    await expect(deleteTestClock('clock_2')).rejects.toThrow(/clock_2 was NOT deleted \(HTTP 404\)/)
  })
})

describe('withTestClocks', () => {
  const created = (id: string) => json(200, clock(id))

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

  it('建 customer 与删除时钟同时失败：聚合报错两份都在，且不带任何响应正文', async () => {
    fetchMock
      .mockResolvedValueOnce(created('clock_d'))
      .mockResolvedValueOnce(leaky(402, 'card_declined'))
      .mockResolvedValueOnce(leaky(500, 'api_error'))
    const error = await withTestClocks(async (clocks) => {
      const clock = await clocks.create('d')
      await createClockCustomer(clock.id, 'a@example.com', false)
    }).then(
      () => undefined,
      (e: unknown) => e as AggregateError,
    )
    expect(error).toBeInstanceOf(AggregateError)
    expect(error?.message).toContain(
      'Acceptance failed: Stripe acceptance POST customers returned HTTP 402 card_declined',
    )
    expect(error?.message).toContain(
      'Cleanup failed: Stripe test clock clock_d was NOT deleted (HTTP 500 api_error)',
    )
    for (const text of [error?.message, ...(error?.errors ?? []).map((e: Error) => e.message)]) {
      expect(text).not.toContain('leaked')
      expect(text).not.toContain(FAKE_SECRET)
    }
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
