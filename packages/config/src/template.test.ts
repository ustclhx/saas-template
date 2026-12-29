import { describe, expect, expectTypeOf, it } from 'vitest'
import { plausibleSite } from './analytics.ts'
import { getMediaProviders } from './media.ts'
import {
  configuredSiteIds,
  defaultBannedAnchors,
  defineTemplateConfig,
  isMultiSite,
  isTestAccountEmail,
  MAX_CONFIGURED_SITES,
  type PaymentProvider,
  type PricingMode,
  resolveSeoLinking,
  resolveSiteByHost,
  type SeoLinkingInput,
  siteDisplayName,
  type TemplateConfig,
  templateConfigDefaults,
  UNASSIGNED_SITE,
} from './template.ts'

const app = { name: 'MyApp', url: 'https://example.com', supportEmail: 'support@example.com' }
// 多语言文案的夹具语言：显式传入，不依赖项目的默认语言（衍生项目可能没有 zh）
const i18n = { locales: ['en', 'zh'] } as const

describe('defineTemplateConfig', () => {
  it('fills every omitted option with the documented default', () => {
    const config = defineTemplateConfig({ app })
    expect(config).toEqual({ app: { ...app, sameAs: [] }, ...templateConfigDefaults })
    expect(config.billing.enabled).toBe(true)
    expect(config.billing.appId).toBeNull()
    expect(config.billing.statementSuffix).toBeNull()
    expect(config.credits.enabled).toBe(true)
    expect(config.credits.dailyEnabled).toBe(false)
    expect(config.shareCards.defaultTtlDays).toBe(90)
    expect(config.marketing.enabled).toBe(true)
    // 模板不提供背书数值与产品示例：未配置时这两个区块不渲染
    expect(config.marketing.stats).toEqual({ items: [], source: null })
    expect(config.marketing.steps).toEqual([])
    expect(config.marketing.products).toEqual([])
    expect(config.marketing.aiEntry).toEqual({ enabled: false, href: '/app' })
    expect(config.i18n.enabled).toBe(true)
    expect(config.features.analytics).toBe('plausible')
    expect(config.analytics.cloudflareToken).toBe('')
    expect(config.analytics.posthogKey).toBe('')
    expect(config.billing.overage).toEqual({
      maxRatio: 0.2,
      maxCredits: 50,
      dailyBudgetPerWorkspace: 200,
    })
  })

  it('accepts absolute https sameAs URLs', () => {
    const sameAs = [
      'https://github.com/acme',
      'https://x.com/acme',
      'https://www.youtube.com/@acme?x=1',
    ]
    expect(defineTemplateConfig({ app: { ...app, sameAs } }).app.sameAs).toEqual(sameAs)
  })

  it.each([
    'http://x.com/acme',
    '//x.com/acme',
    'x.com/acme',
    '@acme',
    'https://',
    'https://a b',
    'https://x.com/a b',
    'https://x.com/acme\n',
    'https://x.com/\u0000acme',
    'https://user:pass@x.com/acme',
    'https://user@x.com',
  ])('rejects the invalid sameAs URL %j', (url) => {
    expect(() => defineTemplateConfig({ app: { ...app, sameAs: [url] } })).toThrow(/app\.sameAs/)
  })

  it.each(['a0', 'project-12345678'])('accepts the billing app ID %s', (appId) => {
    expect(defineTemplateConfig({ app, billing: { appId } }).billing.appId).toBe(appId)
  })

  it.each(['', 'a', '-project', 'a_B', 'Project', 'project-123456789'])(
    'rejects the invalid billing app ID %j',
    (appId) => {
      expect(() => defineTemplateConfig({ app, billing: { appId } })).toThrow(/billing\.appId/)
    },
  )

  it.each(['GANJIDAY', 'ARCANUMBER', 'AB', 'MY SITE 2'])(
    'accepts the statement suffix %j',
    (statementSuffix) => {
      expect(
        defineTemplateConfig({ app, billing: { statementSuffix } }).billing.statementSuffix,
      ).toBe(statementSuffix)
    },
  )

  it.each(['', 'A', 'ganjiday', 'ARCANUMBERS', ' GANJI', 'GANJI ', '1234', 'GANJI*DAY', '甘吉'])(
    'rejects the invalid statement suffix %j',
    (statementSuffix) => {
      expect(() => defineTemplateConfig({ app, billing: { statementSuffix } })).toThrow(
        /billing\.statementSuffix/,
      )
    },
  )

  it('lets projects change the shared default expiry or disable it', () => {
    expect(defineTemplateConfig({ app, shareCards: { defaultTtlDays: 30 } }).shareCards).toEqual({
      defaultTtlDays: 30,
    })
    expect(defineTemplateConfig({ app, shareCards: { defaultTtlDays: null } }).shareCards).toEqual({
      defaultTtlDays: null,
    })
  })

  it('rejects default share expiry values that are not positive integers or null', () => {
    for (const defaultTtlDays of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
      expect(() => defineTemplateConfig({ app, shareCards: { defaultTtlDays } })).toThrow(
        /shareCards.defaultTtlDays must be a positive integer or null/,
      )
    }
  })

  it('marketing.performance defaults to the previous behaviour, merges partially and rejects bad values', () => {
    expect(defineTemplateConfig({ app }).marketing.performance).toEqual({
      hydration: 'eager',
      criticalCss: 'full',
      homeScriptGzipBudget: null,
    })
    expect(
      defineTemplateConfig({ app, marketing: { performance: { hydration: 'after-paint' } } })
        .marketing.performance,
    ).toEqual({ hydration: 'after-paint', criticalCss: 'full', homeScriptGzipBudget: null })
    expect(() =>
      defineTemplateConfig({
        app,
        marketing: { performance: { hydration: 'lazy' as 'eager' } },
      }),
    ).toThrow(/performance.hydration/)
    expect(() =>
      defineTemplateConfig({
        app,
        marketing: { performance: { criticalCss: 'none' as 'full' } },
      }),
    ).toThrow(/performance.criticalCss/)
    for (const homeScriptGzipBudget of [0, -1, 1.5, Number.NaN])
      expect(() =>
        defineTemplateConfig({ app, marketing: { performance: { homeScriptGzipBudget } } }),
      ).toThrow(/homeScriptGzipBudget/)
  })

  it('seo.linking defaults to report mode, merges thresholds and only adds banned anchors', () => {
    const defaults = defineTemplateConfig({ app }).seo.linking
    expect(defaults.mode).toBe('report')
    expect(defaults.hubPageSize).toBe(100)
    expect(defaults.groupLinksMax).toBe(5)
    expect(defaults.thresholds).toEqual({
      headerLinksMin: 3,
      headerLinksMax: 7,
      groupBodyLinksMin: 2,
      maxDepth: 3,
      moneyInlinksMin: 3,
      footerLinksMax: 10,
    })
    expect(defaults.bannedAnchors).toEqual([])
    expect(defaults.languageCookies).toEqual([])
    expect(
      defineTemplateConfig({ app, seo: { linking: { languageCookies: ['ui_lang'] } } }).seo.linking
        .languageCookies,
    ).toEqual(['ui_lang'])
    expect(defaultBannedAnchors).toEqual(
      expect.arrayContaining([
        '点击这里',
        '了解更多',
        '查看详情',
        'here',
        'read more',
        'learn more',
      ]),
    )
    const linking = defineTemplateConfig({
      app,
      seo: {
        linking: {
          mode: 'enforce',
          thresholds: { maxDepth: 4, headerLinksMax: 8 },
          bannedAnchors: ['  详情 ', 'Read More', '详情'],
          moneyPages: ['/pricing'],
          sisterDomains: ['West.Example.com'],
          series: [{ group: '/tarot/major' }, { group: '/numbers', orderBy: 'titleMain' }],
        },
      },
    }).seo.linking
    expect(linking.mode).toBe('enforce')
    expect(linking.thresholds.maxDepth).toBe(4)
    expect(linking.thresholds.headerLinksMax).toBe(8)
    expect(linking.thresholds.headerLinksMin).toBe(3)
    expect(linking.thresholds.footerLinksMax).toBe(10)
    // 只保留增补词：去掉首尾空白、忽略大小写去重，与内置词重复的不再列出
    expect(linking.bannedAnchors).toEqual(['详情'])
    expect(linking.sisterDomains).toEqual(['west.example.com'])
    expect(linking.series).toEqual([
      { group: '/tarot/major', orderBy: 'declared' },
      { group: '/numbers', orderBy: 'titleMain' },
    ])
  })

  it('seo.linking.sites groups locales per site and validates them', () => {
    expect(defineTemplateConfig({ app }).seo.linking.sites).toEqual([])
    const sites = defineTemplateConfig({
      app,
      i18n: { locales: ['en', 'zh'] },
      seo: {
        linking: { sites: [{ locales: ['en'], previewHost: 'LocalHost' }, { locales: ['zh'] }] },
      },
    }).seo.linking.sites
    expect(sites).toEqual([{ locales: ['en'], previewHost: 'localhost' }, { locales: ['zh'] }])
    expect(resolveSeoLinking({ sites })).toEqual(resolveSeoLinking({ sites }))
    const bad = [
      [{ locales: [] }],
      [{ locales: ['en'] }, { locales: ['en'] }],
      [{ locales: ['en'], previewHost: 'http://localhost' }],
      [
        { locales: ['en'], previewHost: 'a.localhost' },
        { locales: ['zh'], previewHost: 'a.localhost' },
      ],
      [{ locales: ['fr'] }],
    ]
    for (const entry of bad)
      expect(
        () => defineTemplateConfig({ app, i18n, seo: { linking: { sites: entry } } }),
        JSON.stringify(entry),
      ).toThrow(/template config: seo\.linking\.sites/)
  })

  it('seo.linking per-site defaultLocale, xDefaultLocales and promptMarkers (0.8.1)', () => {
    const defaults = defineTemplateConfig({ app, i18n }).seo.linking
    expect(defaults.xDefaultLocales).toEqual([])
    expect(defaults.promptMarkers).toEqual([])
    const linking = defineTemplateConfig({
      app,
      i18n,
      seo: {
        linking: {
          sites: [
            { locales: ['en'], defaultLocale: null, hosts: ['West.Example.com'] },
            { locales: ['zh'], defaultLocale: 'zh', xDefaultLocales: ['zh'] },
          ],
          xDefaultLocales: ['en'],
          promptMarkers: ['Data-Locale-Prompt', 'data-hint-*'],
        },
      },
    }).seo.linking
    expect(linking.sites).toEqual([
      { locales: ['en'], defaultLocale: null, hosts: ['west.example.com'] },
      { locales: ['zh'], defaultLocale: 'zh', xDefaultLocales: ['zh'] },
    ])
    expect(linking.xDefaultLocales).toEqual(['en'])
    expect(linking.promptMarkers).toEqual(['data-locale-prompt', 'data-hint-*'])
    expect(resolveSeoLinking(linking)).toEqual(linking)
    const bad: SeoLinkingInput[] = [
      { sites: [{ locales: ['en'], defaultLocale: 'zh' }] },
      { sites: [{ locales: ['en'], xDefaultLocales: ['en', 'en'] }] },
      { sites: [{ locales: ['en'], xDefaultLocales: ['fr'] }] },
      { xDefaultLocales: ['fr'] },
      { xDefaultLocales: [''] },
      { promptMarkers: ['data prompt'] },
      { promptMarkers: ['*'] },
      { sites: [{ locales: ['en'], hosts: ['https://west.example.com'] }] },
      { sites: [{ locales: ['en'], hosts: ['west.example.com:443'] }] },
      { sites: [{ locales: ['en'], hosts: ['localhost'] }] },
      {
        sites: [
          { locales: ['en'], hosts: ['a.example.com'] },
          { locales: ['zh'], hosts: ['A.example.com'] },
        ],
      },
    ]
    for (const entry of bad)
      expect(
        () => defineTemplateConfig({ app, i18n, seo: { linking: entry } }),
        JSON.stringify(entry),
      ).toThrow(/template config: seo\.linking/)
  })

  it('resolveSeoLinking is idempotent on a resolved config', () => {
    const linking = defineTemplateConfig({
      app,
      seo: { linking: { bannedAnchors: ['详情'], series: [{ group: '/a' }], groupLinksMax: 3 } },
    }).seo.linking
    expect(resolveSeoLinking(linking)).toEqual(linking)
    expect(resolveSeoLinking(undefined)).toEqual(defineTemplateConfig({ app }).seo.linking)
  })

  it('rejects malformed seo.linking values', () => {
    const bad: NonNullable<Parameters<typeof defineTemplateConfig>[0]['seo']>[] = [
      { linking: { mode: 'strict' as 'report' } },
      { linking: { thresholds: { maxDepth: -1 } } },
      { linking: { thresholds: { headerLinksMin: 8 } } },
      { linking: { thresholds: { footerLinksMax: 1.5 } } },
      { linking: { hubPageSize: 0 } },
      { linking: { groupLinksMax: 0 } },
      { linking: { bannedAnchors: [' '] } },
      { linking: { moneyPages: ['pricing'] } },
      { linking: { moneyPages: ['/pricing?plan=pro'] } },
      { linking: { sisterDomains: ['https://west.example.com'] } },
      { linking: { series: [{ group: '/a' }, { group: '/a' }] } },
      { linking: { series: [{ group: '/a', orderBy: 'random' as 'date' }] } },
      { linking: { languageCookies: ['bad name'] } },
      { linking: { languageCookies: [''] } },
    ]
    for (const seo of bad)
      expect(() => defineTemplateConfig({ app, seo }), JSON.stringify(seo)).toThrow(
        /template config: seo\.linking\./,
      )
  })

  it('merges marketing blocks and rejects malformed stats', () => {
    const config = defineTemplateConfig({
      app,
      i18n,
      marketing: {
        stats: { items: [{ value: '1,000+', label: { en: 'Users', zh: '用户' } }] },
        aiEntry: { enabled: true },
      },
    })
    expect(config.marketing.enabled).toBe(true)
    expect(config.marketing.stats).toEqual({
      items: [{ value: '1,000+', label: { en: 'Users', zh: '用户' } }],
      source: null,
    })
    expect(config.marketing.aiEntry).toEqual({ enabled: true, href: '/app' })

    const stat = { value: '1', label: 'Users' }
    expect(() =>
      defineTemplateConfig({ app, marketing: { stats: { items: Array(5).fill(stat) } } }),
    ).toThrow(/at most 4/)
    expect(() =>
      defineTemplateConfig({ app, marketing: { stats: { items: [{ ...stat, value: ' ' }] } } }),
    ).toThrow(/stats.items\[0\].value must not be empty/)
    // 多语言数值逐语言校验
    expect(() =>
      defineTemplateConfig({
        app,
        i18n,
        marketing: { stats: { items: [{ value: { en: '1', zh: '' }, label: 'Users' }] } },
      }),
    ).toThrow(/stats.items\[0\].value/)
    const product = {
      title: 'Atlas',
      description: '',
      primary: { label: 'Open', href: '/register' },
      secondaryHref: '#features',
    }
    expect(() =>
      defineTemplateConfig({ app, marketing: { products: [{ ...product, title: '' }] } }),
    ).toThrow(/products\[0\].title/)
    expect(() =>
      defineTemplateConfig({
        app,
        marketing: { products: [{ ...product, primary: { label: 'Open', href: ' ' } }] },
      }),
    ).toThrow(/products\[0\].primary.href/)
    expect(() =>
      defineTemplateConfig({
        app,
        i18n,
        marketing: { products: [{ ...product, secondaryLabel: { en: 'Features', zh: ' ' } }] },
      }),
    ).toThrow(/products\[0\].secondaryLabel/)
    expect(() =>
      defineTemplateConfig({ app, marketing: { steps: [{ title: '', description: 'x' }] } }),
    ).toThrow(/steps\[0\].title/)
    // 多语言文案缺少语言时类型检查报错，绕过类型时运行时同样拒绝
    expect(() =>
      defineTemplateConfig({
        app,
        i18n,
        // @ts-expect-error zh 缺失
        marketing: { stats: { items: [{ value: '1', label: { en: 'Users' } }] } },
      }),
    ).toThrow(/stats.items\[0\].label/)
  })

  it('merges nested sections field by field', () => {
    const config = defineTemplateConfig({
      app,
      billing: { overage: { maxCredits: 10 } },
      ai: { video: false, defaultPricingMode: { video: 'per_unit' } },
      features: { analytics: 'posthog' },
      analytics: { posthogKey: 'public-project-key' },
    })
    expect(config.billing.overage).toEqual({
      maxRatio: 0.2,
      maxCredits: 10,
      dailyBudgetPerWorkspace: 200,
    })
    expect(config.billing.refundWindowDays).toBe(30)
    expect(config.analytics).toEqual({
      cloudflareToken: '',
      posthogKey: 'public-project-key',
      posthogHost: 'https://us.i.posthog.com',
      plausibleDomain: '',
      plausibleHost: '',
      plausibleSites: '',
      pvuvSite: '',
      pvuvSites: '',
      clarityProjectId: '',
    })
    expect(config.ai).toEqual({
      text: templateConfigDefaults.ai.text,
      image: true,
      video: false,
      defaultPricingMode: { text: 'token', image: 'per_call', video: 'per_unit' },
    })
  })

  it('does not require email verification by default', () => {
    expect(defineTemplateConfig({ app }).auth.requireEmailVerification).toBe(false)
    const strict = defineTemplateConfig({ app, auth: { requireEmailVerification: true } })
    expect(strict.auth).toMatchObject({ requireEmailVerification: true, emailPassword: true })
  })

  it('enables daily grants explicitly without changing the credits module default', () => {
    expect(defineTemplateConfig({ app, credits: { dailyEnabled: true } }).credits).toEqual({
      enabled: true,
      dailyEnabled: true,
    })
  })

  it('defaults admin step-up to 10 minutes and accepts only 1 to 60', () => {
    expect(defineTemplateConfig({ app }).admin.stepUpMinutes).toBe(10)
    expect(defineTemplateConfig({ app, admin: { stepUpMinutes: 60 } }).admin.stepUpMinutes).toBe(60)
    for (const stepUpMinutes of [0, 61, 1.5])
      expect(() => defineTemplateConfig({ app, admin: { stepUpMinutes } })).toThrow(
        /admin\.stepUpMinutes/,
      )
  })

  it('defaults the admin time zone to Asia/Shanghai and rejects unknown zones', () => {
    expect(defineTemplateConfig({ app }).admin.timeZone).toBe('Asia/Shanghai')
    expect(defineTemplateConfig({ app, admin: { timeZone: 'UTC' } }).admin).toEqual({
      stepUpMinutes: 10,
      timeZone: 'UTC',
      testEmailDomains: [],
    })
    for (const timeZone of ['', 'Mars/Base', 'GMT+99', '+01:00', '-0500'])
      expect(() => defineTemplateConfig({ app, admin: { timeZone } })).toThrow(/admin\.timeZone/)
  })

  it('validates admin.testEmailDomains', () => {
    expect(
      defineTemplateConfig({ app, admin: { testEmailDomains: ['bots.corp.io'] } }).admin
        .testEmailDomains,
    ).toEqual(['bots.corp.io'])
    for (const domain of ['', '@corp.io', 'Corp.io', 'corp', 'a b.io'])
      expect(() => defineTemplateConfig({ app, admin: { testEmailDomains: [domain] } })).toThrow(
        /admin\.testEmailDomains/,
      )
  })

  it('matches test account emails by domain only', () => {
    const configured = ['bots.corp.io']
    for (const email of [
      'qa@example.org',
      'QA@Example.COM',
      'a@mail.example.net',
      'a@foo.test',
      'a@x.example',
      'a@x.bots.corp.io',
      'a@bots.corp.io',
    ])
      expect(isTestAccountEmail(email, configured), email).toBe(true)
    for (const email of [
      'test.lover@gmail.com',
      'deleted+0190@invalid',
      'a@notexample.com',
      'a@example.com.cn',
      'a@corp.io',
      'a@mybots.corp.io',
      'no-at-sign',
    ])
      expect(isTestAccountEmail(email, configured), email).toBe(false)
  })

  it('replaces arrays instead of merging them', () => {
    const config = defineTemplateConfig({
      app,
      auth: { oauth: ['github'] },
      plugins: { media: { providers: [] } },
    })
    expect(getMediaProviders(config)).toEqual([])
    expect(config.auth.oauth).toEqual(['github'])
    expect(config.auth.emailPassword).toBe(true)
  })

  it('uses default providers only when the media plugin is enabled', () => {
    expect(getMediaProviders(defineTemplateConfig({ app }))).toEqual([])
    expect(getMediaProviders(defineTemplateConfig({ app, plugins: { media: {} } }))).toEqual([
      'fal',
      'workers-ai',
    ])
  })

  it('defaults defaultLocale to the first locale', () => {
    const config = defineTemplateConfig({ app, i18n: { locales: ['ja', 'en'] } })
    expect(config.i18n).toEqual({
      enabled: true,
      locales: ['ja', 'en'],
      defaultLocale: 'ja',
      untranslated: 'hide',
      rememberHomeLocale: false,
    })
    expectTypeOf(config.i18n.defaultLocale).toEqualTypeOf<'ja' | 'en'>()
  })

  it('hides untranslated pages and keeps home-locale memory off by default', () => {
    const config = defineTemplateConfig({ app })
    expect(config.i18n.untranslated).toBe('hide')
    expect(config.i18n.rememberHomeLocale).toBe(false)
    const custom = defineTemplateConfig({
      app,
      i18n: { untranslated: 'fallback', rememberHomeLocale: true },
    })
    // 默认语言列表取自 templateConfigDefaults：衍生项目可能改了默认语言（0.8.1）
    expect(custom.i18n).toMatchObject({
      locales: templateConfigDefaults.i18n.locales,
      defaultLocale: templateConfigDefaults.i18n.locales[0],
      untranslated: 'fallback',
      rememberHomeLocale: true,
    })
  })

  it('rejects invalid untranslated and rememberHomeLocale values at runtime', () => {
    expect(() => defineTemplateConfig({ app, i18n: { untranslated: 'show' as 'hide' } })).toThrow(
      /i18n.untranslated/,
    )
    expect(() =>
      defineTemplateConfig({ app, i18n: { rememberHomeLocale: 'yes' as unknown as boolean } }),
    ).toThrow(/i18n.rememberHomeLocale/)
  })

  it('rejects an empty locale list at runtime', () => {
    expect(() => defineTemplateConfig({ app, i18n: { locales: [] } })).toThrow(RangeError)
  })

  it('defaults the UI to the neutral rounded preset and merges partial ui settings', () => {
    expect(defineTemplateConfig({ app }).ui).toEqual({
      preset: 'neutral',
      shape: 'rounded',
      density: 'default',
      appLayout: 'sidebar',
    })
    const config = defineTemplateConfig({ app, ui: { preset: 'violet', density: 'compact' } })
    expect(config.ui).toEqual({
      preset: 'violet',
      shape: 'rounded',
      density: 'compact',
      appLayout: 'sidebar',
    })
    expect(defineTemplateConfig({ app, ui: { appLayout: 'topbar' } }).ui.appLayout).toBe('topbar')
  })

  it('rejects an unknown UI preset, shape or density at definition time', () => {
    expect(() => defineTemplateConfig({ app, ui: { preset: 'teal' as never } })).toThrow()
    expect(() => defineTemplateConfig({ app, ui: { shape: 'square' as never } })).toThrow()
    expect(() => defineTemplateConfig({ app, ui: { density: 'cozy' as never } })).toThrow()
    expect(() => defineTemplateConfig({ app, ui: { appLayout: 'stacked' as never } })).toThrow()
  })

  it('accepts all modules disabled while retaining their existing parameters', () => {
    const config = defineTemplateConfig({
      app,
      billing: { enabled: false },
      credits: { enabled: false },
      marketing: { enabled: false },
      i18n: { enabled: false, locales: ['ja', 'en'], defaultLocale: 'ja' },
      ai: { text: { enabled: false }, image: false, video: false },
    })
    expect(config.billing).toEqual({ ...templateConfigDefaults.billing, enabled: false })
    expect(config.credits.enabled).toBe(false)
    expect(config.marketing.enabled).toBe(false)
    expect(config.i18n).toEqual({
      enabled: false,
      locales: ['ja', 'en'],
      defaultLocale: 'ja',
      untranslated: 'hide',
      rememberHomeLocale: false,
    })
    expect(config.auth).toEqual(templateConfigDefaults.auth)
  })

  it('accepts credits without billing when AI is disabled', () => {
    const config = defineTemplateConfig({
      app,
      billing: { enabled: false },
      ai: { text: { enabled: false }, image: false, video: false },
    })
    expect(config.credits.enabled).toBe(true)
  })

  it('rejects billing without credits', () => {
    expect(() =>
      defineTemplateConfig({
        app,
        credits: { enabled: false },
        ai: { text: { enabled: false }, image: false, video: false },
      }),
    ).toThrow('billing.enabled requires credits.enabled')
  })

  it('rejects a pricing preview next to billing; off by default', () => {
    const off = {
      billing: { enabled: false },
      ai: { text: { enabled: false }, image: false, video: false },
    }
    expect(defineTemplateConfig({ app, ...off }).marketing.pricingPreview).toBe(false)
    const marketing = { pricingPreview: true }
    expect(defineTemplateConfig({ app, ...off, marketing }).marketing.pricingPreview).toBe(true)
    expect(() => defineTemplateConfig({ app, marketing })).toThrow('mutually exclusive')
  })

  it.each(['text', 'image', 'video'] as const)('rejects %s AI without billing', (modality) => {
    expect(() =>
      defineTemplateConfig({
        app,
        billing: { enabled: false },
        ai: {
          text: { enabled: modality === 'text' },
          image: modality === 'image',
          video: modality === 'video',
        },
      }),
    ).toThrow('AI requires billing.enabled and credits.enabled')
  })

  it('does not share nested objects with the defaults', () => {
    const config = defineTemplateConfig({ app })
    expect(config.billing.overage).not.toBe(templateConfigDefaults.billing.overage)
  })
})

