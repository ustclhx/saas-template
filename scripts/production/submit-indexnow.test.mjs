import assert from 'node:assert/strict'
import test from 'node:test'
import { changedUrls, snapshotSitemaps, submitChanged } from './submit-indexnow.mjs'

const SITE = 'https://own.example'
const url = (path, lastmod) =>
  `<url><loc>${SITE}${path}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`

/** 假站点：sitemap.xml 为索引，子地图 en.xml；pages 里的路径返回页面，noindex 的带 meta robots */
function site({ sitemap, noindex = [], headerNoindex = [], missing = [] }) {
  const posts = []
  const fetchImpl = async (input, init) => {
    const { origin, pathname } = new URL(input)
    if (init?.method === 'POST') {
      posts.push(JSON.parse(init.body))
      return new Response('', { status: 200 })
    }
    if (origin !== SITE) throw new Error(`fetched other site ${input}`)
    if (pathname === '/sitemap.xml')
      return new Response(
        `<sitemapindex><sitemap><loc>${SITE}/sitemap/en.xml</loc></sitemap><sitemap><loc>https://other.example/sitemap/en.xml</loc></sitemap></sitemapindex>`,
      )
    if (pathname === '/sitemap/en.xml') return new Response(`<urlset>${sitemap}</urlset>`)
    if (missing.includes(pathname)) return new Response('', { status: 404 })
    const meta = noindex.includes(pathname) ? '<meta name="robots" content="noindex, follow">' : ''
    return new Response(`<html><head>${meta}</head></html>`, {
      headers: headerNoindex.includes(pathname) ? { 'x-robots-tag': 'noindex' } : {},
    })
  }
  return { fetchImpl, posts }
}

const run = async (options) => {
  const lines = []
  const result = await submitChanged({
    baseUrl: SITE,
    key: 'secret-key',
    write: (line) => lines.push(line),
    ...options,
  })
  return { result, log: lines.join('\n') }
}

test('changedUrls: new and lastmod-changed URLs, unchanged ones left out', () => {
  assert.deepEqual(
    changedUrls(
      {
        [`${SITE}/a`]: '2026-11-01',
        [`${SITE}/b`]: '2026-11-01',
        [`${SITE}/c`]: '',
        [`${SITE}/gone`]: '',
      },
      {
        [`${SITE}/a`]: '2026-11-01',
        [`${SITE}/b`]: '2026-12-04',
        [`${SITE}/c`]: '',
        [`${SITE}/new`]: '',
      },
    ),
    { added: [`${SITE}/new`], updated: [`${SITE}/b`] },
  )
})

test('a fix-only release with an unchanged sitemap submits nothing', async () => {
  const sitemap = url('/a', '2026-11-01') + url('/b')
  const { fetchImpl, posts } = site({ sitemap })
  const before = await snapshotSitemaps({ baseUrls: [SITE], fetchImpl, write: () => {} })
  const { result, log } = await run({ before: before[SITE], fetchImpl })
  assert.deepEqual(result, { status: 'submitted', count: 0 })
  assert.equal(posts.length, 0)
  assert.match(log, /own\.example submitted 0 URLs \(0 new, 0 updated\)/)
})

test('submits new and updated pages, excluding noindex and non-200 pages', async () => {
  const before = { [`${SITE}/a`]: '2026-11-01', [`${SITE}/b`]: '2026-11-01' }
  const { fetchImpl, posts } = site({
    sitemap:
      url('/a', '2026-11-01') +
      url('/b', '2026-12-04') +
      url('/new') +
      url('/pair/ox-and-dragon') +
      url('/tarot-feelings/ten-of-swords') +
      url('/moved') +
      '<url><loc>https://other.example/x</loc></url>',
    noindex: ['/pair/ox-and-dragon'],
    headerNoindex: ['/tarot-feelings/ten-of-swords'],
    missing: ['/moved'],
  })
  const { result, log } = await run({ before, fetchImpl })
  assert.deepEqual(result, { status: 'submitted', count: 2 })
  assert.deepEqual(posts, [
    {
      host: 'own.example',
      key: 'secret-key',
      keyLocation: `${SITE}/indexnow.txt`,
      urlList: [`${SITE}/new`, `${SITE}/b`],
    },
  ])
  assert.match(log, /excluded 3 noindex or non-200 URLs/)
  assert.match(log, /submitted 2 URLs \(4 new, 1 updated\)/)
  assert.equal(log.includes('secret-key'), false)
})

test('caps the submission at the limit and says so in the log', async () => {
  const sitemap = Array.from({ length: 8 }, (_, i) => url(`/p${i}`, '2026-12-04')).join('')
  const { fetchImpl, posts } = site({ sitemap })
  const { result, log } = await run({
    before: { [`${SITE}/p0`]: '2026-11-01' },
    limit: 3,
    fetchImpl,
  })
  assert.deepEqual(result, { status: 'submitted', count: 3 })
  assert.deepEqual(posts[0].urlList, [`${SITE}/p1`, `${SITE}/p2`, `${SITE}/p3`])
  assert.match(log, /8 changed URLs exceed the limit of 3, submitting the first 3 only/)
})

test('no snapshot, no key or a failing endpoint never submits everything or fails the release', async () => {
  const { fetchImpl, posts } = site({ sitemap: url('/a') })
  assert.deepEqual((await run({ before: undefined, fetchImpl })).result, { status: 'skipped' })
  assert.deepEqual((await run({ before: {}, key: '', fetchImpl })).result, { status: 'skipped' })
  assert.equal(posts.length, 0)

  const failing = await run({
    before: {},
    fetchImpl: async (input, init) =>
      init?.method === 'POST' ? new Response('', { status: 500 }) : fetchImpl(input, init),
  })
  assert.deepEqual(failing.result, { status: 'failed' })
  assert.match(failing.log, /warning: indexnow own\.example: indexnow status 500/)
  assert.equal(failing.log.includes('secret-key'), false)
})

test('snapshot skips a site whose sitemap cannot be read', async () => {
  const lines = []
  const snapshot = await snapshotSitemaps({
    baseUrls: [SITE],
    fetchImpl: async () => new Response('', { status: 503 }),
    write: (line) => lines.push(line),
  })
  assert.deepEqual(snapshot, {})
  assert.match(lines.join('\n'), /warning: indexnow own\.example: sitemap status 503/)
})
