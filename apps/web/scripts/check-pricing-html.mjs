// 预渲染的定价页只能是加载态（openspec add-front-worker，marketing-site「营销页预渲染」）：
// 静态 HTML 会被缓存、被搜索引擎抓取，写进去的金额是构建时的示例价或过期价。
// 第一道看状态：清单（features/marketing/prerender.ts 的 prerenderedPricingPages，生成用的同一份）里的每一份都必须生成，
// 目录区都标着 data-pricing-state="loading"；清单外出现定价页也失败。
// 第二道看内容：出现可见金额、可以购买的标记、水合数据里的目录或套餐报价就失败。金额只认常见写法，不追求认全各语言。
// 用法：node scripts/check-pricing-html.mjs [客户端产物目录]；Cloudflare 构建（dist/client）与自托管构建（.output/public）都执行。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import {
  isPricingPrerendered,
  prerenderedPricingPages,
  routePath,
} from '../src/features/marketing/prerender.ts'

/**
 * 与英文单词、人名或常见缩写同形的币种代码（TOP 10、ALL 50 states、PHP 8）：带两位小数才算金额。
 * 旁边有货币符号的由符号那一支拦下。
 */
export const AMBIGUOUS_CODES =
  'ALL AMD ANG ARS BAM BOB CAD COP CUP DOP ERN GEL GIP INR LAK MAD MOP MRU NAD PEN PHP RON RSD RUB SAR SDG SHP SOS SSP STD STN TOP TRY XPF YER ZAR'.split(
    ' ',
  )
const CODES = [...Intl.supportedValuesOf('currency'), 'RMB']
  .filter((code) => !AMBIGUOUS_CODES.includes(code))
  .join('|')
