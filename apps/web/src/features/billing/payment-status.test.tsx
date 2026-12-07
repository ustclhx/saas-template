// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { PaymentStatus } from './payment-status.tsx'

// 产品要求直接写成数字：每 3 秒查一次、45 秒变慢提示、10 分钟停止（不引用实现里的常量，改了数值这里会失败）
const RETURN_POLL_MS = 3_000
const RETURN_SLOW_MS = 45_000
const RETURN_STOP_MS = 10 * 60_000

const api = vi.hoisted(() => ({ getCheckoutReceipt: vi.fn() }))
vi.mock('./customer.functions.ts', () => api)

const query = { slug: 'team', provider: 'stripe' as const, providerRef: 'cs_test_1' }
const email = 'support@example.com'

beforeEach(() => {
  vi.useFakeTimers()
  api.getCheckoutReceipt.mockReset()
  api.getCheckoutReceipt.mockResolvedValue({ received: false })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('PaymentStatus', () => {
  it('每 3 秒查一次这一笔；到账后显示已到账并停止查询', async () => {
    render(<PaymentStatus query={query} supportEmail={email} />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(1)
    expect(api.getCheckoutReceipt).toHaveBeenLastCalledWith({ data: query })
    expect(screen.getByRole('status').textContent).toBe(m.billing_return_checking())
    await act(() => vi.advanceTimersByTimeAsync(RETURN_POLL_MS - 1))
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(1)
    api.getCheckoutReceipt.mockResolvedValue({ received: true })
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status').textContent).toBe(m.billing_return_received())
    await act(() => vi.advanceTimersByTimeAsync(RETURN_SLOW_MS * 2))
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status').textContent).toBe(m.billing_return_received())
  })

  it('45 秒仍未到账改为慢提示（客服邮箱可点），后台继续查', async () => {
    render(<PaymentStatus query={query} supportEmail={email} />)
    await act(() => vi.advanceTimersByTimeAsync(RETURN_SLOW_MS - 1))
    expect(screen.getByRole('status').textContent).toBe(m.billing_return_checking())
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(screen.getByRole('status').textContent).toBe(m.billing_return_slow({ email }))
    expect(screen.getByRole('link', { name: email }).getAttribute('href')).toBe(`mailto:${email}`)
    const calls = api.getCheckoutReceipt.mock.calls.length
    await act(() => vi.advanceTimersByTimeAsync(RETURN_POLL_MS))
    expect(api.getCheckoutReceipt.mock.calls.length).toBe(calls + 1)
  })

  it('标签页隐藏时不查；回到前台立即查一次；休眠越过 10 分钟后醒来不再查', async () => {
    render(<PaymentStatus query={query} supportEmail={email} />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(1)
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(2)
    hidden.mockReturnValue(true)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(RETURN_STOP_MS)
    })
    hidden.mockReturnValue(false)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(RETURN_POLL_MS * 3)
    })
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(2)
    hidden.mockRestore()
  })

  it('在后台打开的标签页挂载后不查，回到前台才查', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    render(<PaymentStatus query={query} supportEmail={email} />)
    await act(() => vi.advanceTimersByTimeAsync(RETURN_POLL_MS * 5))
    expect(api.getCheckoutReceipt).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(api.getCheckoutReceipt).toHaveBeenCalledTimes(1)
    hidden.mockRestore()
  })
})
