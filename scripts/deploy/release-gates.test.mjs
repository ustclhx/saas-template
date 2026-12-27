import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { submitIndexNow } from '../production/submit-indexnow.mjs'
import { checkSiteIsolation, expectedFromWrangler } from './check-site-isolation.mjs'
import { hasDnsRecord, waitHealthy } from './wait-healthy.mjs'

async function mockHealth(t, handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return `http://127.0.0.1:${server.address().port}/api/health`
}

test('health waits through an old version, database downtime and non-200 before succeeding', async (t) => {
  const responses = [
    [200, { version: 'old-sha', db: { status: 'up' } }],
    [200, { version: 'new-sha', db: { status: 'down' }, private: 'connection-string' }],
    [503, { version: 'new-sha', db: { status: 'up' } }],
    [200, { version: 'new-sha', db: { status: 'up' } }],
  ]
  let requests = 0
  const url = await mockHealth(t, (_request, response) => {
    const [status, body] = responses[requests++]
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  })
  const lines = []
  assert.equal(
    await waitHealthy(url, 'new-sha', {
      intervalMs: 200,
      // CI 冷启动时首个 fetch 可能超过 200ms：请求被中止而 mock 已消费第一条响应，日志多出 null 行（#212）。
      // 本用例验证的是响应序列的处理，单次请求时限与间隔分开设置
      requestTimeoutMs: 2_000,
      timeoutMs: 5_000,
      write: (line) => lines.push(line),
    }),
    0,
  )
  assert.equal(requests, 4)
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    [
      { status: 200, version: 'old-sha' },
      { status: 200, version: 'new-sha' },
      { status: 503, version: 'new-sha' },
    ],
  )
})

test('wrong deployed version times out and emits only status and version', async (t) => {
  const url = await mockHealth(t, (_request, response) => {
    response.end(JSON.stringify({ version: 'old-sha', db: { status: 'up' }, secret: 'private' }))
  })
  const lines = []
  const started = performance.now()
  assert.equal(
    await waitHealthy(url, 'new-sha', {
      intervalMs: 20,
      timeoutMs: 100,
      write: (line) => lines.push(line),
    }),
    1,
  )
  assert.ok(performance.now() - started >= 90)
  assert.ok(lines.length >= 2)
  assert.ok(lines.filter((line) => line === '{"status":200,"version":"old-sha"}').length >= 2)
  // 总时限附近的最后一轮可在取得响应前中止，同样只能记录两个允许字段。
  assert.ok(
    lines.every(
      (line) =>
        line === '{"status":200,"version":"old-sha"}' || line === '{"status":null,"version":null}',
    ),
  )
})

test('invalid response and hanging requests stay bounded and do not reveal response or URL', async (t) => {
  let requests = 0
  const url = await mockHealth(t, (_request, response) => {
    if (requests++ === 0) response.end('private invalid response body')
  })
  const lines = []
  const started = performance.now()
  assert.equal(
    await waitHealthy(url, 'new-sha', {
      intervalMs: 30,
      timeoutMs: 130,
      write: (line) => lines.push(line),
    }),
    1,
  )
  assert.ok(performance.now() - started < 500)
  assert.ok(requests >= 2)
  assert.deepEqual(JSON.parse(lines[0]), { status: 200, version: null })
  assert.ok(lines.slice(1).every((line) => line === '{"status":null,"version":null}'))
})

