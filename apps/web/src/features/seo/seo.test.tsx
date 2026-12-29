import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { templateConfig } from '../../server/template-config.ts'
import { defaultShareCardLayout } from '../share-cards/layout.tsx'
import { resolveShareCardTheme } from '../share-cards/theme.ts'
import { llmsTxt, robots, sitemap } from './crawlers.ts'
import { homePageCopy } from './home-copy.ts'
import { validateSeoPages } from './linking.ts'
import {
  fallbackSourceLocale,
  localizedPath,
  pageHead,
  privateMeta,
  sameSiteLocales,
} from './metadata.ts'
import { publicPages } from './pages.ts'
import { PRIVATE_PATHS, privatePathConflict } from './private-paths.ts'
import {
  articleData,
  faqData,
  organizationData,
  pricingData,
  websiteData,
} from './structured-data.ts'

const origin = 'https://seo.example'
const content = {
  posts: [
    {
      slug: 'published',
      locale: 'en',
      title: 'Published article',
      summary: 'A published summary',
      date: '2026-01-01',
      tags: ['guide'],
      draft: false,
    },
    {
      slug: 'published',
      locale: 'zh',
      title: '已发布文章',
      summary: '已发布摘要',
      date: '2026-01-01',
      tags: ['guide'],
      draft: false,
    },
    {
      slug: 'draft',
      locale: 'en',
      title: 'Draft',
      summary: 'Draft',
      date: '2026-01-01',
      tags: ['secret'],
      draft: true,
    },
    {
      slug: 'future',
      locale: 'en',
      title: 'Future',
      summary: 'Future',
      date: '2099-01-01',
      tags: ['future'],
      draft: false,
    },
  ],
  legal: [
    { slug: 'terms', locale: 'en', title: 'Terms', description: 'Terms of service' },
    { slug: 'terms', locale: 'zh', title: '服务条款', description: '服务使用条款' },
  ],
  docs: [
    { slug: 'guide', locale: 'en', title: 'Getting started', description: 'Setup guide' },
    { slug: 'guide', locale: 'zh', title: '入门指南', description: '配置说明' },
  ],
}
const config = {
  ...templateConfig,
  marketing: { ...templateConfig.marketing, enabled: true },
  features: {
    ...templateConfig.features,
    blog: true,
    docs: true,
    newsletter: true,
    waitlist: true,
  },
}
const pages = publicPages(content, new Date('2026-10-01'), config)
const locales = config.i18n.enabled ? config.i18n.locales : [config.i18n.defaultLocale]
const locale = locales.includes('en') ? 'en' : config.i18n.defaultLocale

