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
    expect(pageProblems(html('<p>Loading</p>'), { pricing: true })).toEqual([
      expect.stringContaining('看不到任何金额'),
      expect.stringContaining('Offer'),
    ])
    expect(pageProblems(html('<p>$19</p>', offer), { pricing: true })).toEqual([])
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
    '/robots.txt': () => new Response(robots(origin)),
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
