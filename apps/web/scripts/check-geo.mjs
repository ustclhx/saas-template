// 上线前的只读检查：AI 爬虫进不进得来、不执行脚本能不能读到内容（docs/runbooks/launch-gate.md §1、§2）。手动运行，不接发布流水线。
//   1. 最终的 /robots.txt：点名的爬虫（src/features/seo/named-crawlers.ts）都能抓公开页与分享页、都不能抓私有路径
//      （src/features/seo/private-paths.ts，robots.txt 也按它输出），
//      没有被 Cloudflare 的托管内容改掉；
//   2. 用 AI 爬虫的名义请求公开页：直接返回 200，正文与 JSON-LD 都在页面源码里；
//   3. 去掉脚本、样式与隐藏内容后，登记的文字（geo-facts.project.mjs）还在；开启计费时定价页要有看得见的金额与报价；
//      只公开预告价格时要有看得见的金额，不能有购买入口和报价。
//      只看页面源码里的文字，不加载样式表：用样式类或响应式规则藏起来的内容这里算有，要关掉脚本用浏览器另看一遍。
//
// 用法：pnpm --filter @saas/web check:geo <站点地址> [--pricing <路径>]… [--require '<路径>=<文字>']…
//   默认按 template.config.ts 检查各语言的首页与定价页，外加 geo-facts.project.mjs 里登记的页面。
//   --pricing：定价页不在 /pricing 时写明路径，可重复。
//   --require：临时指定必含文字，可重复；用了它就不读 geo-facts.project.mjs，首页与定价页只查默认语言；robots.txt 仍核对全部语言的私有路径与分享页。
import { parseArgs } from 'node:util'
import { Window } from 'happy-dom'
import { inspectPricingHtml } from '../../../scripts/deploy/pricing-html.mjs'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import {
  localePath,
  prefixLocale,
  requestLocaleRouting,
  siteOfHost,
} from '../src/features/i18n/locale-url.ts'
import { publicPricing } from '../src/features/marketing/public-pricing.ts'
import { NAMED_CRAWLERS } from '../src/features/seo/named-crawlers.ts'
import {
  localizedPrivatePaths,
  pathPrefixes,
  SHARE_CARD_PATH,
  SHARE_PAGE_PATH,
} from '../src/features/seo/private-paths.ts'
import { PROJECT_GEO_FACTS } from './geo-facts.project.mjs'
import { findVisibleAmount } from './visible-amount.mjs'

export const PAGE_AGENTS = ['CCBot/2.0', 'GPTBot/1.0', 'ChatGPT-User/1.0']
const TIMEOUT_MS = 20_000

/** 控制台名称核对自 https://developers.cloudflare.com/bots/additional-configurations/block-ai-bots/（2026-12-29） */
const CLOUDFLARE_FIX =
  '到 Cloudflare 控制台该域名的 Security > Settings，筛选 Bot traffic，打开 AI Crawler and Agent access policies：Search、Agent、Training 都选 Allow (do not block)，并关掉 Enable Bot Preference Sync'

// —— robots.txt ——