describe('公开页面 SEO（4.1–4.3）', () => {
  it('每种语言的所有公开页面具有唯一标题、描述、canonical 和分享元数据', () => {
    const canonicals = new Set<string>()
    for (const locale of locales) {
      const titles = new Set<string>()
      for (const page of pages.filter((page) => page.locale === locale)) {
        const head = pageHead(page, origin)
        const title = head.meta.find((meta) => 'title' in meta)?.title
        const canonical = head.links.find((link) => link.rel === 'canonical')?.href
        expect(title).toBeTruthy()
        expect(titles.has(title ?? '')).toBe(false)
        expect(canonicals.has(canonical ?? '')).toBe(false)
        titles.add(title ?? '')
        canonicals.add(canonical ?? '')
        expect(canonical).toBe(`${origin}${localizedPath(page.path, locale)}`)
        for (const key of [
          'description',
          'twitter:card',
          'twitter:title',
          'twitter:description',
          'twitter:image',
        ]) {
          expect(
            head.meta.find((meta) => 'name' in meta && meta.name === key)?.content,
          ).toBeTruthy()
        }
        for (const key of ['og:title', 'og:description', 'og:url', 'og:image']) {
          expect(
            head.meta.find((meta) => 'property' in meta && meta.property === key)?.content,
          ).toBeTruthy()
        }
        expect(head.links.filter((link) => link.rel === 'alternate')).toHaveLength(
          locales.length + 1,
        )
        expect(head.links).toContainEqual({
          rel: 'alternate',
          hrefLang: 'x-default',
          href: `${origin}${page.path}`,
        })
      }
    }
  })

  it('私有路径禁止索引，公开页面保持可索引', () => {
    for (const path of [
      '/app',
      '/app/me/chat',
      '/account',
      '/admin',
      '/api/health',
      '/login',
      '/verify-email',
    ]) {
      expect(privateMeta(path)).toContainEqual({ name: 'robots', content: 'noindex, nofollow' })
    }
    for (const path of [
      '/',
      '/pricing',
      '/blog/published',
      '/legal/terms',
      '/docs/guide',
      '/login-tips',
    ])
      expect(privateMeta(path)).toEqual([])
  })

  it('私有路径写法正确；Disallow 按开头匹配，没有把公开页一起禁掉', () => {
    for (const path of PRIVATE_PATHS) expect(path).toMatch(/^(?:\/[a-z0-9-]+)+$/)
    // 不通过多半是 private-paths.project.ts 里的路径与某个公开页开头相同；构建时 validateSeoPages 用同一个判断报错
    expect(pages.filter(({ path }) => privatePathConflict(path, PRIVATE_PATHS))).toEqual([])
  })

  it('llms.txt 只列默认语言的公开页面，链接都指向本站', () => {
    const text = llmsTxt(pages, origin)
    expect(text.startsWith(`# ${templateConfig.app.name}`)).toBe(true)
    const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1] ?? '')
    expect(links.length).toBeGreaterThan(0)
    for (const link of links) expect(new URL(link).origin).toBe(new URL(origin).origin)
    expect(text).not.toMatch(/\/(?:app|admin|api)(?:\/|\))/)
    const defaultCount = pages.filter((p) => p.locale === templateConfig.i18n.defaultLocale).length
    expect(links).toHaveLength(defaultCount)
  })

  it('答案页按开关进入公开页面清单，草稿不进入；FAQ 输出 FAQPage', () => {
    const guide = {
      slug: 'is-it-free',
      locale: templateConfig.i18n.defaultLocale,
      title: 'Free?',
      answer_summary: 'Yes.',
      draft: false,
    }
    const on = publicPages(
      { ...content, guides: [guide, { ...guide, slug: 'hidden', draft: true }] },
      new Date('2026-10-01'),
      { ...config, features: { ...config.features, guides: true } },
    )
    expect(on.map((page) => page.path)).toContain('/guides/is-it-free')
    expect(on.map((page) => page.path)).not.toContain('/guides/hidden')
    const off = publicPages({ ...content, guides: [guide] }, new Date('2026-10-01'), {
      ...config,
      features: { ...config.features, guides: false },
    })
    expect(off.map((page) => page.path).filter((path) => path.startsWith('/guides'))).toEqual([])
    expect(faqData([{ q: 'Q', a: 'A' }])).toEqual({
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: [
        { '@type': 'Question', name: 'Q', acceptedAnswer: { '@type': 'Answer', text: 'A' } },
      ],
    })
  })

  it('lastmod 只取内容 frontmatter 的真实更新日期，没有内容文件的页面不输出', () => {
    const defaultLocale = templateConfig.i18n.defaultLocale
    const listed = publicPages(
      {
        posts: [
          // 没写 updatedAt：发布后未改，取发布日期
          { ...content.posts[0], locale: defaultLocale, tags: ['t'] } as (typeof content.posts)[0],
          {
            ...content.posts[0],
            slug: 'edited',
            locale: defaultLocale,
            updatedAt: '2026-03-04',
          } as (typeof content.posts)[0],
        ],
        legal: [
          {
            slug: 'terms',
            locale: defaultLocale,
            title: 'Terms',
            description: 'Terms of service',
            updatedAt: '2026-02-02',
          },
        ],
        docs: [
          { slug: 'guide', locale: defaultLocale, title: 'Guide', description: 'Setup' },
          {
            slug: 'dated',
            locale: defaultLocale,
            title: 'Dated',
            description: 'Setup',
            updatedAt: '2026-05-06',
          },
        ],
        guides: [
          {
            slug: 'answer',
            locale: defaultLocale,
            title: 'Answer',
            answer_summary: 'Yes.',
            draft: false,
            updatedAt: '2026-07-08',
          },
        ],
      },
      new Date('2026-10-01'),
      { ...config, features: { ...config.features, guides: true } },
    ).filter((page) => page.locale === defaultLocale)
    const lastmod = Object.fromEntries(listed.map((page) => [page.path, page.lastmod]))
    expect(lastmod).toMatchObject({
      '/blog/published': '2026-01-01',
      '/blog/edited': '2026-03-04',
      '/legal/terms': '2026-02-02',
      '/docs/dated': '2026-05-06',
      '/guides/answer': '2026-07-08',
    })
    // 文档没写 updatedAt、静态页、列表页与标签页：不输出，也不拿构建时间顶替
    for (const path of ['/docs/guide', '/', '/blog', '/blog/tags/t', '/docs', '/guides'])
      expect(lastmod[path], path).toBeUndefined()
    const xml = sitemap(listed, origin)
    const entry = (path: string) =>
      xml.match(new RegExp(`<url><loc>${origin}${path}</loc>(.*?)</url>`))?.[1] ?? ''
    expect(entry('/blog/edited')).toMatch(/^<lastmod>2026-03-04<\/lastmod>/)
    expect(entry('/docs/guide')).not.toContain('<lastmod>')
    expect(entry('/blog')).not.toContain('<lastmod>')
  })

  it('地图包含已发布文章的全部语言，排除草稿、未来文章与关闭的功能', () => {
    const xml = sitemap(pages, origin)
    for (const locale of locales) {
      const prefix =
        !config.i18n.enabled || locale === config.i18n.defaultLocale ? '' : `/${locale}`
      expect(xml).toContain(`<loc>${origin}${prefix}/blog/published</loc>`)
    }
    for (const path of [
      '/app',
      '/admin',
      '/account',
      '/api',
      '/blog/draft',
      '/blog/future',
      '/blog/tags/secret',
    ])
      expect(xml).not.toContain(path)
    const disabled = publicPages(content, new Date('2026-10-01'), {
      ...config,
      features: {
        ...templateConfig.features,
        docs: false,
        blog: false,
        newsletter: false,
        waitlist: false,
      },
    })
    for (const prefix of ['/docs', '/blog', '/newsletter', '/waitlist'])
      expect(sitemap(disabled, origin)).not.toContain(prefix)
    expect(robots(origin)).toContain(`Sitemap: ${origin}/sitemap.xml`)
    for (const path of ['/app', '/admin', '/api'])
      expect(robots(origin)).toContain(`Disallow: ${path}`)
  })

  it('robots 逐行列出主站点地图和传入的插件站点地图，重复地址只出现一次', () => {
    const sitemapRules = (paths?: readonly string[]) =>
      robots(origin, paths)
        .split('\n')
        .filter((line) => line.startsWith('Sitemap:'))
    expect(sitemapRules()).toEqual([`Sitemap: ${origin}/sitemap.xml`])
    expect(
      sitemapRules(['/sitemap-gallery.xml', '/sitemap-extra.xml', '/sitemap-gallery.xml']),
    ).toEqual([
      `Sitemap: ${origin}/sitemap.xml`,
      `Sitemap: ${origin}/sitemap-gallery.xml`,
      `Sitemap: ${origin}/sitemap-extra.xml`,
    ])
  })

  it('Organization 只在填了官方主页时输出 sameAs', () => {
    const app = templateConfig.app as { sameAs: readonly string[] }
    const before = app.sameAs
    try {
      app.sameAs = []
      expect(organizationData(origin)).not.toHaveProperty('sameAs')
      app.sameAs = ['https://github.com/acme']
      expect(organizationData(origin)).toMatchObject({ sameAs: ['https://github.com/acme'] })
    } finally {
      app.sameAs = before
    }
  })

  it('分享页与分享卡片：robots 放行，站点地图与 llms.txt 不收录', () => {
    const text = robots(origin)
    expect(text).toContain('Allow: /share-card/')
    expect(text).toContain('Allow: /s/')
    expect(text).not.toMatch(/Disallow: \/(?:s|share-card)\//)
    const shared = [
      ...pages,
      { path: '/s/sample/abc', title: 'Shared', description: 'Shared', locale },
      { path: '/share-card/sample/abc.png', title: 'Card', description: 'Card', locale },
    ]
    for (const output of [sitemap(shared, origin), llmsTxt(shared, origin)]) {
      expect(output).not.toContain('/s/sample')
      expect(output).not.toContain('/share-card/')
    }
    expect(pages.some((page) => page.path.startsWith('/s/'))).toBe(false)
  })

  it('三类页面 JSON-LD 为合法 JSON 且具备类型所需字段，价格来自套餐目录', () => {
    const home = pages.find((page) => page.path === '/' && page.locale === locale)
    if (!home) throw new Error('Missing homepage')
    const article = pages.find((page) => page.path === '/blog/published' && page.locale === locale)
    if (!article) throw new Error('Missing article')
    const catalog = {
      plans: [
        {
          id: 'plan-1',
          key: 'pro',
          name: 'Pro',
          credits: 500,
          type: 'subscription' as const,
          creditExpiryDays: null,
          features: {
            models: [],
            maxConcurrentTasks: 1,
            maxSeats: 1,
            storageGb: 1,
            publicApi: false,
            priorityQueue: false,
            watermark: false,
          },
        },
      ],
      prices: [
        {
          id: 'price-1',
          planId: 'plan-1',
          provider: 'stripe' as const,
          interval: 'month' as const,
          amount: 2345,
          currency: 'usd',
          active: true,
          available: true,
        },
      ],
      providers: [],
    }
    const products = pricingData(catalog, origin, locale)
    const data = [
      organizationData(origin),
      websiteData(origin),
      articleData(article, origin),
      ...products,
    ]
    const head = pageHead(home, origin, data)
    const fields: Record<string, string[]> = {
      Organization: ['name', 'url'],
      WebSite: ['name', 'url'],
      BlogPosting: ['headline', 'datePublished', 'author', 'image', 'mainEntityOfPage'],
      Product: ['name', 'image', 'offers'],
    }
    for (const script of head.scripts) {
      const schema = JSON.parse(script.children)
      expect(schema['@context']).toBe('https://schema.org')
      expect(fields[schema['@type']]).toBeDefined()
      for (const field of fields[schema['@type']] ?? []) expect(schema[field], field).toBeTruthy()
    }
    expect(products[0]?.offers[0]).toMatchObject({
      '@type': 'Offer',
      price: '23.45',
      priceCurrency: 'USD',
      url: `${origin}${localizedPath('/pricing', locale)}`,
    })
    expect(articleData(article, origin).author.name).toBe(templateConfig.app.name)
    expect(
      pageHead(home, origin, [{ text: '</script><script>' }]).scripts[0]?.children,
    ).not.toContain('</script>')
  })
})

