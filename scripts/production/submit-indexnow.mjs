import { readFileSync, writeFileSync } from 'node:fs'
import { isMain } from '../lib/is-main.mjs'
import { LEGACY, NAMED } from './html-entities.mjs'

/**
 * IndexNow 提交（docs/analytics.md §6）。收录加速不是发布条件：未配置密钥时跳过，失败只告警，始终以 0 退出。
 *
 * 生产发布只提交这一版新增和内容改过的网址：部署前 `snapshot` 记下线上站点地图（子地图清单、地址与 lastmod），
 * 部署后 `changed` 读新的站点地图并对比。每次发版全量提交会让必应收到远超网址总数的重复提交，
 * 必应建议避免批量提交。`full` 全量提交只用于新站上线当天手动补交（growth:provision 的 indexnow 步骤）。
 * 对比依赖两侧站点地图都完整：任何一侧无法确认完整时该站不提交（宁可不推，不能把旧地址当新增推出去）。
 */
const ENDPOINT = 'https://api.indexnow.org/indexnow'
const MAX_URLS = 10_000
/** 一次普通发版应为零或个位数；超过说明对比可能误判，截断防止又全量推 */
export const CHANGED_LIMIT = 50
/** 每站读图与逐页确认的总时限，超过就只提交已确认的地址 */
export const SITE_BUDGET_MS = 90_000
const TIMEOUT = 20_000
const CONCURRENCY = 5

class StepError extends Error {
  constructor(step, message) {
    super(message)
    this.step = step
  }
}

/**
 * 超时信号用普通计时器：Node 的 AbortSignal.timeout 不会让进程等它，挂起的请求可能永远等不到中止。
 * 每个入口用自己的一组计时器，结束时统一清掉，不拖延进程退出。
 */
function timers() {
  const pending = new Set()
  return {
    signal(ms) {
      const controller = new AbortController()
      const timer = setTimeout(
        () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
        ms,
      )
      pending.add(timer)
      return controller.signal
    },
    clear() {
      for (const timer of pending) clearTimeout(timer)
      pending.clear()
    },
  }
}

const reason = (error) =>
  error instanceof StepError
    ? `${error.step}: ${error.message}`
    : error instanceof Error
      ? error.name === 'TimeoutError' || error.name === 'AbortError'
        ? 'timed out'
        : error.message
      : 'unknown'

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const XML_REFERENCE = /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/y
const xmlChar = (code) =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff)

/**
 * 按 XML 1.0 规则解码文本或属性值：& 只能开始 5 个预定义实体或合法的数字字符引用，
 * 不允许出现 XML 不接受的字符；任何不符抛错。
 */
function decodeXml(text) {
  let out = ''
  let position = 0
  for (let index = text.indexOf('&'); index !== -1; index = text.indexOf('&', position)) {
    out += text.slice(position, index)
    XML_REFERENCE.lastIndex = index
    const match = XML_REFERENCE.exec(text)
    if (!match) throw new Error(`invalid character reference ${text.slice(index, index + 12)}`)
    const [raw, hex, decimal, named] = match
    if (named) out += XML_ENTITIES[named]
    else {
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal)
      if (!xmlChar(code)) throw new Error(`invalid character reference ${raw}`)
      out += String.fromCodePoint(code)
    }
    position = index + raw.length
  }
  out += text.slice(position)
  for (const char of out)
    if (!xmlChar(char.codePointAt(0))) throw new Error('contains a character XML does not allow')
  return out
}

const LASTMOD =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2})))?$/

/** lastmod 是否为真实存在的日历日期（W3C Datetime 的日期或带时区的时间戳） */
export function validLastmod(value) {
  const match = LASTMOD.exec(value)
  if (!match) return false
  const [
    ,
    year,
    month,
    day,
    hour = '0',
    minute = '0',
    second = '0',
    zoneHour = '0',
    zoneMinute = '0',
  ] = match.map((part) => part ?? undefined)
  const days = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()
  return (
    Number(month) >= 1 &&
    Number(month) <= 12 &&
    Number(day) >= 1 &&
    Number(day) <= days &&
    Number(hour) <= 23 &&
    Number(minute) <= 59 &&
    Number(second) <= 59 &&
    Number(zoneHour) <= 23 &&
    Number(zoneMinute) <= 59
  )
}

