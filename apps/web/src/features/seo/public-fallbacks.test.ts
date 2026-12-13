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
  impersonation: vi.fn(),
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
vi.mock('../admin/impersonation.functions.ts', () => ({ getImpersonation: state.impersonation }))

import { log } from '@saas/shared/log'
import { getAnnouncement } from '../admin/settings-announcement.functions.ts'
import { getSafeImpersonation } from './origin.functions.ts'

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
      'KV 写入失败',
      () => {
        state.stored = 'Hello'
        state.runtime = {
          db: {},
          cache: cache({ put: vi.fn(async () => Promise.reject(new Error('KV PUT failed'))) }),
        }
      },
    ],
    [
      '没有请求 runtime（构建期预渲染）',
      () => {
        state.runtime = undefined
      },
    ],
  ])('%s 时按无公告处理并记警告', async (_name, arrange) => {
    arrange()
    await expect(getAnnouncement()).resolves.toBe('')
    expect(log.warn).toHaveBeenCalledWith('site.announcement_read_failed', expect.anything())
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
      expect(shared.put).toHaveBeenCalledTimes(1)
      await expect(getAnnouncement()).resolves.toBe('Maintenance tonight')
    } finally {
      vi.useRealTimers()
    }
  })

  it('模拟登录读取超过 500 ms 返回 unknown，不缓存', async () => {
    vi.useFakeTimers()
    try {
      state.impersonation.mockReturnValueOnce(new Promise(() => {}))
      const result = getSafeImpersonation()
      await vi.advanceTimersByTimeAsync(500)
      await expect(result).resolves.toBe('unknown')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('模拟登录读取降级', () => {
  it('会话读取的任何错误都按无模拟登录处理', async () => {
    for (const error of [
      new Error('connect ECONNREFUSED'),
      new AppError('CAPABILITY_UNAVAILABLE', 'Unavailable', { status: 503 }),
    ]) {
      state.impersonation.mockRejectedValueOnce(error)
      await expect(getSafeImpersonation()).resolves.toBeNull()
    }
    expect(log.warn).toHaveBeenCalledWith('site.impersonation_read_failed', expect.anything())
  })

  it('正常读取结果原样返回', async () => {
    const viewer = { userEmail: 'user@example.test', adminEmail: 'admin@example.test' }
    state.impersonation.mockResolvedValueOnce(viewer)
    await expect(getSafeImpersonation()).resolves.toEqual(viewer)
  })
})