it('套餐报价只含定价页显示的价格：多渠道取显示的那笔，缺年价回退月价，积分包一笔', () => {
  const plan = (key: string, type: 'subscription' | 'credit_pack') => ({
    id: key,
    key,
    name: key,
    type,
    credits: 100,
    creditExpiryDays: null,
    features: {
      models: [],
      maxConcurrentTasks: 1,
      maxSeats: 1,
      storageGb: 1,
      publicApi: false,
      priorityQueue: false,
      watermark: false,
    },
  })
  const price = (
    planId: string,
    interval: 'month' | 'year' | null,
    amount: number,
    provider: 'stripe' | 'paypal' = 'stripe',
    available = true,
    currency = 'USD',
  ) => ({
    id: `${planId}-${interval}-${amount}-${provider}-${currency}`,
    planId,
    provider,
    interval,
    amount,
    currency,
    active: true,
    available,
  })
  const catalog = {
    plans: [
      plan('free', 'subscription'),
      plan('pro', 'subscription'),
      plan('monthly', 'subscription'),
      plan('pack', 'credit_pack'),
    ],
    prices: [
      // 显示的渠道不可买，但同价的另一渠道可买：算可买
      price('pro', 'month', 1900, 'stripe', false),
      price('pro', 'month', 1900, 'paypal'),
      price('pro', 'month', 2900, 'paypal'),
      price('pro', 'month', 1700, 'stripe', true, 'EUR'),
      price('pro', 'year', 19000),
      price('monthly', 'month', 900, 'stripe', false),
      price('pack', null, 1000),
      price('pack', null, 1200, 'paypal'),
    ],
  }
  const offers = pricingData(catalog, origin, 'en').map((product) => [
    product.productID,
    product.offers.map((offer) => `${offer.price} ${offer.priceCurrency} ${offer.availability}`),
  ])
  expect(offers).toEqual([
    ['pro', ['19.00 USD https://schema.org/InStock', '190.00 USD https://schema.org/InStock']],
    ['monthly', ['9.00 USD https://schema.org/OutOfStock']],
    ['pack', ['10.00 USD https://schema.org/InStock']],
  ])
})

