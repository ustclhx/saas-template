import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CATALOG_REFRESH_MS } from '../src/features/marketing/pricing-cache.server.ts'
import { readPricingCatalog } from '../src/features/marketing/pricing-read.ts'
import {
  buildPricingSnapshot,
  examplePricingCatalog,
  pricingSnapshotPlugin,
} from './pricing-snapshot.ts'

vi.mock('../src/features/marketing/pricing-read.ts', () => ({ readPricingCatalog: vi.fn() }))

describe('构建期定价快照', () => {
  afterEach(() => vi.restoreAllMocks())

  it('数据库可达时保留真实套餐，构建读取失败时警告并使用仓库示例', async () => {
    const catalog = examplePricingCatalog()
    vi.mocked(readPricingCatalog).mockResolvedValueOnce({ catalog, version: '1:1:' })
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

it('项目附加数据只注入服务端环境，客户端快照与浏览器产物不含它', async () => {
  const state = globalThis as typeof globalThis & { __saasPricingSnapshot?: Promise<unknown> }
  const project = { extra: 'server-only' }
  state.__saasPricingSnapshot = Promise.resolve({ ...examplePricingCatalog(), project })
  try {
    const plugin = pricingSnapshotPlugin('postgres://build')
    type Hook = (...args: unknown[]) => unknown
    const config = (await (plugin.config as Hook)({}, { command: 'build' })) as {
      define: Record<string, string>
    }
    expect(JSON.parse(config.define.__PRICING_SNAPSHOT__ ?? '')).toEqual(examplePricingCatalog())
    expect((plugin.configEnvironment as Hook)('client', {})).toBeUndefined()
    expect((plugin.configEnvironment as Hook)('ssr', {})).toEqual({
      define: { __PRICING_PROJECT_SNAPSHOT__: JSON.stringify(project) },
    })
  } finally {
    delete state.__saasPricingSnapshot
  }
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