const TOKEN =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)|</y
const ATTRIBUTE = /\s+([^\s=/>]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/g

/** 严格解析 XML 为元素树：标签必须成对且层级正确，只有一个根，根外不得有文本；任何不符抛错 */
export function parseXml(xml) {
  const top = { name: '#document', children: [], text: '' }
  const stack = [top]
  let root
  let position = 0
  while (position < xml.length) {
    TOKEN.lastIndex = position
    const match = TOKEN.exec(xml)
    if (!match) throw new Error('malformed markup')
    position = TOKEN.lastIndex
    const [raw, cdata, closing, name, attrs, selfClosing, text] = match
    const current = stack.at(-1)
    if (raw.startsWith('<!--') || raw.startsWith('<?')) continue
    if (cdata !== undefined || text !== undefined) {
      if (text?.includes(']]>')) throw new Error('text contains ]]>')
      const value = cdata ?? decodeXml(text)
      if (current === top) {
        if (value.trim()) throw new Error('text outside the root element')
      } else current.text += value
      continue
    }
    if (!name) throw new Error('malformed markup')
    if (closing && (attrs || selfClosing)) throw new Error(`closing tag </${name}> has attributes`)
    const seen = new Set()
    for (const [, attr, double, single] of (attrs ?? '').matchAll(ATTRIBUTE)) {
      if (seen.has(attr)) throw new Error(`<${name}> repeats attribute ${attr}`)
      seen.add(attr)
      decodeXml(double ?? single)
    }
    if (closing) {
      if (current.name !== name) throw new Error(`unexpected </${name}>`)
      stack.pop()
      continue
    }
    if (current === top && root) throw new Error('more than one root element')
    const element = { name, children: [], text: '' }
    current.children.push(element)
    if (current === top) root = element
    if (!selfClosing) stack.push(element)
  }
  if (stack.length !== 1) throw new Error(`<${stack.at(-1).name}> is not closed`)
  if (!root) throw new Error('no root element')
  return root
}

const local = (name) => name.split(':').at(-1)
const absolute = (value) => {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  return /^https?:$/.test(url.protocol) ? url : undefined
}

/**
 * 解析并校验一份站点地图：expect 为 'urlset'（子地图）或 'any'（根）。
 * urlset 至少一条 <url>，每条恰好一个绝对网址的 <loc>、最多一个合法日期的 <lastmod>；
 * sitemapindex 至少一条 <sitemap>，每条恰好一个绝对网址的 <loc>。HTTP 200 的错误页、截断、空图都会被拒绝。
 */
export function parseSitemap(xml, source, expect = 'any') {
  let root
  try {
    root = parseXml(xml)
  } catch (error) {
    throw new Error(`${source} is not a complete sitemap (${error.message})`)
  }
  const kind = root.name
  if (kind !== 'urlset' && (kind !== 'sitemapindex' || expect === 'urlset'))
    throw new Error(`${source} is not a ${expect === 'urlset' ? 'urlset' : 'sitemap'} (<${kind}>)`)
  const item = kind === 'urlset' ? 'url' : 'sitemap'
  if (root.text.trim()) throw new Error(`${source} has stray text`)
  if (!root.children.length) throw new Error(`${source} is empty`)
  const entries = root.children.map((entry, index) => {
    const where = `${source} entry ${index + 1}`
    if (entry.name !== item) throw new Error(`${where} is <${entry.name}>, expected <${item}>`)
    if (entry.text.trim()) throw new Error(`${where} has stray text`)
    const locs = entry.children.filter((child) => child.name === 'loc')
    const lastmods = entry.children.filter((child) => child.name === 'lastmod')
    if (locs.length !== 1 || lastmods.length > 1)
      throw new Error(`${where} needs exactly one <loc>`)
    for (const leaf of [...locs, ...lastmods])
      if (leaf.children.length) throw new Error(`${where} <${leaf.name}> has child elements`)
    const loc = locs[0].text.trim()
    if (!absolute(loc)) throw new Error(`${where} <loc> is not an absolute URL`)
    const lastmod = lastmods[0]?.text.trim() ?? ''
    if (lastmod && !validLastmod(lastmod)) throw new Error(`${where} <lastmod> is not a date`)
    if (entry.children.some((child) => local(child.name) === 'loc' && child.name !== 'loc'))
      throw new Error(`${where} has an unexpected <loc>`)
    return { loc, lastmod }
  })
  return { index: kind === 'sitemapindex', entries }
}

/**
 * 读取本站站点地图（索引则展开本站全部子地图，子地图必须是 urlset），返回 { children, urls }：
 * children 为本站子地图地址（排序去重），urls 为 { 地址: lastmod }，没有 lastmod 的记为空串。
 * 根或任一本站子地图读取失败、不完整，整体抛错并写明是哪一份。
 */
export async function readSitemap({ baseUrl, fetchImpl = fetch, signal }) {
  const { origin } = new URL(baseUrl)
  const sameSite = (url) => absolute(url)?.origin === origin
  const read = async (url, expect) => {
    const path = new URL(url).pathname
    const response = await fetchImpl(url, { signal: signal ?? AbortSignal.timeout(TIMEOUT) })
    // 只认 200：206 等部分内容或其他成功状态都可能是不完整的地图
    if (response.status !== 200) throw new Error(`${path} status ${response.status}`)
    return parseSitemap(await response.text(), path, expect)
  }
  const root = await read(`${origin}/sitemap.xml`, 'any')
  const children = root.index
    ? [...new Set(root.entries.map((entry) => entry.loc).filter(sameSite))].sort()
    : []
  if (root.index && !children.length)
    throw new Error('sitemap index lists no sitemaps on this site')
  const pages = root.index
    ? (await Promise.all(children.map((child) => read(child, 'urlset')))).flatMap(
        (child) => child.entries,
      )
    : root.entries
  const urls = {}
  for (const { loc, lastmod } of pages) if (sameSite(loc) && !(loc in urls)) urls[loc] = lastmod
  const problem = snapshotProblem({ children, urls }, origin)
  if (problem) throw new Error(problem)
  return { children, urls }
}

const plainObject = (value) =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype

/**
 * 站点地图快照的统一校验入口：部署前快照（读自文件）和部署后读到的站点地图都经过这里。
 * 返回问题描述，没有问题返回空串。任何一处不符合预期（类型、同源、去重、日期、条目数为 0）都算问题。
 */
export function snapshotProblem(value, origin) {
  if (!plainObject(value)) return 'not an object'
  const { children, urls } = value
  if (!Array.isArray(children)) return 'children is not a list'
  if (children.some((child) => typeof child !== 'string' || absolute(child)?.origin !== origin))
    return 'children has an entry that is not a sitemap URL on this site'
  if (new Set(children).size !== children.length) return 'children has duplicates'
  if (children.some((child, index) => index > 0 && children[index - 1] > child))
    return 'children is not sorted'
  if (!plainObject(urls)) return 'urls is not an object'
  const entries = Object.entries(urls)
  if (!entries.length) return 'urls is empty'
  for (const [loc, lastmod] of entries) {
    if (absolute(loc)?.origin !== origin)
      return `urls has an entry that is not a URL on this site: ${loc.slice(0, 80)}`
    if (typeof lastmod !== 'string' || (lastmod && !validLastmod(lastmod)))
      return `urls has an invalid lastmod for ${loc}`
  }
  return ''
}

/**
 * 部署前后站点地图对比：新增的地址在前，lastmod 变了的在后，各自保持站点地图顺序。
 * lastmod 只在两侧都有日期且不同时算改动；空与有日期互换是输出口径变化，不代表内容改了。
 */
export function changedUrls(before, after) {
  const added = []
  const updated = []
  for (const [loc, lastmod] of Object.entries(after)) {
    if (!(loc in before)) added.push(loc)
    else if (before[loc] && lastmod && before[loc] !== lastmod) updated.push(loc)
  }
  return { added, updated }
}

/**
 * 按 HTML 规范解码属性值里的字符引用：数字引用（0、代理区和超出范围的换成 U+FFFD），
 * 完整的命名引用表（含 &Tab; 等），以及可省略分号的旧式引用；属性里旧式引用后面紧跟字母、数字或 = 时不解码。
 */
export function decodeHtml(value) {
  return value.replace(
    /&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([A-Za-z][A-Za-z0-9]*)(;?))/g,
    (raw, hex, decimal, name, semicolon, offset) => {
      if (hex !== undefined || decimal !== undefined) {
        const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal)
        return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
          ? '�'
          : String.fromCodePoint(code)
      }
      if (semicolon && Object.hasOwn(NAMED, name)) return NAMED[name]
      const legacy = LEGACY_BY_LENGTH.find((candidate) => name.startsWith(candidate))
      if (!legacy) return raw
      const next =
        name.length > legacy.length ? name[legacy.length] : semicolon || value[offset + raw.length]
      if (next !== undefined && /[A-Za-z0-9=]/.test(next)) return raw
      return NAMED[legacy] + raw.slice(1 + legacy.length)
    },
  )
}
const LEGACY_BY_LENGTH = [...LEGACY].sort((a, b) => b.length - a.length)

