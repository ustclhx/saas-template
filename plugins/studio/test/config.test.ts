import { definePlugin, resolvePlugins, templateConfigDefaults } from '@saas/config'
import { describe, expect, it } from 'vitest'
import manifest from '../plugin.ts'
import { enabledStudioKinds } from '../src/kinds.ts'
import {
  resolveStudioPublishSite,
  resolveStudioSite,
  studioSiteOrigin,
  studioSiteReadKeys,
} from '../src/site.ts'

describe('Studio 配置', () => {
  it('在插件清单中提供默认值', () => {
    expect(manifest.config.parse({})).toEqual({
      kinds: ['image', 'video'],
      publishDailyLimit: 20,
      reportHideThreshold: 3,
      galleryPageSize: 24,
    })
  })

  it.each([
    { kind: ['image'] },
    { kinds: ['text'] },
    { publishDailyLimit: 0 },
    { reportHideThreshold: 1.5 },
    { galleryPageSize: -1 },
    { sites: { gallery: 'invalid' } },
    { sites: { gallery: 'https://example.test/gallery' } },
    { sites: { first: 'https://example.test', second: 'https://example.test' } },
  ])('拒绝无效配置 %j', (config) => {
    expect(manifest.config.safeParse(config).success).toBe(false)
  })
})

describe('可用的 Studio 模式', () => {
  it('未启用插件时没有可用模式', () => {
    expect(enabledStudioKinds({ plugins: {}, ai: { image: true, video: true } })).toEqual([])
  })

  it('默认模式受 AI 开关限制', () => {
    const plugins = { studio: {} }
    expect(enabledStudioKinds({ plugins, ai: { image: true, video: true } })).toEqual([
      'image',
      'video',
    ])
    expect(enabledStudioKinds({ plugins, ai: { image: false, video: true } })).toEqual(['video'])
  })

  it('只返回配置中列出且已启用 AI 的模式', () => {
    const plugins = { studio: { kinds: ['image'] } }
    expect(enabledStudioKinds({ plugins, ai: { image: true, video: true } })).toEqual(['image'])
    expect(enabledStudioKinds({ plugins, ai: { image: false, video: true } })).toEqual([])
  })

  it('支持显式关闭全部模式', () => {
    const plugins = { studio: { kinds: [] } }
    expect(enabledStudioKinds({ plugins, ai: { image: true, video: true } })).toEqual([])
  })
})

describe('Studio 站点来源', () => {
  const app = 'https://example.test'
  const gallery = 'https://gallery.example.test'

  it('使用同一规范来源解析多站点请求和旧版媒体清除地址', () => {
    const sites = { gallery }
    expect(resolveStudioSite(gallery, app, sites)).toEqual({ key: 'gallery', origin: gallery })
    expect(studioSiteOrigin('gallery', app, sites)).toBe(gallery)
    expect(resolveStudioSite('https://other.example.test', app, sites)).toBeNull()
    expect(studioSiteOrigin('other', app, sites)).toBeUndefined()
  })

  it('单站点的预览域名沿用默认站点键和 APP_URL 规范来源', () => {
    expect(resolveStudioSite('http://localhost:3000', app)).toEqual({ key: 'default', origin: app })
    expect(studioSiteOrigin('default', app)).toBe(app)
  })

  it('多站模板配置下未配置 plugins.studio.sites 时自动沿用模板顶层 sites 站点键，并兼容主站历史 default 作品与拒绝未登记发布', () => {
    const primaryApp = 'https://alpha.example.test'
    const templateSites = {
      sites: {
        alpha: { hosts: ['alpha.example.test'], name: 'Alpha' },
        beta: { hosts: ['beta.example.test'], name: 'Beta' },
      },
    }
    // 1) 原主站 default -> alpha，读路径在主站同时兼容 alpha 与历史 default，分站仅读本站
    expect(
      resolveStudioSite('https://alpha.example.test', primaryApp, undefined, templateSites),
    ).toEqual({
      key: 'alpha',
      origin: 'https://alpha.example.test',
    })
    expect(studioSiteReadKeys('alpha', primaryApp, templateSites)).toEqual(['alpha', 'default'])
    expect(studioSiteReadKeys('beta', primaryApp, templateSites)).toEqual(['beta'])
    expect(
      resolveStudioSite('https://www.beta.example.test', primaryApp, undefined, templateSites),
    ).toEqual({
      key: 'beta',
      origin: 'https://www.beta.example.test',
    })
    expect(
      resolveStudioSite('https://unknown.example.test', primaryApp, undefined, templateSites),
    ).toBeNull()

    // 2) 旧键 default 解析为主站域名，不再返回 undefined
    expect(studioSiteOrigin('alpha', primaryApp, undefined, templateSites)).toBe(
      'https://alpha.example.test',
    )
    expect(studioSiteOrigin('beta', primaryApp, undefined, templateSites)).toBe(
      'https://beta.example.test',
    )
    expect(studioSiteOrigin('default', primaryApp, undefined, templateSites)).toBe(
      'https://alpha.example.test',
    )
    expect(studioSiteOrigin('unknown', primaryApp, undefined, templateSites)).toBeUndefined()

    // 3) 多站下自定义 studio.sites 含顶层未知别名键时，resolvePlugins 校验报错，运行时也忽略非法键
    const mediaManifest = definePlugin({ id: 'media', targets: ['cloudflare', 'node'] })
    expect(() =>
      resolvePlugins(
        {
          ...templateConfigDefaults,
          sites: templateSites.sites,
          plugins: {
            media: {},
            studio: { sites: { customAlias: 'https://alpha.example.test' } },
          },
        },
        [mediaManifest, manifest],
      ),
    ).toThrow(/plugins\.studio\.sites\.customAlias/)
    expect(() =>
      resolvePlugins(
        {
          ...templateConfigDefaults,
          sites: templateSites.sites,
          plugins: {
            media: {},
            studio: { sites: { default: 'https://alpha.example.test' } },
          },
        },
        [mediaManifest, manifest],
      ),
    ).toThrow(/default.*保留键.*换一个站点 ID/)
    // 未经 defineTemplateConfig 校验的脏输入含 default 键时，studioSiteOrigin 也不得递归溢出
    const malformedSites = {
      sites: {
        default: { hosts: ['alpha.example.test'], name: 'Default Site' },
        beta: { hosts: ['beta.example.test'], name: 'Beta' },
      },
    }
    expect(studioSiteOrigin('default', primaryApp, undefined, malformedSites)).toBeUndefined()
    expect(
      resolveStudioSite(
        'https://alpha.example.test',
        primaryApp,
        { customAlias: 'https://alpha.example.test' },
        templateSites,
      ),
    ).toEqual({
      key: 'alpha',
      origin: 'https://alpha.example.test',
    })

    // 4) 多站下未登记 Host 发布作品明确报错 STUDIO_UNKNOWN_SITE，不回落 default
    expect(
      resolveStudioPublishSite('https://beta.example.test', primaryApp, undefined, templateSites),
    ).toBe('beta')
    expect(() =>
      resolveStudioPublishSite(
        'https://unknown.example.test',
        primaryApp,
        undefined,
        templateSites,
      ),
    ).toThrow(/unregistered site host/)
  })
})
