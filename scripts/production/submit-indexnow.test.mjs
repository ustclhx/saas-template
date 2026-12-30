import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  changedUrls,
  decodeHtml,
  hasNoindexMeta,
  parseSitemap,
  snapshotProblem,
  snapshotSitemaps,
  submitChanged,
  validLastmod,
} from './submit-indexnow.mjs'

const SITE = 'https://own.example'
const url = (path, lastmod) =>
  `<url><loc>${SITE}${path}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`
const urlset = (...entries) => `<?xml version="1.0"?><urlset>${entries.join('')}</urlset>`

/**
 * 假站点：sitemap.xml 为索引，列出 children 里的子地图（另加一个他站子地图）；
 * maps 为子地图路径到内容（字符串）或 [状态码, 内容]；其余路径返回页面，noindex 的带 meta robots。
 */
function site({
  maps,
  children = Object.keys(maps),
  noindex = [],
  headerNoindex = [],
  missing = [],
  post = 200,
  delay = 0,
}) {
  const posts = []
  const pages = []
  const fetchImpl = async (input, init) => {
    const { origin, pathname } = new URL(input)
    if (init?.method === 'POST') {
      posts.push(JSON.parse(init.body))
      if (post === 'hang')
        await new Promise((_, reject) => {
          // 真实请求挂起时连接会让进程保持运行；AbortSignal.timeout 的计时器不会，这里用计时器代替连接
          const alive = setTimeout(() => {}, 60_000)
          const fail = () => {
            clearTimeout(alive)
            reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))
          }
          if (init.signal?.aborted) fail()
          init.signal?.addEventListener('abort', fail)
        })
      return new Response('', { status: post })
    }
    if (origin !== SITE) throw new Error(`fetched other site ${input}`)
    if (pathname === '/sitemap.xml')
      return new Response(
        `<sitemapindex>${children.map((path) => `<sitemap><loc>${SITE}${path}</loc></sitemap>`).join('')}<sitemap><loc>https://other.example/sitemap/en.xml</loc></sitemap></sitemapindex>`,
      )
    if (pathname in maps) {
      const [status, body] = Array.isArray(maps[pathname]) ? maps[pathname] : [200, maps[pathname]]
      return new Response(body, { status })
    }
    pages.push(pathname)
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    if (missing.includes(pathname)) return new Response('', { status: 404 })
    const meta = noindex.includes(pathname) ? '<meta name="robots" content="noindex, follow">' : ''
    return new Response(`<html><head>${meta}</head></html>`, {
      headers: headerNoindex.includes(pathname) ? { 'x-robots-tag': 'noindex' } : {},
    })
  }
  return { fetchImpl, posts, pages }
}

const snapshot = async (fetchImpl) => {
  const lines = []
  const result = await snapshotSitemaps({
    baseUrls: [SITE],
    fetchImpl,
    write: (line) => lines.push(line),
  })
  return { before: result[SITE], log: lines.join('\n') }
}

const run = async (options) => {
  const lines = []
  const result = await submitChanged({
    baseUrl: SITE,
    key: 'secret-key',
    write: (line) => lines.push(line),
    ...options,
  })
  const log = lines.join('\n')
  // 每站恰好一行结果，且不泄露密钥
  assert.equal(log.match(/indexnow: own\.example result: /g)?.length, 1, log)
  assert.equal(log.includes('secret-key'), false)
  return { result, log }
}

test('changedUrls: new, lastmod-changed and newly dated URLs (last); unchanged and date->blank left out', () => {
  assert.deepEqual(
    changedUrls(
      { a: '2026-11-01', d: '', b: '2026-11-01', c: '', e: '2026-11-01', gone: '' },
      { a: '2026-11-01', d: '2026-12-01', b: '2026-12-04', c: '', e: '', new: '' },
    ),
    { added: ['new'], updated: ['b', 'd'] },
  )
})

