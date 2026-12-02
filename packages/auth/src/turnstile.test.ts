import { AppError } from '@saas/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkTurnstile,
  requireTurnstile,
  TURNSTILE_SITEVERIFY_TIMEOUT_MS,
  TURNSTILE_SITEVERIFY_URL,
} from './protection.ts'

// siteverify 结果分类（design D2）：注入 fetch，不访问外部服务。
// 只有 2xx 且 success === true 放行；其余分支都不放行，并按 D2 区分 403 与 503。

const SECRET = 'secret-value-0123456789'
const TOKEN = 'token-value-abcdef'
const IP = '203.0.113.9'

function logs() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const lines = () => [...warn.mock.calls, ...error.mock.calls].map((call) => String(call[0]))
  return {
    warn: () =>
      warn.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>),
    error: () =>
      error.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>),
    /** 序列化后的日志不含令牌、secret、IP */
    expectNoSensitive() {
      for (const line of lines()) {
        expect(line).not.toContain(TOKEN)
        expect(line).not.toContain(SECRET)
        expect(line).not.toContain(IP)
      }
    },
  }
}

const json = (body: unknown, status = 200) => vi.fn(async () => Response.json(body, { status }))
const check = (fetch: typeof globalThis.fetch, token: string | null = TOKEN) =>
  checkTurnstile(SECRET, token, IP, { source: 'auth', fetch })

afterEach(() => {
  vi.restoreAllMocks()
})

