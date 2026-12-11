import type Stripe from 'stripe'
import { expect, it } from 'vitest'
import { readForeignStripeEvent } from './foreign.ts'

// HTTP 到数据库的整条链路见 apps/web/test/billing-foreign-webhooks.test.ts；这里只测正文里的边界。
const ws = (n: number) => `019a0000-0000-7000-8000-00000000000${n}`
const foreign = { app: 'other-site', workspaceId: ws(1) }
const read = (type: string, object: unknown, previous_attributes?: unknown) =>
  readForeignStripeEvent(
    { id: 'evt_test', type, data: { object, previous_attributes } } as unknown as Stripe.Event,
    'this-site',
  )
/** 标记只在订阅快照上，发票行、展开的付款另带元数据 */
const invoice = (
  lineMetadata: unknown,
  paymentMetadata: unknown = {},
  snapshot: unknown = foreign,
  hasMore = false,
) => ({
  id: 'in_1',
  object: 'invoice',
  customer: { id: 'cus_1', metadata: {} },
  metadata: {},
  payments: {
    data: [{ payment: { payment_intent: { id: 'pi_1', metadata: paymentMetadata } } }],
  },
  lines: {
    has_more: hasMore,
    data: [
      {
        metadata: lineMetadata,
        parent: { subscription_item_details: { subscription: 'sub_line' } },
      },
    ],
  },
  parent: { subscription_details: { subscription: 'sub_1', metadata: snapshot } },
})

it('collects identifiers and workspaces from anywhere in the body', () => {
  const result = read('invoice.paid', invoice({ app: 'third-site', workspaceId: ws(2) }))
  expect(result?.app).toBe('other-site')
  expect(result?.references.ids).toEqual(
    expect.arrayContaining(['in_1', 'cus_1', 'pi_1', 'sub_1', 'sub_line']),
  )
  expect(result?.references.workspaces.sort()).toEqual([ws(1), ws(2)])
})

it.each([
  ['this site on an invoice line', invoice({ app: 'this-site' })],
  ['an invalid marker on an invoice line', invoice({ app: '' })],
  ['this site on an expanded payment', invoice({}, { app: 'this-site' })],
  ['an invalid workspace on an invoice line', invoice({ workspaceId: 'unknown' })],
  ['markers only outside the subscription snapshot', invoice(foreign, foreign, {})],
  ['a marker and a workspace in different places', invoice(foreign, {}, { app: 'other-site' })],
  ['a workspace only in the subscription snapshot', invoice(foreign, {}, { workspaceId: ws(1) })],
  ['lines on another page', invoice(foreign, {}, foreign, true)],
])('leaves an invoice with %s to the original flow', (_name, object) => {
  expect(read('invoice.paid', object)).toBeNull()
})

it('requires both a marker and a workspace', () => {
  const subscription = (metadata: unknown) => ({ id: 'sub_1', customer: 'cus_1', metadata })
  const type = 'customer.subscription.updated'
  expect(read(type, subscription(foreign))).not.toBeNull()
  expect(read(type, subscription({ app: 'other-site' }))).toBeNull()
  expect(read(type, subscription({ workspaceId: ws(1) }))).toBeNull()
  expect(read(type, subscription(null))).toBeNull()
  // 标记刚从本站改成别的站，或刚补上
  for (const app of ['this-site', null])
    expect(read(type, subscription(foreign), { metadata: { app } })).toBeNull()
})

it.each(['charge.dispute.created', 'customer.created'])('never ignores %s', (type) => {
  expect(read(type, { id: 'du_1', payment_intent: 'pi_1', metadata: foreign })).toBeNull()
})