test('a fix-only release with an unchanged sitemap submits nothing', async () => {
  const { fetchImpl, posts } = site({
    maps: { '/en.xml': urlset(url('/a', '2026-11-01'), url('/b')) },
  })
  const { before } = await snapshot(fetchImpl)
  const { result, log } = await run({ before, fetchImpl })
  assert.deepEqual(result, { status: 'submitted', count: 0 })
  assert.equal(posts.length, 0)
  assert.match(log, /result: submitted 0 URLs \(0 new, 0 updated\)/)
})

test('a sitemap that starts emitting lastmod is submitted once, capped, and not again', async () => {
  const paths = Array.from({ length: 60 }, (_, i) => `/p${i}`)
  const undated = site({ maps: { '/en.xml': urlset(...paths.map((path) => url(path))) } })
  const dated = site({
    maps: { '/en.xml': urlset(...paths.map((path) => url(path, '2026-12-01'))) },
  })
  const { before } = await snapshot(undated.fetchImpl)
  const first = await run({ before, fetchImpl: dated.fetchImpl })
  assert.deepEqual(first.result, { status: 'submitted', count: 50 })
  assert.match(first.log, /10 changed URLs exceed the limit of 50 and are left out/)
  // 超出的地址以后不会自动补交，告警要写明这一点和手动补交的命令
  assert.match(first.log, /they will not be submitted by later releases/)
  assert.ok(first.log.includes(`submit-indexnow.mjs full ${SITE} `))
  // 下一版对比的两侧都有日期：不再提交
  const next = await snapshot(dated.fetchImpl)
  const second = await run({ before: next.before, fetchImpl: dated.fetchImpl })
  assert.deepEqual(second.result, { status: 'submitted', count: 0 })
  assert.equal(dated.posts.length, 1)
  // 日期消失（如回滚）不提交
  const back = await run({ before: next.before, fetchImpl: undated.fetchImpl })
  assert.deepEqual(back.result, { status: 'submitted', count: 0 })
  assert.equal(undated.posts.length, 0)
})

test('submits new and updated pages, excluding noindex and non-200 pages', async () => {
  const { fetchImpl, posts } = site({
    maps: {
      '/en.xml': urlset(
        url('/a', '2026-11-01'),
        url('/b', '2026-12-04'),
        url('/new'),
        url('/pair/ox-and-dragon'),
        url('/tarot-feelings/ten-of-swords'),
        url('/moved'),
      ),
    },
    noindex: ['/pair/ox-and-dragon'],
    headerNoindex: ['/tarot-feelings/ten-of-swords'],
    missing: ['/moved'],
  })
  const before = {
    children: [`${SITE}/en.xml`],
    urls: { [`${SITE}/a`]: '2026-11-01', [`${SITE}/b`]: '2026-11-01' },
  }
  const { result, log } = await run({ before, fetchImpl })
  assert.deepEqual(result, { status: 'submitted', count: 2 })
  assert.deepEqual(posts, [
    {
      host: 'own.example',
      key: 'secret-key',
      keyLocation: `${SITE}/secret-key.txt`,
      urlList: [`${SITE}/new`, `${SITE}/b`],
    },
  ])
  assert.match(log, /result: submitted 2 URLs \(4 new, 1 updated; 3 noindex or non-200 excluded\)/)
})

test('noindex meta is read as HTML attributes, whatever the spacing and quoting', () => {
  for (const tag of [
    '<meta name="robots" content="noindex, follow">',
    '<meta name = "robots" content = "noindex">',
    "<meta content='noindex' name='robots'>",
    '<meta name=robots content=noindex>',
    '<META NAME="Robots" CONTENT="NOINDEX">',
    '<meta name="bingbot" content="noindex">',
  ])
    assert.equal(hasNoindexMeta(`<head>${tag}</head>`), true, tag)
  for (const tag of [
    '<meta name="robots" content="index, follow">',
    '<meta name="description" content="noindex is discussed here">',
    '<meta property="og:title" content="noindex">',
  ])
    assert.equal(hasNoindexMeta(`<head>${tag}</head>`), false, tag)
})