it('关闭营销时没有公开页面，单语言只生成默认语言页面', () => {
  expect(
    publicPages(content, new Date('2026-10-01'), {
      ...config,
      marketing: { ...config.marketing, enabled: false },
    }),
  ).toEqual([])
  const single = publicPages(content, new Date('2026-10-01'), {
    ...config,
    i18n: { ...config.i18n, enabled: false, defaultLocale: 'zh' },
  })
  expect(new Set(single.map((page) => page.locale))).toEqual(new Set(['zh']))
  expect(single.find((page) => page.path === '/')).toMatchObject({
    locale: 'zh',
    title: homePageCopy('zh')[0],
  })
  expect(single.find((page) => page.path === '/blog/published')?.title).toBe('已发布文章')
  if (!templateConfig.i18n.enabled) {
    for (const locale of ['en', 'zh', 'fr']) {
      expect(localizedPath('/pricing/', locale)).toBe('/pricing')
      expect(localizedPath('/', locale)).toBe('/')
    }
  }
})

describe.runIf(config.i18n.enabled && locales.length > 1)(
  '缺少译文的页面（2.1–2.3、ML-04）',
  () => {
    const other = locales.find((item) => item !== config.i18n.defaultLocale) ?? ''
    const withUntranslated = {
      ...content,
      posts: [
        ...content.posts,
        {
          slug: 'only-default',
          locale: config.i18n.defaultLocale,
          title: 'Only in the default language',
          summary: 'Not translated yet',
          date: '2026-01-01',
          tags: ['solo'],
          draft: false,
        },
      ],
    }
    const hidden = publicPages(withUntranslated, new Date('2026-10-01'), {
      ...config,
      i18n: { ...config.i18n, untranslated: 'hide' },
    })
    const withFallback = publicPages(withUntranslated, new Date('2026-10-01'), {
      ...config,
      i18n: { ...config.i18n, untranslated: 'fallback' },
    })

    it("'hide'（默认）：缺少译文的语言没有该页，标签页、站点地图与 hreflang 只基于真实条目", () => {
      const at = (path: string, locale: string) =>
        hidden.find((page) => page.path === path && page.locale === locale)
      expect(at('/blog/only-default', config.i18n.defaultLocale)?.sourceLocale).toBe(
        config.i18n.defaultLocale,
      )
      expect(at('/blog/only-default', other)).toBeUndefined()
      expect(at('/blog/tags/solo', config.i18n.defaultLocale)).toBeDefined()
      expect(at('/blog/tags/solo', other)).toBeUndefined()
      expect(
        hidden.some((page) => page.sourceLocale !== undefined && page.sourceLocale !== page.locale),
      ).toBe(false)
      expect(validateSeoPages(hidden, { untranslated: 'hide' }).errors).toEqual([])
      const xml = sitemap(hidden, origin)
      expect(xml).toContain(`<loc>${origin}/blog/only-default</loc>`)
      expect(xml).not.toContain(`${origin}/${other}/blog/only-default`)
      expect(xml).not.toContain(`${origin}/${other}/blog/tags/solo`)
      expect(xml).not.toContain(`hreflang="${other}" href="${origin}/${other}/blog/only-default"`)
      // 站点地图等于可索引页面集合：每个清单页面恰好一条 <loc>
      expect(xml.match(/<loc>/g)).toHaveLength(
        hidden.filter((page) => page.indexable !== false).length,
      )
    })

    const fallback = withFallback.find(
      (page) => page.path === '/blog/only-default' && page.locale === other,
    )

    it("'fallback'：回退页记录原语言，站点地图跳过回退页", () => {
      expect(fallback?.sourceLocale).toBe(config.i18n.defaultLocale)
      expect(
        withFallback.find((page) => page.path === '/blog/published' && page.locale === other)
          ?.sourceLocale,
      ).toBe(other)
      const xml = sitemap(withFallback, origin)
      expect(xml).toContain(`<loc>${origin}/blog/only-default</loc>`)
      expect(xml).not.toContain(`${origin}/${other}/blog/only-default`)
      expect(xml).toContain(`<loc>${origin}/${other}/blog/published</loc>`)
    })

    it("'fallback'：回退页 canonical 指向原语言地址，hreflang 只列出真实译文", () => {
      if (!fallback) throw new Error('Missing fallback page')
      const head = pageHead(fallback, origin, [], [config.i18n.defaultLocale])
      expect(head.links.find((link) => link.rel === 'canonical')?.href).toBe(
        `${origin}/blog/only-default`,
      )
      expect(head.meta).toContainEqual({
        property: 'og:url',
        content: `${origin}/blog/only-default`,
      })
      expect(head.links.filter((link) => link.rel === 'alternate')).toEqual([
        {
          rel: 'alternate',
          hrefLang: config.i18n.defaultLocale,
          href: `${origin}/blog/only-default`,
        },
        { rel: 'alternate', hrefLang: 'x-default', href: `${origin}/blog/only-default` },
      ])
      expect(articleData(fallback, origin)).toMatchObject({
        url: `${origin}/blog/only-default`,
        inLanguage: config.i18n.defaultLocale,
      })
    })

    it('多站点：原语言在另一站点时不算回退页，canonical 不跨站（seo.linking.sites）', () => {
      const page = { locale: 'b', sourceLocale: 'a' }
      // 未配置分组（模板默认）时全部语言同站
      expect(fallbackSourceLocale(page, [])).toBe('a')
      expect(fallbackSourceLocale(page, [{ locales: ['a', 'b'] }])).toBe('a')
      expect(fallbackSourceLocale(page, [{ locales: ['a'] }, { locales: ['b'] }])).toBeUndefined()
      // 未列入分组的语言同属隐含站点
      expect(fallbackSourceLocale(page, [{ locales: ['c'] }])).toBe('a')
      expect(fallbackSourceLocale(page, [{ locales: ['a'] }])).toBeUndefined()
      expect(fallbackSourceLocale({ locale: 'a', sourceLocale: 'a' }, [])).toBeUndefined()
      expect(sameSiteLocales('a', 'b', [{ locales: ['b', 'a'] }])).toBe(true)
    })

    it('只有非默认语言版本时 x-default 指向该语言', () => {
      const page = { path: '/blog/only-other', locale: other, title: 'T', description: 'D' }
      expect(
        pageHead(page, origin, [], [other]).links.filter((link) => link.rel === 'alternate'),
      ).toEqual([
        { rel: 'alternate', hrefLang: other, href: `${origin}/${other}/blog/only-other` },
        { rel: 'alternate', hrefLang: 'x-default', href: `${origin}/${other}/blog/only-other` },
      ])
    })
  },
)

