import { describe, expect, it } from 'vitest'
import {
  checkoutKey,
  RETURN_STOP_MS,
  receiptQuery,
  returnStatus,
  shouldPoll,
} from './return-status.ts'

const opened = Date.parse('2026-12-07T05:40:30Z')

describe('returnStatus', () => {
  it('reports received for this checkout even after the slow notice', () => {
    expect(returnStatus(true, false)).toBe('received')
    expect(returnStatus(true, true)).toBe('received')
  })

  it('turns slow instead of waiting forever', () => {
    expect(returnStatus(false, false)).toBe('checking')
    expect(returnStatus(false, true)).toBe('slow')
  })

  it('stops polling at the deadline even after the tab slept past it', () => {
    expect(shouldPoll(opened, opened + RETURN_STOP_MS - 1)).toBe(true)
    expect(shouldPoll(opened, opened + RETURN_STOP_MS)).toBe(false)
    expect(shouldPoll(opened, opened + RETURN_STOP_MS + 60_000)).toBe(false)
  })
})

describe('receiptQuery', () => {
  it('Stripe 只按结账编号查，不接受订阅编号；没有结账编号或已取消时不查', () => {
    expect(receiptQuery('team', { provider: 'stripe', providerRef: 'cs_1' }, false)).toEqual({
      slug: 'team',
      provider: 'stripe',
      providerRef: 'cs_1',
    })
    expect(
      receiptQuery(
        'team',
        { provider: 'stripe', providerRef: 'cs_1', subscription_id: 'sub_x' },
        false,
      ),
    ).toEqual({ slug: 'team', provider: 'stripe', providerRef: 'cs_1' })
    expect(receiptQuery('team', { provider: 'stripe', subscription_id: 'sub_x' }, false)).toBeNull()
    expect(
      receiptQuery('team', { provider: 'stripe', providerRef: 'cs_1', canceled: 'true' }, false),
    ).toBeNull()
  })

  it('PayPal 一次性订单确认后才查；订阅按订阅编号查', () => {
    const order = { provider: 'paypal', token: 'ORDER-1' }
    expect(receiptQuery('team', order, false)).toBeNull()
    expect(receiptQuery('team', order, true)).toEqual({
      slug: 'team',
      provider: 'paypal',
      providerRef: 'ORDER-1',
    })
    expect(
      receiptQuery('team', { provider: 'paypal', subscription_id: 'I-1', token: 'BA' }, false),
    ).toEqual({ slug: 'team', provider: 'paypal', subscriptionId: 'I-1' })
  })

  it('换一笔结账时页面键不同，整页重新挂载', () => {
    const a = checkoutKey('team', { provider: 'stripe', providerRef: 'cs_1' })
    expect(checkoutKey('team', { provider: 'stripe', providerRef: 'cs_2' })).not.toBe(a)
    expect(checkoutKey('team', { provider: 'paypal', subscription_id: 'I-1' })).not.toBe(
      checkoutKey('team', { provider: 'paypal', subscription_id: 'I-2' }),
    )
    expect(checkoutKey('team', { provider: 'stripe', providerRef: 'cs_1' })).toBe(a)
  })
})