test('权威 DNS 明确回答不存在才算没有记录；有记录或问不到时交给正常请求', async (t) => {
  // 本地权威服务器：只认识 bound.acme.example，其余回答不存在（NXDOMAIN）
  const server = createSocket('udp4')
  server.on('message', (query, { port, address }) => {
    const known = query.includes(Buffer.from('\x05bound'))
    const question = query.subarray(12, query.indexOf(0, 12) + 5)
    const header = Buffer.from([
      ...query.subarray(0, 2),
      0x84,
      known ? 0 : 3,
      0,
      1,
      0,
      1,
      0,
      0,
      0,
      0,
    ])
    header[7] = known ? 1 : 0
    const answer = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1])
    server.send(Buffer.concat([header, question, known ? answer : Buffer.alloc(0)]), port, address)
  })
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const zones = []
  const lookup = {
    resolveNs: async (zone) => {
      zones.push(zone)
      if (zone !== 'acme.example') throw Object.assign(new Error('no zone'), { code: 'ENODATA' })
      return ['ns.dns.example']
    },
    resolve4: async () => [`127.0.0.1:${server.address().port}`],
  }
  assert.equal(await hasDnsRecord('bound.acme.example', lookup), true)
  assert.equal(await hasDnsRecord('new.acme.example', lookup), false)
  assert.equal(await hasDnsRecord('deep.new.acme.example', lookup), false)
  assert.deepEqual(zones.slice(-2), ['new.acme.example', 'acme.example'])
  assert.equal(await hasDnsRecord('new.other.example', lookup), true)
  assert.equal(await hasDnsRecord('127.0.0.1', lookup), true)
})

test('首次绑定域名：DNS 与证书生效前的等待不占版本探活的时限，日志写明卡在哪一步', async () => {
  const lines = []
  let records = 0
  let requests = 0
  const started = performance.now()
  const result = await waitHealthy('https://new.acme.example/api/health', 'new-sha', {
    intervalMs: 20,
    timeoutMs: 100,
    bindingTimeoutMs: 5_000,
    hasRecord: async () => ++records > 5,
    fetch: async () => {
      if (++requests <= 5)
        throw new TypeError('fetch failed', {
          cause: { code: 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE' },
        })
      const version = requests === 6 ? 'old-sha' : 'new-sha'
      return new Response(JSON.stringify({ version, db: { status: 'up' } }))
    },
    write: (line) => lines.push(JSON.parse(line)),
  })
  assert.equal(result, 0)
  assert.ok(performance.now() - started > 100, '等域名生效的时间不应算进版本探活时限')
  // 权威 DNS 还没有记录时不发请求：系统 DNS 会把「不存在」缓存 30 分钟
  assert.equal(records, 6)
  assert.deepEqual(lines, [
    ...Array(5).fill({ status: null, version: null, address: 'no-dns' }),
    ...Array(5).fill({ status: null, version: null, address: 'no-certificate' }),
    { status: 200, version: 'old-sha' },
  ])
})

test('域名一直不生效时按绑定时限停下；其他连接错误仍按原时限停下', async () => {
  const run = async (options) => {
    const started = performance.now()
    const result = await waitHealthy('https://new.acme.example/api/health', 'new-sha', {
      intervalMs: 20,
      timeoutMs: 60,
      bindingTimeoutMs: 300,
      hasRecord: async () => true,
      write: () => {},
      ...options,
    })
    assert.equal(result, 1)
    return performance.now() - started
  }
  const [unbound, refused] = await Promise.all([
    run({ hasRecord: async () => false }),
    run({
      fetch: async () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      },
    }),
  ])
  assert.ok(unbound >= 290, `绑定时限内应继续等，实际 ${unbound} ms`)
  assert.ok(refused < 290, `连接被拒不该延长，实际 ${refused} ms`)
})

const SITE = 'https://own.example'
const page = (head) => `<!doctype html><html><head>${head}</head><body></body></html>`
const goodHead = `<link rel="canonical" href="${SITE}/"/><link rel="alternate" hreflang="zh" href="${SITE}/zh"/><meta property="og:url" content="${SITE}/"/><link rel="icon" href="/favicon.ico"/>`

function siteFixture(overrides = {}) {
  const routes = {
    '/sitemap.xml': [
      200,
      `<urlset><url><loc>${SITE}/</loc><xhtml:link rel="alternate" hreflang="zh" href="${SITE}/zh"/></url></urlset>`,
    ],
    '/robots.txt': [200, `User-agent: *\nSitemap: ${SITE}/sitemap.xml\n`],
    '/': [200, page(goodHead)],
    '/favicon.ico': [200, 'icon'],
    ...overrides,
  }
  return async (url) => {
    const [status, body] = routes[new URL(url).pathname] ?? [404, 'missing']
    return new Response(body, { status })
  }
}

