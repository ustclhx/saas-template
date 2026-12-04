import { readFileSync, writeFileSync } from 'node:fs'
import { isMain } from '../lib/is-main.mjs'

/**
 * IndexNow 提交（docs/analytics.md §6）。收录加速不是发布条件：未配置密钥时跳过，失败只告警，始终以 0 退出。
 *
 * 生产发布只提交这一版新增和内容改过的网址：部署前 `snapshot` 记下线上站点地图（地址与 lastmod），
 * 部署后 `changed` 读新的站点地图并对比。每次发版全量提交会让搜索引擎收到远超网址总数的重复提交；
 * IndexNow 要求只提交新增、更新或删除的网址（https://www.indexnow.org/faq）。`full` 全量提交只用于新站上线当天手动补交（growth:provision 的 indexnow 步骤）。
 */
const ENDPOINT = 'https://api.indexnow.org/indexnow'
const MAX_URLS = 10_000
/** 一次普通发版应为零或个位数；超过说明对比可能误判，截断防止又全量推 */
export const CHANGED_LIMIT = 50
const TIMEOUT = 20_000

const sitemapEntries = (xml) => ({
  index: /<sitemapindex\b/i.test(xml),
  entries: [...xml.matchAll(/<(?:url|sitemap)\b[^>]*>([\s\S]*?)<\/(?:url|sitemap)>/gi)]
    .map(([, body]) => ({
      loc: body.match(/<loc>\s*([^<\s]+)\s*<\/loc>/i)?.[1],
      lastmod: body.match(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/i)?.[1] ?? '',
    }))
    .filter((entry) => entry.loc),
})

/**
 * 读取本站站点地图（索引则展开本站子地图），返回 { 地址: lastmod }，没有 lastmod 的记为空串。
 * 只保留与 baseUrl 同源的地址；读取失败抛错。
 */
export async function readSitemap({ baseUrl, fetchImpl = fetch }) {
  const { origin } = new URL(baseUrl)
  const sameSite = (url) => URL.canParse(url) && new URL(url).origin === origin
  const read = async (url) => {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT) })
    if (!response.ok) throw new Error(`sitemap status ${response.status}`)
    return sitemapEntries(await response.text())
  }
  const root = await read(`${origin}/sitemap.xml`)
  const pages = root.index
    ? (
        await Promise.all(
          root.entries.filter((entry) => sameSite(entry.loc)).map((entry) => read(entry.loc)),
        )
      ).flatMap((child) => child.entries)
    : root.entries
  const map = {}
  for (const { loc, lastmod } of pages) if (sameSite(loc) && !(loc in map)) map[loc] = lastmod
  if (!Object.keys(map).length) throw new Error('sitemap has no URLs on this site')
  return map
}

/** 部署前后站点地图对比：新增的地址在前，lastmod 变了的在后，各自保持站点地图顺序 */
export function changedUrls(before, after) {
  const added = []
  const updated = []
  for (const [loc, lastmod] of Object.entries(after)) {
    if (!(loc in before)) added.push(loc)
    else if (before[loc] !== lastmod) updated.push(loc)
  }
  return { added, updated }
}

/** 页面是否可提交：200 且响应头与 meta robots 都没有 noindex（以线上页面的实际输出为准） */
async function indexable(url, fetchImpl) {
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(TIMEOUT),
    redirect: 'manual',
  })
  if (response.status !== 200) return false
  if (/noindex/i.test(response.headers.get('x-robots-tag') ?? '')) return false
  const html = await response.text()
  return ![...html.matchAll(/<meta\b[^>]*>/gi)].some(
    ([tag]) => /\bname=["']?robots["']?/i.test(tag) && /\bcontent=["'][^"']*noindex/i.test(tag),
  )
}

async function post({ origin, host, key, urlList, fetchImpl }) {
  const response = await fetchImpl(ENDPOINT, {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT),
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host, key, keyLocation: `${origin}/indexnow.txt`, urlList }),
  })
  if (!response.ok) throw new Error(`indexnow status ${response.status}`)
}

const warn = (write, host, error) =>
  // 不输出请求体，避免密钥进入日志。
  write(`warning: indexnow ${host}: ${error instanceof Error ? error.message : 'unknown'}`)