const AMBIGUOUS = `(?:${AMBIGUOUS_CODES.join('|')})`
const DECIMAL = '\\d[\\d.,]*[.,]\\d{2}(?!\\d)'
const PREFIX = `\\p{Sc}|(?<!\\p{L})(?:${CODES}|kr\\.?|Rp|Rs\\.?|Fr\\.?)`
const SUFFIX = `\\p{Sc}|元|円|원|(?:${CODES}|kr|zł|Kč|Ft|lei|лв)(?!\\p{L})`
const VISIBLE_AMOUNT = new RegExp(
  `(?:${PREFIX})\\s*\\d[\\d.,]*|\\d(?:[\\d.,\\s]*\\d)?\\s*(?:${SUFFIX})` +
    `|(?<!\\p{L})${AMBIGUOUS}\\s*${DECIMAL}|(?<![\\d.,])${DECIMAL}\\s*${AMBIGUOUS}(?!\\p{L})`,
  'u',
)
/** 水合脚本里的目录字段：金额与可买状态 */
const CATALOG_DATA = /["']?\b(?:amount|available)["']?\s*:\s*(?:-?\d|!0|!1|true|false)/
const HYDRATION = /\$_TSR|\$R\b/
const SCHEMA = '(?:https?:\\\\?/\\\\?/schema\\.org\\\\?/)?'
const OFFER_DATA = new RegExp(
  `"@type"\\s*:\\s*(?:\\[[^\\]]*)?"${SCHEMA}(?:Product|Offer|AggregateOffer)"`,
)
const OFFER_MARKUP =
  /\bitemprop\s*=\s*["']?(?:price|lowPrice|highPrice|offers)\b|\bitemtype\s*=\s*["']?https?:\/\/schema\.org\/(?:Product|Offer|AggregateOffer)\b/i

/** 标签上明确写着可以购买；加载态不知道能不能买，任何位置都不该有 */
const AVAILABLE_MARKUP = /<[a-z][^<>]*\sdata-available\s*=\s*["']?true\b/i

const ENTITIES = { nbsp: ' ', amp: '&', dollar: '$', euro: '€', pound: '£', yen: '¥', cent: '¢' }
const decodeEntities = (text) =>
  text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, decimal, hex, name) => {
    const code = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : undefined
    if (code !== undefined) return code <= 0x10ffff ? String.fromCodePoint(code) : whole
    return ENTITIES[name.toLowerCase()] ?? whole
  })

const withoutScripts = (html) =>
  html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    // 注释直接去掉：React 会在相邻文字之间插入空注释，货币符号和数字可能被它隔开
    .replace(/<!--[\s\S]*?-->/g, '')

const catalogStates = (markup) =>
  [...markup.matchAll(/<[a-z][^<>]*\sdata-pricing-state\s*=\s*["']?([\w-]*)/gi)].map(
    ([, state]) => state,
  )

/** 一份定价页 HTML 里的问题；没有问题返回空数组 */
export function pricingHtmlProblems(html) {
  const problems = []
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)].map(
    ([, body]) => body,
  )
  const markup = withoutScripts(html)
  const states = catalogStates(markup)
  if (states.length === 0) problems.push('目录区没有 data-pricing-state 标记，无法确认是加载态')
  const wrong = states.find((state) => state !== 'loading')
  if (wrong !== undefined) problems.push(`目录区不是加载态（data-pricing-state="${wrong}"）`)
  const amount = VISIBLE_AMOUNT.exec(decodeEntities(markup.replace(/<[^>]*>/g, ' ')))
  if (amount) problems.push(`页面文字里有金额「${amount[0].trim()}」`)
  if (AVAILABLE_MARKUP.test(markup)) problems.push('标签上写着可以购买（data-available="true"）')
  const data = CATALOG_DATA.exec(scripts.filter((script) => HYDRATION.test(script)).join('\n'))
  if (data) problems.push(`水合数据里有套餐目录「${data[0]}」`)
  if (OFFER_DATA.test(scripts.join('\n')) || OFFER_MARKUP.test(markup))
    problems.push('结构化数据里有套餐报价')
  return problems
}

/** `rules` 只供测试传入固定规则；默认是项目自己的预渲染规则 */
export function checkPricingHtml(clientDir, config, rules) {
  const { i18n } = config
  const locales = i18n.enabled ? i18n.locales : [i18n.defaultLocale]
  const expected = new Map(
    prerenderedPricingPages(locales, i18n.defaultLocale, config, rules).map((path) => [
      path.slice(1),
      undefined,
    ]),
  )
  const problems = []
  const files = readdirSync(clientDir, { recursive: true })
    .map((file) => String(file).replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.html'))
    .sort()
  for (const file of files) {
    const page = file.replace(/(?:\/index)?\.html$/, '')
    const html = readFileSync(join(clientDir, file), 'utf8')
    if (expected.has(page)) {
      expected.set(page, file)
      for (const problem of pricingHtmlProblems(html)) problems.push(`${file}：${problem}`)
    } else if (
      routePath(`/${page}`, locales) === '/pricing' ||
      catalogStates(withoutScripts(html)).length > 0
    )
      problems.push(`${file}：不在定价页清单里，却生成了静态页`)
  }
  const missing = [...expected]
    .filter(([, file]) => file === undefined)
    .map(([page]) => `${page}.html：在定价页清单里，却没有生成`)
  return [...missing, ...problems]
}

if (isMain(import.meta.url)) {
  const webRoot = fileURLToPath(new URL('..', import.meta.url))
  const clientDir = resolve(webRoot, process.argv[2] ?? 'dist/client')
  if (!existsSync(clientDir)) throw new Error(`没有构建产物：${clientDir}`)
  const { default: config } = await import(
    new URL('../../../template.config.ts', import.meta.url).href
  )
  const problems = checkPricingHtml(clientDir, config)
  if (problems.length > 0) {
    console.error(
      [
        'check-pricing-html: 预渲染的定价页必须只有加载态，且与清单一致',
        ...problems.map((problem) => `  - ${problem}`),
        '修法：取数用 features/marketing/pricing-loader.isomorphic.ts，目录区用 pricing-page.tsx 的 PricingBody 标出状态，读到真实目录前显示加载态；',
        '自有路径或按站点分目录的定价页，登记到 features/marketing/pricing-pages.project.ts；',
        '页面还没有加载态的项目，先从 features/marketing/prerender.ts 的 PRERENDERED_PREFIXES 去掉 /pricing，保持动态。',
      ].join('\n'),
    )
    process.exit(1)
  }
  console.log(
    `check-pricing-html: ${isPricingPrerendered(config) ? '定价页与清单一致，静态 HTML 只有加载态，不含金额与报价' : '定价页未预渲染，也没有生成静态页'}（${relative(process.cwd(), clientDir)}）`,
  )
}
