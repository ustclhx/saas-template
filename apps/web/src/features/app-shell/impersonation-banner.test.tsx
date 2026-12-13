// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  IMPERSONATION_IDLE_TIMEOUT_MS,
  IMPERSONATION_READ_TIMEOUT_MS,
  IMPERSONATION_RETRY_MS,
  ImpersonationBanner,
} from './impersonation-banner.tsx'

const api = vi.hoisted(() => ({ getImpersonation: vi.fn(), stopAdminImpersonation: vi.fn() }))
vi.mock('../admin/impersonation.functions.ts', () => api)

const viewer = { userEmail: 'user@example.test', adminEmail: 'admin@example.test' }
let hidden = false

beforeEach(() => {
  vi.useFakeTimers()
  api.getImpersonation.mockReset()
  hidden = false
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** 水合后等到空闲读取（测试环境没有空闲回调，按上限时间） */
const flush = () => act(() => vi.advanceTimersByTimeAsync(IMPERSONATION_IDLE_TIMEOUT_MS))
const banner = () => screen.queryByRole('status')
const setVisible = (visible: boolean) =>
  act(async () => {
    hidden = !visible
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
  })

describe('ImpersonationBanner', () => {
  it('服务端 HTML 不含任何会话信息：只在水合后读取', () => {
    expect(renderToString(<ImpersonationBanner />)).toBe('')
    expect(api.getImpersonation).not.toHaveBeenCalled()
  })

  it('每次整页加载水合后、空闲时读一次，不依赖本机登录标记或所在页面：读到模拟登录即显示', async () => {
    api.getImpersonation.mockResolvedValue(viewer)
    render(<ImpersonationBanner />)
    await act(() => vi.advanceTimersByTimeAsync(IMPERSONATION_IDLE_TIMEOUT_MS - 1))
    expect(api.getImpersonation).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(api.getImpersonation).toHaveBeenCalledTimes(1)
    expect(banner()?.textContent).toContain(viewer.adminEmail)
  })

  it('匿名访客与普通用户：读一次确认没有模拟登录后不再请求，也不显示任何提示', async () => {
    api.getImpersonation.mockResolvedValue(null)
    render(<ImpersonationBanner />)
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))
    expect(api.getImpersonation).toHaveBeenCalledTimes(1)
    expect(banner()).toBeNull()
  })

  it('初次挂载时标签页在后台：不读取，回到前台后再读', async () => {
    hidden = true
    api.getImpersonation.mockResolvedValue(viewer)
    render(<ImpersonationBanner />)
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))
    expect(api.getImpersonation).not.toHaveBeenCalled()
    await setVisible(true)
    await flush()
    expect(api.getImpersonation).toHaveBeenCalledTimes(1)
    expect(banner()).not.toBeNull()
  })

  it('读取超时时中止请求，下一笔在退避后才发，不与上一笔重叠', async () => {
    const signals: AbortSignal[] = []
    api.getImpersonation.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      signals.push(signal)
      return new Promise(() => {})
    })
    render(<ImpersonationBanner />)
    await flush()
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)
    // 读取中切换前后台不另发一笔
    await setVisible(false)
    await setVisible(true)
    expect(signals).toHaveLength(1)
    await act(() => vi.advanceTimersByTimeAsync(IMPERSONATION_READ_TIMEOUT_MS))
    expect(signals[0]?.aborted).toBe(true)
    expect(signals).toHaveLength(1)
    await act(() => vi.advanceTimersByTimeAsync(IMPERSONATION_RETRY_MS[0]))
    expect(signals).toHaveLength(2)
  })

  it('卸载时中止进行中的请求', async () => {
    let seen: AbortSignal | undefined
    api.getImpersonation.mockImplementation(({ signal }: { signal: AbortSignal }) => {
      seen = signal
      return new Promise(() => {})
    })
    const { unmount } = render(<ImpersonationBanner />)
    await flush()
    unmount()
    expect(seen?.aborted).toBe(true)
  })

  it('成功确认没有模拟登录后不再读取', async () => {
    api.getImpersonation.mockResolvedValue(null)
    render(<ImpersonationBanner />)
    await flush()
    expect(banner()).toBeNull()
    await setVisible(false)
    await setVisible(true)
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))
    expect(api.getImpersonation).toHaveBeenCalledTimes(1)
  })

  it('快速失败与超时都按「未确认」退避重试，不显示任何提示，直到读到结果', async () => {
    api.getImpersonation
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue(viewer)
    render(<ImpersonationBanner />)
    await flush()
    expect(api.getImpersonation).toHaveBeenCalledTimes(1)
    expect(banner()).toBeNull()
    // 第一次退避后重试：这次请求挂住，到读取超时后按同一分支再退避
    await act(() => vi.advanceTimersByTimeAsync(IMPERSONATION_RETRY_MS[0]))
    expect(api.getImpersonation).toHaveBeenCalledTimes(2)
    expect(banner()).toBeNull()
    await act(() =>
      vi.advanceTimersByTimeAsync(IMPERSONATION_READ_TIMEOUT_MS + IMPERSONATION_RETRY_MS[1]),
    )
    expect(api.getImpersonation).toHaveBeenCalledTimes(3)
    expect(banner()?.textContent).toContain(viewer.userEmail)
  })

  it('退避间隔有上限：一直失败时按上限间隔继续读取', async () => {
    api.getImpersonation.mockRejectedValue(new Error('db down'))
    render(<ImpersonationBanner />)
    await flush()
    const total = IMPERSONATION_RETRY_MS.reduce((sum, delay) => sum + delay, 0)
    await act(() => vi.advanceTimersByTimeAsync(total))
    expect(api.getImpersonation).toHaveBeenCalledTimes(IMPERSONATION_RETRY_MS.length + 1)
    const cap = IMPERSONATION_RETRY_MS.at(-1) ?? 0
    await act(() => vi.advanceTimersByTimeAsync(cap * 3))
    expect(api.getImpersonation).toHaveBeenCalledTimes(IMPERSONATION_RETRY_MS.length + 4)
    expect(banner()).toBeNull()
  })

  it('标签页隐藏时暂停重试，回到前台立即再读', async () => {
    api.getImpersonation.mockRejectedValueOnce(new Error('db down')).mockResolvedValue(viewer)
    render(<ImpersonationBanner />)
    await flush()
    await setVisible(false)
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))
    expect(api.getImpersonation).toHaveBeenCalledTimes(1)
    await setVisible(true)
    expect(api.getImpersonation).toHaveBeenCalledTimes(2)
    expect(banner()?.textContent).toContain(viewer.adminEmail)
  })

  it('已确认在模拟登录：回到前台复查遇瞬时失败时保留横幅，确认结束后才移除', async () => {
    api.getImpersonation.mockResolvedValueOnce(viewer)
    render(<ImpersonationBanner />)
    await flush()
    expect(banner()).not.toBeNull()
    api.getImpersonation.mockRejectedValueOnce(new Error('db down'))
    await setVisible(false)
    await setVisible(true)
    expect(api.getImpersonation).toHaveBeenCalledTimes(2)
    expect(banner()).not.toBeNull()
    // 已确认的状态不按退避轮询
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))
    expect(api.getImpersonation).toHaveBeenCalledTimes(2)
    api.getImpersonation.mockResolvedValueOnce(null)
    await setVisible(false)
    await setVisible(true)
    expect(banner()).toBeNull()
  })
})