async function isolationProblems(overrides, options = {}) {
  return checkSiteIsolation({
    baseUrl: SITE,
    appUrl: SITE,
    fetchImpl: siteFixture(overrides),
    write: () => {},
    ...options,
  })
}

test('site isolation passes when every public URL stays on the current environment', async () => {
  assert.deepEqual(await isolationProblems({}), [])
  const script = `<script defer src="https://plausible.example/js/script.manual.js" data-domain="own-staging"></script>`
  assert.deepEqual(
    await isolationProblems(
      { '/': [200, page(goodHead + script)] },
      { plausibleDomain: 'own-staging', plausibleHost: 'https://plausible.example' },
    ),
    [],
  )
})

test('site isolation rejects the staging cross-talk signals', async () => {
  const cases = [
    [
      'sitemap index pointing at a derived site',
      {
        '/sitemap.xml': [
          200,
          '<sitemapindex><sitemap><loc>https://arcanumber.com/sitemap/en.xml</loc></sitemap></sitemapindex>',
        ],
      },
      /arcanumber\.com/,
    ],
    [
      'child sitemap returning 404',
      {
        '/sitemap.xml': [
          200,
          `<sitemapindex><sitemap><loc>${SITE}/sitemap/en.xml</loc></sitemap></sitemapindex>`,
        ],
      },
      /sitemap\/en\.xml: status 404/,
    ],
    [
      'hreflang on another host',
      {
        '/sitemap.xml': [
          200,
          `<urlset><url><loc>${SITE}/</loc><xhtml:link href="https://other.example/zh"/></url></urlset>`,
        ],
      },
      /other\.example/,
    ],
    [
      'robots on another host',
      { '/robots.txt': [200, 'Sitemap: https://other.example/sitemap.xml'] },
      /robots\.txt: https:\/\/other/,
    ],
    [
      'canonical on another host',
      { '/': [200, page('<link rel="canonical" href="https://other.example/"/>')] },
      /other\.example/,
    ],
    ['canonical missing', { '/': [200, page('')] }, /canonical missing/],
    ['favicon 404', { '/favicon.ico': [404, ''] }, /favicon\.ico: status 404/],
    [
      'icon on another host',
      { '/': [200, page(`${goodHead}<link rel="icon" href="https://other.example/i.png"/>`)] },
      /other\.example/,
    ],
    [
      'analytics script without a configured site',
      {
        '/': [
          200,
          page(
            `${goodHead}<script defer src="https://plausible.example/js/script.manual.js" data-domain="prod"></script>`,
          ),
        ],
      },
      /no Plausible site/,
    ],
  ]
  for (const [name, overrides, pattern] of cases) {
    const problems = await isolationProblems(overrides)
    assert.ok(
      problems.some((line) => pattern.test(line)),
      `${name}: ${problems.join('; ')}`,
    )
  }
})

test('site isolation requires this environment Plausible site and host', async () => {
  const options = { plausibleDomain: 'own-staging', plausibleHost: 'https://plausible.example' }
  assert.match((await isolationProblems({}, options))[0], /expected one Plausible script/)
  const wrongSite = `<script src="https://plausible.example/js/script.manual.js" data-domain="own"></script>`
  assert.match(
    (await isolationProblems({ '/': [200, page(goodHead + wrongSite)] }, options))[0],
    /Plausible site own is not own-staging/,
  )
  const wrongHost = `<script src="https://evil.example/js/script.manual.js" data-domain="own-staging"></script>`
  assert.match(
    (await isolationProblems({ '/': [200, page(goodHead + wrongHost)] }, options))[0],
    /is not on https:\/\/plausible\.example/,
  )
  assert.match(
    (await isolationProblems({}, { baseUrl: 'https://wrong.example' }))[0],
    /differs from APP_URL/,
  )
})