describe('defineTemplateConfig types', () => {
  it('resolves every option to a non-optional value', () => {
    const config = defineTemplateConfig({ app })
    expectTypeOf(config).toEqualTypeOf<TemplateConfig<'en' | 'zh'>>()
    expectTypeOf(config.billing.overage.maxRatio).toEqualTypeOf<number>()
    expectTypeOf(config.ai.defaultPricingMode.video).toEqualTypeOf<PricingMode>()
    expectTypeOf(config.billing.providers).toEqualTypeOf<readonly PaymentProvider[]>()
  })

  it('rejects invalid values at type-check time', () => {
    // 每个 @ts-expect-error 都要求下一行确实有类型错误，否则 typecheck 失败
    const invalid = () => [
      // @ts-expect-error 未定义的计费方式
      defineTemplateConfig({ app, ai: { defaultPricingMode: { video: 'per_minute' } } }),
      // @ts-expect-error 未支持的媒体服务商
      defineTemplateConfig({ app, plugins: { media: { providers: ['kie-unknown'] } } }),
      // @ts-expect-error 未知的 OAuth 登录方式
      defineTemplateConfig({ app, auth: { oauth: ['google', 'facebook'] } }),
      // @ts-expect-error 未知的支付方式
      defineTemplateConfig({ app, billing: { providers: ['alipay'] } }),
      // @ts-expect-error 未知的配置项
      defineTemplateConfig({ app, billing: { overage: { maxPercent: 10 } } }),
      // @ts-expect-error 未支持的产品分析服务
      defineTemplateConfig({ app, features: { analytics: 'unknown' } }),
      // @ts-expect-error 类型错误的取值
      defineTemplateConfig({ app, tenancy: { multiTenant: 'yes' } }),
      // @ts-expect-error defaultLocale 不在 locales 中
      defineTemplateConfig({ app, i18n: { locales: ['en', 'zh'], defaultLocale: 'fr' } }),
      // @ts-expect-error 省略 locales 时 defaultLocale 只能是默认语言之一
      defineTemplateConfig({ app, i18n: { defaultLocale: 'fr' } }),
      // @ts-expect-error 未支持的未翻译处理方式
      defineTemplateConfig({ app, i18n: { untranslated: 'show' } }),
      // @ts-expect-error app 必填
      defineTemplateConfig({}),
    ]
    expectTypeOf(invalid).toBeFunction()
  })
})

