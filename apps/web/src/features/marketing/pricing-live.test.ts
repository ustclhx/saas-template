// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PRICING_POLL_MS } from './pricing-data.ts'
import { LIVE_PRICING_READ_TIMEOUT_MS, SNAPSHOT_RETRY_MS, useLivePricing } from './pricing-live.ts'

type Catalog = { readonly id: string; readonly snapshot?: true; readonly unread?: true }
const unread: Catalog = { id: 'unread', snapshot: true, unread: true }
const snapshot: Catalog = { id: 'snapshot', snapshot: true }
const cached: Catalog = { id: 'cached' }
let hidden = false

beforeEach(() => {
  vi.useFakeTimers()
  hidden = false
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  // 错峰系数取 1：每次正好按基准间隔
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const total = SNAPSHOT_RETRY_MS.reduce((sum, delay) => sum + delay, 0)

describe('useLivePricing', () => {
  it('快照态先不显示目录；快重读只查共享缓存，读到正式目录即显示', async () => {
    const read = vi
      .fn<(cachedOnly: boolean, signal: AbortSignal) => Promise<Catalog>>()
      .mockResolvedValueOnce(snapshot)
    read.mockResolvedValue(cached)
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    expect(result.current.status).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0]))
    // 后台刷新还没完成，共享缓存仍为空：继续等
    expect(result.current.status).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[1]))
    expect(result.current).toMatchObject({ catalog: cached, status: 'ready' })
    expect(read.mock.calls.map(([cachedOnly]) => cachedOnly)).toEqual([true, true])
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('预渲染页水合后立即读取一次并允许后台刷新，仍没有正式目录才按间隔快重读', async () => {
    const read = vi
      .fn<(cachedOnly: boolean, signal: AbortSignal) => Promise<Catalog>>()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValue(cached)
    const { result } = renderHook(() => useLivePricing(unread, read))
    expect(result.current.status).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(read.mock.calls.map(([cachedOnly]) => cachedOnly)).toEqual([false])
    expect(result.current.status).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0]))
    expect(read.mock.calls.map(([cachedOnly]) => cachedOnly)).toEqual([false, true])
    expect(result.current).toMatchObject({ catalog: cached, status: 'ready' })
  })

  it('首次读取进行中切换前后台不另排一笔；读取失败后快重读用尽才显示失败', async () => {
    const read = vi
      .fn<(cachedOnly: boolean, signal: AbortSignal) => Promise<Catalog>>()
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue(snapshot)
    const { result } = renderHook(() => useLivePricing(unread, read))
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(LIVE_PRICING_READ_TIMEOUT_MS - 1)
    })
    expect(read).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(1 + total))
    expect(read.mock.calls.map(([cachedOnly]) => cachedOnly)).toEqual([
      false,
      ...SNAPSHOT_RETRY_MS.map(() => true),
    ])
    expect(result.current.status).toBe('unavailable')
  })

  it('手动重试从头再来：立即允许后台刷新地读一次，挂起时到时取消并继续快重读', async () => {
    const signals: AbortSignal[] = []
    const read = vi
      .fn<(cachedOnly: boolean, signal: AbortSignal) => Promise<Catalog>>()
      .mockResolvedValue(snapshot)
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    await act(() => vi.advanceTimersByTimeAsync(total))
    expect(result.current.status).toBe('unavailable')
    read.mockClear()
    read.mockImplementationOnce((_cachedOnly, signal) => {
      signals.push(signal)
      return new Promise(() => {})
    })
    read.mockResolvedValue(cached)
    act(() => result.current.retry())
    expect(result.current.status).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(LIVE_PRICING_READ_TIMEOUT_MS))
    expect(signals[0]?.aborted).toBe(true)
    expect(result.current.status).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0]))
    expect(read.mock.calls.map(([cachedOnly]) => cachedOnly)).toEqual([false, true])
    expect(result.current).toMatchObject({ catalog: cached, status: 'ready' })
  })

  it('每次重读在基准间隔上随机错峰', async () => {
    vi.mocked(Math.random).mockReturnValue(0)
    const read = vi
      .fn<(cachedOnly: boolean, signal: AbortSignal) => Promise<Catalog>>()
      .mockResolvedValue(snapshot)
    renderHook(() => useLivePricing(snapshot, read))
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0] / 2))
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('重读用尽仍没有正式目录时进入中性状态，不把快照里的示例金额当作正式目录', async () => {
    const read = vi
      .fn<(cachedOnly: boolean) => Promise<Catalog>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(snapshot)
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    await act(() => vi.advanceTimersByTimeAsync(total))
    expect(result.current.status).toBe('unavailable')
    expect(read).toHaveBeenCalledTimes(SNAPSHOT_RETRY_MS.length)
    expect(read.mock.calls.every(([cachedOnly]) => cachedOnly)).toBe(true)
  })

  it('标签页隐藏时不重读，回到前台继续', async () => {
    hidden = true
    const read = vi
      .fn<(cachedOnly: boolean, signal: AbortSignal) => Promise<Catalog>>()
      .mockResolvedValue(cached)
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    await act(() => vi.advanceTimersByTimeAsync(total * 4))
    expect(read).not.toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    hidden = false
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0])
    })
    expect(read).toHaveBeenCalledExactlyOnceWith(true, expect.any(AbortSignal))
    expect(result.current).toMatchObject({ catalog: cached, status: 'ready' })
  })

  it('首屏已是正式目录时直接显示，小时轮询返回快照时不换回快照', async () => {
    const read = vi
      .fn<(cachedOnly: boolean, signal: AbortSignal) => Promise<Catalog>>()
      .mockResolvedValue(snapshot)
    const { result } = renderHook(() => useLivePricing(cached, read))
    expect(result.current).toMatchObject({ catalog: cached, status: 'ready' })
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(read).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(PRICING_POLL_MS))
    expect(read).toHaveBeenCalledExactlyOnceWith(false, expect.any(AbortSignal))
    expect(result.current).toMatchObject({ catalog: cached, status: 'ready' })
    const updated = { id: 'updated' }
    read.mockResolvedValue(updated)
    await act(() => vi.advanceTimersByTimeAsync(PRICING_POLL_MS))
    expect(result.current).toMatchObject({ catalog: updated, status: 'ready' })
  })
  it('快重读挂起时到时中止请求并按失败继续，加载态能用尽；读取中切换前后台不另排一笔', async () => {
    const signals: AbortSignal[] = []
    const read = vi.fn((_cachedOnly: boolean, signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<Catalog>(() => {})
    })
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0]))
    expect(signals).toHaveLength(1)
    await act(async () => {
      hidden = true
      document.dispatchEvent(new Event('visibilitychange'))
      hidden = false
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(signals).toHaveLength(1)
    await act(() => vi.advanceTimersByTimeAsync(LIVE_PRICING_READ_TIMEOUT_MS))
    expect(signals[0]?.aborted).toBe(true)
    await act(() =>
      vi.advanceTimersByTimeAsync(total + LIVE_PRICING_READ_TIMEOUT_MS * SNAPSHOT_RETRY_MS.length),
    )
    expect(signals).toHaveLength(SNAPSHOT_RETRY_MS.length)
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(result.current.status).toBe('unavailable')
  })

  it('卸载时中止进行中的读取', async () => {
    let seen: AbortSignal | undefined
    const read = vi.fn((_cachedOnly: boolean, signal: AbortSignal) => {
      seen = signal
      return new Promise<Catalog>(() => {})
    })
    const { unmount } = renderHook(() => useLivePricing(snapshot, read))
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0]))
    unmount()
    expect(seen?.aborted).toBe(true)
  })
})
