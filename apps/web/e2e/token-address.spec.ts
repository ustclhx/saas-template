import { readFileSync } from 'node:fs'
import { expect, type Page, type Route, test } from '@playwright/test'
import { hydrated, message } from './fixtures.ts'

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
    for (const referer of serverFns) expect(new URL(referer ?? '').pathname).not.toBe('/')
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
  test(`普通页刷新后后退到分享页，${name}：空档内不上报令牌，分享页整页重载一次`, async ({
    page,
    baseURL,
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

    // 拦住分享页的整页重载，停在「已后退、新文档还没到」的空档
    const reload = gate()
    await page.route(`${baseURL}${SHARE}`, async (route) => {
      if (route.request().resourceType() === 'document') await reload.opened
      await route.continue()
    })
    const popped = page.waitForEvent('console', (message) => message.text() === 'e2e-popstate')
    await page.evaluate(() => history.back())
    await popped
    if (stage === 'hydrating') await expect(page.locator('html[data-hydrated]')).toHaveCount(0)
    download.open()
    // 页面自己在 1 秒后触发「页面隐藏」上报，留足它、脚本初始化与 Clarity 重新开始的时间
    await page.waitForTimeout(2500)
    reload.open()
    await expect.poll(all, { timeout: 30_000 }).toContain('gap-hidden:true')
    expect(await all()).not.toContain(TOKEN)
    // 打开时一份，重载一份：两家同时启用也只重载一次
    const documents = async () => (await all()).match(/share-document/g)?.length
    await expect.poll(documents, { timeout: 30_000 }).toBe(2)
    await expect(page.locator('[data-share-page]')).toBeVisible({ timeout: 30_000 })
    await hydrated(page)
    await hide(page)
    expect(await documents()).toBe(2)
    expect(await page.evaluate(() => '__cfBeacon' in window)).toBe(false)
    await expect(page.locator('#saas-clarity')).toHaveCount(0)
    expect(await all()).not.toContain(TOKEN)
  })

test('脚本已启动的普通页，站内只把查询参数换成带令牌的：不上报令牌，整页重载一次', async ({
  page,
}) => {
  const { all } = await setup(page)
  let documents = 0
  page.on('request', (request) => {
    if (request.isNavigationRequest()) documents += 1
  })
  await page.goto('/pricing')
  await hydrated(page)
  await expect.poll(all).toMatch(/"clarity":"start","at":"[^"]*\/pricing"/)
  await page.evaluate(
    (href) =>
      (
        window as unknown as { __TSR_ROUTER__: { navigate(o: { href: string }): Promise<void> } }
      ).__TSR_ROUTER__.navigate({ href }),
    `/pricing?token=${TOKEN}`,
  )
  await expect.poll(() => documents, { timeout: 30_000 }).toBe(2)
  await page.waitForLoadState('load')
  await hydrated(page)
  await hide(page)
  expect(documents).toBe(2)
  await expect(page.locator('#saas-clarity')).toHaveCount(0)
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
  // 在同一次 popstate 里就前进，页面来不及处理分享页的地址，文档不会重载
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
  expect(await page.evaluate(() => document.documentElement.inert)).toBe(false)
  expect(await all()).not.toContain(TOKEN)
})

/**
 * 从带令牌的表单页站内跳到定价页，刷新它，等 Clarity 启动后再后退，并拦住整页重载的响应。
 * 重载挂起时 Playwright 不能往页面里执行代码：由页面自己反复尝试聚焦密码框，把结果写到控制台，按键由用例发出。
 */
async function returnToForm(page: Page, address: string) {
  const { all } = await setup(page)
  const logs: string[] = []
  page.on('console', (entry) => {
    if (entry.text().startsWith('form:')) logs.push(entry.text())
  })
  await page.addInitScript(() => {
    addEventListener('input', () => console.log('form:input'), true)
    addEventListener('popstate', () => {
      const timer = setInterval(() => {
        const field = document.querySelector<HTMLInputElement>('input[type="password"]')
        if (!field) return
        field.focus()
        console.log(document.activeElement === field ? 'form:open' : 'form:locked')
      }, 100)
      setTimeout(clearInterval, 20_000, timer)
    })
  })
  await page.goto(address)
  await hydrated(page)
  await expect(page.locator('input[type="password"]').first()).toBeVisible()
  await navigateToPricing(page)
  await page.reload()
  await hydrated(page)
  await expect.poll(all).toMatch(/"clarity":"start","at":"[^"]*\/pricing"/)

  const reload = gate()
  let requested = false
  await page.route(
    (url) => `${url.pathname}${url.search}` === address,
    async (route) => {
      if (route.request().resourceType() === 'document') {
        requested = true
        await reload.opened
      }
      // 重载已取消时请求也没了，忽略
      await route.fallback().catch(() => {})
    },
  )
  await page.evaluate(() => {
    ;(window as Window & { oldDocument?: boolean }).oldDocument = true
    setTimeout(() => history.back())
  })
  await expect.poll(() => requested).toBe(true)
  await expect.poll(() => logs.filter((line) => line === 'form:locked').length).toBeGreaterThan(5)
  await page.keyboard.type('typed while waiting')
  // 表单出现后一次也没能操作过
  expect(logs).not.toContain('form:open')
  expect(logs).not.toContain('form:input')
  return { all, logs, reload }
}

const oldDocument = (page: Page) =>
  page.evaluate(() => Boolean((window as Window & { oldDocument?: boolean }).oldDocument))

for (const [name, address] of [
  ['重置密码页', RESET],
  ['套着邀请的登录页', NESTED],
  ['套着邀请的注册页', NESTED.replace('/login', '/register')],
] as const)
  test(`后退到${name}、整页重载还没到：旧页面填不了，新页面可以正常填写`, async ({ page }) => {
    const { all, reload } = await returnToForm(page, address)
    reload.open()
    await expect.poll(() => oldDocument(page).catch(() => true), { timeout: 30_000 }).toBe(false)
    await hydrated(page)
    const fields = page.locator('input[type="password"]')
    await expect(fields.first()).toHaveValue('')
    for (const field of await fields.all()) {
      await field.click()
      await page.keyboard.type('synthetic-input-1')
      await expect(field).toHaveValue('synthetic-input-1')
    }
    if (address === RESET) {
      let posted = ''
      await page.route('**/api/auth/reset-password', async (route) => {
        posted = route.request().postData() ?? ''
        await route.fulfill({ json: { status: true } })
      })
      await page.locator('form button[type="submit"]').click()
      await expect(
        page.getByText(message('auth_your_password_has_been_updated_other_signed_in')),
      ).toBeVisible()
      expect(JSON.parse(posted)).toEqual({ newPassword: 'synthetic-input-1', token: TOKEN })
    }
    expect(await all()).not.toContain(TOKEN)
  })

test('后退到重置密码页、整页重载还没到就前进离开：页面立即恢复操作', async ({ page }) => {
  const { all, reload } = await returnToForm(page, RESET)
  // 前进让浏览器取消了还没到的重载，Playwright 把这次取消报成 goForward 的错误；到没到定价页由下一行判断
  await page.goForward({ waitUntil: 'commit' }).catch((error: unknown) => {
    if (!String(error).includes('net::ERR_ABORTED')) throw error
  })
  await page.waitForURL('**/pricing', { waitUntil: 'commit' })
  await expect(page.locator('html[inert]')).toHaveCount(0)
  reload.open()
  await page.locator('footer a[href$="/legal/privacy"]').click()
  await page.waitForURL('**/legal/privacy')
  expect(await all()).not.toContain(TOKEN)
})

test('后退到重置密码页、整页重载迟迟不到：放弃重载并恢复操作，填写的内容不再丢失', async ({
  page,
}) => {
  const { all, logs, reload } = await returnToForm(page, RESET)
  await expect.poll(() => logs, { timeout: 15_000 }).toContain('form:open')
  await page.keyboard.type('synthetic-input-1')
  reload.open()
  await page.waitForTimeout(1500)
  expect(await oldDocument(page)).toBe(true)
  await expect(page.locator('input[type="password"]').first()).toHaveValue('synthetic-input-1')
  expect(await all()).not.toContain(TOKEN)
})
