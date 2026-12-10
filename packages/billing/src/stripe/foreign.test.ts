import type Stripe from 'stripe'
import { expect, it } from 'vitest'
import { readForeignStripeEvent } from './foreign.ts'

// HTTP 到数据库的整条链路见 apps/web/test/billing-foreign-webhooks.test.ts；这里只测正文里的边界。
const event = (type: string, object: unknown) =>
  ({ id: 'evt_test', type, data: { object } }) as unknown as Stripe.Event
const metadata = { app: 'other-site', workspaceId: '019a0000-0000-7000-8000-000000000001' }
const read = (type: string, object: unknown) =>
  readForeignStripeEvent(event(type, object), 'this-site')

it('collects every identifier that the body carries, expanded or not', () => {
  expect(
    read('charge.refunded', {
      customer: { id: 'cus_1' },
      payment_intent: { id: 'pi_1' },
      refunds: { data: [{ id: 're_1' }, { id: 're_2' }] },
      metadata,
    }),
  ).toEqual({
    app: 'other-site',
    references: {
      customers: ['cus_1'],
      orders: [],
      subscriptions: [],
      payments: ['pi_1'],
      refunds: ['re_1', 're_2'],
      workspaces: [metadata.workspaceId],
    },
  })
  expect(
    read('invoice.paid', {
      customer: 'cus_1',
      metadata: {},
      payments: { data: [{ payment: { type: 'payment_intent', payment_intent: 'pi_1' } }] },
      parent: {
        type: 'subscription_details',
        subscription_details: { subscription: 'sub_1', metadata: { app: 'other-site' } },
      },
    })?.references,
  ).toMatchObject({ subscriptions: ['sub_1'], customers: ['cus_1'], payments: ['pi_1'] })
})

it.each([
  ['a charge without its payment', 'charge.refunded', { payment_intent: null, metadata }],
  ['a dispute without its payment', 'charge.dispute.created', { payment_intent: null, metadata }],
  [
    'an invoice that also carries this site marker',
    'invoice.paid',
    {
      metadata: { app: 'this-site' },
      parent: {
        type: 'subscription_details',
        subscription_details: { subscription: 'sub_1', metadata },
      },
    },
  ],
  ['an invoice without a subscription', 'invoice.paid', { parent: null, metadata }],
  ['a type that billing does not handle', 'customer.created', { id: 'cus_1', metadata }],
])('leaves %s to the original flow', (_name, type, object) => {
  expect(read(type, object)).toBeNull()
})

it('ignores workspace values that are not UUIDs instead of querying them', () => {
  expect(
    read('customer.subscription.updated', {
      id: 'sub_1',
      customer: 'cus_1',
      metadata: { app: 'other-site', workspaceId: 'not-a-uuid' },
    })?.references.workspaces,
  ).toEqual([])
})
