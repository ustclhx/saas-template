import { defineTemplateConfig, UNASSIGNED_SITE } from '@saas/config'
import { describe, expect, it } from 'vitest'
import { assertAdminSite, listConfiguredSites, optionalAdminSite } from './sites.ts'

const app = { name: 'App', url: 'https://example.com', supportEmail: 'support@example.com' }
const single = defineTemplateConfig({ app })
const multi = defineTemplateConfig({
  app,
  sites: {
    alpha: {
      hosts: ['alpha.example.com', 'www.alpha.example.com'],
      name: 'Alpha',
      names: { en: 'Alpha', zh: '站点甲' },
    },
    beta: {
      hosts: ['beta.example.com'],
      name: 'Beta',
    },
  },
})

describe('admin sites helper', () => {
  it('单站配置返回 multiSite: false 并拒绝任何 site 参数', () => {
    expect(listConfiguredSites(single)).toEqual({ multiSite: false, sites: [] })
    expect(optionalAdminSite(undefined, single)).toBeUndefined()
    expect(() => assertAdminSite('alpha', single)).toThrow(/Unknown or unconfigured site/)
  })

  it('多站配置列出站点清单、放行已配置键并拒绝保留字或未知站点', () => {
    expect(listConfiguredSites(multi)).toEqual({
      multiSite: true,
      sites: [
        {
          id: 'alpha',
          name: 'Alpha',
          names: { en: 'Alpha', zh: '站点甲' },
          host: 'alpha.example.com',
          hosts: ['alpha.example.com', 'www.alpha.example.com'],
        },
        {
          id: 'beta',
          name: 'Beta',
          host: 'beta.example.com',
          hosts: ['beta.example.com'],
        },
      ],
    })
    expect(assertAdminSite('alpha', multi)).toBe('alpha')
    expect(optionalAdminSite('beta', multi)).toBe('beta')
    expect(optionalAdminSite(undefined, multi)).toBeUndefined()
    for (const bad of ['all', UNASSIGNED_SITE, 'gamma', '']) {
      expect(() => assertAdminSite(bad, multi)).toThrow(/Unknown or unconfigured site/)
    }
  })
})