describe('checkTurnstile', () => {
  it('2xx 且 success === true 时放行，请求带 secret、令牌、IP 与超时 signal', async () => {
    const log = logs()
    const fetch = json({ success: true })
    expect(await check(fetch)).toEqual({ outcome: 'passed' })
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(TURNSTILE_SITEVERIFY_URL)
    const form = init.body as FormData
    expect([form.get('secret'), form.get('response'), form.get('remoteip')]).toEqual([
      SECRET,
      TOKEN,
      IP,
    ])
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(log.warn()).toEqual([])
    expect(log.error()).toEqual([])
    expect(TURNSTILE_SITEVERIFY_TIMEOUT_MS).toBe(8_000)
  })

  it('超时：fetch 在 signal 触发前不返回 → unavailable/timeout，在上限后不久返回', async () => {
    const log = logs()
    const fetch = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    )
    const started = Date.now()
    const result = await checkTurnstile(SECRET, TOKEN, IP, {
      source: 'growth',
      fetch,
      timeoutMs: 50,
    })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result).toEqual({ outcome: 'unavailable', reason: 'timeout' })
    const [entry] = log.warn()
    expect(entry).toMatchObject({
      level: 'warn',
      event: 'turnstile.siteverify.unavailable',
      source: 'growth',
      reason: 'timeout',
      errorName: 'TimeoutError',
    })
    expect(entry?.durationMs).toBeGreaterThanOrEqual(40)
    log.expectNoSensitive()
  })

  it('响应头已到、读取响应体时超时 → unavailable/timeout', async () => {
    const log = logs()
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const stream = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
        },
      })
      return new Response(stream, { status: 200 })
    })
    const result = await checkTurnstile(SECRET, TOKEN, IP, { source: 'auth', fetch, timeoutMs: 50 })
    expect(result).toEqual({ outcome: 'unavailable', reason: 'timeout' })
    expect(log.warn()[0]).toMatchObject({ reason: 'timeout' })
  })

  it('网络错误 → unavailable/network，只记异常类名不记 message', async () => {
    const log = logs()
    const fetch = vi.fn(async () => {
      throw new TypeError(`connect failed ${IP} ${SECRET}`)
    })
    expect(await check(fetch)).toEqual({ outcome: 'unavailable', reason: 'network' })
    expect(log.warn()).toEqual([
      expect.objectContaining({ reason: 'network', errorName: 'TypeError', source: 'auth' }),
    ])
    log.expectNoSensitive()
  })

  it.each([500, 429, 403])(
    '非 2xx（%i）→ unavailable/http_status，带 HTTP 状态',
    async (status) => {
      const log = logs()
      expect(await check(json({ success: true, echo: TOKEN }, status))).toEqual({
        outcome: 'unavailable',
        reason: 'http_status',
      })
      expect(log.warn()).toEqual([
        expect.objectContaining({ reason: 'http_status', httpStatus: status }),
      ])
      log.expectNoSensitive()
    },
  )

  it.each([
    ['响应体不是 JSON', () => new Response('<html>oops</html>', { status: 200 })],
    ['success 是字符串 "true"', () => Response.json({ success: 'true' })],
    ['缺少 success', () => Response.json({ 'error-codes': [] })],
    ['JSON 为 null', () => Response.json(null)],
  ])('%s → unavailable/invalid_response，不放行', async (_name, response) => {
    const log = logs()
    expect(await check(vi.fn(async () => response()))).toEqual({
      outcome: 'unavailable',
      reason: 'invalid_response',
    })
    expect(log.warn()[0]).toMatchObject({ reason: 'invalid_response', httpStatus: 200 })
  })

  it('error-codes 含 internal-error → unavailable/internal_error', async () => {
    const log = logs()
    expect(await check(json({ success: false, 'error-codes': ['internal-error'] }))).toEqual({
      outcome: 'unavailable',
      reason: 'internal_error',
    })
    expect(log.warn()[0]).toMatchObject({ reason: 'internal_error' })
  })

  it.each(['invalid-input-secret', 'missing-input-secret'])(
    '%s → misconfigured，记 error 只带入口与错误码',
    async (code) => {
      const log = logs()
      expect(
        await check(json({ success: false, 'error-codes': ['internal-error', code] })),
      ).toEqual({ outcome: 'misconfigured' })
      expect(log.warn()).toEqual([])
      expect(log.error()).toEqual([
        {
          level: 'error',
          event: 'turnstile.siteverify.misconfigured',
          source: 'auth',
          errorCodes: [code],
        },
      ])
      log.expectNoSensitive()
    },
  )

  it.each([
    [['invalid-input-response']],
    [['timeout-or-duplicate']],
    [['bad-request']],
    [['missing-input-response']],
    [['some-future-code']],
    [undefined],
  ])('success:false 且 error-codes 为 %j → rejected，不记日志', async (codes) => {
    const log = logs()
    expect(await check(json({ success: false, 'error-codes': codes }))).toEqual({
      outcome: 'rejected',
    })
    expect(log.warn()).toEqual([])
    expect(log.error()).toEqual([])
  })

  it.each([
    ['缺失', null],
    ['为空', ''],
    ['超过 2048 字符', 'x'.repeat(2049)],
  ])('令牌%s → rejected，不调用 siteverify', async (_name, token) => {
    const fetch = json({ success: true })
    expect(await check(fetch, token)).toEqual({ outcome: 'rejected' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('2048 字符的令牌仍调用 siteverify', async () => {
    const fetch = json({ success: true })
    expect(await check(fetch, 'x'.repeat(2048))).toEqual({ outcome: 'passed' })
  })
})

describe('requireTurnstile', () => {
  const require = (result: Awaited<ReturnType<typeof checkTurnstile>>) =>
    requireTurnstile(SECRET, TOKEN, IP, { source: 'studio-report', check: async () => result })

  it('passed 时不抛错', async () => {
    await expect(require({ outcome: 'passed' })).resolves.toBeUndefined()
  })

  it('rejected → 403 TURNSTILE_FAILED', async () => {
    const error = await require({ outcome: 'rejected' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AppError)
    expect(error).toMatchObject({
      status: 403,
      code: 'TURNSTILE_FAILED',
      message: 'Human verification failed',
    })
  })

  it.each([{ outcome: 'unavailable', reason: 'timeout' }, { outcome: 'misconfigured' }] as const)(
    '$outcome → 503 TURNSTILE_UNAVAILABLE，响应体不带错误码细节',
    async (result) => {
      const error = await require(result).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(AppError)
      expect(error).toMatchObject({
        status: 503,
        code: 'TURNSTILE_UNAVAILABLE',
        message: 'Human verification is temporarily unavailable. Please try again later.',
      })
      expect((error as AppError).toJSON()).toEqual({
        error: {
          code: 'TURNSTILE_UNAVAILABLE',
          message: 'Human verification is temporarily unavailable. Please try again later.',
        },
      })
    },
  )

  it('把入口、超时与 fetch 传给 check', async () => {
    const check = vi.fn(async () => ({ outcome: 'passed' as const }))
    const fetch = vi.fn()
    await requireTurnstile(SECRET, TOKEN, null, {
      source: 'growth',
      check,
      fetch,
      timeoutMs: 10,
    })
    expect(check).toHaveBeenCalledExactlyOnceWith(SECRET, TOKEN, null, {
      source: 'growth',
      fetch,
      timeoutMs: 10,
    })
  })
})
