import Stripe from 'stripe'

/** Upgrade deliberately with SDK types, request mocks and recorded webhook fixtures. */
export const STRIPE_API_VERSION = '2026-09-30.endive' satisfies Stripe.LatestApiVersion

/**
 * 传入 signal 时得到只供这一次调用用的客户端：SDK 自己的超时和信号任一触发都会中止底层请求，且不自动重试。
 * 关掉重试后 SDK 在连接被关闭时仍会再试一次（stripe-node 23 的 _shouldRetry），那一次用的也是同一个信号。
 */
export function createStripeClient(
  secretKey: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Stripe {
  const request: typeof fetch = signal
    ? (input, init) =>
        fetchFn(input, {
          ...init,
          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        })
    : fetchFn
  return new Stripe(secretKey, {
    apiVersion: STRIPE_API_VERSION,
    httpClient: Stripe.createFetchHttpClient(request),
    maxNetworkRetries: signal ? 0 : 2,
    telemetry: false,
  })
}

/** 按调用取客户端：没有信号时用共用的那个 */
export type StripeClients = (signal?: AbortSignal) => Stripe