test('caps the submission at the limit and says so in the log', async () => {
  const entries = Array.from({ length: 8 }, (_, i) => url(`/p${i}`, '2026-12-04'))
  const { fetchImpl, posts } = site({ maps: { '/en.xml': urlset(...entries) } })
  const before = { children: [`${SITE}/en.xml`], urls: { [`${SITE}/p0`]: '2026-11-01' } }
  const { result, log } = await run({ before, limit: 3, fetchImpl })
  assert.deepEqual(result, { status: 'submitted', count: 3 })
  assert.deepEqual(posts[0].urlList, [`${SITE}/p1`, `${SITE}/p2`, `${SITE}/p3`])
  assert.match(log, /5 changed URLs exceed the limit of 3 and are left out/)
})

test('warns about the limit only when URLs are really left out', async () => {
  const release = (count, noindex = []) => {
    const paths = Array.from({ length: count }, (_, i) => `/p${i}`)
    const { fetchImpl, posts } = site({
      maps: { '/en.xml': urlset(...paths.map((path) => url(path))) },
      noindex,
    })
    const before = { children: [`${SITE}/en.xml`], urls: { [`${SITE}/old`]: '' } }
    return run({ before, fetchImpl }).then((outcome) => ({ ...outcome, posts }))
  }
  // 恰好 50 个；51 个里 1 个 noindex、其余 50 个全部提交：都没有剩余，不提示补交
  for (const { result, log, posts } of [await release(50), await release(51, ['/p0'])]) {
    assert.deepEqual(result, { status: 'submitted', count: 50 })
    assert.equal(posts[0].urlList.length, 50)
    assert.doesNotMatch(log, /exceed the limit|submit-indexnow\.mjs full/)
  }
  const over = await release(51)
  assert.deepEqual(over.result, { status: 'submitted', count: 50 })
  assert.match(over.log, / 1 changed URLs exceed the limit of 50 and are left out/)
})

test('no limit warning when nothing was submitted: rejected, or out of time before sending', async (t) => {
  const maps = { '/en.xml': urlset(...Array.from({ length: 51 }, (_, i) => url(`/p${i}`))) }
  const before = { children: [`${SITE}/en.xml`], urls: { [`${SITE}/old`]: '' } }
  const noWarning = /exceed the limit|submit-indexnow\.mjs full/

  const rejected = await run({ before, fetchImpl: site({ maps, post: 500 }).fetchImpl })
  assert.deepEqual(rejected.result, { status: 'failed', count: 0 })
  assert.match(rejected.log, /submitted 0 URLs \(.*submit: indexnow status 500\)/)
  assert.doesNotMatch(rejected.log, noWarning)

  // 第 50 个页面开始确认时把时钟拨过截止时间：已凑满 50 个，但来不及发送
  const realNow = Date.now
  let offset = 0
  t.mock.method(Date, 'now', () => realNow() + offset)
  const { fetchImpl, posts, pages } = site({ maps })
  const late = await run({
    before,
    fetchImpl: async (...args) => {
      const response = await fetchImpl(...args)
      if (pages.length >= 50) offset = 600_000
      return response
    },
  })
  assert.deepEqual(late.result, { status: 'failed', count: 0 })
  assert.equal(posts.length, 0)
  assert.match(late.log, /submit: time budget used up before sending/)
  assert.doesNotMatch(late.log, noWarning)
})

test('sitemaps that are not complete XML are rejected', () => {
  assert.throws(
    () => parseSitemap('<!doctype html><html>error</html>', '/en.xml'),
    /not a complete sitemap/,
  )
  assert.throws(
    () => parseSitemap(`<urlset>${url('/a')}<url><loc>${SITE}/b</loc>`, '/en.xml'),
    /not a complete sitemap \(<url> is not closed\)/,
  )
  assert.throws(
    () => parseSitemap('<urlset><url><lastmod>x</lastmod></url></urlset>', '/en.xml'),
    /needs exactly one <loc>/,
  )
  assert.equal(parseSitemap(urlset(url('/a', '2026-11-01')), '/en.xml').entries.length, 1)
})