/** 读取 HTML 标签的全部属性：引号内可含 >，值解码字符引用，属性名转小写；同名取第一个（与浏览器一致） */
function attributes(tag) {
  const attrs = {}
  const pattern = /([^\s"'=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  for (const [, name, double, single, bare] of tag.replace(/^<meta/i, '').matchAll(pattern)) {
    const key = name.toLowerCase()
    if (!(key in attrs)) attrs[key] = decodeHtml(double ?? single ?? bare ?? '')
  }
  return attrs
}

/** 页面 HTML 是否带 robots noindex（name 为 robots、bingbot 或 googlebot） */
export function hasNoindexMeta(html) {
  return [...html.matchAll(/<meta\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)].some(([tag]) => {
    const { name = '', content = '' } = attributes(tag)
    return (
      /^(robots|bingbot|googlebot)$/i.test(name.trim()) &&
      /(^|[\s,])noindex($|[\s,])/i.test(content.trim())
    )
  })
}

/** 页面是否可提交：200 且响应头与 meta robots 都没有 noindex（以线上页面的实际输出为准） */
async function indexable(url, fetchImpl, signal) {
  const response = await fetchImpl(url, { signal, redirect: 'manual' })
  if (response.status !== 200) return false
  if (/\bnoindex\b/i.test(response.headers.get('x-robots-tag') ?? '')) return false
  return !hasNoindexMeta(await response.text())
}

async function post({ origin, host, key, urlList, fetchImpl, signal }) {
  let response
  try {
    response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      signal: signal ?? AbortSignal.timeout(TIMEOUT),
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host, key, keyLocation: `${origin}/indexnow.txt`, urlList }),
    })
  } catch (error) {
    // 请求已发出但没等到回复：对方可能收到了，结果未知
    throw new StepError('submit', `no response (${reason(error)}), result unknown`)
  }
  if (!response.ok) throw new StepError('submit', `indexnow status ${response.status}`)
}

