import { setTimeout as sleep } from 'node:timers/promises'
import { isMain } from '../lib/is-main.mjs'
import { inspectPricingHtml } from './pricing-html.mjs'

/**
 * 发布后检查：不执行脚本，各语言的定价页 HTML 里都要看得到价格（openspec marketing-site「公开定价页」）。
 * 访问本身会让刚发布的实例读一次目录并写进共享缓存，之后的首个访客与爬虫直接看到价格。
 *
 * 用法：node scripts/deploy/check-pricing-html.mjs <站点地址> <目标提交>。只读，可以随时单独运行。
 * 开始和结束各读一次健康接口：线上不是目标提交时，页面上的价格证明不了这次发布，直接判失败。
 * 要查哪些语言入口、是收费还是只读的预告价格，也由健康接口给出；它明确说没有定价页才跳过，页面 404 一律算失败。
 * 每个入口最后打开的页面必须仍是它自己的语言；判断价格的规则与边界见 pricing-html.mjs。
 * 预发与生产流程在全部程序发布、健康检查与冒烟之后，用单独的任务运行它；自托管的同一检查在 deploy/selfhost/health.py。
 */

/** 读库失败后 60 秒内不再读（pricing-cache.server.ts 的 REFRESH_RETRY_MS），重试要跨过这段时间 */
const ATTEMPTS = 10
const RETRY_MS = 10_000
const MAX_REDIRECTS = 3
export const WRONG_VERSION = '线上已是别的版本，要重新发布目标提交'

