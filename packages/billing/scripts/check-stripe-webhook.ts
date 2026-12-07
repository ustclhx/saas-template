#!/usr/bin/env -S node --experimental-strip-types
import { redactConsoleOutput } from '@saas/shared'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { STRIPE_API_VERSION } from '../src/stripe/client.ts'

/**
 * 开收款前的只读核对（pnpm billing:check-stripe-webhook）：Stripe 通知端点与密钥读权限。
 * 开收款前、换端点、换签名密钥或换密钥后各跑一次。
 * - 网站只认代码锁定的 STRIPE_API_VERSION 生成的事件，端点版本不一致时每条付款通知都被拒收、积分不到账；
 *   Stripe 后台新建端点常常只能选账户默认版本，锁定版本要用接口建（docs/05-billing.md「生产上线」）。
 * - 受限密钥缺读权限时付款通知处理失败（例如缺 Invoices 读，订阅入账读不了发票）。
 * 读 STRIPE_SECRET_KEY（受限密钥需 Webhook Endpoints 读）与 APP_URL，只读不写；有问题时逐条打印并以 1 退出。
 */
export const STRIPE_WEBHOOK_PATH = '/api/billing/webhooks/stripe'

/** 网站处理的事件（docs/05-billing.md §2）；端点少订一个，对应的入账、退款或争议就不会到达。 */
export const REQUIRED_STRIPE_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
  'charge.refunded',
  'charge.dispute.created',
] as const

export interface StripeWebhookEndpointView {
  readonly id: string
  readonly url: string
  readonly status: string
  readonly livemode: boolean
  readonly api_version: string | null
  readonly enabled_events: readonly string[]
}

export function stripeWebhookProblems(
  endpoints: readonly StripeWebhookEndpointView[],
  appUrl: string,
  apiVersion: string = STRIPE_API_VERSION,
): string[] {
  // 测试模式密钥只列出测试端点，同一网址的测试端点不能代替正式端点
  if (endpoints.some((endpoint) => !endpoint.livemode))
    return ['Stripe returned test-mode endpoints: use the live-mode key (sk_live_/rk_live_)']
  const url = new URL(STRIPE_WEBHOOK_PATH, appUrl).href
  const enabled = endpoints.filter(
    (endpoint) => endpoint.url === url && endpoint.status === 'enabled',
  )
  if (enabled.length === 0) return [`No enabled Stripe webhook endpoint for ${url}`]
  const problems: string[] = []
  if (enabled.length > 1)
    problems.push(
      `${enabled.length} enabled endpoints for ${url} (${enabled.map((e) => e.id).join(', ')}): keep one, disable the others`,
    )
  for (const endpoint of enabled) {
    if (endpoint.api_version !== apiVersion)
      problems.push(
        `${endpoint.id}: API version ${endpoint.api_version ?? '(account default)'} must be ${apiVersion}; create a new endpoint with api_version=${apiVersion} via the API, switch STRIPE_WEBHOOK_SECRET, then disable this one`,
      )
    const events = new Set(endpoint.enabled_events)
    const missing = events.has('*')
      ? []
      : REQUIRED_STRIPE_EVENTS.filter((event) => !events.has(event))
    if (missing.length) problems.push(`${endpoint.id}: missing events ${missing.join(', ')}`)
  }
  return problems
}

/**
 * 处理付款通知时网站实际读取的 Stripe 资源（stripe/snapshots.ts、stripe/adapter.ts、退款核对），逐项用 limit=1 的只读请求探测。
 * resource 是 Stripe 后台受限密钥编辑页上的权限名。写权限无法无副作用地探测，不在此列（清单见 docs/05-billing.md）。
 */
