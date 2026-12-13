// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PRICING_POLL_MS } from './pricing-data.ts'
import { SNAPSHOT_RETRY_MS, useLivePricing } from './pricing-live.ts'

type Catalog = { readonly id: string; readonly snapshot?: true }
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
    const read = vi.fn<(cachedOnly: boolean) => Promise<Catalog>>().mockResolvedValueOnce(snapshot)
    read.mockResolvedValue(cached)
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    expect(result.current.status).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0]))
    // 后台刷新还没完成，共享缓存仍为空：继续等
    expect(result.current.status).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[1]))
    expect(result.current).toEqual({ catalog: cached, status: 'ready' })
    expect(read.mock.calls).toEqual([[true], [true]])
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('每次重读在基准间隔上随机错峰', async () => {
    vi.mocked(Math.random).mockReturnValue(0)
    const read = vi.fn<(cachedOnly: boolean) => Promise<Catalog>>().mockResolvedValue(snapshot)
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
    const read = vi.fn<(cachedOnly: boolean) => Promise<Catalog>>().mockResolvedValue(cached)
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    await act(() => vi.advanceTimersByTimeAsync(total * 4))
    expect(read).not.toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    hidden = false
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0])
    })
    expect(read).toHaveBeenCalledExactlyOnceWith(true)
    expect(result.current).toEqual({ catalog: cached, status: 'ready' })
  })

  it('首屏已是正式目录时直接显示，小时轮询返回快照时不换回快照', async () => {
    const read = vi.fn<(cachedOnly: boolean) => Promise<Catalog>>().mockResolvedValue(snapshot)
    const { result } = renderHook(() => useLivePricing(cached, read))
    expect(result.current).toEqual({ catalog: cached, status: 'ready' })
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(read).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(PRICING_POLL_MS))
    expect(read).toHaveBeenCalledExactlyOnceWith(false)
    expect(result.current).toEqual({ catalog: cached, status: 'ready' })
    const updated = { id: 'updated' }
    read.mockResolvedValue(updated)
    await act(() => vi.advanceTimersByTimeAsync(PRICING_POLL_MS))
    expect(result.current).toEqual({ catalog: updated, status: 'ready' })
  })
})