test('a broken or partial pre-deploy snapshot never turns old pages into new submissions', async () => {
  const full = {
    '/en.xml': urlset(url('/a'), url('/b')),
    '/ko.xml': urlset(url('/ko/a'), url('/ko/b')),
  }
  const deployed = site({ maps: full })
  const cases = {
    'child returns an HTML error page with 200': { ...full, '/ko.xml': '<html>maintenance</html>' },
    'child is truncated': { ...full, '/ko.xml': `<urlset>${url('/ko/a')}<url><loc>${SITE}/ko/b` },
    'child fails': { ...full, '/ko.xml': [503, ''] },
  }
  for (const [name, maps] of Object.entries(cases)) {
    const { before, log } = await snapshot(site({ maps }).fetchImpl)
    assert.equal(before, undefined, name)
    assert.match(log, /snapshot failed .*this site will submit 0 URLs/, name)
    const { result } = await run({ before, fetchImpl: deployed.fetchImpl })
    assert.deepEqual(result, { status: 'skipped', count: 0 }, name)
  }
  // 部署前索引里少了一个子地图：子地图清单不同，整站不提交
  const { before } = await snapshot(site({ maps: full, children: ['/en.xml'] }).fetchImpl)
  const { result, log } = await run({ before, fetchImpl: deployed.fetchImpl })
  assert.deepEqual(result, { status: 'skipped', count: 0 })
  assert.match(log, /compare: sitemap list changed \(1 -> 2 sitemaps\)/)
  // 旧格式、空的或被截断的快照文件
  for (const bad of [
    { [`${SITE}/a`]: '' },
    { children: [], urls: {} },
    { children: [`${SITE}/en.xml`] },
  ])
    assert.deepEqual((await run({ before: bad, fetchImpl: deployed.fetchImpl })).result, {
      status: 'skipped',
      count: 0,
    })
  assert.equal(deployed.posts.length, 0)
})

test('a broken post-deploy sitemap submits nothing, even for the intact child', async () => {
  const before = {
    children: [`${SITE}/en.xml`, `${SITE}/ko.xml`],
    urls: { [`${SITE}/a`]: '', [`${SITE}/ko/a`]: '' },
  }
  const { fetchImpl, posts } = site({
    maps: { '/en.xml': urlset(url('/a'), url('/new')), '/ko.xml': '<html>error</html>' },
  })
  const { result, log } = await run({ before, fetchImpl })
  assert.deepEqual(result, { status: 'failed', count: 0 })
  assert.match(
    log,
    /warning: indexnow: own\.example result: submitted 0 URLs \(read-after-deploy: \/ko\.xml is not a urlset \(<html>\)\)/,
  )
  assert.equal(posts.length, 0)
})

test('page checks stop at the time budget instead of walking every candidate', async () => {
  const entries = Array.from({ length: 60 }, (_, i) => url(`/n${i}`))
  const { fetchImpl, posts, pages } = site({
    maps: { '/en.xml': urlset(...entries) },
    noindex: entries.map((_, i) => `/n${i}`),
    delay: 20,
  })
  const { result, log } = await run({
    before: { children: [`${SITE}/en.xml`], urls: { [`${SITE}/x`]: '' } },
    budgetMs: 150,
    fetchImpl,
  })
  assert.equal(result.status, 'failed')
  assert.ok(pages.length < 60, `checked ${pages.length} pages`)
  assert.match(log, /check-pages: time budget of 0\.15s used up, \d+ not checked/)
  assert.equal(posts.length, 0)
})

test('every failure logs the site, the step and the reason', async () => {
  const { fetchImpl } = site({ maps: { '/en.xml': urlset(url('/a'), url('/new')) } })
  const before = { children: [`${SITE}/en.xml`], urls: { [`${SITE}/a`]: '' } }

  const noKey = await run({ before, key: '', fetchImpl })
  assert.deepEqual(noKey.result, { status: 'skipped', count: 0 })
  assert.match(
    noKey.log,
    /own\.example result: submitted 0 URLs \(INDEXNOW_KEY not set, not 8-128 letters, digits or dashes, or a reserved file name [^)]*\)\)/,
  )

  const noSnapshot = await run({ before: undefined, fetchImpl })
  assert.match(noSnapshot.log, /submitted 0 URLs \(snapshot: no pre-deploy sitemap snapshot/)

  const rejected = await run({
    before,
    fetchImpl: site({ maps: { '/en.xml': urlset(url('/a'), url('/new')) }, post: 500 }).fetchImpl,
  })
  assert.deepEqual(rejected.result, { status: 'failed', count: 0 })
  assert.match(
    rejected.log,
    /warning: indexnow: own\.example result: submitted 0 URLs \(1 new, 0 updated; submit: indexnow status 500\)/,
  )

  const hung = await run({
    budgetMs: 150,
    before,
    fetchImpl: site({ maps: { '/en.xml': urlset(url('/a'), url('/new')) }, post: 'hang' })
      .fetchImpl,
  })
  assert.deepEqual(hung.result, { status: 'unknown', count: 0 })
  assert.match(
    hung.log,
    /own\.example result: submission result unknown \(1 new, 0 updated; submit: no response \(timed out\), result unknown\)/,
  )
})

