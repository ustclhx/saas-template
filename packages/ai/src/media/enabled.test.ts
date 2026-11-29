import type { SettingStore } from '@saas/db'
import { log } from '@saas/shared/log'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assertKnownMediaProviders,
  readEnabledMediaProviders,
  resetUnknownMediaProviderWarnings,
} from './enabled.ts'

const defaults = ['fal', 'workers-ai'] as const
const store = (value: unknown): SettingStore => ({
  find: async (key) => (key === 'ai.mediaProviders' ? value : undefined),
})

beforeEach(() => resetUnknownMediaProviderWarnings())
afterEach(() => vi.restoreAllMocks())

describe('readEnabledMediaProviders', () => {
  it('未保存或保存为 null 时沿用模板默认列表', async () => {
    expect(await readEnabledMediaProviders({ store: store(undefined) }, defaults)).toEqual(defaults)
    expect(await readEnabledMediaProviders({ store: store(null) }, defaults)).toEqual(defaults)
  })

  it('保存的列表覆盖默认（含空列表），顺序保留', async () => {
    expect(
      await readEnabledMediaProviders({ store: store(['kie', 'fal', 'replicate']) }, defaults),
    ).toEqual(['kie', 'fal', 'replicate'])
    expect(await readEnabledMediaProviders({ store: store([]) }, defaults)).toEqual([])
  })

  it('忽略未登记的 ID，每个 ID 只告警一次', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
    const ctx = { store: store(['fal', 'retired-provider']) }
    expect(await readEnabledMediaProviders(ctx, defaults)).toEqual(['fal'])
    expect(await readEnabledMediaProviders(ctx, defaults)).toEqual(['fal'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('ai.media.providers_setting_unknown_id', {
      provider: 'retired-provider',
    })
  })

  it('数据库读取失败时按默认列表并记错误日志', async () => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => {})
    const failing: SettingStore = {
      find: async () => {
        throw new Error('connection refused')
      },
    }
    expect(await readEnabledMediaProviders({ store: failing }, defaults)).toEqual(defaults)
    expect(error).toHaveBeenCalledWith(
      'ai.media.providers_setting_unavailable',
      expect.objectContaining({ fallback: 'template' }),
    )
  })
})

describe('assertKnownMediaProviders', () => {
  it('接受 null 与已登记的 ID', () => {
    expect(() => assertKnownMediaProviders(null)).not.toThrow()
    expect(() => assertKnownMediaProviders(['fal', 'workers-ai', 'kie', 'replicate'])).not.toThrow()
  })

  it('拒绝未登记的 ID 并在错误中指出它', () => {
    expect(() => assertKnownMediaProviders(['fal', 'midjourney'])).toThrow(
      expect.objectContaining({
        code: 'INVALID_SETTING_VALUE',
        message: 'Unknown media provider: midjourney',
      }),
    )
  })
})