/** 全量提交站点地图中的本站地址：只用于新站上线当天手动补交，不在日常发版后运行 */
export async function submitIndexNow({ baseUrl, key, fetchImpl = fetch, write = console.error }) {
  if (!key) {
    write('indexnow: INDEXNOW_KEY not set, skipped')
    return { status: 'skipped' }
  }
  try {
    const { origin, host } = new URL(baseUrl)
    const { urls } = await readSitemap({ baseUrl, fetchImpl })
    const urlList = Object.keys(urls).slice(0, MAX_URLS)
    await post({ origin, host, key, urlList, fetchImpl })
    write(`indexnow: submitted ${urlList.length} URLs`)
    return { status: 'submitted', count: urlList.length }
  } catch (error) {
    // 不输出请求体，避免密钥进入日志。
    write(`warning: indexnow failed: ${error instanceof StepError ? error.message : reason(error)}`)
    return { status: 'failed' }
  }
}

/** 部署前记下各站线上站点地图；某站读取失败或不完整只告警，部署后该站不提交 */
export async function snapshotSitemaps({ baseUrls, fetchImpl = fetch, write = console.error }) {
  const snapshot = {}
  for (const baseUrl of baseUrls) {
    const { origin, host } = new URL(baseUrl)
    try {
      snapshot[origin] = await readSitemap({ baseUrl, fetchImpl })
      write(
        `indexnow: ${host} snapshot ${Object.keys(snapshot[origin].urls).length} URLs in ${snapshot[origin].children.length || 1} sitemaps`,
      )
    } catch (error) {
      write(
        `warning: indexnow ${host}: snapshot failed (${reason(error)}); this site will submit 0 URLs after deploy`,
      )
    }
  }
  return snapshot
}

/**
 * 部署后提交这一版新增和 lastmod 变化的地址。没有完整的部署前快照、部署后站点地图不完整、
 * 或子地图清单变了时不提交（不退回全量）；候选并发确认页面可索引（noindex、非 200 不提交），
 * 最多 limit 个，整站耗时不超过 budgetMs。每站固定输出一行 `indexnow: <域名> result: ...`。
 */
