import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pricing = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('./pricing.functions.ts', () => ({ getMarketingPricing: pricing.read }))

import { templateConfig } from '../../server/template-config.ts'
import { localePath } from '../i18n/locale-url.ts'
import { LIVE_PRICING_READ_TIMEOUT_MS } from './pricing-live.ts'
import {
  readPricingInBrowser,
  readPricingOnServer,
  unreadPricing,
} from './pricing-loader.isomorphic.ts'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  pricing.read.mockReset()
})

/** 一直不返回的读取，记下收到的取消信号 */
function hang() {
  const signals: AbortSignal[] = []
  pricing.read.mockImplementation(({ signal }: { signal: AbortSignal }) => {
    signals.push(signal)
    return new Promise(() => {})
  })
  return signals
}

describe('浏览器里读取定价目录（站内跳转、出错后重新加载）', () => {
  it('一直挂起时到时取消请求，按还没有正式目录返回，页面接着重读', async () => {
    const signals = hang()
    const loaded = readPricingInBrowser(new AbortController().signal)
    await vi.advanceTimersByTimeAsync(LIVE_PRICING_READ_TIMEOUT_MS)
    await expect(loaded).resolves.toEqual({ plans: [], prices: [], providers: [], snapshot: true })
    expect(signals[0]?.aborted).toBe(true)
  })

  it('中途离开页面时立即取消请求', async () => {
    const signals = hang()
    const leave = new AbortController()
    const loaded = expect(readPricingInBrowser(leave.signal)).rejects.toThrow()
    leave.abort()
    await loaded
    expect(signals[0]?.aborted).toBe(true)
  })

  it('读到的目录原样返回；读取直接失败时按还没读过返回，留在页面里重读', async () => {
    const leave = new AbortController().signal
    const catalog = { plans: [], prices: [], providers: [] }
    pricing.read.mockResolvedValueOnce(catalog)
    await expect(readPricingInBrowser(leave)).resolves.toBe(catalog)
    pricing.read.mockRejectedValueOnce(new Error('offline'))
    await expect(readPricingInBrowser(leave)).resolves.toBe(unreadPricing)
  })
})

// 关闭计费的项目没有定价页
describe.skipIf(!templateConfig.billing.enabled || !templateConfig.marketing.enabled)(
  '服务端读取定价目录',
  () => {
    const catalog = { plans: [], prices: [], providers: [] }
    const page = localePath(
      '/pricing',
      templateConfig.i18n.defaultLocale,
      templateConfig.i18n.defaultLocale,
    )
    it.each([
      [
        '只预渲染默认语言',
        { prefixes: ['/pricing'], pricingPages: [page], authPages: [] },
        true,
        false,
      ],
      ['都不预渲染', { prefixes: [], pricingPages: undefined, authPages: [] }, false, false],
      [
        '按站点分目录',
        { prefixes: ['/pricing'], pricingPages: ['/other/pricing'], authPages: [] },
        false,
        true,
      ],
    ])('%s：清单里的页面不读目录，其余页面照常带目录', async (_name, rules, own, other) => {
      pricing.read.mockResolvedValue(catalog)
      for (const [path, listed] of [
        [`${page}?ref=x`, own],
        ['/other/pricing', other],
      ] as const) {
        pricing.read.mockClear()
        expect(await readPricingOnServer(path, rules)).toBe(listed ? unreadPricing : catalog)
        expect(pricing.read).toHaveBeenCalledTimes(listed ? 0 : 1)
      }
    })
  },
)