/** 解析成分组：连续的 User-agent 行共用后面的规则；不认识的行不影响分组 */
export function parseRobots(text) {
  const groups = []
  const signals = []
  let group
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const match = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/i.exec(raw.replace(/#.*/, ''))
    if (!match) continue
    const [, name, value] = match
    const field = name.toLowerCase()
    if (field === 'user-agent') {
      if (!group || group.rules.length > 0) {
        group = { agents: [], rules: [] }
        groups.push(group)
      }
      group.agents.push(value.toLowerCase().replace(/\/.*/, ''))
    } else if (field === 'allow' || field === 'disallow')
      group?.rules.push({ allow: field === 'allow', path: value })
    else if (field === 'content-signal') signals.push(value)
  }
  // 只认 Cloudflare 写的段头，注释里提到它不算
  return { groups, signals, managed: /^\s*#\s*BEGIN Cloudflare Managed content\b/im.test(text) }
}

/** RFC 9309 §2.2.2：非 ASCII 转成百分号编码，本来不必编码的字符（字母、数字、`-._~`）还原，再比较 */
const encodePath = (path) =>
  path.replace(/[^\p{ASCII}]+/gu, encodeURIComponent).replace(/%([\da-f]{2})/gi, (code, hex) => {
    const char = String.fromCharCode(Number.parseInt(hex, 16))
    return /[\w.~-]/.test(char) ? char : code.toUpperCase()
  })

function ruleMatches(pattern, path) {
  const anchored = pattern.endsWith('$')
  const source = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(encodePath(path))
}

/** RFC 9309：命中的规则里最长的生效，一样长时放行；没有命中就是放行 */
export function robotsAllows(rules, path) {
  let best
  for (const { allow, path: raw } of rules) {
    const pattern = encodePath(raw)
    if (!pattern || !ruleMatches(pattern, path)) continue
    if (!best || pattern.length > best.length || (pattern.length === best.length && allow))
      best = { allow, length: pattern.length }
  }
  return best?.allow ?? true
}

/**
 * `roots` 之下被某条 Allow（`allow` 为 true）或 Disallow 单独改了结论的地址。由规则自己写的地址取样：
 * 规则就写在某个 root 之下（含只带参数的 `/app?mode=`），或通配符能落进去；参数留在样本里一起比较。
 */
function overriddenPaths(rules, allow, roots) {
  const samples = rules
    .filter((rule) => rule.allow === allow)
    .flatMap(({ path }) => {
      const [head, ...rest] = encodePath(path.replace(/\$$/, '')).split('*')
      return roots.flatMap((root) => {
        if (head.startsWith(`${root}/`) || head.startsWith(`${root}?`))
          return [head + rest.join('')]
        return rest.length > 0 && `${root}/`.startsWith(head)
          ? [`${root}/${rest.join('').replace(/^\//, '')}`]
          : []
      })
    })
  return [...new Set(samples)].filter((path) => robotsAllows(rules, path) === allow)
}

export function robotsProblems(text, { publicPaths, privatePaths, sharePaths = [] }) {
  if (/^\s*</.test(text)) return ['/robots.txt 返回的是网页，不是文本规则']
  const { groups, signals, managed } = parseRobots(text)
  const problems = []
  if (managed)
    problems.push(
      `/robots.txt 里有 Cloudflare 加的托管内容（BEGIN Cloudflare Managed）。${CLOUDFLARE_FIX}`,
    )
  const refused = signals.filter((signal) =>
    /\b(?:search|ai-input|ai-train)\s*=\s*no\b/i.test(signal),
  )
  for (const signal of new Set(refused))
    problems.push(
      `/robots.txt 声明了 Content-Signal: ${signal}，等于告诉 AI 不要用本站内容。${managed ? '这一行随托管内容一起去掉' : `站点自己写的就删掉这一行；不是自己写的，${CLOUDFLARE_FIX}`}`,
    )
  const unnamed = []
  for (const crawler of ['*', ...NAMED_CRAWLERS]) {
    const own = groups.filter(({ agents }) => agents.includes(crawler.toLowerCase()))
    if (own.length === 0) {
      unnamed.push(crawler)
      continue
    }
    // 同名分组合并后再判断（RFC 9309 §2.2.1）；但只要有一处整站禁抓就不通过，不指望每家都按最长规则放行
    const rules = own.flatMap((group) => group.rules)
    if (rules.some(({ allow, path }) => !allow && /^(?:\/\*?|\*)$/.test(encodePath(path)))) {
      problems.push(`/robots.txt 对 ${crawler} 写了 Disallow: /，整站不让抓`)
      continue
    }
    const blocked = publicPaths.filter((path) => !robotsAllows(rules, path))
    if (blocked.length > 0)
      problems.push(`/robots.txt 不让 ${crawler} 抓公开页：${blocked.join('、')}`)
    const closed = sharePaths.filter((root) => !robotsAllows(rules, `${root}/x`))
    // 整段封掉的只报一次；没有整段封掉的，再看有没有 Disallow 单独封了其中一部分
    const shared = [
      ...closed.map((root) => `${root}/x`),
      ...overriddenPaths(
        rules,
        false,
        sharePaths.filter((root) => !closed.includes(root)),
      ),
    ]
    if (shared.length > 0)
      problems.push(
        `/robots.txt 不让 ${crawler} 抓分享页：${shared.join('、')}（社交平台要读它们，收不收录由页面的 noindex 决定）`,
      )
    const open = privatePaths.filter((path) =>
      ['', '/x', '?x'].some((rest) => robotsAllows(rules, path + rest)),
    )
    if (open.length > 0)
      problems.push(
        `/robots.txt 没有对 ${crawler} 禁止私有路径：${open.join('、')}（有自己分组的爬虫不看 * 组，要在同一组里写 Disallow）`,
      )
    const reopened = overriddenPaths(
      rules,
      true,
      privatePaths.filter((path) => !open.includes(path)),
    )
    if (reopened.length > 0)
      problems.push(`/robots.txt 有 Allow 规则对 ${crawler} 放开了私有路径：${reopened.join('、')}`)
  }
  if (unnamed.length > 0)
    problems.push(
      `/robots.txt 没有点名 ${unnamed.join('、')}：每个写一行 User-agent，与私有路径的 Disallow 同组`,
    )
  return problems
}

// —— 页面 ——

const SKIPPED = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'SVG', 'CANVAS', 'IFRAME'])
const INLINE = new Set(
  'A ABBR B BDI BDO CITE CODE DATA DEL DFN EM FONT I INS KBD LABEL MARK Q S SMALL SPAN STRONG SUB SUP TIME U VAR WBR'.split(
    ' ',
  ),
)
const collapse = (text) => text.replace(/\s+/g, ' ').trim()

