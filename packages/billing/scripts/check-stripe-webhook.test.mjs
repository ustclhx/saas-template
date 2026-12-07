import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  REQUIRED_STRIPE_EVENTS,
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
  for (const path of ['invoices', 'invoice_payments', 'subscriptions', 'subscription_schedules'])
    assert.ok(STRIPE_READ_PROBES.some((probe) => probe.path === path))
})