export const STRIPE_READ_PROBES = [
  { path: 'checkout/sessions', resource: 'Checkout Sessions' },
  { path: 'payment_intents', resource: 'Payment Intents' },
  { path: 'charges', resource: 'Charges and Refunds' },
  { path: 'invoices', resource: 'Invoices' },
  { path: 'invoice_payments', resource: 'Invoices' },
  { path: 'subscriptions', resource: 'Subscriptions' },
  // 订阅计划归 Subscriptions，Stripe 后台不单列
  { path: 'subscription_schedules', resource: 'Subscriptions' },
  // 升档差价入账读价格（stripe/snapshots.ts），退款通知缺完整清单时读退款列表（stripe/adapter.ts）
  { path: 'prices', resource: 'Prices' },
  { path: 'refunds', resource: 'Charges and Refunds' },
] as const

export interface StripeProbeResult {
  readonly resource: string
  readonly path: string
  readonly status: number
  /** Stripe 错误码或错误类型（只收小写下划线格式，不收说明文字） */
  readonly code?: string
}

export function stripeKeyProblems(results: readonly StripeProbeResult[]): string[] {
  return results
    .filter((result) => result.status !== 200)
    .map((result) =>
      result.status === 401 || result.status === 403
        ? `Stripe key cannot read ${result.resource} (/v1/${result.path}): grant ${result.resource} Read on the restricted key`
        : `Stripe read check for ${result.resource} (/v1/${result.path}) failed (HTTP ${result.status}${result.code ? `, ${result.code}` : ''})`,
    )
}

/** Stripe 返回的错误码或类型；格式不合（可能混入其他文字）时不打印 */
function errorCode(body: unknown): string | undefined {
  const error = (body as { error?: { code?: unknown; type?: unknown } } | null)?.error
  const value = typeof error?.code === 'string' ? error.code : error?.type
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : undefined
}

/**
 * 实际核对：列端点、逐项探测读权限，返回问题清单（空表示通过）。fetchFn 只供离线测试替换。
 * 只用 GET；输出只含状态码和格式合法的错误码，不含 Stripe 的说明文字。
 */
export async function runStripeChecks(
  env: { secretKey: string | undefined; appUrl: string | undefined },
  fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  if (!env.secretKey || !env.appUrl) return ['STRIPE_SECRET_KEY and APP_URL are required']
  if (!/^(sk|rk)_live_/.test(env.secretKey)) return ['A live-mode Stripe key is required']
  const headers = { authorization: `Bearer ${env.secretKey}`, 'stripe-version': STRIPE_API_VERSION }
  const response = await fetchFn('https://api.stripe.com/v1/webhook_endpoints?limit=100', {
    headers,
  })
  const body = (await response.json().catch(() => null)) as {
    data?: StripeWebhookEndpointView[]
    has_more?: boolean
  } | null
  if (!response.ok || !body?.data) {
    const code = errorCode(body)
    return [
      `Stripe webhook endpoint list failed (HTTP ${response.status}${code ? `, ${code}` : ''}); the key needs Webhook Endpoints Read`,
    ]
  }
  // 一页 100 个仍未读完时不下结论，避免漏看后面的重复端点
  if (body.has_more)
    return ['More than 100 Stripe webhook endpoints: clean up unused endpoints first']
  const probes: StripeProbeResult[] = []
  for (const probe of STRIPE_READ_PROBES) {
    const res = await fetchFn(`https://api.stripe.com/v1/${probe.path}?limit=1`, { headers })
    const json = await res.json().catch(() => null)
    probes.push({
      ...probe,
      status: res.status,
      ...(errorCode(json) ? { code: errorCode(json) } : {}),
    })
  }
  return [...stripeWebhookProblems(body.data, env.appUrl), ...stripeKeyProblems(probes)]
}

async function main() {
  redactConsoleOutput()
  const problems = await runStripeChecks({
    secretKey: process.env.STRIPE_SECRET_KEY,
    appUrl: process.env.APP_URL,
  })
  if (problems.length) {
    for (const problem of problems) console.error(problem)
    process.exitCode = 1
    return
  }
  console.log(`Stripe webhook endpoint and key read permissions OK (${STRIPE_API_VERSION})`)
}

if (isMain(import.meta.url)) await main()