export async function submitChanged({
  baseUrl,
  key,
  before,
  limit = CHANGED_LIMIT,
  budgetMs = SITE_BUDGET_MS,
  fetchImpl = fetch,
  write = console.error,
}) {
  const { origin, host } = new URL(baseUrl)
  const result = (status, count, detail) => {
    const counted = status === 'unknown' ? 'submission result unknown' : `submitted ${count} URLs`
    write(
      `${status === 'submitted' ? '' : 'warning: '}indexnow: ${host} result: ${counted}${detail ? ` (${detail})` : ''}`,
    )
    return { status, count }
  }
  if (!key) return result('skipped', 0, 'INDEXNOW_KEY not set')
  if (before === undefined)
    return result(
      'skipped',
      0,
      'snapshot: no pre-deploy sitemap snapshot, not falling back to full submission',
    )
  const beforeProblem = snapshotProblem(before, origin)
  if (beforeProblem)
    return result('skipped', 0, `snapshot: pre-deploy snapshot is invalid (${beforeProblem})`)

  // 读图、逐页确认和发送共用一个截止时间；逐页确认给发送留出 sendReserve
  const deadline = Date.now() + budgetMs
  const sendReserve = Math.min(TIMEOUT, budgetMs / 3)
  const checkDeadline = deadline - sendReserve
  const clock = timers()
  const signal = (until = deadline) =>
    clock.signal(Math.max(1, Math.min(TIMEOUT, until - Date.now())))
  try {
    return await compareAndSubmit()
  } finally {
    clock.clear()
  }
  async function compareAndSubmit() {
    let after
    try {
      after = await readSitemap({ baseUrl, fetchImpl, signal: signal() })
    } catch (error) {
      return result('failed', 0, `read-after-deploy: ${reason(error)}`)
    }
    if (
      after.children.length !== before.children.length ||
      after.children.some((child, index) => child !== before.children[index])
    )
      return result(
        'skipped',
        0,
        `compare: sitemap list changed (${before.children.length} -> ${after.children.length} sitemaps), cannot tell new pages from a broken snapshot`,
      )

    const { added, updated } = changedUrls(before.urls, after.urls)
    const candidates = [...added, ...updated]
    const urlList = []
    let excluded = 0
    let unchecked = 0
    let next = 0
    let outOfTime = false
    // 并发确认，凑够 limit 或到时限就停；保持候选顺序
    const checked = new Array(candidates.length)
    const worker = async () => {
      while (next < candidates.length) {
        if (Date.now() >= checkDeadline) {
          outOfTime = true
          return
        }
        if (checked.filter((state) => state === 'ok').length >= limit) return
        const index = next++
        try {
          checked[index] = (await indexable(candidates[index], fetchImpl, signal(checkDeadline)))
            ? 'ok'
            : 'excluded'
        } catch {
          checked[index] = 'unchecked'
        }
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker))
    for (const [index, state] of checked.entries()) {
      if (state === 'ok' && urlList.length < limit) urlList.push(candidates[index])
      else if (state === 'excluded') excluded++
      else if (state === 'unchecked') unchecked++
    }
    const notReached = candidates.length - checked.filter(Boolean).length
    const notes = [`${added.length} new, ${updated.length} updated`]
    if (excluded) notes.push(`${excluded} noindex or non-200 excluded`)
    if (unchecked) notes.push(`${unchecked} could not be checked`)
    if (outOfTime)
      notes.push(
        `check-pages: time budget of ${budgetMs / 1000}s used up, ${notReached} not checked`,
      )
    if (candidates.length > limit && urlList.length === limit)
      write(
        `warning: indexnow ${host}: ${candidates.length} changed URLs exceed the limit of ${limit}, ` +
          `submitting the first ${limit} only; check whether sitemap lastmod changed unexpectedly`,
      )
    if (!urlList.length) return result(outOfTime ? 'failed' : 'submitted', 0, notes.join('; '))
    if (Date.now() >= deadline)
      return result(
        'failed',
        0,
        [...notes, 'submit: time budget used up before sending'].join('; '),
      )
    try {
      await post({ origin, host, key, urlList, fetchImpl, signal: signal() })
    } catch (error) {
      const unknown = /result unknown/.test(error.message)
      return result(unknown ? 'unknown' : 'failed', 0, [...notes, reason(error)].join('; '))
    }
    for (const url of urlList) write(`  ${url}`)
    return result(outOfTime ? 'failed' : 'submitted', urlList.length, notes.join('; '))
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
      // 快照缺失或损坏按「没有完整快照」处理，不退回全量
    }
    for (const baseUrl of baseUrls)
      await submitChanged({ baseUrl, key, before: snapshot?.[new URL(baseUrl).origin] })
    return
  }
  console.error('usage: submit-indexnow.mjs snapshot|changed <file> <url>... | full <url>')
  process.exitCode = 1
}

if (isMain(import.meta.url)) await main(process.argv.slice(2))