it('merges text policy defaults and rejects invalid text policy values', () => {
  const config = defineTemplateConfig({
    app,
    ai: { text: { enabled: false, thinking: { userToggle: true } } },
  })
  expect(config.ai.text).toEqual({
    enabled: false,
    thinking: { default: 'off', userToggle: true },
    reasoning: { display: false },
    failedReplyRefund: 'no-visible-output',
    followUps: { enabled: false, charge: false, count: 3, modelKey: null },
  })
  expect(
    defineTemplateConfig({ app, ai: { text: { followUps: { enabled: true, count: 2 } } } }).ai.text
      .followUps,
  ).toEqual({ enabled: true, charge: false, count: 2, modelKey: null })
  for (const text of [
    { enabled: 'false' },
    { thinking: { default: 'auto' } },
    { reasoning: { display: 1 } },
    { failedReplyRefund: 'none' },
    { followUps: { count: 5 } },
    { followUps: { enabled: 'yes' } },
    { extra: true },
  ]) {
    // 外部配置可能绕过 TypeScript，运行时也必须拒绝非法策略。
    expect(() => defineTemplateConfig({ app, ai: { text: text as never } })).toThrow()
  }
})

describe('plausibleSite', () => {
  const env = { PLAUSIBLE_DOMAIN: 'acme-staging', PLAUSIBLE_HOST: 'https://plausible.example/x' }

  it('按环境变量给出本站脚本与事件地址', () => {
    expect(plausibleSite('plausible', env)).toEqual({
      domain: 'acme-staging',
      origin: 'https://plausible.example',
      scriptUrl: 'https://plausible.example/js/script.manual.js',
      eventUrl: 'https://plausible.example/api/event',
    })
  })

  it('模板关闭、未配置或地址非法时不启用', () => {
    expect(plausibleSite(false, env)).toBeNull()
    expect(plausibleSite('posthog', env)).toBeNull()
    expect(plausibleSite('plausible', {})).toBeNull()
    expect(plausibleSite('plausible', { ...env, PLAUSIBLE_DOMAIN: ' ' })).toBeNull()
    expect(plausibleSite('plausible', { ...env, PLAUSIBLE_HOST: 'not a url' })).toBeNull()
    expect(plausibleSite('plausible', { ...env, PLAUSIBLE_HOST: 'ftp://x.example' })).toBeNull()
  })
})