test('every sitemap must be a non-empty, well-formed urlset of absolute URLs (round 2)', async () => {
  const good = urlset(url('/a'), url('/b'))
  const deployed = site({ maps: { '/en.xml': good, '/ko.xml': urlset(url('/ko/a')) } })
  const broken = {
    'empty child': urlset(),
    'unclosed tag inside an entry': `<urlset><url><loc>${SITE}/ko/a</loc><priority>1</url></urlset>`,
    'relative loc': '<urlset><url><loc>/ko/a</loc></url></urlset>',
    'child is another index': `<sitemapindex><sitemap><loc>${SITE}/ko/a</loc></sitemap></sitemapindex>`,
    'invalid lastmod': `<urlset><url><loc>${SITE}/ko/a</loc><lastmod>yesterday</lastmod></url></urlset>`,
    'bare ampersand': `<urlset><url><loc>${SITE}/ko/a?x=1&y=2</loc></url></urlset>`,
  }
  for (const [name, ko] of Object.entries(broken)) {
    const { before, log } = await snapshot(
      site({ maps: { '/en.xml': good, '/ko.xml': ko } }).fetchImpl,
    )
    assert.equal(before, undefined, name)
    assert.match(log, /snapshot failed \(\/ko\.xml /, name)
    const { result } = await run({ before, fetchImpl: deployed.fetchImpl })
    assert.deepEqual(result, { status: 'skipped', count: 0 }, name)
    // 部署后同样的子图问题也整站不提交
    const valid = { children: [`${SITE}/en.xml`, `${SITE}/ko.xml`], urls: { [`${SITE}/a`]: '' } }
    const after = await run({
      before: valid,
      fetchImpl: site({ maps: { '/en.xml': good, '/ko.xml': ko } }).fetchImpl,
    })
    assert.deepEqual(after.result, { status: 'failed', count: 0 }, name)
    assert.match(after.log, /read-after-deploy: \/ko\.xml /, name)
  }
  assert.equal(deployed.posts.length, 0)
})

test('one validation entry rejects any malformed snapshot, including from a file', async () => {
  const children = [`${SITE}/en.xml`]
  const urls = { [`${SITE}/a`]: '2026-11-01' }
  assert.equal(snapshotProblem({ children, urls }, SITE), '')
  const bad = {
    'urls as array': { children, urls: [''] },
    'urls empty': { children, urls: {} },
    'url on another site': { children, urls: { 'https://other.example/a': '' } },
    'url not absolute': { children, urls: { '/a': '' } },
    'lastmod not a date': { children, urls: { [`${SITE}/a`]: 'x' } },
    'lastmod not a string': { children, urls: { [`${SITE}/a`]: 1 } },
    'child on another site': { children: ['https://other.example/en.xml'], urls },
    'duplicate children': { children: [...children, ...children], urls },
    'children not a list': { children: {}, urls },
    'old flat format': urls,
  }
  const { fetchImpl, posts } = site({ maps: { '/en.xml': urlset(url('/a'), url('/b')) } })
  for (const [name, value] of Object.entries(bad)) {
    assert.notEqual(snapshotProblem(value, SITE), '', name)
    const { result, log } = await run({ before: value, fetchImpl })
    assert.deepEqual(result, { status: 'skipped', count: 0 }, name)
    assert.match(log, /snapshot: pre-deploy snapshot is invalid/, name)
  }
  assert.equal(posts.length, 0)

  // 从文件加载：结构错误的快照不发任何网络请求，日志写明原因
  const dir = mkdtempSync(join(tmpdir(), 'indexnow-'))
  const file = join(dir, 'before.json')
  writeFileSync(file, JSON.stringify({ [SITE]: { children, urls: [''] } }))
  // 快照无效时在读图之前就返回：日志只有快照这一行，没有读图结果
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./submit-indexnow.mjs', import.meta.url)), 'changed', file, SITE],
    { env: { ...process.env, INDEXNOW_KEY: 'secret-key' }, encoding: 'utf8' },
  )
  assert.equal(child.status, 0)
  assert.match(
    child.stderr,
    /^warning: indexnow: own\.example result: submitted 0 URLs \(snapshot: pre-deploy snapshot is invalid \(urls is not an object\)\)\n$/,
  )
})

