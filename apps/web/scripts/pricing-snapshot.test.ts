import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CATALOG_REFRESH_MS } from '../src/features/marketing/pricing-cache.server.ts'
import { readPricingCatalog } from '../src/features/marketing/pricing-read.ts'
import { buildPricingSnapshot, examplePricingCatalog } from './pricing-snapshot.ts'

vi.mock('../src/features/marketing/pricing-read.ts', () => ({ readPricingCatalog: vi.fn() }))

describe('构建期定价快照', () => {
  afterEach(() => vi.restoreAllMocks())

  it('数据库可达时保留真实套餐，构建读取失败时警告并使用仓库示例', async () => {
    const catalog = examplePricingCatalog()
    vi.mocked(readPricingCatalog).mockResolvedValueOnce(catalog)
    expect(await buildPricingSnapshot('postgres://build')).toBe(catalog)
    vi.mocked(readPricingCatalog).mockRejectedValueOnce(new Error('Connection refused'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await buildPricingSnapshot('postgres://offline')).toEqual(catalog)
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.build_fallback')
  })

  it('没有构建数据库配置时仍生成含月付、年付和积分包的快照', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const catalog = await buildPricingSnapshot()
    expect(catalog.plans.map((p) => p.key)).toEqual(['free', 'pro', 'team', 'credit_pack'])
    expect(new Set(catalog.prices.map((p) => p.interval))).toEqual(new Set(['month', 'year', null]))
    expect(catalog.prices.every((p) => !p.available)).toBe(true)
  })
})

it('调价脚本告知的分钟数与公开定价后台刷新周期一致', () => {
  const script = readFileSync(
    new URL('../../../packages/billing/src/catalog.ts', import.meta.url),
    'utf8',
  )
  const minutes = script.match(/Public pricing[^.]*?(\d+) minutes?\b/i)?.[1]
  expect(Number(minutes) * 60_000, '请同步更新调价脚本提示中的公开定价刷新分钟数').toBe(
    CATALOG_REFRESH_MS,
  )
})
