import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  REQUIRED_STRIPE_EVENTS,
  runStripeChecks,
  STRIPE_READ_PROBES,
  stripeKeyProblems,
  stripeWebhookProblems,
} from './check-stripe-webhook.ts'

const endpoint = (overrides = {}) => ({
  id: 'we_ok',
  url: 'https://app.example/api/billing/webhooks/stripe',
  status: 'enabled',
  livemode: true,
  api_version: '2026-09-30.endive',
  enabled_events: [...REQUIRED_STRIPE_EVENTS],
  ...overrides,
})
const check = (endpoints) =>
  stripeWebhookProblems(endpoints, 'https://app.example', '2026-09-30.endive')

test('accepts one enabled endpoint on the locked version with every event', () => {
  assert.deepEqual(
    check([endpoint(), endpoint({ id: 'we_old', status: 'disabled', api_version: 'x' })]),
    [],
  )
  assert.deepEqual(check([endpoint({ enabled_events: ['*'] })]), [])
})

test('rejects an endpoint created on the account default version', () => {
  const [problem] = check([endpoint({ api_version: '2026-11-18.endive' })])
  assert.match(problem, /API version 2026-11-18\.endive must be 2026-09-30\.endive/)
  assert.match(check([endpoint({ api_version: null })])[0], /account default/)
})

test('rejects a missing endpoint, missing events and duplicates', () => {
  assert.match(check([endpoint({ status: 'disabled' })])[0], /No enabled Stripe webhook endpoint/)
  assert.match(
    check([endpoint({ url: 'https://other.example/api/billing/webhooks/stripe' })])[0],
    /No enabled/,
  )
  assert.match(
    check([endpoint({ enabled_events: ['invoice.paid'] })])[0],
    /missing events checkout\.session\.completed/,
  )
  assert.match(check([endpoint(), endpoint({ id: 'we_2' })])[0], /2 enabled endpoints/)
})

test('rejects endpoints listed with a test-mode key', () => {
  assert.match(check([endpoint({ livemode: false })])[0], /test-mode endpoints/)
})

test('required events match every Stripe event the webhook adapter handles', () => {
  // 适配器新增处理的事件时，这里和端点核对一起更新
  const adapter = readFileSync(new URL('../src/stripe/adapter.ts', import.meta.url), 'utf8')
  const handled = [...adapter.matchAll(/case '([a-z_.]+)':/g)].map((match) => match[1])
  assert.deepEqual([...REQUIRED_STRIPE_EVENTS].sort(), [...new Set(handled)].sort())
})

test('flags every resource the key cannot read, without echoing Stripe messages', () => {
  const ok = STRIPE_READ_PROBES.map((probe) => ({ ...probe, status: 200 }))
  assert.deepEqual(stripeKeyProblems(ok), [])
  const problems = stripeKeyProblems([
    ...ok.filter((r) => r.path !== 'invoices'),
    { path: 'invoices', resource: 'Invoices', status: 403, code: 'secret_key_required' },
    { path: 'subscriptions', resource: 'Subscriptions', status: 500 },
  ])
  assert.equal(problems.length, 2)
  assert.match(problems[0], /cannot read Invoices \(\/v1\/invoices\): grant Invoices Read/)
  assert.match(problems[1], /Subscriptions \(\/v1\/subscriptions\) failed \(HTTP 500\)/)
  for (const path of [
    'invoices',
    'invoice_payments',
    'subscriptions',
    'subscription_schedules',
    'prices',
    'refunds',
  ])
    assert.ok(STRIPE_READ_PROBES.some((probe) => probe.path === path))
})

/** 离线 Stripe：端点列表正常，denied 里的读接口回 403（带说明文字，不得出现在输出里） */
function offlineStripe(denied = []) {
  const requests = []
  const fetchFn = async (input, init) => {
    const url = new URL(String(input))
    requests.push({ method: init?.method ?? 'GET', path: url.pathname })
    if (url.pathname === '/v1/webhook_endpoints')
      return Response.json({
        object: 'list',
        data: [endpoint({ url: 'https://app.example/api/billing/webhooks/stripe' })],
        has_more: false,
      })
    const path = url.pathname.replace('/v1/', '')
    if (denied.includes(path))
      return Response.json(
        {
          error: {
            type: 'invalid_request_error',
            code: 'secret_key_required',
            message: 'detail-text rk_live_hidden',
          },
        },
        { status: 403 },
      )
    return Response.json({ object: 'list', data: [], has_more: false })
  }
  return { fetchFn, requests }
}
const env = { secretKey: 'rk_live_offline', appUrl: 'https://app.example' }

test('实际核对：读权限齐全时通过，只发 GET', async () => {
  const stripe = offlineStripe()
  assert.deepEqual(await runStripeChecks(env, stripe.fetchFn), [])
  assert.ok(stripe.requests.every((request) => request.method === 'GET'))
  assert.equal(stripe.requests.length, 1 + STRIPE_READ_PROBES.length)
})

test('实际核对：价格或退款读取被拒时失败，指明要加的权限，不回显说明文字', async () => {
  const stripe = offlineStripe(['prices', 'refunds'])
  const problems = await runStripeChecks(env, stripe.fetchFn)
  assert.equal(problems.length, 2)
  assert.match(problems[0], /cannot read Prices \(\/v1\/prices\): grant Prices Read/)
  assert.match(problems[1], /cannot read Charges and Refunds \(\/v1\/refunds\)/)
  assert.ok(!problems.join('\n').includes('detail-text'))
  assert.ok(!problems.join('\n').includes('rk_live_hidden'))
})

test('实际核对：缺密钥或不是正式模式密钥时不发请求', async () => {
  const stripe = offlineStripe()
  assert.match(
    (await runStripeChecks({ ...env, secretKey: undefined }, stripe.fetchFn))[0],
    /required/,
  )
  assert.match(
    (await runStripeChecks({ ...env, secretKey: 'sk_test_x' }, stripe.fetchFn))[0],
    /live-mode/,
  )
  assert.equal(stripe.requests.length, 0)
})

test('实际核对：订阅计划读取被拒时提示加 Subscriptions 读（订阅计划归 Subscriptions，后台不单列）', async () => {
  const stripe = offlineStripe(['subscription_schedules'])
  const problems = await runStripeChecks(env, stripe.fetchFn)
  assert.equal(problems.length, 1)
  assert.match(
    problems[0],
    /cannot read Subscriptions \(\/v1\/subscription_schedules\): grant Subscriptions Read/,
  )
})
