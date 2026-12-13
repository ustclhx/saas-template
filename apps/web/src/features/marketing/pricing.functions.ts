import { createServerFn } from '@tanstack/react-start'
import { withBilling } from '../../server/feature-gates.ts'
import { publicRead } from '../../server/public-read.ts'
import { getWebRuntime } from '../../server/runtime.ts'

/**
 * 公开定价目录。`cachedOnly: true` 用于冷缓存首访水合后的快重读：只查内存与共享缓存，不调度读库，
 * 重读次数再多也不唤醒数据库（docs/runbooks/production-neon.md §4）。
 */
export const getMarketingPricing = createServerFn({ method: 'GET' })
  .middleware([publicRead, withBilling])
  .inputValidator((input: { cachedOnly?: boolean } | undefined) => ({
    cachedOnly: input?.cachedOnly === true,
  }))
  .handler(async ({ data }) => {
    const { readMarketingPricing } = await import('./pricing.server.ts')
    return readMarketingPricing(getWebRuntime(), data)
  })