test('multi-site pages: expected site follows the checked host through the inline map', async () => {
  // SITE 的主机名是 own.example：映射里它对应 own，另一个站 other.example 对应 other。
  const options = {
    plausibleDomain: '',
    plausibleHost: 'https://plausible.example',
    plausibleSites: 'own.example=own,other.example=other',
  }
  const inline = (config) =>
    `<script type="application/json" id="saas-plausible" nonce="n">${JSON.stringify(config)}</script>`
  const good = {
    sites: { 'own.example': 'own', 'other.example': 'other' },
    fallback: '',
    scriptUrl: 'https://plausible.example/js/script.manual.js',
  }
  assert.deepEqual(
    await isolationProblems({ '/': [200, page(goodHead + inline(good))] }, options),
    [],
  )
  const crossed = { ...good, sites: { 'own.example': 'other', 'other.example': 'other' } }
  assert.match(
    (await isolationProblems({ '/': [200, page(goodHead + inline(crossed))] }, options)).join(),
    /Plausible site for own\.example is other, not own/,
  )
  const wrongHost = { ...good, scriptUrl: 'https://evil.example/js/script.manual.js' }
  assert.match(
    (await isolationProblems({ '/': [200, page(goodHead + inline(wrongHost))] }, options)).join(),
    /is not on https:\/\/plausible\.example/,
  )
  assert.match((await isolationProblems({}, options)).join(), /config missing or invalid/)
  const script = `<script src="https://plausible.example/js/script.manual.js" data-domain="own"></script>`
  assert.match(
    (
      await isolationProblems({ '/': [200, page(goodHead + inline(good) + script)] }, options)
    ).join(),
    /expected no static Plausible script/,
  )
  // 被检查的域名未登记且无兜底时，页面既不能有脚本也不能有映射。
  const unmapped = { ...options, plausibleSites: 'other.example=other' }
  assert.deepEqual(await isolationProblems({}, unmapped), [])
  assert.match(
    (await isolationProblems({ '/': [200, page(goodHead + inline(good))] }, unmapped)).join(),
    /no Plausible site/,
  )
  // 未登记但有兜底：期望兜底 site。
  const fallback = { ...unmapped, plausibleDomain: 'own' }
  const withFallback = { ...good, sites: { 'other.example': 'other' }, fallback: 'own' }
  assert.deepEqual(
    await isolationProblems({ '/': [200, page(goodHead + inline(withFallback))] }, fallback),
    [],
  )
  assert.match(
    (await isolationProblems({}, { ...options, plausibleSites: 'bad' })).join(),
    /PLAUSIBLE_SITES/,
  )
})

