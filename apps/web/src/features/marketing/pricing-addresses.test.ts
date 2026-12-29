import { expect, it } from 'vitest'
import { pricingAddresses } from './pricing-addresses.ts'

const config = {
  marketing: { enabled: true, pricingPreview: false },
  billing: { enabled: true },
  i18n: { enabled: true, locales: ['en', 'zh-Hant', 'ja'], defaultLocale: 'en' },
  seo: { linking: { sites: [{ locales: ['ja'], hosts: ['ja.example'], defaultLocale: 'ja' }] } },
}
const url = new URL('https://main.example/api/health')

it('列出这个域名下各语言的定价页；关闭计费或营销页时为空', () => {
  expect(pricingAddresses(url, config)).toEqual([
    { path: '/pricing', lang: 'en' },
    { path: '/zh-hant/pricing', lang: 'zh-Hant' },
    { path: '/ja/pricing', lang: 'ja' },
  ])
  expect(pricingAddresses(new URL('https://ja.example/api/health'), config)).toEqual([
    { path: '/pricing', lang: 'ja' },
  ])
  expect(pricingAddresses(url, { ...config, i18n: { ...config.i18n, enabled: false } })).toEqual([
    { path: '/pricing', lang: 'en' },
  ])
  expect(pricingAddresses(url, { ...config, billing: { enabled: false } })).toEqual([])
  expect(
    pricingAddresses(url, { ...config, marketing: { ...config.marketing, enabled: false } }),
  ).toEqual([])
})

it('只公开预告价格时每个地址都标明，发布后检查据此选规则', () => {
  const preview = {
    ...config,
    marketing: { enabled: true, pricingPreview: true },
    billing: { enabled: false },
  }
  expect(pricingAddresses(new URL('https://ja.example/api/health'), preview)).toEqual([
    { path: '/pricing', lang: 'ja', preview: true },
  ])
})