test('noindex in quoted ">" attributes and character references is still detected', () => {
  assert.equal(hasNoindexMeta('<meta data-note="x > y" name="robots" content="noindex">'), true)
  assert.equal(hasNoindexMeta('<meta name="robots" content="no&#105;ndex, follow">'), true)
  assert.equal(hasNoindexMeta('<meta name="robots" content="no&#x69;ndex">'), true)
  assert.equal(hasNoindexMeta('<meta name="robots" content="notnoindex">'), false)
})

test('the time budget covers sending: no response before the deadline is reported as unknown', async () => {
  const { fetchImpl, posts } = site({
    maps: { '/en.xml': urlset(url('/a'), url('/new')) },
    post: 'hang',
  })
  const started = Date.now()
  const { result, log } = await run({
    before: { children: [`${SITE}/en.xml`], urls: { [`${SITE}/a`]: '' } },
    budgetMs: 150,
    fetchImpl,
  })
  assert.ok(Date.now() - started < 400, `took ${Date.now() - started}ms`)
  assert.equal(posts.length, 1)
  assert.deepEqual(result, { status: 'unknown', count: 0 })
  assert.match(log, /submission result unknown .*submit: no response \(timed out\)/)
})

test('round 3: XML syntax errors in either sitemap make the whole site submit 0', async () => {
  const good = urlset(url('/a'), url('/b'))
  const ko = urlset(url('/ko/a'))
  const broken = {
    'closing tag with attributes': `<urlset><url><loc>${SITE}/ko/a</loc stray="x"></url></urlset>`,
    'bare ampersand in a URL': `<urlset><url><loc>${SITE}/ko/a?1=1&2=3</loc></url></urlset>`,
  }
  for (const [name, bad] of Object.entries(broken)) {
    assert.throws(() => parseSitemap(bad, '/ko.xml', 'urlset'), /not a complete sitemap/, name)
    // 部署前：快照失败，部署后完整也不提交
    const deployed = site({ maps: { '/en.xml': good, '/ko.xml': ko } })
    const { before } = await snapshot(site({ maps: { '/en.xml': good, '/ko.xml': bad } }).fetchImpl)
    assert.equal(before, undefined, name)
    assert.deepEqual(
      (await run({ before, fetchImpl: deployed.fetchImpl })).result,
      { status: 'skipped', count: 0 },
      name,
    )
    // 部署后：子图出错，整站不提交
    const valid = { children: [`${SITE}/en.xml`, `${SITE}/ko.xml`], urls: { [`${SITE}/a`]: '' } }
    const after = site({ maps: { '/en.xml': good, '/ko.xml': bad } })
    const { result, log } = await run({ before: valid, fetchImpl: after.fetchImpl })
    assert.deepEqual(result, { status: 'failed', count: 0 }, name)
    assert.match(log, /read-after-deploy: \/ko\.xml is not a complete sitemap/, name)
    assert.equal(deployed.posts.length + after.posts.length, 0, name)
  }
  // 合法的转义仍然接受
  assert.equal(
    parseSitemap(`<urlset><url><loc>${SITE}/a?1=1&amp;2=3&#38;4=5</loc></url></urlset>`, '/en.xml')
      .entries[0].loc,
    `${SITE}/a?1=1&2=3&4=5`,
  )
})