test('pvuv: config resolves to the expected site for the checked host, absent when unset, never loaded twice (add-growth-autoprovision 3.3)', async () => {
  const inline = (config) =>
    `<script type="application/json" id="saas-pvuv">${JSON.stringify(config)}</script>`
  const good = {
    sites: { 'own.example': 'site_own', 'other.example': 'site_other' },
    fallback: '',
    scriptUrl: 'https://www.pvuv.ai/f.js',
    api: 'https://in.pvuv.ai',
    exclude: '/app,/app/*',
  }
  const multi = { pvuvSites: 'www.own.example=site_own,other.example=site_other' }
  const check = (head, options) => isolationProblems({ '/': [200, page(goodHead + head)] }, options)

  // 未配置：页面没有 pvuv 时通过；出现配置时报错
  assert.deepEqual(await isolationProblems({}, {}), [])
  assert.match(
    (await check(inline(good), {})).join(),
    /pvuv config present but this environment has no pvuv site/,
  )

  // 多站：按被检查的域名解析
  assert.deepEqual(await check(inline(good), multi), [])
  const crossed = { ...good, sites: { 'own.example': 'site_other' } }
  assert.match(
    (await check(inline(crossed), multi)).join(),
    /pvuv site for own\.example is site_other, not site_own/,
  )
  assert.match((await isolationProblems({}, multi)).join(), /pvuv config missing or invalid/)
  const evil = { ...good, scriptUrl: 'https://evil.example/f.js' }
  assert.match(
    (await check(inline(evil), multi)).join(),
    /pvuv script https:\/\/evil\.example\/f\.js is not on https:\/\/www\.pvuv\.ai/,
  )

  // 单站与未登记域名退回兜底
  const single = { ...good, sites: {}, fallback: 'site_own' }
  assert.deepEqual(await check(inline(single), { pvuvSite: 'site_own' }), [])
  assert.match(
    (await check(inline(single), { pvuvSite: 'site_x' })).join(),
    /is site_own, not site_x/,
  )
  assert.deepEqual(
    await check(
      inline({ ...good, sites: { 'other.example': 'site_other' }, fallback: 'site_fb' }),
      {
        pvuvSite: 'site_fb',
        pvuvSites: 'other.example=site_other',
      },
    ),
    [],
  )

  // 两个 f.js 来源：模板配置 + 项目自有内联加载器，或两个静态脚本
  const ownLoader = `<script>(function(){var s=document.createElement('script');s.src="https://www.pvuv.ai/f.js";document.head.appendChild(s)})()</script>`
  assert.match((await check(inline(good) + ownLoader, multi)).join(), /found 2 pvuv loaders/)
  const tag = '<script defer src="https://www.pvuv.ai/f.js" data-site="site_own"></script>'
  assert.match((await check(tag + tag, {})).join(), /found 2 pvuv loaders/)
  // 迁移期：项目自有加载器（xuanxue 形态，按 id 去重后插入 f.js）与模板单站配置并存，同样算重复
  const xuanxueLoader = `<script>(function(){if(["own.example"].indexOf(location.hostname)<0||document.getElementById("xuanxue-pvuv"))return;var s=document.createElement('script');s.id="xuanxue-pvuv";s.src="https://www.pvuv.ai/f.js";document.head.appendChild(s)})()</script>`
  assert.match(
    (await check(inline(single) + xuanxueLoader, { pvuvSite: 'site_own' })).join(),
    /found 2 pvuv loaders \(f\.js\), expected at most one/,
  )
  // 项目自有的单个加载器（迁移前）不触发模板的检查
  assert.deepEqual(await check(ownLoader, {}), [])

  assert.match((await isolationProblems({}, { pvuvSites: 'bad' })).join(), /PVUV_SITES/)
})

test('IndexNow submits only this site URLs, skips without a key and never fails the release', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (String(url).endsWith('/sitemap.xml'))
      return new Response(
        `<urlset><url><loc>${SITE}/a</loc></url><url><loc>https://other.example/b</loc></url></urlset>`,
      )
    return new Response('', { status: 200 })
  }
  const lines = []
  const write = (line) => lines.push(line)
  assert.deepEqual(await submitIndexNow({ baseUrl: SITE, key: '', fetchImpl, write }), {
    status: 'skipped',
  })
  assert.equal(calls.length, 0)
  assert.deepEqual(await submitIndexNow({ baseUrl: SITE, key: 'k1', fetchImpl, write }), {
    status: 'submitted',
    count: 1,
  })
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    host: 'own.example',
    key: 'k1',
    keyLocation: `${SITE}/k1.txt`,
    urlList: [`${SITE}/a`],
  })
  assert.deepEqual(
    await submitIndexNow({
      baseUrl: SITE,
      key: 'secret-key',
      fetchImpl: async () => new Response('', { status: 500 }),
      write,
    }),
    { status: 'failed' },
  )
  assert.equal(lines.join('\n').includes('secret-key'), false)
})

test('IndexNow expands a sitemap index into page URLs of this site', async () => {
  const bodies = []
  const xml = {
    '/sitemap.xml': `<sitemapindex><sitemap><loc>${SITE}/sitemap/en.xml</loc></sitemap><sitemap><loc>${SITE}/sitemap/ko.xml</loc></sitemap><sitemap><loc>https://other.example/sitemap/en.xml</loc></sitemap></sitemapindex>`,
    '/sitemap/en.xml': `<urlset><url><loc>${SITE}/en</loc></url><url><loc>${SITE}/en/about</loc></url></urlset>`,
    '/sitemap/ko.xml': `<urlset><url><loc>${SITE}/ko</loc></url><url><loc>${SITE}/en</loc></url></urlset>`,
  }
  const fetchImpl = async (url, init) => {
    const { origin, pathname } = new URL(url)
    if (init?.method === 'POST') {
      bodies.push(JSON.parse(init.body))
      return new Response('', { status: 200 })
    }
    if (origin !== SITE) throw new Error(`fetched other site ${url}`)
    return new Response(xml[pathname])
  }
  assert.deepEqual(await submitIndexNow({ baseUrl: SITE, key: 'k1', fetchImpl, write: () => {} }), {
    status: 'submitted',
    count: 3,
  })
  assert.deepEqual(bodies[0].urlList, [`${SITE}/en`, `${SITE}/en/about`, `${SITE}/ko`])
})

