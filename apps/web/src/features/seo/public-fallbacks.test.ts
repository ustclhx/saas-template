import { resetInvalidSettingWarnings } from '@saas/db'
import { AppError } from '@saas/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tanstack/react-start', async (original) => {
  const actual = await original<typeof import('@tanstack/react-start')>()
  const createServerFn = () => {
    const builder = {
      middleware: () => builder,
      inputValidator: () => builder,
      handler: (handle: (options: unknown) => unknown) => (options?: unknown) =>
        handle(options ?? {}),
    }
    return builder
  }
  return { ...actual, createServerFn }
})
vi.mock('@saas/shared/log', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))

const state = vi.hoisted(() => ({
  runtime: undefined as unknown,
  stored: undefined as unknown,
  /** 设置读库前的等待，模拟冷库 */
  findDelayMs: 0,
}))
vi.mock('../../server/runtime.ts', async (original) => ({
  ...(await original<typeof import('../../server/runtime.ts')>()),
  getWebRuntime: () => {
    if (!state.runtime)
      throw new AppError('RUNTIME_UNAVAILABLE', 'Request runtime is unavailable', { status: 503 })
    return state.runtime
  },
}))
vi.mock('@saas/db', async (original) => ({
  ...(await original<typeof import('@saas/db')>()),
  dbSettingStore: () => ({
    find: async () => {
      if (state.findDelayMs) await new Promise((resolve) => setTimeout(resolve, state.findDelayMs))
      return state.stored
    },
  }),
}))

import { log } from '@saas/shared/log'
import { getAnnouncement } from '../admin/settings-announcement.functions.ts'

const cache = (overrides: Partial<Record<'get' | 'put' | 'delete', unknown>> = {}) => ({
  get: vi.fn(async () => null),
  put: vi.fn(async () => undefined),
  delete: vi.fn(async () => undefined),
  ...overrides,
})

beforeEach(() => {
  vi.mocked(log.warn).mockClear()
  state.stored = undefined
  state.findDelayMs = 0
  state.runtime = { db: {}, cache: cache() }
})

describe('公告读取降级（public-site-availability「运行时设置值损坏」）', () => {
  it('正常值原样返回', async () => {
    state.stored = 'Maintenance tonight'
    await expect(getAnnouncement()).resolves.toBe('Maintenance tonight')
  })

  it('数据库中的值不符合 schema 时回落默认值（无公告）并记只含键名的警告', async () => {
    // 运行时设置读取遇到不合规的旧值时回落默认值，不再抛错（runtime-config「运行时设置定义」）
    resetInvalidSettingWarnings()
    state.stored = { not: 'a string' }
    await expect(getAnnouncement()).resolves.toBe('')
    expect(log.warn).toHaveBeenCalledWith('runtime_setting.invalid_stored_value', {
      key: 'site.announcement',
      scope: 'global',
      fallback: 'default',
    })
  })

  it.each([
    [
      'KV 缓存不是 JSON',
      () => {
        state.runtime = { db: {}, cache: cache({ get: vi.fn(async () => '{not json') }) }
      },
    ],
    [
      '数据库立即拒绝连接',
      () => {
        state.runtime = {
          db: {},
          cache: cache({ get: vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))) }),
        }
      },
    ],
  ])('%s 时返回 null（读取失败，保留当前显示）并记警告', async (_name, arrange) => {
    arrange()
    await expect(getAnnouncement()).resolves.toBeNull()
    expect(log.warn).toHaveBeenCalledWith('site.announcement_read_failed', expect.anything())
  })

  it.each([
    ['KV 写入失败', Object.assign(new Error('KV PUT failed'), { code: 'CACHE_UNAVAILABLE' })],
    ['同键限流 429', new AppError('CACHE_UNAVAILABLE', 'Cache is unavailable', { status: 503 })],
  ])('%s（没有后台任务能力）时照样返回已查到的公告，只记缓存写入警告', async (_name, error) => {
    state.stored = 'Hello'
    state.runtime = { db: {}, cache: cache({ put: vi.fn(async () => Promise.reject(error)) }) }
    await expect(getAnnouncement()).resolves.toBe('Hello')
    expect(log.warn).toHaveBeenCalledWith('runtime_setting.cache_write_failed', expect.anything())
    expect(log.warn).not.toHaveBeenCalledWith('site.announcement_read_failed', expect.anything())
  })

  it('快库、慢写或持续 429：回填交给后台，截止前返回已查到的公告', async () => {
    vi.useFakeTimers()
    try {
      const tasks: Promise<unknown>[] = []
      // 持续同键限流时适配层重试约 3 秒后才放弃，远超公告的 500 ms 截止
      const put = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) =>
            setTimeout(
              () =>
                reject(new AppError('CACHE_UNAVAILABLE', 'Cache is unavailable', { status: 503 })),
              3000,
            ),
          ),
      )
      state.stored = 'Hello'
      state.runtime = {
        db: {},
        cache: cache({ put }),
        background: { waitUntil: (task: Promise<unknown>) => tasks.push(task) },
      }
      const first = getAnnouncement()
      await vi.advanceTimersByTimeAsync(0)
      await expect(first).resolves.toBe('Hello')
      expect(put).toHaveBeenCalledTimes(1)
      expect(tasks).toHaveLength(1)
      expect(log.warn).not.toHaveBeenCalledWith('site.announcement_read_slow', expect.anything())
      await vi.advanceTimersByTimeAsync(3000)
      await Promise.all(tasks)
      expect(log.warn).toHaveBeenCalledWith('runtime_setting.cache_write_failed', {
        key: 'site.announcement',
        error: 'CACHE_UNAVAILABLE',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('没有请求 runtime（构建期预渲染）时按无公告写进静态 HTML，横幅之后按轮询读取', async () => {
    state.runtime = undefined
    await expect(getAnnouncement()).resolves.toBe('')
  })
})

describe('冷库截止时间', () => {
  it('公告读库超过 500 ms 先返回 null，后台读完写入共享设置缓存，下次请求命中缓存', async () => {
    vi.useFakeTimers()
    try {
      const tasks: Promise<unknown>[] = []
      const values = new Map<string, string>()
      const shared = cache({
        get: vi.fn(async (key: string) => values.get(key) ?? null),
        put: vi.fn(async (key: string, value: string) => {
          values.set(key, value)
        }),
      })
      state.runtime = {
        db: {},
        cache: shared,
        background: { waitUntil: (task: Promise<unknown>) => tasks.push(task) },
      }
      state.stored = 'Maintenance tonight'
      state.findDelayMs = 3000
      const first = getAnnouncement()
      await vi.advanceTimersByTimeAsync(500)
      await expect(first).resolves.toBeNull()
      expect(tasks).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2500)
      await tasks[0]
      // 读完后缓存回填也登记为后台任务
      await Promise.all(tasks)
      expect(shared.put).toHaveBeenCalledTimes(1)
      await expect(getAnnouncement()).resolves.toBe('Maintenance tonight')
    } finally {
      vi.useRealTimers()
    }
  })
})
