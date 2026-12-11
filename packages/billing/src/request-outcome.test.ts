import { describe, expect, it, vi } from 'vitest'
import { createPayPalProvider } from './paypal/index.ts'
import { isRequestNotExecuted, isSubscriptionMissing } from './request-outcome.ts'
import { createStripeProvider } from './stripe/adapter.ts'

type Reply = Response | Error | 'hang'
const json = (status: number, body: unknown = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status })
const token = () => json(200, { access_token: 'test-token', expires_in: 3600 })
const cached = JSON.stringify({ accessToken: 'cached', expiresAt: Number.MAX_SAFE_INTEGER })
const caught = (run: Promise<unknown>) =>
  run.then(
    () => {
      throw new Error('Expected a rejection')
    },
    (error: unknown) => error,
  )

/** 假网络：按顺序作答；'hang' 一直不回，只有收到中止才结束，和真实 fetch 一样 */
function network(replies: Reply[]) {
  const calls: string[] = []
  const aborted: string[] = []
  const request: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname
    calls.push(path)
    const reply = replies.shift()
    if (!reply) throw new Error(`Unexpected request: ${path}`)
    if (reply === 'hang')
      return new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => {
          aborted.push(path)
          reject(init.signal?.reason)
        }),
      )
    if (reply instanceof Error) throw reply
    return reply
  }
  return { request, calls, aborted }
}
const paypal = (
  replies: Reply[],
  cache: { get(key: string): Promise<string | null>; put(): Promise<void> } = {
    get: async () => cached,
    put: async () => {},
  },
) => {
  const net = network(replies)
  const provider = createPayPalProvider({
    environment: 'sandbox',
    clientId: 'client',
    clientSecret: 'secret',
    fetch: net.request,
    cache,
  })
  return { ...net, provider }
}
const cancel = (provider: ReturnType<typeof paypal>['provider'], signal?: AbortSignal) =>
  provider.cancelSubscription('I-SUB', { atPeriodEnd: false, ...(signal && { signal }) })
const empty = { get: async () => null, put: async () => {} }

describe('PayPal abort signal', () => {
  it('sends nothing when already aborted', async () => {
    const h = paypal([])
    const error = await caught(cancel(h.provider, AbortSignal.abort()))
    expect(h.calls).toEqual([])
    expect(isRequestNotExecuted(error)).toBe(true)
  })

  it('does not ask for a token or send the request when aborted while reading the cache', async () => {
    const controller = new AbortController()
    const h = paypal([token(), json(204)], {
      get: () => new Promise(() => {}),
      put: async () => {},
    })
    const pending = caught(cancel(h.provider, controller.signal))
    controller.abort()
    expect(isRequestNotExecuted(await pending)).toBe(true)
    expect(h.calls).toEqual([])
  })

  it('does not send the request when the cached token arrives after the abort', async () => {
    const controller = new AbortController()
    const h = paypal([json(204)], {
      get: async () => {
        controller.abort()
        return cached
      },
      put: async () => {},
    })
    expect(isRequestNotExecuted(await caught(cancel(h.provider, controller.signal)))).toBe(true)
    expect(h.calls).toEqual([])
  })

  it('aborts a hanging token request and never sends the cancellation', async () => {
    const controller = new AbortController()
    const h = paypal(['hang', json(204)], empty)
    const pending = caught(cancel(h.provider, controller.signal))
    await vi.waitFor(() => expect(h.calls).toEqual(['/v1/oauth2/token']))
    controller.abort()
    expect(isRequestNotExecuted(await pending)).toBe(true)
    expect(h.aborted).toEqual(['/v1/oauth2/token'])
    expect(h.calls).toHaveLength(1)
  })

  it('aborts a hanging cancellation, whose outcome is unknown', async () => {
    const controller = new AbortController()
    const h = paypal(['hang'])
    const pending = caught(cancel(h.provider, controller.signal))
    await vi.waitFor(() => expect(h.calls).toHaveLength(1))
    controller.abort()
    expect(isRequestNotExecuted(await pending)).toBe(false)
    expect(h.aborted).toEqual(['/v1/billing/subscriptions/I-SUB/cancel'])
  })

  it('does not let one aborted call cancel a token request others are waiting for', async () => {
    const controller = new AbortController()
    let respond = (_: Response) => {}
    const calls: string[] = []
    const provider = createPayPalProvider({
      environment: 'sandbox',
      clientId: 'client',
      clientSecret: 'secret',
      cache: empty,
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname
        calls.push(path)
        if (path !== '/v1/oauth2/token') return json(204)
        return new Promise((resolve, reject) => {
          if (init?.signal) init.signal.addEventListener('abort', () => reject(init.signal?.reason))
          else respond = resolve
        })
      },
    })
    const ordinary = cancel(provider)
    const limited = caught(cancel(provider, controller.signal))
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    controller.abort()
    await limited
    respond(token())
    await ordinary
    expect(calls.at(-1)).toBe('/v1/billing/subscriptions/I-SUB/cancel')
  })
})