test('site isolation handles a marketing-free project and network failures without crashing', async () => {
  const fetchImpl = siteFixture({
    '/sitemap.xml': [404, ''],
    '/robots.txt': [404, ''],
    '/': [404, ''],
    '/login': [200, page('')],
  })
  assert.deepEqual(await isolationProblems({}, { marketing: false, fetchImpl }), [])
  const problems = await checkSiteIsolation({
    baseUrl: SITE,
    appUrl: SITE,
    retryDelayMs: 0,
    write: () => {},
    fetchImpl: async () => {
      throw new Error('socket reset')
    },
  })
  assert.ok(problems.some((line) => /status 599/.test(line)))
})

test('gate expectations follow the template analytics switch, not just the env vars', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'site-isolation-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'apps/web'), { recursive: true })
  await writeFile(
    join(root, 'apps/web/wrangler.jsonc'),
    JSON.stringify({
      env: {
        staging: {
          vars: {
            APP_URL: SITE,
            PLAUSIBLE_DOMAIN: 'a-staging',
            PLAUSIBLE_HOST: 'https://p.example',
          },
        },
      },
    }),
  )
  const expected = async (config) => {
    await writeFile(join(root, 'template.config.ts'), config)
    return expectedFromWrangler('staging', root).plausibleDomain
  }
  assert.equal(await expected("features: { analytics: 'plausible', blog: true }"), 'a-staging')
  assert.equal(await expected('features: {"analytics":"plausible","blog":true}'), 'a-staging')
  assert.equal(await expected('features: { blog: true }'), 'a-staging')
  assert.equal(await expected('features: {"analytics":false,"blog":true}'), '')
  assert.equal(await expected("features: { analytics: 'posthog' }"), '')
  assert.equal(expectedFromWrangler('staging', root).plausibleSites, '')
})

test('gate expectations for pvuv follow the env vars and turn off only with analytics=false', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'site-isolation-pvuv-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'apps/web'), { recursive: true })
  await writeFile(
    join(root, 'apps/web/wrangler.jsonc'),
    JSON.stringify({
      env: {
        production: {
          vars: { APP_URL: SITE, PVUV_SITE: 'site_fb', PVUV_SITES: 'own.example=site_own' },
        },
      },
    }),
  )
  const expected = async (config) => {
    await writeFile(join(root, 'template.config.ts'), config)
    const { pvuvSite, pvuvSites } = expectedFromWrangler('production', root)
    return [pvuvSite, pvuvSites]
  }
  const on = ['site_fb', 'own.example=site_own']
  assert.deepEqual(await expected("features: { analytics: 'plausible' }"), on)
  assert.deepEqual(await expected("features: { analytics: 'posthog' }"), on)
  assert.deepEqual(await expected('features: { blog: true }'), on)
  assert.deepEqual(await expected('features: { analytics: false }'), ['', ''])
  // 本仓库自己的配置：实际存在的环境（不带预发的项目只有 production）都为空值
  const own = parseJsonc(
    await readFile(new URL('../../apps/web/wrangler.jsonc', import.meta.url), 'utf8'),
  )
  for (const environment of ['staging', 'production'].filter((name) => own.env?.[name])) {
    const { pvuvSite, pvuvSites } = expectedFromWrangler(environment)
    assert.deepEqual([pvuvSite, pvuvSites], ['', ''])
  }
})