const isHidden = (element) =>
  element.hasAttribute('hidden') ||
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(
    element.getAttribute('style') ?? '',
  )

/**
 * happy-dom 把脚本与样式里的 `<`（如压缩后的 `i<k.length`）当成标签开头，后面的正文会跟着读不到。
 * 先换成等价的转义：正文本来就不读脚本，JSON-LD 解析出来的内容不变。注释里的 <script> 不是脚本，原样跳过。
 */
const escapeRawText = (html) =>
  html.replace(
    /<!--[\s\S]*?-->|(<(script|style)\b(?:"[^"]*"|'[^']*'|[^"'>])*>)([\s\S]*?)(?=<\/\2[\s/>])/gi,
    (whole, open, _name, content) => (open ? open + content.replaceAll('<', '\\u003c') : whole),
  )

/**
 * 不执行脚本能读到什么。`text` 把行内标签两侧的文字连着读（`$<b>19</b>` 是 $19），`spaced` 在每个标签处断开；
 * 页面不加载样式，分不清相邻的行内标签看上去有没有间隔，所以两种都留着比对。折叠面板（details）里的文字算有。
 */
export function readPage(html) {
  const window = new Window({
    settings: {
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      disableIframePageLoading: true,
    },
  })
  try {
    const document = new window.DOMParser().parseFromString(escapeRawText(html), 'text/html')
    let text = ''
    let spaced = ''
    const headings = []
    const walk = (node) => {
      if (node.nodeType === 3) {
        text += node.data
        spaced += node.data
        return
      }
      if (node.nodeType !== 1) return
      const tag = node.tagName.toUpperCase()
      if (SKIPPED.has(tag) || isHidden(node)) return
      const gap = INLINE.has(tag) ? '' : ' '
      const start = text.length
      text += gap
      spaced += ' '
      for (const child of node.childNodes) walk(child)
      if (tag === 'H1') headings.push(collapse(text.slice(start)))
      text += gap
      spaced += ' '
    }
    if (document.body) walk(document.body)
    const jsonLd = [...document.querySelectorAll('script[type]')]
      .filter(
        (script) =>
          script.getAttribute('type').split(';')[0].trim().toLowerCase() === 'application/ld+json',
      )
      .map((script) => {
        try {
          return JSON.parse(script.textContent)
        } catch {
          return undefined
        }
      })
    return { text: collapse(text), spaced: collapse(spaced), headings, jsonLd }
  } finally {
    window.close()
  }
}

/** 数字开头或结尾的文字不能只对上一半：`$19` 不算出现在 `$199`、`$19.99` 里 */
export function containsFact({ text, spaced }, fact) {
  const wanted = collapse(fact)
  const body = wanted
    .split(' ')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s*')
  const pattern = new RegExp(
    `${/^\d/.test(wanted) ? '(?<!\\d|\\d[.,])' : ''}${body}${/\d$/.test(wanted) ? '(?!\\d|[.,]\\d)' : ''}`,
    'iu',
  )
  return pattern.test(text) || pattern.test(spaced)
}

/** 结构化数据里任意层级有没有符合条件的节点 */
function someNode(value, test) {
  if (value === null || typeof value !== 'object') return false
  if (!Array.isArray(value) && test(value)) return true
  return Object.values(value).some((child) => someNode(child, test))
}
const typesOf = (node) =>
  [node['@type']]
    .flat()
    .filter((type) => typeof type === 'string')
    .map((type) =>
      type
        .trim()
        .replace(/^(?:https?:\/\/schema\.org\/|schema:)/, '')
        .trim(),
    )
    .filter(Boolean)
/** schema.org 的金额写法：非负数，或只含数字与小数点的文字；数组、对象与超出范围的数（1e999）都不算 */
const isAmount = (value) =>
  (typeof value === 'number' ||
    (typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(value))) &&
  Number.isFinite(Number(value)) &&
  Number(value) >= 0

/** 写明了金额的报价；聚合报价写的是 lowPrice */
const isPricedOffer = (node) => {
  const types = typesOf(node)
  return (
    (types.includes('Offer') &&
      [node, node.priceSpecification].flat().some((from) => isAmount(from?.price))) ||
    (types.includes('AggregateOffer') && isAmount(node.lowPrice))
  )
}

/**
 * `pricing`：这一页是不是定价页，`live` 正在收费，`preview` 只读的预告价格。预告页与发布后检查用同一套规则，
 * `lang` 是这个入口应有的语言。
 */
export function pageProblems(html, { facts = [], pricing, lang } = {}) {
  const page = readPage(html)
  const problems = []
  if (!page.headings.some(Boolean)) problems.push('页面源码里没有带文字的 h1，正文可能要靠脚本写入')
  if (page.jsonLd.length === 0) problems.push('页面源码里没有 JSON-LD')
  else if (!page.jsonLd.includes(undefined) && !someNode(page.jsonLd, (n) => typesOf(n).length > 0))
    problems.push('JSON-LD 是空的，没有一个写明 @type 的内容')
  if (page.jsonLd.includes(undefined)) problems.push('有一段 JSON-LD 不是合法的 JSON')
  if (pricing === 'live' && findVisibleAmount(page.spaced) === undefined)
    problems.push('不执行脚本看不到任何金额，完整价格表要直接写在页面源码里')
  if (pricing === 'live' && !someNode(page.jsonLd, isPricedOffer))
    problems.push('JSON-LD 里没有写明金额的套餐报价（Offer）')
  if (pricing === 'preview') {
    const { problem } = inspectPricingHtml(html, lang, true)
    if (problem) problems.push(problem)
  }
  for (const fact of facts)
    if (!containsFact(page, fact)) problems.push(`不执行脚本看不到「${fact}」`)
  return problems
}

// —— 检查一个站点 ——

async function get(fetchImpl, url, agent, redirect) {
  try {
    const response = await fetchImpl(url, {
      redirect,
      headers: { 'user-agent': agent, accept: 'text/html,*/*' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    return { status: response.status, headers: response.headers, body: await response.text() }
  } catch (error) {
    return {
      failure: error instanceof Error ? (error.cause?.message ?? error.message) : `${error}`,
    }
  }
}

function statusProblem({ status, headers }) {
  if (status >= 300 && status < 400)
    return `返回 ${status} 跳转到 ${headers.get('location')}，公开页要直接返回 200`
  const mitigated =
    headers.has('cf-mitigated') || (status === 403 && headers.get('server') === 'cloudflare')
  return `返回 ${status}，应为 200${mitigated ? `；像是被 Cloudflare 拦下的，关掉 Bot Fight Mode、AI Labyrinth，核对 WAF 规则，并${CLOUDFLARE_FIX}` : ''}`
}

/** 返回问题清单；全部通过时为空数组 */
export async function checkGeo({
  baseUrl,
  pages,
  pricing,
  pricingPages,
  facts,
  privatePaths,
  sharePaths,
  fetchImpl = fetch,
}) {
  const problems = []
  const langs = new Map(pricingPages.map(({ path, lang }) => [path, lang]))
  const { origin } = new URL(baseUrl)
  const robots = await get(fetchImpl, `${origin}/robots.txt`, PAGE_AGENTS[0], 'follow')
  if (robots.failure) problems.push(`/robots.txt 打不开：${robots.failure}`)
  else if (robots.status !== 200) problems.push(`/robots.txt 返回 ${robots.status}，应为 200`)
  else
    problems.push(...robotsProblems(robots.body, { publicPaths: pages, privatePaths, sharePaths }))

  if (!Object.values(facts).some((list) => list.length > 0))
    problems.push(
      '没有登记必含文字，产品定位、关键数字与价格都没核对：写进 apps/web/scripts/geo-facts.project.mjs，或用 --require 给出',
    )
  for (const path of pages) {
    // 三种爬虫看到的问题一样时只报一次
    const found = new Map()
    for (const agent of PAGE_AGENTS) {
      const response = await get(fetchImpl, `${origin}${path}`, agent, 'manual')
      const list = response.failure
        ? [`打不开：${response.failure}`]
        : response.status !== 200
          ? [statusProblem(response)]
          : pageProblems(response.body, {
              facts: Object.hasOwn(facts, path) ? facts[path] : [],
              ...(langs.has(path) && { pricing, lang: langs.get(path) }),
            })
      for (const problem of list) found.set(problem, [...(found.get(problem) ?? []), agent])
    }
    for (const [problem, agents] of found)
      problems.push(
        `${path}：${problem}${agents.length < PAGE_AGENTS.length ? `（${agents.join('、')}）` : ''}`,
      )
  }
  return problems
}

const sitePath = (value, where) => {
  // `.`、`..`（含编码写法）与反斜杠在请求时会被改写，检查的规则就和实际请求的地址对不上
  if (
    !/^\/(?!\/)[^\s?#\\]*$/.test(value) ||
    /(?:^|\/)\.{1,2}(?:\/|$)/.test(value.replace(/%2e/gi, '.'))
  )
    throw new Error(`${where} 要写以 / 开头的站内路径，不带参数和 ..：${value}`)
  return value
}

/**
 * 本次站点要核对的文字。键是域名的那几项只给那个站点用；一个部署服务多个站点时按访问的域名取，
 * 没有单独登记的站点用直接按路径登记的那一份。
 */
function siteFacts(projectFacts, baseUrl, sites) {
  const { host, hostname } = new URL(baseUrl)
  const site = siteOfHost(host, sites)
  const hosts = site ? [...(site.hosts ?? []), site.previewHost] : [hostname]
  const shared = {}
  const own = []
  for (const [key, value] of Object.entries(projectFacts)) {
    if (Array.isArray(value)) shared[key] = value
    else if (!siteOfHost(key, sites))
      throw new Error(
        `geo-facts.project.mjs 里的 ${key} 不是 seo.linking.sites 登记的域名；页面路径要以 / 开头，值写成列表`,
      )
    else if (hosts.includes(key)) own.push(value)
  }
  if (own.length > 1)
    throw new Error(`geo-facts.project.mjs 给同一个站点登记了两份，合成一份：${hosts.join('、')}`)
  return own[0] ?? shared
}

/** 由命令行参数与模板配置得出查哪些页、核对什么 */
export function geoPlan({ baseUrl, required = [], pricing = [], config, projectFacts }) {
  if (!/^https?:\/\/[^\s/?#@\\]+\/?$/i.test(baseUrl) || !URL.canParse(baseUrl))
    throw new Error(
      `站点地址只写协议和域名，例如 https://example.com，不带页面路径与参数：${baseUrl}`,
    )
  const adhoc = required.length > 0
  const facts = {}
  if (adhoc)
    for (const item of required) {
      const [, path, text] = /^([^=]*)=(.*\S.*)$/s.exec(item) ?? []
      if (!text) throw new Error(`--require 写成 '<路径>=<文字>'：${item}`)
      facts[sitePath(path, '--require')] = [...(facts[path] ?? []), text]
    }
  else
    for (const [path, list] of Object.entries(
      siteFacts(projectFacts, baseUrl, config.seo.linking.sites),
    ))
      facts[sitePath(path, 'geo-facts.project.mjs')] = list

  const { i18n } = config
  const single = { locales: [i18n.defaultLocale], defaultLocale: i18n.defaultLocale }
  const site = i18n.enabled
    ? requestLocaleRouting(new URL(baseUrl), i18n, config.seo.linking.sites)
    : single
  const routing = adhoc ? single : site
  const everyLocale = (path) =>
    routing.locales.map((locale) => localePath(path, locale, routing.defaultLocale))
  const mode = publicPricing(config)
  const pricingPaths = !mode
    ? []
    : pricing.length > 0
      ? pricing.map((path) => sitePath(path, '--pricing'))
      : everyLocale('/pricing')
  // 入口的语言：路径有语言前缀按前缀，没有就是这个域名的默认语言
  const langOf = (path) =>
    prefixLocale(path.split('/')[1], i18n.enabled ? i18n.locales : []) ??
    site.defaultLocale ??
    i18n.defaultLocale
  return {
    baseUrl,
    facts,
    pricing: mode,
    pricingPages: pricingPaths.map((path) => ({ path, lang: langOf(path) })),
    pages: [...new Set([...everyLocale('/'), ...pricingPaths, ...Object.keys(facts)])],
    // 与 crawlers.ts 的 robots() 同一份清单
    privatePaths: localizedPrivatePaths(i18n),
    sharePaths: [
      SHARE_CARD_PATH,
      ...pathPrefixes(i18n).map((prefix) => `${prefix}${SHARE_PAGE_PATH}`),
    ],
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      pricing: { type: 'string', multiple: true },
      require: { type: 'string', multiple: true },
    },
  })
  if (positionals.length !== 1)
    throw new Error(
      "用法：check-geo.mjs <站点地址> [--pricing <路径>]… [--require '<路径>=<文字>']…",
    )
  const { default: config } = await import(
    new URL('../../../template.config.ts', import.meta.url).href
  )
  if (!config.marketing.enabled && !values.require)
    throw new Error('本项目关闭了营销站（marketing.enabled），没有公开页要检查')
  const plan = geoPlan({
    baseUrl: positionals[0],
    required: values.require,
    pricing: values.pricing,
    config,
    projectFacts: PROJECT_GEO_FACTS,
  })
  const problems = await checkGeo(plan)
  if (problems.length > 0) {
    console.error(
      [
        `check-geo: ${plan.baseUrl} 有 ${problems.length} 项不通过`,
        ...problems.map((p) => `  - ${p}`),
      ].join('\n'),
    )
    process.exitCode = 1
    return
  }
  console.log(
    `check-geo: ${plan.baseUrl} 通过。点名的 ${NAMED_CRAWLERS.length} 个爬虫都放行；${plan.pages.join('、')} 不执行脚本可读，登记的 ${Object.values(plan.facts).flat().length} 条文字都在`,
  )
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
