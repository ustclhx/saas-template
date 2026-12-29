import { expect, it } from 'vitest'
import { pricingAddresses } from './pricing-addresses.ts'

const config = {
  marketing: { enabled: true },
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
  expect(pricingAddresses(url, { ...config, marketing: { enabled: false } })).toEqual([])
})
