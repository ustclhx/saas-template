import { readFileSync } from 'node:fs'
import { expect, type Page, type Route, test } from '@playwright/test'
import { hydrated, message } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

/**
 * 带令牌的地址（分享页、重置密码等）不进第三方统计（docs/analytics.md「带令牌的地址」）。
 * Cloudflare、Clarity 与 Plausible 的脚本都换成替身，上报全部拦下，统计主机另外解析到本机的无效端口，漏拦时也到不了真实服务。
 * E2E_CF_BEACON 指向真实 beacon.min.js 的本地副本时用它代替替身（不入库，改守门代码后手工核对用）。
 */

const TOKEN = 'FAKESHARETOKEN0000000000AA'
const SHARE = `/s/sample/${TOKEN}`
const RESET = `/reset-password?token=${TOKEN}`
const NESTED = `/login?redirect=${encodeURIComponent(`/accept-invitation?id=${TOKEN}`)}`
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
// 与 clarity-js 0.8.78 相同（2026-12-24 核对源码 core/history.ts、data/upload.ts、clarity.ts、queue.ts）：自己监听 popstate、
// 包住 history，地址一变先停止并用 sendBeacon 发完上一页，250 毫秒后自己按新地址重新开始；运行中持续用 XHR 上报，带当时的地址与来源，
// 没有回音的记录留在 pending。window.clarity 停止时换成排队函数，重启时先开始采集、再换回来
const CLARITY = `(() => {
  const url = 'https://e.clarity.ms/collect'
  const body = (kind) => JSON.stringify({ clarity: kind, at: location.href, ref: document.referrer })
  const state = window.__clarityState = { active: false, pending: 0 }
  let current, timer
  const upload = (kind) => {
    state.pending += 1
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url, true)
    xhr.onreadystatechange = () => { if (xhr.readyState === 4 && state.pending) state.pending -= 1 }
    xhr.send(body(kind))
  }
  const run = () => {
    const q = (window.clarity && window.clarity.q) || []
    window.clarity = (method) => ({ start, stop })[method]()
    window.clarity.v = '0.8.78'
    while (q.length) window.clarity(...q.shift())
  }
  const start = () => {
    if (state.active) return
    state.active = true
    current = location.href
    upload('start')
    timer = setInterval(upload, 200, 'more')
  }
  const stop = () => {
    if (!state.active) return
    clearInterval(timer)
    navigator.sendBeacon(url, body('stop'))
    state.pending = 0
    state.active = false
    window.clarity = function () { (window.clarity.q = window.clarity.q || []).push(arguments) }
  }
  const compute = () => {
    if (!state.active || current === location.href) return
    stop()
    setTimeout(() => { start(); run() }, 250)
  }
  addEventListener('popstate', compute)
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method]
    history[method] = function () { original.apply(this, arguments); compute() }
  }
  window.clarity = window.clarity || function () { (window.clarity.q = window.clarity.q || []).push(arguments) }
  window.clarity('start')
  run()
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
        '*.clarity.ms',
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
  const clarity = { requests: 0, hold: undefined as Promise<void> | undefined }
  const context = page.context()
  await context.addInitScript((key) => {
    const save = (text: string) =>
      sessionStorage.setItem(key, `${sessionStorage.getItem(key) ?? ''}${text}\n`)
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
    addEventListener('popstate', () => console.log('e2e-popstate'))
  }, SENT)
  const collect = (route: Route) => {
    reports.push(route.request().postData() ?? '')
    return route.fulfill({ status: 202, headers: { 'access-control-allow-origin': '*' } })
  }
  await context.route('https://cloudflareinsights.com/**', collect)
  await context.route('https://plausible.example/api/**', collect)
  await context.route('https://*.clarity.ms/collect', collect)
  await context.route('https://www.clarity.ms/tag/**', async (route) => {
    clarity.requests += 1
    await clarity.hold
    await route.fulfill({ contentType: 'text/javascript', body: CLARITY }).catch(() => {})
  })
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
  const all = async () => {
    const kept = await page.evaluate((key) => sessionStorage.getItem(key) ?? '', SENT)
    return `${reports.join('\n')}\n${kept}`
  }
  return { script, clarity, all }
}

/** 拦住本站脚本直到 opened：应用代码没有机会运行，页面停在水合前（统计脚本都带 defer 或 async，拦它们挡不住水合） */
const holdHydration = (page: Page, opened: Promise<void>) =>
  page.route(
    (url) => url.hostname === 'localhost',
    async (route) => {
      if (route.request().resourceType() === 'script') await opened
      // 文档已经换掉时请求被浏览器取消，忽略
      await route.fallback().catch(() => {})
    },
  )

/** 触发一次「页面隐藏」上报 */
const hide = (page: Page) =>
  page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Reflect.deleteProperty(document, 'visibilityState')
  })

/** 走真实路由的站内跳转 */
const navigate = (page: Page, href: string) =>
  page.evaluate(
    (to) =>
      (
        window as unknown as { __TSR_ROUTER__: { navigate(o: { href: string }): Promise<void> } }
      ).__TSR_ROUTER__.navigate({ href: to }),
    href,
  )

/** 站内跳到定价页，等内容出现 */
async function navigateToPricing(page: Page) {
  await navigate(page, '/pricing')
  await page.waitForURL('**/pricing', { waitUntil: 'commit' })
  await expect(page.locator('[data-share-page]')).toHaveCount(0, { timeout: 30_000 })
}

/** 给当前这份文档做记号：之后 sameDocument 仍为 true，就说明没有整页重载过 */
const markDocument = (page: Page) =>
  page.evaluate(() => {
    ;(window as Window & { e2eDocument?: boolean }).e2eDocument = true
  })
const sameDocument = (page: Page) =>
  page.evaluate(() => Boolean((window as Window & { e2eDocument?: boolean }).e2eDocument))

/** Cloudflare 与 Clarity 已收到的上报条数 */
const counts = async (all: () => Promise<string>) => {
  const text = await all()
  return {
    cloudflare: text.match(/"location"/g)?.length ?? 0,
    clarity: text.match(/"clarity"/g)?.length ?? 0,
  }
}

/**
 * 已到带令牌的地址（文档先用 markDocument 做过记号）：停留、页面隐藏、站内跳到普通页后，两家都没有新上报，始终是同一份文档；
 * 整页打开普通页后两家恢复上报。
 */
async function expectStoppedUntilFullLoad(page: Page, all: () => Promise<string>) {
  // 到达之前已经发出的几条先收完，再停留到远超 Clarity 的重启与上报间隔
  await page.waitForTimeout(300)
  const before = await counts(all)
  await hide(page)
  await page.waitForTimeout(1500)
  expect(await counts(all)).toEqual(before)
  await navigateToPricing(page)
  await hide(page)
  await page.waitForTimeout(1500)
  expect(await counts(all)).toEqual(before)
  expect(await sameDocument(page)).toBe(true)

  await page.goto('/pricing')
  await hydrated(page)
  expect(await sameDocument(page)).toBe(false)
  await expect.poll(async () => (await counts(all)).cloudflare).toBeGreaterThan(before.cloudflare)
  await expect.poll(async () => (await counts(all)).clarity).toBeGreaterThan(before.clarity)
  expect(await all()).not.toContain(TOKEN)
}

// 刚启动的开发服务器要现场编译第一页的几百个模块，机器忙时超过 30 秒，不是页面水合慢。编译放在用例计时之外，用例里的水合时限不变
test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000)
  const page = await browser.newPage()
  await page.goto(SHARE)
  await page.locator('html[data-hydrated]').waitFor({ state: 'attached', timeout: 240_000 })
  await page.close()
})

for (const [name, address] of [
  ['分享页', SHARE],
  ['重置密码页', RESET],
] as const)
  test(`直接打开${name}：不加载 Cloudflare 与 Clarity，之后的上报、来源与首触都不带令牌`, async ({
    page,
    context,
  }) => {
    const { script, clarity, all } = await setup(page)
    const response = await page.goto(address)
    expect(response?.headers()['referrer-policy']).toBe('strict-origin')
    const html = await response?.text()
    expect(html).not.toContain('data-cf-beacon')
    await hydrated(page)
    await expect.poll(all).toContain('"n":"pageview"')
    const touch = (await context.cookies()).find((cookie) => cookie.name === 'saas_ft')?.value
    expect(touch).toBeTruthy()
    expect(touch).not.toContain(TOKEN)

    // 站内跳走：这份文档不补脚本；服务端函数仍带完整来源，语言判断不受影响
    const serverFns: (string | undefined)[] = []
    page.on('request', async (request) => {
      if (request.url().includes('/_serverFn/'))
        serverFns.push((await request.allHeaders()).referer)
    })
    await navigateToPricing(page)
    await expect.poll(() => serverFns.length).toBeGreaterThan(0)
    for (const referer of serverFns) {
      expect(new URL(referer ?? '').pathname).not.toBe('/')
      expect(referer).not.toContain(TOKEN)
    }
    expect(script.requests).toBe(0)
    expect(clarity.requests).toBe(0)

    // 回到带令牌的页面，从那里整页打开普通页面：脚本照常一个、照常上报，来源只有域名
    await page.goto(address)
    await hydrated(page)
    await page.evaluate(() => window.location.assign('/legal/privacy'))
    await page.waitForURL('**/legal/privacy')
    await hydrated(page)
    expect(script.requests).toBe(1)
    await expect.poll(all).toMatch(/"location":"[^"]*\/legal\/privacy"/)
    await expect.poll(all).toMatch(/"clarity":"start","at":"[^"]*\/legal\/privacy"/)
    await expect.poll(all).toMatch(/"u":"[^"]*\/legal\/privacy"/)
    expect(await page.evaluate(() => document.referrer)).toBe(`${new URL(page.url()).origin}/`)
    expect(await all()).not.toContain(TOKEN)
  })

/** 站内后退都要求同一份历史：先从带令牌的页面站内跳到定价页，刷新它（新文档），再后退 */
for (const [name, address] of [
  ['分享页', SHARE],
  ['重置密码页', RESET],
  ['套着邀请的登录页', NESTED],
] as const)
  test(`普通页刷新后、水合前后退到${name}，再点旧正文里的链接：下一页的来源与上报都不带令牌`, async ({
    page,
  }) => {
    const { all } = await setup(page)
    await page.goto(address)
    await hydrated(page)
    await navigateToPricing(page)

    const download = gate()
    await holdHydration(page, download.opened)
    await page.reload({ waitUntil: 'commit' })
    const link = page.locator('footer a[href$="/legal/privacy"]')
    await expect(link).toBeAttached({ timeout: 30_000 })
    const popped = page.waitForEvent('console', (message) => message.text() === 'e2e-popstate')
    await page.evaluate(() => history.back())
    await popped
    expect(page.url()).toContain(TOKEN)
    await expect(page.locator('html[data-hydrated]')).toHaveCount(0)
    await link.evaluate((element: HTMLAnchorElement) => element.click())
    await page.waitForURL('**/legal/privacy', { waitUntil: 'commit' })
    download.open()
    await hydrated(page)
    expect(await page.evaluate(() => document.referrer)).toBe(`${new URL(page.url()).origin}/`)
    for (const report of [
      /"u":"[^"]*\/legal\/privacy"/,
      /"location":"[^"]*\/legal\/privacy"/,
      /"clarity":"start","at":"[^"]*\/legal\/privacy"/,
    ])
      await expect.poll(all).toMatch(report)
    expect(await all()).not.toContain(TOKEN)
  })

for (const [name, stage] of [
  ['水合前后退，Cloudflare 脚本还在下载', 'hydrating'],
  ['Clarity 还在下载', 'clarity-loading'],
  ['两家脚本都已启动', 'started'],
] as const)
  test(`普通页刷新后后退到分享页，${name}：不重载，当场停住，离开后也不恢复，整页打开普通页才恢复`, async ({
    page,
  }) => {
    const { script, clarity, all } = await setup(page)
    await page.goto(SHARE)
    await hydrated(page)
    await navigateToPricing(page)
    expect(script.requests).toBe(0)

    const download = gate()
    if (stage === 'hydrating') {
      script.hold = download.opened
      await holdHydration(page, download.opened)
    }
    if (stage === 'clarity-loading') clarity.hold = download.opened
    await page.reload({ waitUntil: 'commit' })
    await expect.poll(() => script.requests, { timeout: 30_000 }).toBe(1)
    if (stage !== 'hydrating') {
      await hydrated(page)
      await expect.poll(all).toMatch(/"location":"[^"]*\/pricing"/)
      await expect.poll(() => clarity.requests).toBe(1)
    }
    if (stage === 'started')
      await expect.poll(all).toMatch(/"clarity":"start","at":"[^"]*\/pricing"/)

    await markDocument(page)
    const popped = page.waitForEvent('console', (message) => message.text() === 'e2e-popstate')
    await page.evaluate(() => history.back())
    await popped
    expect(page.url()).toContain(TOKEN)
    if (stage === 'hydrating') await expect(page.locator('html[data-hydrated]')).toHaveCount(0)
    download.open()
    await expect(page.locator('[data-share-page]')).toBeVisible({ timeout: 30_000 })
    await hydrated(page)
    await expectStoppedUntilFullLoad(page, all)
  })

test('脚本已启动的普通页，站内只把查询参数换成带令牌的：不重载，当场停住，整页打开普通页才恢复', async ({
  page,
}) => {
  const { all } = await setup(page)
  await page.goto('/pricing')
  await hydrated(page)
  await expect.poll(all).toMatch(/"location":"[^"]*\/pricing"/)
  await expect.poll(all).toMatch(/"clarity":"start","at":"[^"]*\/pricing"/)
  await markDocument(page)
  await navigate(page, `/pricing?token=${TOKEN}`)
  expect(page.url()).toContain(TOKEN)
  await expectStoppedUntilFullLoad(page, all)
})

test('普通页带着 ?token= 打开（预渲染页的 HTML 里有脚本）：守门代码拦住上报，不重载', async ({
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

test('普通页快速后退到分享页又前进、停在原页：Clarity 停掉，不再上报，也不积压记录', async ({
  page,
}) => {
  const { all } = await setup(page)
  await page.goto(SHARE)
  await hydrated(page)
  await navigateToPricing(page)
  await page.reload()
  await hydrated(page)
  await expect.poll(all).toMatch(/"clarity":"more","at":"[^"]*\/pricing"/)
  const state = () =>
    page.evaluate(
      () => (window as unknown as { __clarityState: { active: boolean } }).__clarityState,
    )
  expect((await state()).active).toBe(true)
  // 在同一次 popstate 里就前进，页面来不及渲染分享页
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        addEventListener(
          'popstate',
          () => {
            addEventListener('popstate', () => resolve(), { once: true })
            history.forward()
          },
          { once: true },
        )
        history.back()
      }),
  )
  expect(new URL(page.url()).pathname).toBe('/pricing')
  // 已经发出的几条先收完，再停留到远超 Clarity 的重启与上报间隔
  await page.waitForTimeout(300)
  const count = async () => (await all()).match(/"clarity"/g)?.length
  const before = await count()
  await page.waitForTimeout(1500)
  expect(await state()).toEqual({ active: false, pending: 0 })
  expect(await count()).toBe(before)
  expect(await all()).not.toContain(TOKEN)
})

for (const [name, address, api, account] of [
  ['重置密码页', RESET, 'reset-password', {}],
  ['套着邀请的登录页', NESTED, 'sign-in/email', { email: 'e2e@example.com' }],
  [
    '套着邀请的注册页',
    NESTED.replace('/login', '/register'),
    'sign-up/email',
    { name: 'E2E', email: 'e2e@example.com' },
  ],
] as const)
  test(`两家脚本已启动后后退到${name}：不重载，表单立即可填，内容保留并可提交，之后仍不上报`, async ({
    page,
  }) => {
    const { all } = await setup(page)
    await stubTurnstile(page)
    // 提交到此为止，不改数据库；登录与注册返回失败，停在原页
    let posted = ''
    await page.route(`**/api/auth/${api}`, async (route) => {
      posted = route.request().postData() ?? ''
      await route.fulfill(
        address === RESET
          ? { json: { status: true } }
          : { status: 400, json: { code: 'E2E_REJECTED', message: 'rejected' } },
      )
    })
    await page.goto(address)
    await hydrated(page)
    await navigateToPricing(page)
    await page.reload()
    await hydrated(page)
    await expect.poll(all).toMatch(/"location":"[^"]*\/pricing"/)
    await expect.poll(all).toMatch(/"clarity":"start","at":"[^"]*\/pricing"/)

    await markDocument(page)
    await page.evaluate(() => history.back())
    const passwords = page.locator('form input[type="password"]')
    await expect(passwords.first()).toBeVisible()
    for (const [field, value] of Object.entries(account))
      await page.locator(`form input[name="${field}"]`).fill(value)
    for (const field of await passwords.all()) {
      await field.click()
      await page.keyboard.type('synthetic-input-1')
    }
    await page.waitForTimeout(1500)
    for (const field of await passwords.all()) await expect(field).toHaveValue('synthetic-input-1')
    await page.locator('form button[type="submit"]').click()
    await expect.poll(() => posted).not.toBe('')
    expect(JSON.parse(posted)).toMatchObject(
      address === RESET
        ? { newPassword: 'synthetic-input-1', token: TOKEN }
        : { ...account, password: 'synthetic-input-1' },
    )
    if (address === RESET)
      await expect(
        page.getByText(message('auth_your_password_has_been_updated_other_signed_in')),
      ).toBeVisible()
    await expectStoppedUntilFullLoad(page, all)
  })
