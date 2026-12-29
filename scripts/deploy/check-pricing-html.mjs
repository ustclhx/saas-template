import { setTimeout as sleep } from 'node:timers/promises'
import { isMain } from '../lib/is-main.mjs'

/**
 * 发布后检查：不执行脚本，各语言的定价页 HTML 里都要看得到价格（openspec marketing-site「公开定价页」）。
 * 访问本身会让刚发布的实例读一次目录并写进共享缓存，之后的首个访客与爬虫直接看到价格。
 *
 * 用法：node scripts/deploy/check-pricing-html.mjs <站点地址>。只读，可以随时单独运行。
 * 预发与生产流程在全部程序发布、健康检查与冒烟之后，用单独的任务运行它；自托管的同一检查在 deploy/selfhost/health.py。
 */

/** 读库失败后 60 秒内不再读（pricing-cache.server.ts 的 REFRESH_RETRY_MS），重试要跨过这段时间 */
const ATTEMPTS = 10
const RETRY_MS = 10_000

const attribute = (tag, name) =>
  new RegExp(`\\s${name}\\s*=\\s*["']?([^"'\\s>]*)`, 'i').exec(tag)?.[1]

const tags = (html, name) => html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? []

/** 去掉脚本、样式与注释后的页面文字 */
export const visibleText = (html) =>
  html
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, ' ')

/** 结构化数据里的全部报价金额，如 ['19.00', '190.00'] */
export function offerPrices(html) {
  const prices = []
  const collect = (value) => {
    if (value === null || typeof value !== 'object') return
    if (value['@type'] === 'Offer') prices.push(String(value.price))
    for (const item of Object.values(value)) collect(item)
  }
  for (const [, body] of html.matchAll(
    /<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/gi,
  )) {
    try {
      collect(JSON.parse(body))
    } catch {
      // 读不懂的数据里没有可核对的报价
    }
  }
  return prices
}

/** 页面文字里有没有这个金额；分隔符各语言不同（1,900.00、1.900,00），只比数字 */
function amountShown(text, price) {
  const digits = text.replace(/(?<=\d)[.,'’\s](?=\d)/g, '')
  const [whole, cents = ''] = price.split('.')
  const forms = [`${whole}${cents}`, ...(/^0*$/.test(cents) ? [whole] : [])]
  return new RegExp(`(?<!\\d)(?:${forms.join('|')})(?!\\d)`).test(digits)
}

/**
 * 一份定价页 HTML：`empty` 正式目录里还没有带价格的公开套餐；`problem` 看不到价格的原因；两者都没有就是通过。
 */
export function inspectPricingHtml(html) {
  const area = tags(html, 'section').find((tag) => attribute(tag, 'data-pricing-state'))
  const state = area && attribute(area, 'data-pricing-state')
  if (state && state !== 'ready') return { problem: '一直读不到正式目录，页面停在加载态' }
  if (area && attribute(area, 'data-pricing-plans') === '0') return { empty: true }
  const prices = offerPrices(html)
  if (prices.length === 0) return { problem: '有带价格的公开套餐，但结构化数据里没有报价' }
  const text = visibleText(html)
  const missing = prices.filter((price) => !amountShown(text, price))
  return missing.length > 0 ? { problem: `页面文字里看不到这些报价：${missing.join('、')}` } : {}
}

/** 页面自己列出的各语言地址（同一站点的），连同它本身 */
function localePages(html, url) {
  const pages = new Set([url.pathname])
  const canonical = tags(html, 'link').find((tag) => attribute(tag, 'rel') === 'canonical')
  const origin = canonical && new URL(attribute(canonical, 'href'), url).origin
  for (const tag of tags(html, 'link')) {
    if (attribute(tag, 'rel') !== 'alternate' || !attribute(tag, 'hreflang')) continue
    const page = new URL(attribute(tag, 'href'), url)
    if (page.origin === origin) pages.add(page.pathname)
  }
  return [...pages]
}

/** 返回 `{ skipped }`（跳过的原因）或 `{ pages, problems }` */
export async function checkPricingHtml({
  baseUrl,
  fetchImpl = fetch,
  attempts = ATTEMPTS,
  retryMs = RETRY_MS,
}) {
  const visit = async (path) => {
    const url = new URL(path, baseUrl)
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) })
      const html = await response.text()
      if (response.status === 404) return { missing: true }
      if (response.status !== 200) return { problem: `返回 ${response.status}` }
      return { html, ...inspectPricingHtml(html) }
    } catch (error) {
      return { problem: `打不开（${error instanceof Error ? error.name : '网络错误'}）` }
    }
  }
  // 各语言共用同一份目录，也共用这几次重试
  let left = attempts
  const settle = async (path) => {
    for (;;) {
      const result = await visit(path)
      left -= 1
      if (!result.problem || left <= 0) return result
      await sleep(retryMs)
    }
  }
  const first = await settle('/pricing')
  if (first.missing) return { skipped: '没有定价页（关闭了计费或营销页）' }
  if (first.empty) return { skipped: '正式目录里还没有带价格的公开套餐' }
  const problems = first.problem ? [`/pricing：${first.problem}`] : []
  const pages = first.html ? localePages(first.html, new URL('/pricing', baseUrl)) : ['/pricing']
  for (const path of pages.filter((page) => page !== '/pricing')) {
    left = Math.max(left, 1)
    const { problem, missing } = await settle(path)
    if (missing || problem) problems.push(`${path}：${missing ? '返回 404' : problem}`)
  }
  return { pages, problems }
}

/** 失败时告诉发布的人：现在是什么状态、差什么、怎么查、怎么只重跑这一步 */
export function failureMessage(baseUrl, problems, runId) {
  return [
    '新版本已经全部发布并在运行，不会自动退回；只是不执行脚本的访客和爬虫在定价页看不到价格：',
    ...problems.map((problem) => `  - ${problem}`),
    `先查：${new URL('/api/health', baseUrl)} 的 db.status 是不是 up；web 日志里有没有 pricing.database_unavailable（读库失败）或 pricing.cache_unavailable（共享缓存失败）；后台的公开套餐有没有价格。`,
    '修好后不用重新发布，只重跑这一步：',
    ...(runId ? [`  gh run rerun ${runId} --failed`] : []),
    `  或在仓库里运行 node scripts/deploy/check-pricing-html.mjs ${new URL(baseUrl).origin}`,
  ].join('\n')
}

if (isMain(import.meta.url)) {
  const [baseUrl] = process.argv.slice(2)
  if (!URL.canParse(baseUrl ?? '')) {
    console.error('用法：node scripts/deploy/check-pricing-html.mjs <站点地址>')
    process.exit(2)
  }
  const { skipped, pages, problems } = await checkPricingHtml({ baseUrl })
  if (skipped) console.log(`定价页价格检查：跳过，${skipped}`)
  else if (problems.length === 0)
    console.log(`定价页价格检查：通过，不执行脚本也看得到价格（${pages.join('、')}）`)
  else {
    const message = failureMessage(baseUrl, problems, process.env.GITHUB_RUN_ID)
    // GitHub 的标注要写在一行里
    if (process.env.GITHUB_ACTIONS)
      console.log(`::error title=定价页看不到价格::${message.replaceAll('\n', '%0A')}`)
    console.error(message)
    process.exitCode = 1
  }
}
