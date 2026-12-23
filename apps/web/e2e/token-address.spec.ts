import { readFileSync } from 'node:fs'
import { expect, type Page, type Route, test } from '@playwright/test'
import { hydrated } from './fixtures.ts'

/**
 * 带令牌的地址（分享页、重置密码等）不进第三方统计（docs/analytics.md「带令牌的地址」）。
 * Cloudflare 与 Plausible 的脚本都换成替身，上报全部拦下，统计主机另外解析到本机的无效端口，漏拦时也到不了真实服务。
 * E2E_CF_BEACON 指向真实 beacon.min.js 的本地副本时用它代替替身（不入库，改守门代码后手工核对用）。
 */

const TOKEN = 'FAKESHARETOKEN0000000000AA'
const SHARE = `/s/sample/${TOKEN}`
const RESET = `/reset-password?token=${TOKEN}`
const SENT = 'e2e-beacon-sent'

// 与 beacon.min.js 2026.10.1 的入口相同：配置从自己的标签读回、写进全局变量，启动与每次上报前都再读全局变量
const BEACON = `(() => {
  const s = document.currentScript
  if (window.__cfBeacon && window.__cfBeacon.load === 'single') return
  window.__cfBeacon = Object.assign({ load: 'single' }, JSON.parse(s.getAttribute('data-cf-beacon')), window.__cfBeacon)
  if (!window.__cfBeacon || !window.__cfBeacon.token) return
  const body = () => JSON.stringify({ location: location.href, referrer: document.referrer })
  const load = () => { if (window.__cfBeacon) fetch('https://cloudflareinsights.com/cdn-cgi/rum', { method: 'POST', body: body() }) }
  document.readyState === 'complete' ? load() : addEventListener('load', load)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && window.__cfBeacon) navigator.sendBeacon('https://cloudflareinsights.com/cdn-cgi/rum', body())
  })
})()`
// 与 script.manual.js 相同的字段：n 事件名、u 我们传入的地址、r 脚本自己读的来源、p 属性
const PLAUSIBLE = `(() => {
  const send = (n, o) => fetch('https://plausible.example/api/event', { method: 'POST', body: JSON.stringify({ n, u: o.u, r: document.referrer, p: o.props }) })
  const q = (window.plausible && window.plausible.q) || []
  window.plausible = send
  for (const args of q) send(...args)
})()`

test.use({
  launchOptions: {
    args: [
      `--host-resolver-rules=${[
        'cloudflareinsights.com',
        '*.cloudflareinsights.com',
        'plausible.example',
      ]
        .map((host) => `MAP ${host} 127.0.0.1:9`)
        .join(',')}`,
    ],
  },
})

function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

async function setup(page: Page) {
  const reports: string[] = []
  const script = { requests: 0, hold: undefined as Promise<void> | undefined }
  const context = page.context()
  await context.addInitScript((key) => {
    const save = (text: string) =>
      sessionStorage.setItem(key, `${sessionStorage.getItem(key) ?? ''}${text}\n`)
    // 每加载一份分享页文档记一次（开发模式会把首次 effect 跑两遍，连发的重载请求只有最后一个生效，所以数文档不数请求）
    if (location.pathname.startsWith('/s/')) save('share-document')
    Navigator.prototype.sendBeacon = (_url, data) => {
      if (data instanceof Blob) {
        const url = URL.createObjectURL(data)
        const request = new XMLHttpRequest()
        request.open('GET', url, false)
        request.send()
        save(request.responseText)
      } else save(String(data))
      return true
    }
    // 整页重载挂起时 Playwright 不能再往页面里执行代码：由页面自己在后退 1 秒后触发一次「页面隐藏」上报并留下标记
    addEventListener('popstate', () => {
      console.log('e2e-popstate')
      setTimeout(() => {
        const share = location.pathname.startsWith('/s/')
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        Reflect.deleteProperty(document, 'visibilityState')
        save(`gap-hidden:${share}`)
      }, 1000)
    })
  }, SENT)
  const collect = (route: Route) => {
    reports.push(route.request().postData() ?? '')
    return route.fulfill({ status: 202, headers: { 'access-control-allow-origin': '*' } })
  }
  await context.route('https://cloudflareinsights.com/**', collect)
  await context.route('https://plausible.example/api/**', collect)
  await context.route('https://plausible.example/js/**', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: PLAUSIBLE }),
  )
  const copy = process.env.E2E_CF_BEACON
  await context.route('https://static.cloudflareinsights.com/**', async (route) => {
    script.requests += 1
    await script.hold
    // 文档已经换掉时请求被浏览器取消，忽略
    await route
      .fulfill({ contentType: 'text/javascript', body: copy ? readFileSync(copy, 'utf8') : BEACON })
      .catch(() => {})
  })
  /** 全部上报：页面隐藏时的那部分写在本标签的 sessionStorage */
  const stored = (): Promise<string> =>
    page
      .evaluate((key) => sessionStorage.getItem(key) ?? '', SENT)
      // 正好赶上整页重载换文档时再读一次
      .catch((error: unknown) => {
        if (String(error).includes('Execution context was destroyed')) return stored()
        throw error
      })
  const all = async () => {
    const kept = await stored()
    return `${reports.join('\n')}\n${kept}`
  }
  return { script, all, reports }
}

/** 触发一次「页面隐藏」上报 */
const hide = (page: Page) =>
  page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Reflect.deleteProperty(document, 'visibilityState')
  })

/** 走真实路由的站内跳转，等定价页内容出现 */
async function navigateToPricing(page: Page) {
  await page.evaluate(() =>
    (
      window as unknown as { __TSR_ROUTER__: { navigate(o: { href: string }): Promise<void> } }
    ).__TSR_ROUTER__.navigate({ href: '/pricing' }),
  )
  await page.waitForURL('**/pricing', { waitUntil: 'commit' })
  await expect(page.locator('[data-share-page]')).toHaveCount(0, { timeout: 30_000 })
}

