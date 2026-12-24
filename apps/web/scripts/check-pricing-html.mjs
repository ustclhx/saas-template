// 预渲染的定价页只能是加载态（openspec add-front-worker，marketing-site「营销页预渲染」）：
// 静态 HTML 会被缓存、被搜索引擎抓取，写进去的金额是构建时的示例价或过期价。
// 产物里出现可见金额、目录数据（金额、可买状态）或套餐报价就失败；
// 清单含定价页而某语言没有生成、或关闭计费后仍生成，也失败。
// 用法：node scripts/check-pricing-html.mjs [客户端产物目录]；Cloudflare 构建（dist/client）与自托管构建（.output/public）都执行。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { localePath } from '../src/features/i18n/locale-url.ts'
import { isPricingPrerendered } from '../src/features/marketing/prerender.ts'

const CURRENCY_CODE = 'USD|EUR|GBP|JPY|CNY|RMB|HKD|TWD|KRW|SGD|INR|AUD|CAD|BRL'
const VISIBLE_AMOUNT = new RegExp(
  `(?:\\p{Sc}|\\b(?:${CURRENCY_CODE}))\\s*\\d[\\d.,]*|\\d[\\d.,]*\\s*(?:\\p{Sc}|元|(?:${CURRENCY_CODE})\\b)`,
  'u',
)
/** 水合数据里的目录字段：金额与可买状态 */
const CATALOG_DATA = /["']?\b(?:amount|available)["']?\s*:\s*(?:-?\d|!0|!1|true|false)/
const OFFER_DATA = /"@type"\s*:\s*"(?:Product|Offer|AggregateOffer)"/

/** 一份定价页 HTML 里的问题；没有问题返回空数组 */
export function pricingHtmlProblems(html) {
  const problems = []
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    .map(([, body]) => body)
    .join('\n')
  // 注释直接去掉：React 会在相邻文字之间插入空注释，货币符号和数字可能被它隔开
  const text = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
  const amount = VISIBLE_AMOUNT.exec(text)
  if (amount) problems.push(`页面文字里有金额「${amount[0].trim()}」`)
  const data = CATALOG_DATA.exec(scripts)
  if (data) problems.push(`页面数据里有套餐目录「${data[0]}」`)
  if (OFFER_DATA.test(scripts)) problems.push('结构化数据里有套餐报价')
  return problems
}

/** 目录下全部定价页 HTML（含各语言、按站点分目录的产物），相对路径 */
function pricingFiles(dir) {
  return readdirSync(dir, { recursive: true })
    .map((file) => String(file).replaceAll('\\', '/'))
    .filter((file) => /(?:^|\/)pricing(?:\/index)?\.html$/.test(file))
    .sort()
}

export function checkPricingHtml(clientDir, config) {
  const files = pricingFiles(clientDir)
  if (!isPricingPrerendered(config))
    return files.map((file) => `${file}：定价页不在预渲染范围，却生成了静态页`)
  const { i18n } = config
  const locales = i18n.enabled ? i18n.locales : [i18n.defaultLocale]
  const missing = locales
    .map((locale) => localePath('/pricing', locale, i18n.defaultLocale).slice(1))
    .filter((path) => !files.includes(`${path}.html`) && !files.includes(`${path}/index.html`))
    .map((path) => `${path}.html：没有生成`)
  const problems = files.flatMap((file) =>
    pricingHtmlProblems(readFileSync(join(clientDir, file), 'utf8')).map(
      (problem) => `${file}：${problem}`,
    ),
  )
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
        'check-pricing-html: 预渲染的定价页必须只有加载态',
        ...problems.map((problem) => `  - ${problem}`),
        '修法：定价页在读到真实目录前显示加载态，取数用 features/marketing/pricing-loader.isomorphic.ts；',
        '页面还没有加载态的项目，先从 features/marketing/prerender.ts 的 PRERENDERED_PREFIXES 去掉 /pricing，保持动态。',
      ].join('\n'),
    )
    process.exit(1)
  }
  console.log(
    `check-pricing-html: ${isPricingPrerendered(config) ? '定价页静态 HTML 不含金额与报价' : '定价页未预渲染，跳过'}（${relative(process.cwd(), clientDir)}）`,
  )
}
