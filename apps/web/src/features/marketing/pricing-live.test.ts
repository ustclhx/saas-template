// @vitest-environment happy-dom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SNAPSHOT_RETRY_MS, useLivePricing } from './pricing-live.ts'

type Catalog = { readonly id: string; readonly snapshot?: true }
const snapshot: Catalog = { id: 'snapshot', snapshot: true }
const cached: Catalog = { id: 'cached' }

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('useLivePricing', () => {
  it('快照态先不显示目录，水合后重读到缓存目录即显示', async () => {
    const read = vi.fn<() => Promise<Catalog>>().mockResolvedValueOnce(snapshot)
    read.mockResolvedValue(cached)
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    expect(result.current.settled).toBe(false)
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[0]))
    // 后台刷新还没完成，服务端仍给快照：继续等
    expect(result.current.settled).toBe(false)
    await act(() => vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS[1]))
    expect(result.current).toEqual({ catalog: cached, settled: true })
    expect(read).toHaveBeenCalledTimes(2)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('重试用尽仍是快照（数据库一直不可达）时显示快照内容', async () => {
    const read = vi.fn<() => Promise<Catalog>>().mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useLivePricing(snapshot, read))
    await act(() =>
      vi.advanceTimersByTimeAsync(SNAPSHOT_RETRY_MS.reduce((sum, delay) => sum + delay, 0)),
    )
    expect(result.current).toEqual({ catalog: snapshot, settled: true })
    expect(read).toHaveBeenCalledTimes(SNAPSHOT_RETRY_MS.length)
  })

  it('首屏已是缓存目录时直接显示，不额外重读', async () => {
    const read = vi.fn<() => Promise<Catalog>>()
    const { result } = renderHook(() => useLivePricing(cached, read))
    expect(result.current).toEqual({ catalog: cached, settled: true })
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(read).not.toHaveBeenCalled()
  })
})