const referrerPolicy = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('meta[name="referrer"]')].map((m) => m.getAttribute('content')),
  )

for (const [name, address] of [
  ['分享页', SHARE],
  ['重置密码页', RESET],
] as const)
  test(`直接打开${name}：不加载 Cloudflare 脚本，之后的上报、来源与首触都不带令牌`, async ({
    page,
    context,
  }) => {
    const { script, all } = await setup(page)
    const html = await (await page.goto(address))?.text()
    expect(html).not.toContain('data-cf-beacon')
    await hydrated(page)
    expect(await referrerPolicy(page)).toEqual(['strict-origin'])
    await expect.poll(all).toContain('"n":"pageview"')
    const touch = (await context.cookies()).find((cookie) => cookie.name === 'saas_ft')?.value
    expect(touch).toBeTruthy()
    expect(touch).not.toContain(TOKEN)

    // 站内跳走：这份文档不补脚本，来源策略换回全站默认；服务端函数仍带完整来源，语言判断不受影响
    const serverFns: (string | undefined)[] = []
    page.on('request', async (request) => {
      if (request.url().includes('/_serverFn/'))
        serverFns.push((await request.allHeaders()).referer)
    })
    await navigateToPricing(page)
    await expect.poll(() => referrerPolicy(page)).toEqual(['strict-origin-when-cross-origin'])
    await expect.poll(() => serverFns.length).toBeGreaterThan(0)
    for (const referer of serverFns) expect(new URL(referer ?? '').pathname).not.toBe('/')
    expect(script.requests).toBe(0)

    // 回到带令牌的页面，从那里整页打开普通页面：脚本照常一个、照常上报，来源只有域名
    await page.goto(address)
    await hydrated(page)
    await page.evaluate(() => window.location.assign('/legal/privacy'))
    await page.waitForURL('**/legal/privacy')
    await hydrated(page)
    expect(script.requests).toBe(1)
    await expect.poll(all).toMatch(/"location":"[^"]*\/legal\/privacy"/)
    await expect.poll(all).toMatch(/"u":"[^"]*\/legal\/privacy"/)
    expect(await page.evaluate(() => document.referrer)).toBe(`${new URL(page.url()).origin}/`)
    expect(await all()).not.toContain(TOKEN)
  })

/** 站内后退到分享页都要求同一份历史：先从分享页站内跳到定价页，刷新它（新文档），再后退 */
for (const [name, started] of [
  ['水合前后退，脚本还在下载', false],
  ['脚本已启动', true],
] as const)
  test(`普通页刷新后后退到分享页，${name}：不带令牌初始化或上报，分享页整页重载一次`, async ({
    page,
    baseURL,
  }) => {
    const { script, all } = await setup(page)
    await page.goto(SHARE)
    await hydrated(page)
    await navigateToPricing(page)
    expect(script.requests).toBe(0)

    // 水合要等 defer 脚本：脚本还在下载时只能在水合前后退
    const download = gate()
    if (!started) script.hold = download.opened
    await page.reload({ waitUntil: 'commit' })
    await expect.poll(() => script.requests, { timeout: 30_000 }).toBe(1)
    if (started) {
      await hydrated(page)
      await expect.poll(all).toMatch(/"location":"[^"]*\/pricing"/)
    }

    // 拦住分享页的整页重载，停在「已后退、新文档还没到」的空档
    const reload = gate()
    await page.route(`${baseURL}${SHARE}`, async (route) => {
      if (route.request().resourceType() === 'document') await reload.opened
      await route.continue()
    })
    const popped = page.waitForEvent('console', (message) => message.text() === 'e2e-popstate')
    await page.evaluate(() => history.back())
    await popped
    download.open()
    // 页面自己在 1 秒后触发「页面隐藏」上报，留足它与脚本初始化的时间
    await page.waitForTimeout(2500)
    reload.open()
    await expect.poll(all, { timeout: 30_000 }).toContain('gap-hidden:true')
    expect(await all()).not.toContain(TOKEN)
    // 打开时一份，重载一份
    const documents = async () => (await all()).match(/share-document/g)?.length
    await expect.poll(documents, { timeout: 30_000 }).toBe(2)
    await expect(page.locator('[data-share-page]')).toBeVisible({ timeout: 30_000 })
    await hydrated(page)
    await hide(page)
    expect(await documents()).toBe(2)
    expect(await page.evaluate(() => '__cfBeacon' in window)).toBe(false)
    expect(await all()).not.toContain(TOKEN)
  })

test('普通页带着 ?token= 打开（预渲染页的 HTML 里有脚本）：守门代码拦住上报，不循环重载', async ({
  page,
}) => {
  const { script, all } = await setup(page)
  let documents = 0
  page.on('request', (request) => {
    if (request.isNavigationRequest()) documents += 1
  })
  // 开发服务器不出预渲染页：用不带参数的首页 HTML 应答，与线上静态资源不看查询参数一致
  await page.route(
    (url) => url.pathname === '/' && url.search !== '',
    async (route) => {
      const url = new URL(route.request().url())
      await route.fulfill({ response: await route.fetch({ url: `${url.origin}/` }) })
    },
  )
  await page.goto(`/?token=${TOKEN}`)
  await hydrated(page)
  expect(script.requests).toBe(1)
  await expect.poll(all).toContain('"n":"pageview"')
  await hide(page)
  expect(await all()).not.toContain('"location"')
  expect(await all()).not.toContain(TOKEN)
  expect(documents).toBe(1)
})