/** 只跟随同一站点内的跳转：跳到别的站点，看到的就不是刚发布的程序 */
async function request(fetchImpl, baseUrl, path) {
  const { origin } = new URL(baseUrl)
  let url = new URL(path, baseUrl)
  // 地址来自健康接口：解析之后再核对，`//别的站点/…` 也拦得住
  if (url.origin !== origin) return { problem: '地址不在这个站点上' }
  for (let hops = 0; ; hops += 1) {
    const response = await fetchImpl(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
    const location = [301, 302, 303, 307, 308].includes(response.status)
      ? response.headers.get('location')
      : null
    if (!location)
      return { status: response.status, body: await response.text(), path: url.pathname }
    await response.body?.cancel()
    const next = new URL(location, url)
    if (next.origin !== origin) return { problem: '跳转到了别的站点' }
    if (hops >= MAX_REDIRECTS) return { problem: '跳转次数过多' }
    url = next
  }
}

/** 最终路径是否仍属于这个入口：语言前缀按各入口地址里最长匹配的那个算，默认语言没有前缀 */
function sameEntry(final, path, entries) {
  const prefix = (entry) => `${entry.toLowerCase().replace(/\/[^/]*\/?$/, '')}/`
  const owners = entries
    .map((entry) => prefix(entry.path))
    .filter((start) => `${final.toLowerCase()}/`.startsWith(start))
    .sort((a, b) => b.length - a.length)
  return owners[0] === prefix(path)
}

/** 返回 `{ skipped }`（跳过的原因）、`{ wrongVersion: true }` 或 `{ pages, problems }` */
export async function checkPricingHtml({
  baseUrl,
  sha,
  fetchImpl = fetch,
  attempts = ATTEMPTS,
  retryMs = RETRY_MS,
}) {
  // 各语言共用同一份目录，也共用这几次重试
  let left = attempts
  const settle = async (visit) => {
    for (;;) {
      let result
      try {
        result = await visit()
      } catch (error) {
        result = { problem: `打不开（${error instanceof Error ? error.name : '网络错误'}）` }
      }
      left -= 1
      if (!result.problem || left <= 0) return result
      await sleep(retryMs)
    }
  }
  /** 健康接口报告的版本与定价页地址；数据库不可达时它返回 503，版本照样在 */
  const health = async () => {
    const { body, status, problem } = await request(fetchImpl, baseUrl, '/api/health')
    if (problem) return { problem }
    let report
    try {
      report = JSON.parse(body)
    } catch {
      return { problem: `返回 ${status}，读不出版本` }
    }
    // 云端的响应总带 front（没有经过前置时为 null）；自托管没有前置，也就没有这一项
    const current =
      report?.version === sha && (!('front' in report) || report.front?.version === sha)
    if (!current) return { wrongVersion: true }
    const pages = report.pricing?.pages
    const valid =
      Array.isArray(pages) &&
      pages.every(({ path, lang }) => /^\/[a-z\d/-]*$/i.test(path) && /^[a-z\d-]+$/i.test(lang))
    return valid ? { pages } : { problem: '没有列出定价页地址' }
  }
  const page = async ({ path, lang, preview }, entries) => {
    const { body, status, problem, path: final } = await request(fetchImpl, baseUrl, path)
    if (problem) return { problem }
    if (status !== 200) return { problem: `返回 ${status}` }
    if (!sameEntry(final, path, entries)) return { problem: `跳转到了别的语言的页面 ${final}` }
    return inspectPricingHtml(body, lang, preview === true)
  }

  const start = await settle(health)
  if (start.wrongVersion) return start
  if (start.problem) return { pages: [], problems: [`/api/health：${start.problem}`] }
  const results = []
  for (const entry of start.pages) {
    left = Math.max(left, 1)
    results.push({ path: entry.path, ...(await settle(() => page(entry, start.pages))) })
  }
  left = Math.max(left, 3)
  const end = await settle(health)
  if (end.wrongVersion) return end
  const problems = results
    .filter(({ problem }) => problem)
    .map(({ path, problem }) => `${path}：${problem}`)
  if (end.problem) problems.push(`/api/health：${end.problem}`)
  const empty = results.filter((result) => result.empty)
  if (problems.length === 0 && empty.length === results.length)
    return {
      skipped:
        results.length === 0
          ? '健康接口说明没有定价页（关闭了计费且没开预告价格，或关闭了营销页）'
          : '正式目录里还没有带价格的公开套餐',
    }
  // 各语言出自同一份目录：有的有价、有的是空的，就是有的入口没更新
  if (empty.length < results.length)
    problems.push(...empty.map(({ path }) => `${path}：目录是空的，别的语言有价格`))
  const preview = start.pages.some((entry) => entry.preview === true)
  return { pages: start.pages.map(({ path }) => path), problems, ...(preview && { preview }) }
}

/** 失败时告诉发布的人：现在是什么状态、差什么、怎么查、怎么只重跑这一步 */
export function failureMessage(baseUrl, sha, { wrongVersion, problems = [], preview }, runId) {
  if (wrongVersion)
    return `${WRONG_VERSION}（${sha}）：这次没有核对到它的定价页，只重跑这一步没有用。`
  if (preview)
    return [
      '新版本已经全部发布并在运行，不会自动退回；只是预告价格页没通过检查：',
      ...problems.map((problem) => `  - ${problem}`),
      '打不开的，先看网站能不能访问，恢复后只重跑这一步；内容不对的，改好预告价格（apps/web/src/features/marketing/pricing-preview.project.ts）或页面后要重新发布。',
    ].join('\n')
  return [
    '新版本已经全部发布并在运行，不会自动退回；只是不执行脚本的访客和爬虫在定价页看不到价格：',
    ...problems.map((problem) => `  - ${problem}`),
    `先查：${new URL('/api/health', baseUrl)} 的 db.status 是不是 up；web 日志里有没有 pricing.database_unavailable（读库失败）或 pricing.cache_unavailable（共享缓存失败）；后台的公开套餐有没有价格。`,
    '修好后不用重新发布，只重跑这一步：',
    ...(runId ? [`  gh run rerun ${runId} --failed`] : []),
    `  或在仓库里运行 node scripts/deploy/check-pricing-html.mjs ${new URL(baseUrl).origin} ${sha}`,
  ].join('\n')
}

if (isMain(import.meta.url)) {
  const [baseUrl, sha] = process.argv.slice(2)
  if (!URL.canParse(baseUrl ?? '') || !/^[a-f\d]{40}$/.test(sha ?? '')) {
    console.error(
      '用法：node scripts/deploy/check-pricing-html.mjs <站点地址> <目标提交的 40 位编号>',
    )
    process.exit(2)
  }
  const result = await checkPricingHtml({ baseUrl, sha })
  if (result.skipped) console.log(`定价页价格检查：跳过，${result.skipped}`)
  else if (result.problems?.length === 0)
    console.log(
      `定价页价格检查：通过，不执行脚本也看得到${result.preview ? '预告价格，没有购买入口' : '价格'}（${result.pages.join('、')}）`,
    )
  else {
    const message = failureMessage(baseUrl, sha, result, process.env.GITHUB_RUN_ID)
    // GitHub 的标注要写在一行里
    if (process.env.GITHUB_ACTIONS) {
      const title = result.wrongVersion
        ? '线上不是目标版本'
        : result.preview
          ? '预告价格页没通过检查'
          : '定价页看不到价格'
      console.log(`::error title=${title}::${message.replaceAll('\n', '%0A')}`)
    }
    console.error(message)
    process.exitCode = 1
  }
}