describe('sites 多站配置', () => {
  const twoSites = {
    alpha: {
      hosts: ['Alpha.Example.com', 'www.alpha.example.com'],
      name: 'Alpha Site',
      names: { en: 'Alpha', zh: '阿尔法' },
    },
    beta: {
      hosts: ['beta.example.com'],
      name: 'Beta Site',
    },
  } as const

  it('省略或传空对象时为单站，工具函数行为一致', () => {
    const omitted = defineTemplateConfig({ app })
    const empty = defineTemplateConfig({ app, sites: {} })
    expect(omitted.sites).toEqual({})
    expect(empty.sites).toEqual({})
    expect(isMultiSite(omitted)).toBe(false)
    expect(configuredSiteIds(omitted)).toEqual([])
    expect(resolveSiteByHost(omitted, 'alpha.example.com')).toBeNull()
    expect(siteDisplayName(omitted, 'alpha')).toBe('alpha')
  })

  it('支持 2 站与 3 站声明，规范化主机名为小写并按 Host/语言解析', () => {
    const config = defineTemplateConfig({ app, sites: twoSites })
    expect(isMultiSite(config)).toBe(true)
    expect(configuredSiteIds(config)).toEqual(['alpha', 'beta'])
    expect(config.sites.alpha?.hosts).toEqual(['alpha.example.com', 'www.alpha.example.com'])
    expect(resolveSiteByHost(config, 'ALPHA.EXAMPLE.COM:443')).toBe('alpha')
    expect(resolveSiteByHost(config, 'www.beta.example.com.')).toBe('beta')
    expect(resolveSiteByHost(config, 'unknown.example.com')).toBeNull()
    expect(resolveSiteByHost(config, '')).toBeNull()
    expect(resolveSiteByHost(config, null)).toBeNull()
    expect(siteDisplayName(config, 'alpha', 'zh-CN')).toBe('阿尔法')
    expect(siteDisplayName(config, 'alpha', 'en-US')).toBe('Alpha')
    expect(siteDisplayName(config, 'alpha', 'ja')).toBe('Alpha Site')
    expect(siteDisplayName(config, 'beta', 'zh')).toBe('Beta Site')
    expect(siteDisplayName(config, 'missing')).toBe('missing')

    const three = defineTemplateConfig({
      app,
      sites: { ...twoSites, gamma: { hosts: ['gamma.example.com'], name: 'Gamma' } },
    })
    expect(configuredSiteIds(three)).toEqual(['alpha', 'beta', 'gamma'])
    expect(resolveSiteByHost(three, 'gamma.example.com')).toBe('gamma')
  })

  it('拒绝单条声明、非法或保留站点键、非法或重复主机名以及空名称', () => {
    expect(() =>
      defineTemplateConfig({ app, sites: { alpha: { hosts: ['alpha.example.com'], name: 'A' } } }),
    ).toThrow(/at least 2 sites/)
    for (const badId of [
      'all',
      'default',
      UNASSIGNED_SITE,
      'Alpha',
      '-alpha',
      'a_b',
      'a'.repeat(33),
    ]) {
      expect(
        () =>
          defineTemplateConfig({
            app,
            sites: {
              [badId]: { hosts: ['a.example.com'], name: 'A' },
              beta: { hosts: ['b.example.com'], name: 'B' },
            },
          }),
        badId,
      ).toThrow(/not a valid site id/)
    }
    expect(() =>
      defineTemplateConfig({
        app,
        sites: {
          default: { hosts: ['a.example.com'], name: 'A' },
          beta: { hosts: ['b.example.com'], name: 'B' },
        },
      }),
    ).toThrow(/default.*保留键.*换一个站点 ID/)
    for (const badHost of [
      '',
      'localhost',
      'https://a.example.com',
      'a.example.com:443',
      'a.example.com/path',
    ]) {
      expect(
        () =>
          defineTemplateConfig({
            app,
            sites: {
              alpha: { hosts: [badHost], name: 'A' },
              beta: { hosts: ['b.example.com'], name: 'B' },
            },
          }),
        badHost,
      ).toThrow(/bare host/)
    }
    expect(() =>
      defineTemplateConfig({
        app,
        sites: {
          alpha: { hosts: [], name: 'A' },
          beta: { hosts: ['b.example.com'], name: 'B' },
        },
      }),
    ).toThrow(/non-empty/)
    expect(() =>
      defineTemplateConfig({
        app,
        sites: {
          alpha: { hosts: ['dup.example.com'], name: 'A' },
          beta: { hosts: ['DUP.example.com'], name: 'B' },
        },
      }),
    ).toThrow(/more than once/)
    expect(() =>
      defineTemplateConfig({
        app,
        sites: {
          alpha: { hosts: ['same.example.com'], name: 'A' },
          beta: { hosts: ['www.same.example.com'], name: 'B' },
        },
      }),
    ).toThrow(/conflicts/)
    expect(() =>
      defineTemplateConfig({
        app,
        sites: {
          alpha: { hosts: ['a.example.com'], name: '   ' },
          beta: { hosts: ['b.example.com'], name: 'B' },
        },
      }),
    ).toThrow(/name must not be empty/)
    expect(() =>
      defineTemplateConfig({
        app,
        sites: {
          alpha: { hosts: ['a.example.com'], name: 'A', names: { zh: '  ' } },
          beta: { hosts: ['b.example.com'], name: 'B' },
        },
      }),
    ).toThrow(/names\.zh must not be empty/)
  })

  it('caps configured sites at MAX_CONFIGURED_SITES (20)', () => {
    const makeSites = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `site-${index + 1}`,
          { hosts: [`site-${index + 1}.example.com`], name: `Site ${index + 1}` },
        ]),
      )
    const maxConfig = defineTemplateConfig({ app, sites: makeSites(MAX_CONFIGURED_SITES) })
    expect(configuredSiteIds(maxConfig)).toHaveLength(MAX_CONFIGURED_SITES)
    expect(() => defineTemplateConfig({ app, sites: makeSites(MAX_CONFIGURED_SITES + 1) })).toThrow(
      /at most 20/,
    )
  })

  it('rejects plugins.studio.sites keys outside top-level sites when multi-site is enabled', () => {
    const valid = defineTemplateConfig({
      app,
      sites: twoSites,
      plugins: {
        media: {},
        studio: { sites: { alpha: 'https://gallery.alpha.example.com' } },
      },
    })
    expect(valid.plugins.studio).toBeDefined()
    expect(() =>
      defineTemplateConfig({
        app,
        sites: twoSites,
        plugins: {
          media: {},
          studio: { sites: { customAlias: 'https://alpha.example.com' } },
        },
      }),
    ).toThrow(/plugins\.studio\.sites\.customAlias/)
    expect(() =>
      defineTemplateConfig({
        app,
        sites: twoSites,
        plugins: {
          media: {},
          studio: { sites: { default: 'https://alpha.example.com' } },
        },
      }),
    ).toThrow(/default.*保留键.*换一个站点 ID/)
  })
})
