import type { KeyValueStore } from '@saas/platform'
import { AppError, backfillCache } from '@saas/shared'
import { log } from '@saas/shared/log'
import { abortable, markRequestNotExecuted } from '../request-outcome.ts'

// OAuth 仅读取文本；写入使用平台 TTL 契约，适配器负责目标平台细节。
export interface PayPalTokenCache extends Pick<KeyValueStore, 'put'> {
  get(key: string): Promise<string | null>
}

export interface PayPalTransportOptions {
  environment: 'sandbox' | 'live'
  clientId?: string
  clientSecret?: string
  fetch: typeof fetch
  cache: PayPalTokenCache
  now?: () => number
}

export interface PayPalRequestOptions {
  body?: unknown
  idempotencyKey?: string
  /** 取令牌之前、读完缓存之后、发业务请求之前都会检查，业务请求本身也带上它 */
  signal?: AbortSignal
}

export interface PayPalTransport {
  readonly apiOrigin: string
  request<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    options?: PayPalRequestOptions,
  ): Promise<T>
}

/** Do not attach response bodies: OAuth errors can contain sensitive input. */
export class PayPalHttpError extends Error {
  readonly status: number
  /** PayPal 的公开错误名，如 RESOURCE_NOT_FOUND；只在 404 时读取，其余正文一律不带 */
  readonly code: string | null

  constructor(status: number, code: string | null = null) {
    super(`PayPal HTTP request failed (${status})`)
    this.status = status
    this.code = code
    this.name = 'PayPalHttpError'
  }
}

async function errorName(response: Response) {
  const body: unknown = await response.json().catch(() => null)
  const name = typeof body === 'object' && body !== null && 'name' in body ? body.name : null
  return typeof name === 'string' && /^[A-Z][A-Z_]{0,63}$/.test(name) ? name : null
}

/** Operation-scoped deterministic ID fits PayPal request-ID limits. */
export async function payPalRequestId(scope: string, key: string): Promise<string> {
  if (!key.trim()) throw new Error('A nonempty stable idempotency key is required')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${scope}\0${key}`))
  return Array.from(new Uint8Array(digest).slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}

/** Construction performs no credential checks or I/O. All HTTP uses the injected fetch. */
export function createPayPalTransport(options: PayPalTransportOptions): PayPalTransport {
  // 原生 fetch 不接受 options 作为 this，保持普通函数调用。
  const { fetch } = options
  const base =
    options.environment === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com'
  const now = options.now ?? Date.now
  let pendingToken: Promise<string> | undefined

  async function loadToken(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    const { clientId, clientSecret } = options
    if (!clientId || !clientSecret) throw new Error('PayPal credentials are not configured')
    const cacheKey = `paypal:oauth:v1:${options.environment}:${encodeURIComponent(clientId)}`
    const cached = await abortable(options.cache.get(cacheKey), signal)
    if (cached) {
      let token: unknown
      try {
        token = JSON.parse(cached)
      } catch {
        // A malformed cache entry is a miss; never expose its token in a parser error.
        token = null
      }
      if (
        typeof token === 'object' &&
        token !== null &&
        'accessToken' in token &&
        'expiresAt' in token &&
        typeof token.accessToken === 'string' &&
        token.accessToken.length > 0 &&
        typeof token.expiresAt === 'number' &&
        Number.isFinite(token.expiresAt) &&
        token.expiresAt > now()
      ) {
        return token.accessToken
      }
    }
    signal?.throwIfAborted()
    const startedAt = now()
    const response = await fetch(`${base}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
      ...(signal && { signal }),
    })
    if (!response.ok) throw new PayPalHttpError(response.status)
    let decoded: unknown
    try {
      decoded = await response.json()
    } catch {
      throw new Error('Invalid PayPal OAuth response')
    }
    if (typeof decoded !== 'object' || decoded === null)
      throw new Error('Invalid PayPal OAuth response')
    const token = decoded as { access_token?: unknown; expires_in?: unknown }
    if (
      typeof token.access_token !== 'string' ||
      !token.access_token ||
      typeof token.expires_in !== 'number' ||
      !Number.isFinite(token.expires_in) ||
      token.expires_in <= 0
    ) {
      throw new Error('Invalid PayPal OAuth response')
    }
    const ttl = Math.floor(token.expires_in - Math.min(60, token.expires_in / 10))
    const expiresAt = startedAt + ttl * 1000
    const remaining = Math.floor((expiresAt - now()) / 1000)
    // KV requires a minimum TTL of 60; short-lived tokens can still be used once.
    // 令牌缓存只是加速：写失败（同键 429、5xx）只记日志，照样用刚换到的令牌；调用方中止照常抛出
    if (remaining >= 60)
      await backfillCache(
        () =>
          abortable(
            options.cache.put(
              cacheKey,
              JSON.stringify({ accessToken: token.access_token, expiresAt }),
              { expirationTtl: remaining },
            ),
            signal,
          ),
        {
          onError: (error) => {
            if (signal?.aborted) throw error
            log.warn('paypal.token_cache_write_failed', {
              error: error instanceof AppError ? error.code : 'unknown',
            })
          },
        },
      )
    return token.access_token
  }

  async function accessToken() {
    if (!pendingToken)
      pendingToken = loadToken().finally(() => {
        pendingToken = undefined
      })
    return pendingToken
  }

  return {
    apiOrigin: base,
    async request<T>(
      method: 'GET' | 'POST' | 'PATCH',
      path: string,
      request: PayPalRequestOptions = {},
    ): Promise<T> {
      if (!/^\/v[12]\/[a-z0-9/_?=&%.-]+$/i.test(path))
        throw new Error('Expected a relative PayPal API path')
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      }
      if (request.idempotencyKey !== undefined)
        headers['PayPal-Request-Id'] = await payPalRequestId(
          `${method}:${path}`,
          request.idempotencyKey,
        )
      const { signal } = request
      try {
        // 带信号的调用自己取令牌，不等别人正在取的那次：那次不受这个信号约束，也不该被它中止
        headers.Authorization = `Bearer ${await (signal ? loadToken(signal) : accessToken())}`
        signal?.throwIfAborted()
      } catch (error) {
        throw markRequestNotExecuted(error)
      }
      const response = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(signal && { signal }),
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      })
      if (!response.ok)
        throw new PayPalHttpError(
          response.status,
          response.status === 404 ? await errorName(response) : null,
        )
      if (response.status === 204) return undefined as T
      return (await response.json()) as T
    },
  }
}