describe('whether a PayPal cancellation was executed', () => {
  it.each([401, 403, 429])('%i means it was not', async (status) => {
    expect(isRequestNotExecuted(await caught(cancel(paypal([json(status)]).provider)))).toBe(true)
  })

  it.each([400, 404, 409, 422, 500, 502, 503])('%i is unknown', async (status) => {
    expect(isRequestNotExecuted(await caught(cancel(paypal([json(status)]).provider)))).toBe(false)
  })

  it('a dropped connection is unknown', async () => {
    const h = paypal([new TypeError('fetch failed')])
    expect(isRequestNotExecuted(await caught(cancel(h.provider)))).toBe(false)
  })

  it.each([[json(500)], [new TypeError('fetch failed')]])(
    'a failed token request means it was not',
    async (reply) => {
      const h = paypal([reply], empty)
      expect(isRequestNotExecuted(await caught(cancel(h.provider)))).toBe(true)
      expect(h.calls).toEqual(['/v1/oauth2/token'])
    },
  )
})

describe('whether the provider says a subscription does not exist', () => {
  const notFound = { name: 'RESOURCE_NOT_FOUND', message: 'private detail' }

  it('accepts only the PayPal subscription 404 with its error name', async () => {
    const error = await caught(paypal([json(404, notFound)]).provider.getSubscription('I-SUB'))
    expect(isSubscriptionMissing(error)).toBe(true)
    expect(JSON.stringify(error) + String(error)).not.toContain('private detail')
  })

  it.each<[string, Reply]>([
    ['404 without the error name', json(404, {})],
    ['404 with an unreadable body', new Response('<html>', { status: 404 })],
    ...[400, 401, 403, 429, 500, 503].map(
      (status) => [String(status), json(status, notFound)] as [string, Reply],
    ),
    ['a dropped connection', new TypeError('fetch failed')],
  ])('does not accept PayPal %s', async (_, reply) => {
    const error = await caught(paypal([reply]).provider.getSubscription('I-SUB'))
    expect(isSubscriptionMissing(error)).toBe(false)
  })

  it('does not accept a missing PayPal plan', async () => {
    const h = paypal([
      json(200, {
        id: 'I-SUB',
        plan_id: 'P-PLAN',
        status: 'ACTIVE',
        billing_info: {
          last_payment: {
            amount: { value: '10.00', currency_code: 'USD' },
            time: '2026-01-01T00:00:00Z',
          },
        },
      }),
      json(404, notFound),
    ])
    const error = await caught(h.provider.getSubscription('I-SUB'))
    expect(h.calls).toEqual(['/v1/billing/subscriptions/I-SUB', '/v1/billing/plans/P-PLAN'])
    expect(isSubscriptionMissing(error)).toBe(false)
  })

  const stripe = (replies: Reply[]) => {
    const net = network(replies)
    return {
      ...net,
      provider: createStripeProvider({
        secretKey: 'sk_test_offline',
        webhookSecret: 'whsec_offline',
        fetch: net.request,
      }),
    }
  }
  const signal = () => new AbortController().signal
  const stripeError = (status: number, code?: string) =>
    json(status, { error: { type: 'invalid_request_error', message: 'x', ...(code && { code }) } })

  it('accepts only Stripe resource_missing', async () => {
    const h = stripe([stripeError(404, 'resource_missing')])
    const error = await caught(h.provider.getSubscription('sub_x', { signal: signal() }))
    expect(isSubscriptionMissing(error)).toBe(true)
  })

  it.each<[string, Reply]>([
    ['another 404', stripeError(404, 'url_invalid')],
    ...[400, 401, 403, 429, 500, 503].map(
      (status) => [String(status), stripeError(status)] as [string, Reply],
    ),
    ['a dropped connection', new TypeError('fetch failed')],
  ])('does not accept Stripe %s, and does not retry', async (_, reply) => {
    const h = stripe([reply])
    const error = await caught(h.provider.getSubscription('sub_x', { signal: signal() }))
    expect(isSubscriptionMissing(error)).toBe(false)
    expect(h.calls).toHaveLength(1)
  })

  it('passes the abort to the Stripe request and sends nothing afterwards', async () => {
    const controller = new AbortController()
    const h = stripe(['hang', json(200)])
    const pending = caught(h.provider.getSubscription('sub_x', { signal: controller.signal }))
    await vi.waitFor(() => expect(h.calls).toHaveLength(1))
    controller.abort()
    await pending
    expect(h.aborted).toEqual(['/v1/subscriptions/sub_x'])
    expect(h.calls).toHaveLength(1)
  })

  it('cannot get the closed-connection retry out after the abort', async () => {
    const controller = new AbortController()
    const sent: boolean[] = []
    const provider = createStripeProvider({
      secretKey: 'sk_test_offline',
      webhookSecret: 'whsec_offline',
      fetch: async (_, init) => {
        init?.signal?.throwIfAborted()
        sent.push(true)
        controller.abort()
        throw Object.assign(new Error('closed'), { code: 'ECONNRESET' })
      },
    })
    await caught(provider.getSubscription('sub_x', { signal: controller.signal }))
    expect(sent).toHaveLength(1)
  })

  it('keeps retrying ordinary Stripe calls', async () => {
    const h = stripe([stripeError(500), stripeError(404, 'resource_missing')])
    await caught(h.provider.getSubscription('sub_x'))
    expect(h.calls).toHaveLength(2)
  })
})