/** 全量提交站点地图中的本站地址：只用于新站上线当天手动补交，不在日常发版后运行 */
export async function submitIndexNow({ baseUrl, key, fetchImpl = fetch, write = console.error }) {
  if (!key) {
    write('indexnow: INDEXNOW_KEY not set, skipped')
    return { status: 'skipped' }
  }
  try {
    const { origin, host } = new URL(baseUrl)
    const urlList = Object.keys(await readSitemap({ baseUrl, fetchImpl })).slice(0, MAX_URLS)
    await post({ origin, host, key, urlList, fetchImpl })
    write(`indexnow: submitted ${urlList.length} URLs`)
    return { status: 'submitted', count: urlList.length }
  } catch (error) {
    write(`warning: indexnow failed: ${error instanceof Error ? error.message : 'unknown'}`)
    return { status: 'failed' }
  }
}

/** 部署前记下各站线上站点地图；某站读取失败只告警，部署后该站不提交 */
export async function snapshotSitemaps({ baseUrls, fetchImpl = fetch, write = console.error }) {
  const snapshot = {}
  for (const baseUrl of baseUrls) {
    const { origin, host } = new URL(baseUrl)
    try {
      snapshot[origin] = await readSitemap({ baseUrl, fetchImpl })
      write(`indexnow: ${host} snapshot ${Object.keys(snapshot[origin]).length} URLs`)
    } catch (error) {
      warn(write, host, error)
    }
  }
  return snapshot
}

/**
 * 部署后提交这一版新增和 lastmod 变化的地址。没有部署前快照时不提交（不退回全量）；
 * 候选逐个确认页面可索引（noindex、非 200 不提交），最多 limit 个，超出的在日志写明。
 */
export async function submitChanged({
  baseUrl,
  key,
  before,
  limit = CHANGED_LIMIT,
  fetchImpl = fetch,
  write = console.error,
}) {
  const { origin, host } = new URL(baseUrl)
  if (!key) {
    write(`indexnow: ${host} INDEXNOW_KEY not set, skipped`)
    return { status: 'skipped' }
  }
  if (!before) {
    write(`warning: indexnow ${host}: no pre-deploy sitemap snapshot, submitted 0 URLs`)
    return { status: 'skipped' }
  }
  try {
    const { added, updated } = changedUrls(before, await readSitemap({ baseUrl, fetchImpl }))
    const candidates = [...added, ...updated]
    const urlList = []
    const excluded = []
    for (const url of candidates) {
      if (urlList.length >= limit) break
      if (await indexable(url, fetchImpl)) urlList.push(url)
      else excluded.push(url)
    }
    const skipped = candidates.length - urlList.length - excluded.length
    const detail = `${added.length} new, ${updated.length} updated`
    if (excluded.length)
      write(`indexnow: ${host} excluded ${excluded.length} noindex or non-200 URLs`)
    if (skipped)
      write(
        `warning: indexnow ${host}: ${candidates.length} changed URLs exceed the limit of ${limit}, ` +
          `submitting the first ${limit} only; check whether sitemap lastmod changed unexpectedly`,
      )
    if (!urlList.length) {
      write(`indexnow: ${host} submitted 0 URLs (${detail})`)
      return { status: 'submitted', count: 0 }
    }
    await post({ origin, host, key, urlList, fetchImpl })
    write(`indexnow: ${host} submitted ${urlList.length} URLs (${detail})`)
    for (const url of urlList) write(`  ${url}`)
    return { status: 'submitted', count: urlList.length }
  } catch (error) {
    warn(write, host, error)
    return { status: 'failed' }
  }
}

/**
 * 用法：
 *   submit-indexnow.mjs snapshot <快照文件> <站点地址>...   部署前
 *   submit-indexnow.mjs changed <快照文件> <站点地址>...    部署后
 *   submit-indexnow.mjs full <站点地址>                     新站上线手动全量补交
 */
async function main([command, ...args]) {
  const key = process.env.INDEXNOW_KEY
  if (command === 'full') return submitIndexNow({ baseUrl: args[0], key })
  const [file, ...baseUrls] = args
  if (command === 'snapshot') {
    if (!key) return console.error('indexnow: INDEXNOW_KEY not set, snapshot skipped')
    writeFileSync(file, JSON.stringify(await snapshotSitemaps({ baseUrls })))
    return
  }
  if (command === 'changed') {
    let snapshot = {}
    try {
      snapshot = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      // 快照缺失按「没有部署前快照」处理，不退回全量
    }
    for (const baseUrl of baseUrls)
      await submitChanged({ baseUrl, key, before: snapshot[new URL(baseUrl).origin] })
    return
  }
  console.error('usage: submit-indexnow.mjs snapshot|changed <file> <url>... | full <url>')
  process.exitCode = 1
}

if (isMain(import.meta.url)) await main(process.argv.slice(2))