test('round 3: lastmod must be a real calendar date on both sides', async () => {
  for (const value of [
    '2026-12-04',
    '2024-02-29',
    '2026-12-04T08:30:00Z',
    '2026-12-04T08:30+08:00',
    '2026-12-04T08:30:15.5-05:00',
  ])
    assert.equal(validLastmod(value), true, value)
  for (const value of [
    '2026-13-40',
    '2026-02-29',
    '2026-04-31',
    '2026-00-10',
    '2026-12-04T24:00Z',
    '2026-12-04T08:60Z',
  ])
    assert.equal(validLastmod(value), false, value)
  const { fetchImpl, posts } = site({
    maps: { '/en.xml': urlset(url('/a', '2026-11-01'), url('/b')) },
  })
  // 部署前快照里的越界日期：整站 0
  const before = {
    children: [`${SITE}/en.xml`],
    urls: { [`${SITE}/a`]: '2026-13-40', [`${SITE}/b`]: '' },
  }
  const { result, log } = await run({ before, fetchImpl })
  assert.deepEqual(result, { status: 'skipped', count: 0 })
  assert.match(log, /pre-deploy snapshot is invalid \(urls has an invalid lastmod/)
  // 部署后站点地图里的越界日期：整站 0
  const after = site({ maps: { '/en.xml': urlset(url('/a', '2026-13-40'), url('/b')) } })
  const valid = {
    children: [`${SITE}/en.xml`],
    urls: { [`${SITE}/a`]: '2026-11-01', [`${SITE}/b`]: '' },
  }
  const second = await run({ before: valid, fetchImpl: after.fetchImpl })
  assert.deepEqual(second.result, { status: 'failed', count: 0 })
  assert.match(second.log, /read-after-deploy: \/en\.xml entry 1 <lastmod> is not a date/)
  assert.equal(posts.length + after.posts.length, 0)
})

test('round 3: meta attributes decode named references by HTML rules', () => {
  assert.equal(hasNoindexMeta('<meta name="robots" content="noindex&Tab;follow">'), true)
  assert.equal(hasNoindexMeta('<meta name="robots" content="follow&NewLine;noindex">'), true)
  assert.equal(hasNoindexMeta('<meta name="robots" content="follow&comma;noindex">'), true)
  assert.equal(hasNoindexMeta('<meta name="&#114;obots" content="noindex">'), true)
  assert.equal(
    decodeHtml('a&Tab;b&amp;c&lt&gt;&nbsp;&notit;&amp=1&unknown;'),
    'a\tb&c<> &notit;&amp=1&unknown;',
  )
  assert.equal(decodeHtml('&#0;&#x110000;'), '��')
})

test('root or child sitemaps answering anything but HTTP 200 (such as 206) submit nothing', async () => {
  for (const partial of ['/sitemap.xml', '/en.xml']) {
    const maps = {
      '/sitemap.xml': `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${SITE}/en.xml</loc></sitemap></sitemapindex>`,
      '/en.xml': urlset(url('/a'), url('/new')),
    }
    const calls = []
    const fetchImpl = async (input, init) => {
      const path = new URL(String(input)).pathname
      calls.push(path)
      if (init?.method === 'POST') return new Response('', { status: 200 })
      if (path in maps) return new Response(maps[path], { status: path === partial ? 206 : 200 })
      return new Response('<html></html>', { status: 200 })
    }
    const before = { children: [`${SITE}/en.xml`], urls: { [`${SITE}/a`]: '' } }
    const { result } = await run({ before, fetchImpl })
    assert.equal(result.count, 0, partial)
    assert.equal(calls.includes('/indexnow'), false, partial)
  }
})

test('changedUrls: same instant rewritten in another time zone is not an update', () => {
  assert.deepEqual(
    changedUrls(
      { 'https://a.example/x': '2026-12-09T08:30+08:00' },
      { 'https://a.example/x': '2026-12-09T00:30:00Z' },
    ),
    { added: [], updated: [] },
  )
})
