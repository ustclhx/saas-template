import { describe, expect, it, vi } from 'vitest'
import { installChunkReload, RELOAD_KEY, RELOAD_WINDOW_MS, reloadOnce } from './chunk-reload.ts'

function fakeWindow(storage: Storage | null = new Map() as never) {
  const events = new EventTarget()
  const store = new Map<string, string>()
  const sessionStorage =
    storage === null
      ? ({
          getItem: () => {
            throw new Error('denied')
          },
          setItem: () => {
            throw new Error('denied')
          },
        } as unknown as Storage)
      : ({
          getItem: (key: string) => store.get(key) ?? null,
          setItem: (key: string, value: string) => store.set(key, value),
        } as unknown as Storage)
  return {
    addEventListener: events.addEventListener.bind(events),
    dispatch: () => {
      const event = new Event('vite:preloadError', { cancelable: true })
      events.dispatchEvent(event)
      return event
    },
    sessionStorage,
    store,
    location: { reload: vi.fn() },
  }
}

describe('脚本分块加载失败时自动刷新一次', () => {
  it('第一次分块 404 刷新并阻止报错，刷新后又失败不再刷（不会无限刷新）', () => {
    const win = fakeWindow()
    installChunkReload(win as never)
    expect(win.dispatch().defaultPrevented).toBe(true)
    expect(win.location.reload).toHaveBeenCalledOnce()
    expect(win.store.get(RELOAD_KEY)).toBeTruthy()
    // 刷新后的页面（同一会话）再次失败：不刷，交给页面原有的错误处理
    expect(win.dispatch().defaultPrevented).toBe(false)
    expect(win.dispatch().defaultPrevented).toBe(false)
    expect(win.location.reload).toHaveBeenCalledOnce()
  })

  it('隔了一个时间窗再碰到（下一次发布）可以再刷一次', () => {
    const win = fakeWindow()
    const start = 1_000_000
    expect(reloadOnce(win as never, start)).toBe(true)
    expect(reloadOnce(win as never, start + RELOAD_WINDOW_MS - 1)).toBe(false)
    expect(reloadOnce(win as never, start + RELOAD_WINDOW_MS)).toBe(true)
    expect(win.location.reload).toHaveBeenCalledTimes(2)
  })

  it('会话存储不可用时不刷新（无法防止反复刷新）', () => {
    const win = fakeWindow(null)
    installChunkReload(win as never)
    expect(win.dispatch().defaultPrevented).toBe(false)
    expect(win.location.reload).not.toHaveBeenCalled()
  })
})
