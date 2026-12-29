import { describe, expect, it } from 'vitest'
import { robots } from '../src/features/seo/crawlers.ts'
import { NAMED_CRAWLERS } from '../src/features/seo/named-crawlers.ts'
import {
  checkGeo,
  containsFact,
  geoPlan,
  pageProblems,
  parseRobots,
  readPage,
  robotsAllows,
  robotsProblems,
} from './check-geo.mjs'

const origin = 'https://geo.example'
const config = {
  marketing: { enabled: true, pricingPreview: false },
  billing: { enabled: true },
  i18n: { enabled: true, locales: ['en', 'zh'], defaultLocale: 'en' },
  seo: { linking: { sites: [] } },
}
const paths = { publicPaths: ['/', '/pricing'], privatePaths: ['/app', '/api'] }
const everyone = ['*', ...NAMED_CRAWLERS].map((name) => `User-agent: ${name}`).join('\n')
const good = `${everyone}\nDisallow: /app\nDisallow: /api\n`

describe('robots.txt', () => {
  it('模板自己输出的规则通过，每个点名的爬虫都看得到私有路径的 Disallow', () => {
    const text = robots(origin)
    const { groups } = parseRobots(text)
    for (const name of NAMED_CRAWLERS) {
      const own = groups.filter(({ agents }) => agents.includes(name.toLowerCase()))
      expect(own, name).toHaveLength(1)
      expect(robotsAllows(own[0]?.rules ?? [], '/admin/users'), name).toBe(false)
      expect(robotsAllows(own[0]?.rules ?? [], '/share-card/a.png'), name).toBe(true)
    }
    expect(robotsProblems(text, paths)).toEqual([])
  })

  it('没点名、点名后漏写私有路径、挡住公开页，分别指出是哪个爬虫', () => {
    const missing = good.replace('User-agent: CCBot\n', '')
    expect(robotsProblems(missing, paths)).toEqual([expect.stringContaining('没有点名 CCBot')])
    const alone = `${missing}\nUser-agent: CCBot\nAllow: /\n`
    expect(robotsProblems(alone, paths)).toEqual([
      expect.stringMatching(/没有对 CCBot 禁止私有路径：\/app、\/api/),
    ])
    const pricing = `${missing}\nUser-agent: CCBot\nDisallow: /app\nDisallow: /api\nDisallow: /pri*g$\n`
    expect(robotsProblems(pricing, paths)).toEqual([
      expect.stringMatching(/不让 CCBot 抓公开页：\/pricing/),
    ])
  })

  it('私有路径：各语言前缀都要禁，登录类页面与项目登记的也算，用 Allow 放开其中一部分要报出来', () => {
    const plan = geoPlan({ baseUrl: origin, config, projectFacts: {} })
    const scope = {
      publicPaths: plan.pages,
      privatePaths: plan.privatePaths,
      sharePaths: plan.sharePaths,
    }
    const full = `${everyone}\n${plan.privatePaths.map((path) => `Disallow: ${path}`).join('\n')}\n`
    expect(plan.privatePaths).toEqual(expect.arrayContaining(['/login', '/zh/register']))
    expect(robotsProblems(full, scope)).toEqual([])
    expect(robotsProblems(full.replace('Disallow: /zh/login\n', ''), scope)).toContainEqual(
      expect.stringMatching(/没有对 GPTBot 禁止私有路径：\/zh\/login（/),
    )
    for (const [rule, path] of [
      ['/app/settings', '/app/settings'],
      ['/zh/app/*/public$', '/zh/app//public'],
      ['/*settings-page', '/app/settings-page'],
      ['/%61pp/settings', '/app/settings'],
      ['/app?mode=preview$', '/app?mode=preview'],
      ['/zh/login?next=', '/zh/login?next='],
      ['/*?mode=preview', '/app/?mode=preview'],
    ])
      expect(robotsProblems(`${full}Allow: ${rule}\n`, scope), rule).toContainEqual(
        expect.stringContaining(`Allow 规则对 CCBot 放开了私有路径：${path}`),
      )
    // 只禁了不带参数的地址，等于没禁
    expect(
      robotsProblems(full.replace('Disallow: /app\n', 'Disallow: /app$\nDisallow: /app/\n'), scope),
    ).toContainEqual(expect.stringMatching(/没有对 CCBot 禁止私有路径：\/app（/))
    // 只是开头相同的公开页、比禁抓规则短的 Allow 不算
    expect(robotsProblems(`${full}Allow: /apple-pay\nAllow: /\n`, scope)).toEqual([])
  })

  it('分享页被禁抓要报出来，各语言前缀都查', () => {
    const { sharePaths, privatePaths } = geoPlan({ baseUrl: origin, config, projectFacts: {} })
    const scope = { publicPaths: ['/'], privatePaths, sharePaths }
    const full = `${everyone}\n${privatePaths.map((path) => `Disallow: ${path}`).join('\n')}\n`
    for (const [rule, path] of [
      ['/s/', '/s/x'],
      ['/zh/s/', '/zh/s/x'],
      ['/share-card', '/share-card/x'],
      ['/share-card/example/', '/share-card/example/'],
      ['/zh/s/example/', '/zh/s/example/'],
      ['/zh/s/*/print$', '/zh/s//print'],
      ['/s/example?from=', '/s/example?from='],
    ])
      expect(robotsProblems(`${full}Disallow: ${rule}\n`, scope)).toContainEqual(
        expect.stringContaining(`不让 CCBot 抓分享页：${path}（`),
      )
    // 又被更长的 Allow 放开的、只是开头相同的不算
    expect(
      robotsProblems(
        `${full}Disallow: /share-card\nAllow: /share-card/\nDisallow: /s$\nDisallow: /samples/\n`,
        scope,
      ),
    ).toEqual([])
  })

  it('同一爬虫拆成几组时合并判断；编码写法与原字符等价', () => {
    const split = `${everyone}\nDisallow: /app\n\n${everyone}\nDisallow: /api\n`
    expect(robotsProblems(split, paths)).toEqual([])
    expect(robotsProblems(`${split}\nUser-agent: GPTBot\nDisallow: /\nAllow: /\n`, paths)).toEqual([
      expect.stringMatching(/对 GPTBot 写了 Disallow: \//),
    ])
    const rules = (path: string) => [{ allow: false, path }]
    expect(robotsAllows(rules('/pricing'), '/%70ricing')).toBe(false)
    expect(robotsAllows(rules('/%70ricing'), '/pricing')).toBe(false)
    expect(robotsAllows(rules('/a%2fb'), '/a%2Fb')).toBe(false)
    expect(robotsAllows(rules('/a%2Fb'), '/a/b')).toBe(true)
    expect(robotsAllows(rules('/指南'), '/%E6%8C%87%E5%8D%97')).toBe(false)
    // 长短按归一后的写法比，编码写得长不占便宜
    expect(robotsAllows([...rules('/pricing'), { allow: true, path: '/%70%72' }], '/pricing')).toBe(
      false,
    )
  })

  it('Cloudflare 托管内容：认出托管段与 Content-Signal，重复分组里有一处 Disallow: / 就不通过', () => {
    const managed = `# search: building a search index\n# BEGIN Cloudflare Managed content\n\nUser-Agent: *\nContent-signal: search=yes, ai-train=no, use=reference\nAllow: /\n\nUser-agent: CCBot\nDisallow: /\n\n# END Cloudflare Managed Content\n${good}`
    const problems = robotsProblems(managed, paths)
    expect(problems[0]).toMatch(/托管内容.*Security > Settings.*Enable Bot Preference Sync/)
    expect(problems[1]).toContain('ai-train=no')
    expect(problems).toContainEqual(expect.stringMatching(/对 CCBot 写了 Disallow: \//))
    expect(problems.some((problem) => problem.includes('GPTBot'))).toBe(false)
  })

  it('只有说明文字、没有表态的 Content Signals 不算；返回网页要报出来', () => {
    expect(robotsProblems(`# content-signal = no\n${good}`, paths)).toEqual([])
    expect(
      robotsProblems(`# 没有 BEGIN Cloudflare Managed content 这种段头\n${good}`, paths),
    ).toEqual([])
    expect(robotsProblems('<!doctype html><title>x</title>', paths)).toHaveLength(1)
  })

  it('最长的规则生效，一样长时放行', () => {
    const { groups } = parseRobots('User-agent: a\nDisallow: /s\nAllow: /s/\nDisallow:\n')
    const rules = groups[0]?.rules ?? []
    expect(robotsAllows(rules, '/s/1')).toBe(true)
    expect(robotsAllows(rules, '/secret')).toBe(false)
    expect(robotsAllows([...rules, { allow: true, path: '/s' }], '/secret')).toBe(true)
  })
})

const jsonLd = (data: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(data)}</script>`
const offer = { '@type': 'SoftwareApplication', offers: [{ '@type': 'Offer', price: '19.00' }] }
const html = (body: string, data: unknown = { '@type': 'WebPage' }) =>
  `<!doctype html><html><head><title>in title</title>${jsonLd(data)}</head><body><h1>Tool</h1>${body}</body></html>`

describe('页面源码', () => {
  it('脚本、样式、模板、noscript 与隐藏内容里的文字都不算，折叠面板里的算', () => {
    const page = readPage(
      html(
        '<script>var a="s1"</script><style>.s2{}</style><template><p>s3</p></template><noscript>s4</noscript>' +
          '<div hidden><p>s5</p></div><p style="color:red; display: none">s6</p><svg><text>s7</text></svg>' +
          '<details><summary>Q</summary><p>folded answer</p></details><p>out</p>',
      ),
    )
    for (const gone of ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 'in title'])
      expect(containsFact(page, gone), gone).toBe(false)
    expect(containsFact(page, 'folded answer')).toBe(true)
    expect(containsFact(page, 'out')).toBe(true)
  })

  it('脚本、样式与 JSON-LD 里有 `<` 时，后面的正文与结构化数据照样读得到', () => {
    for (const raw of [
      '<script>for(var i=0;i<k.length;i++)k[i]</script>',
      '<script data-when="a>b">if(a<b)c="<!--"</script >',
      '<style>.a::after{content:"<k.x"}</style>',
      '<!-- <script> -->',
    ])
      expect(readPage(`<body><p>before</p>${raw}<p>8 credits</p></body>`).text, raw).toBe(
        'before 8 credits',
      )
    const data = { '@type': 'WebPage', name: 'i<k.length' }
    const page = readPage(
      `<body><script type="application/ld+json">${JSON.stringify(data)}</script><p>after</p></body>`,
    )
    expect([page.text, page.jsonLd]).toEqual(['after', [data]])
  })

  it('属性值里写着标签字样时，脚本里的文字不会被当成正文', () => {
    const fact = '8 credits'
    for (const open of ['<script>', '<style>', '<!--', '<script type=&quot;a&quot;>'])
      for (const quote of ['"', "'"]) {
        const page = readPage(
          `<body><h1>a</h1><p title=${quote}${open}${quote}>before</p><script>var a="${fact}"</script><p>after</p></body>`,
        )
        expect(page.text, open + quote).toBe('a before after')
        expect(containsFact(page, fact), open + quote).toBe(false)
      }
    // 正文里真的有时照常认得，属性里的文字本身不算
    expect(
      containsFact(
        readPage(`<body><p title="<script>">${fact}</p><script>1</script></body>`),
        fact,
      ),
    ).toBe(true)
    expect(containsFact(readPage(`<body><p title="${fact}">a</p></body>`), fact)).toBe(false)
  })

  it('文字被标签或注释拆开也能对上，数字只对上一半不算', () => {
    const page = readPage(
      html(
        '<p><span>$</span><b>19<!-- --></b>/mo</p><p>Up to 129\n  roles</p><i>20</i><i>29 packs</i>',
      ),
    )
    for (const fact of ['$19', '$19/mo', 'up to 129 ROLES', '29 packs'])
      expect(containsFact(page, fact), fact).toBe(true)
    for (const fact of ['29 roles', '$1', 'to 12'])
      expect(containsFact(page, fact), fact).toBe(false)
    expect(containsFact(readPage(html('<p>$19.99</p>')), '$19')).toBe(false)
  })

  it('缺哪条报哪条；定价页要有看得见的金额与报价', () => {
    expect(pageProblems(html('<p>one</p>'), { facts: ['one', 'two', 'three'] })).toEqual([
      '不执行脚本看不到「two」',
      '不执行脚本看不到「three」',
    ])
    expect(pageProblems(html('<p>Loading</p>'), { pricing: 'live' })).toEqual([
      expect.stringContaining('看不到任何金额'),
      expect.stringContaining('Offer'),
    ])
    const priced = (node: object) =>
      pageProblems(html('<p>$19</p>', { '@type': 'SoftwareApplication', offers: node }), {
        pricing: 'live',
      })
    for (const node of [
      { '@type': 'Offer', priceSpecification: {} },
      { '@type': 'Offer', price: '' },
      { '@type': 'Offer', price: null },
      { '@type': 'Offer', price: '$19' },
      { '@type': 'AggregateOffer', lowPrice: ' ' },
      { '@type': 'Offer', price: [19] },
      { '@type': 'Offer', price: { value: 19 } },
      { '@type': 'Offer', price: true },
      { '@type': 'Offer', price: -1 },
      { '@type': 'Offer', price: '9'.repeat(400) },
    ])
      expect(priced(node), JSON.stringify(node)).toEqual([expect.stringContaining('Offer')])
    for (const node of [
      { '@type': 'Offer', price: '19.00' },
      { '@type': ['Offer'], price: 19 },
      { '@type': 'https://schema.org/Offer', priceSpecification: [{ price: '19' }] },
      { '@type': 'AggregateOffer', lowPrice: 0 },
    ])
      expect(priced(node), JSON.stringify(node)).toEqual([])
  })

  it('预告价格页与发布后检查用同一套规则：模式、语言、每一笔金额和购买入口', () => {
    const check = (body: string, { amounts = 'USD 19.00', state = 'preview', lang = 'en' } = {}) =>
      pageProblems(
        html(
          `<section data-pricing-state="${state}" data-pricing-amounts="${amounts}">${body}</section>`,
        ).replace('<html>', `<html lang="${lang}">`),
        { pricing: 'preview', lang: 'en' },
      )
    expect(check('<p>$19</p>')).toEqual([])
    expect(check('<p>ZAR 19</p>', { amounts: 'ZAR 19.00' })).toEqual([])
    expect(check('<p>$19</p>', { state: 'ready' })).toEqual([
      expect.stringContaining('收费的定价页'),
    ])
    expect(check('<p>$19</p>', { lang: 'zh' })).toEqual([expect.stringContaining('页面语言')])
    expect(check('<p>$19</p>', { amounts: 'USD 19.00,USD 190.00' })).toEqual([
      expect.stringContaining('USD 190.00'),
    ])
    expect(check('<p>$19</p><a href="/app">Go</a>')).toEqual([expect.stringContaining('购买入口')])
  })

  it('报价写成 1e999 这类超出范围的数字不算金额', () => {
    const source = html('<p>$19</p>', { '@type': 'Offer', price: 0 })
    expect(pageProblems(source, { pricing: 'live' })).toEqual([])
    expect(pageProblems(source.replace('"price":0', '"price":1e999'), { pricing: 'live' })).toEqual(
      [expect.stringContaining('Offer')],
    )
  })

  it('JSON-LD 要有写明类型的内容，脚本类型大小写与参数不计', () => {
    for (const data of [
      null,
      {},
      [],
      '',
      { '@type': '' },
      { '@type': 'https://schema.org/' },
      { '@type': ['schema: '] },
      { name: 'x' },
    ])
      expect(pageProblems(html('', data)), JSON.stringify(data)).toEqual([
        expect.stringContaining('@type'),
      ])
    expect(pageProblems(html('', { '@graph': [{ '@type': 'WebSite' }] }))).toEqual([])
    expect(
      pageProblems(html('').replace('application/ld+json', 'Application/LD+JSON; charset=utf-8')),
    ).toEqual([])
  })

  it('没有 h1、没有或写坏了 JSON-LD 都指出来', () => {
    expect(pageProblems('<body><div id="root"></div></body>')).toHaveLength(2)
    expect(
      pageProblems('<body><h1>a</h1><script type="application/ld+json">{</script></body>'),
    ).toEqual(['有一段 JSON-LD 不是合法的 JSON'])
  })
})

describe('检查范围', () => {
  const projectFacts = { '/zh': ['定位'], '/compare': ['长板'] }

  it('默认查各语言首页、定价页和登记的页面，私有路径带上每种语言的前缀', () => {
    const plan = geoPlan({ baseUrl: origin, config, projectFacts })
    expect(plan.pages).toEqual(['/', '/zh', '/pricing', '/zh/pricing', '/compare'])
    expect(plan.privatePaths).toEqual(expect.arrayContaining(['/app', '/en/app', '/zh/admin']))
    expect(
      geoPlan({ baseUrl: origin, config: { ...config, billing: { enabled: false } }, projectFacts })
        .pages,
    ).toEqual(['/', '/zh', '/compare'])
    const preview = geoPlan({
      baseUrl: origin,
      config: {
        ...config,
        billing: { enabled: false },
        marketing: { enabled: true, pricingPreview: true },
      },
      projectFacts,
    })
    expect([preview.pricing, preview.pricingPages]).toEqual([
      'preview',
      [
        { path: '/pricing', lang: 'en' },
        { path: '/zh/pricing', lang: 'zh' },
      ],
    ])
  })

  it('多站点按访问的域名取该站的语言与默认语言', () => {
    const sites = [{ locales: ['en'] }, { locales: ['zh'], hosts: ['zh.example'] }]
    const plan = geoPlan({
      baseUrl: 'https://zh.example',
      config: { ...config, seo: { linking: { sites } } },
      projectFacts: {},
    })
    expect(plan.pages).toEqual(['/zh', '/zh/pricing'])
  })

  it('同一部署的站点分别登记：两个域名都有首页，各查各的，没登记的站点用公用的一份', () => {
    const sites = [
      { locales: ['en'], hosts: ['geo.example', 'www.geo.example'] },
      { locales: ['zh'], hosts: ['zh.example'], previewHost: 'zh.test', defaultLocale: 'zh' },
      { locales: ['fr'], hosts: ['fr.example'], defaultLocale: 'fr' },
    ]
    const multi = {
      ...config,
      i18n: { ...config.i18n, locales: ['en', 'zh', 'fr'] },
      seo: { linking: { sites } },
    }
    const facts = {
      '/': ['shared'],
      'www.geo.example': { '/': ['Resize'], '/compare': ['Strengths'] },
      'zh.example': { '/': ['改尺寸'] },
    }
    const plan = (baseUrl: string) => geoPlan({ baseUrl, config: multi, projectFacts: facts })
    expect(plan(origin).facts).toEqual({ '/': ['Resize'], '/compare': ['Strengths'] })
    expect(plan('https://zh.example').facts).toEqual({ '/': ['改尺寸'] })
    expect(plan('http://zh.test:4173').pages).toEqual(['/', '/pricing'])
    expect(plan('http://zh.test:4173').pricingPages).toEqual([{ path: '/pricing', lang: 'zh' }])
    // 临时指定文字与定价页地址时，语言仍按这个域名认
    const adhoc = geoPlan({
      baseUrl: 'https://zh.example',
      required: ['/=改尺寸'],
      pricing: ['/pricing', '/en/pricing'],
      config: multi,
      projectFacts: {},
    })
    expect(adhoc.pricingPages.map(({ lang }) => lang)).toEqual(['zh', 'en'])
    expect(plan('https://fr.example').facts).toEqual({ '/': ['shared'] })
    // 每个站点都核对全部语言前缀下的私有路径
    expect(plan('https://zh.example').privatePaths).toEqual(expect.arrayContaining(['/en/app']))
    for (const wrong of [
      { 'other.example': { '/': ['x'] } },
      { ...facts, 'geo.example': { '/': ['x'] } },
    ])
      expect(() => geoPlan({ baseUrl: origin, config: multi, projectFacts: wrong })).toThrow()
  })

  it('站点地址只收协议加域名，页面路径不收会被改写的写法', () => {
    for (const baseUrl of [
      'https:geo.example',
      `${origin}/zh`,
      `${origin}?a=1`,
      'ftp://geo.example',
    ])
      expect(() => geoPlan({ baseUrl, config, projectFacts: {} }), baseUrl).toThrow('协议和域名')
    expect(geoPlan({ baseUrl: `${origin}/`, config, projectFacts: {} }).pages).toContain('/')
    for (const path of ['/a/../b', '/./a', '/a/%2E%2e', '/a\\b', '//a'])
      expect(
        () => geoPlan({ baseUrl: origin, config, projectFacts: { [path]: ['x'] } }),
        path,
      ).toThrow('站内路径')
  })

  it('--require 只查给出的文字，写错格式时报错', () => {
    const plan = geoPlan({
      baseUrl: origin,
      required: ['/=a=b', '/=c'],
      pricing: ['/plans'],
      config,
      projectFacts,
    })
    expect(plan.facts).toEqual({ '/': ['a=b', 'c'] })
    expect(plan.pages).toEqual(['/', '/plans'])
    // robots 的核对范围不因临时指定文字而缩小
    const full = geoPlan({ baseUrl: origin, config, projectFacts })
    expect(plan.privatePaths).toEqual(full.privatePaths)
    expect(plan.privatePaths).toContain('/zh/login')
    expect(plan.sharePaths).toEqual(full.sharePaths)
    expect(plan.sharePaths).toEqual(['/share-card', '/s', '/en/s', '/zh/s'])
    for (const item of ['/', '/= ', 'x=y'])
      expect(() => geoPlan({ baseUrl: origin, required: [item], config, projectFacts })).toThrow()
  })
})

describe('checkGeo', () => {
  const site = (pages: Record<string, (agent: string) => Response>): typeof fetch =>
    (async (url: string, init: RequestInit) => {
      const agent = new Headers(init.headers).get('user-agent') ?? ''
      return pages[new URL(url).pathname]?.(agent) ?? new Response('', { status: 404 })
    }) as unknown as typeof fetch
  const plan = geoPlan({
    baseUrl: origin,
    required: ['/=Tool', '/pricing=$19'],
    config,
    projectFacts: {},
  })
  const pages = {
    // 按上面固定的两种语言写：robots() 跟着项目自己的语言设置，只有一种语言的项目对不上
    '/robots.txt': () =>
      new Response(
        `${everyone}\n${plan.privatePaths.map((path) => `Disallow: ${path}`).join('\n')}\n`,
      ),
    '/': () => new Response(html('')),
    '/pricing': () => new Response(html('<p>$19</p>', offer)),
  }

  it('都符合时没有问题；没有登记文字也不放过', async () => {
    expect(await checkGeo({ ...plan, fetchImpl: site(pages) })).toEqual([])
    expect(await checkGeo({ ...plan, facts: {}, fetchImpl: site(pages) })).toEqual([
      expect.stringContaining('没有登记必含文字'),
    ])
  })

  it('只有个别爬虫被拦时写明是哪个，跳转也不算通过', async () => {
    const fetchImpl = site({
      ...pages,
      '/': (agent) =>
        agent.startsWith('GPTBot')
          ? new Response('', { status: 403, headers: { server: 'cloudflare' } })
          : new Response(html('')),
      '/pricing': () => new Response('', { status: 302, headers: { location: '/login' } }),
    })
    expect(await checkGeo({ ...plan, fetchImpl })).toEqual([
      expect.stringMatching(/^\/：返回 403.*Bot Fight Mode.*（GPTBot\/1\.0）$/s),
      expect.stringContaining('/pricing：返回 302 跳转到 /login'),
    ])
  })
})