// 本地化 slug（multilingual-seo 3.2）：默认语言 /four-pillars 与另一语言 /<other>/四柱 互为语言版本
describe.runIf(config.i18n.enabled && locales.length > 1)('alternates 与 hreflang', () => {
  const { defaultLocale } = config.i18n
  const other = locales.find((item) => item !== defaultLocale) ?? ''
  const pillars = {
    path: '/four-pillars',
    locale: defaultLocale,
    title: 'Four pillars',
    description: 'D',
    titleMain: 'Four pillars',
    parent: '/',
    alternates: { [other]: '/四柱' },
  }
  const localized = {
    ...pillars,
    path: '/四柱',
    locale: other,
    alternates: { [defaultLocale]: '/four-pillars' },
  }
  const group = [
    { rel: 'alternate', hrefLang: defaultLocale, href: `${origin}/four-pillars` },
    { rel: 'alternate', hrefLang: other, href: `${origin}/${other}/${encodeURIComponent('四柱')}` },
    { rel: 'alternate', hrefLang: 'x-default', href: `${origin}/four-pillars` },
  ].sort((a, b) =>
    a.hrefLang === 'x-default'
      ? 1
      : b.hrefLang === 'x-default'
        ? -1
        : (locales as readonly string[]).indexOf(a.hrefLang) -
          (locales as readonly string[]).indexOf(b.hrefLang),
  )

  it('两页的 hreflang 都列出两个地址，canonical 指向自身', () => {
    for (const page of [pillars, localized]) {
      const head = pageHead(page, origin)
      expect(head.links.filter((link) => link.rel === 'alternate')).toEqual(group)
      expect(head.links.find((link) => link.rel === 'canonical')?.href).toBe(
        group.find((link) => link.hrefLang === page.locale)?.href,
      )
    }
  })

  it('站点地图按声明的地址输出 hreflang，不按同路径猜测', () => {
    const xml = sitemap([pillars, localized], origin)
    expect(xml.match(/<url>/g)).toHaveLength(2)
    for (const link of group)
      expect(xml.split(`hreflang="${link.hrefLang}" href="${link.href}"`)).toHaveLength(3)
    expect(xml).not.toContain(`${origin}/${other}/four-pillars`)
  })

  it('配置 seo.linking.xDefaultLocales 时 x-default 指向本页存在的第一个偏好语言', () => {
    const linking = templateConfig.seo.linking
    const seo = templateConfig.seo as { linking: typeof linking }
    seo.linking = { ...linking, xDefaultLocales: ['not-configured', other] }
    try {
      for (const page of [pillars, localized])
        expect(pageHead(page, origin).links.at(-1)).toEqual({
          rel: 'alternate',
          hrefLang: 'x-default',
          href: `${origin}/${other}/${encodeURIComponent('四柱')}`,
        })
      // 站点的 xDefaultLocales 覆盖全局列表
      seo.linking = {
        ...seo.linking,
        sites: [{ locales: [...locales], xDefaultLocales: [defaultLocale] }],
      }
      expect(pageHead(localized, origin).links.at(-1)?.href).toBe(`${origin}/four-pillars`)
    } finally {
      seo.linking = linking
    }
  })

  it('默认语言没有版本时 x-default 指向按配置顺序的第一个版本', () => {
    const page = { ...localized, alternates: { [other]: '/四柱' } }
    expect(pageHead(page, origin).links.at(-1)).toEqual({
      rel: 'alternate',
      hrefLang: 'x-default',
      href: `${origin}/${other}/${encodeURIComponent('四柱')}`,
    })
  })
})

describe('分享图与缓存（4.4）', () => {
  it('无封面页面的卡片包含站点名称和页面标题', () => {
    const page = pages.find((page) => page.path === '/legal/terms' && page.locale === locale)
    if (!page) throw new Error('Missing legal page')
    const markup = renderToStaticMarkup(
      defaultShareCardLayout(page.title, resolveShareCardTheme('light')),
    )
    expect(markup).toContain(templateConfig.app.name)
    expect(markup).toContain(page.title)
  })
})
