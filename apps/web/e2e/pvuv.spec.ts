import { expect, type Page, test } from '@playwright/test'
import templateConfig from '../../../template.config.ts'

/**
 * pvuv 敏感地址（add-growth-autoprovision 决策 7）：有 pvuv 配置时，打开带令牌 / 一次性 id 的页面，再客户端跳到普通公开页，
 * 发往上报地址的请求正文里不得出现令牌与个人数据。
 *
 * - f.js：测试时从 www.pvuv.ai 只读下载真实脚本，经路由提供给页面（真实的 pageview / referrer / page_leave 行为）。
 * - 上报：拦截 https://in.pvuv.ai/** 并记录正文，返回 204，不向真实服务上报。
 * - 上报正文由传输闸（pvuv-transport.ts）按 pvuv-rewrite.ts 改写后才发出：地址字段只剩 origin + 路径（加 utm_*），
 *   没有令牌、邀请 id、邮箱与 hash。
 * - 反向对照：把 pvuv-loader.ts 中传给 installPvuvTransportGuard 的改写函数换成原样放行，本用例应失败（上报正文含令牌）。
 */

const TOKEN = 'PVUV-E2E-TOKEN-0001'
const INVITE = '00000000-0000-7000-8000-00000000e2e0'
const PERSONAL = 'pvuv-e2e-person@example.com'
const SECRETS = [TOKEN, INVITE, PERSONAL, encodeURIComponent(PERSONAL)]
/** f.js 事件里的地址字段（与 pvuv-rewrite.ts 的 PVUV_URL_FIELDS、PVUV_PATH_FIELDS 对应） */
const URL_FIELDS = ['u', 'r', 'ft.r', 'p.referrer', 'p.href', 'p.url', 'p.landing_path']
/** 语言前缀用例用模板配置里的第一个非默认语言（衍生项目不一定有 zh）；未启用多语言或只有一种语言时不测前缀写法 */
const PREFIX_LOCALE = templateConfig.i18n.enabled
  ? templateConfig.i18n.locales.find((locale) => locale !== templateConfig.i18n.defaultLocale)
  : undefined

function field(event: Record<string, unknown>, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], event)
}

/** 只比较完整路径和查询串，避免把任意以斜杠结尾的页面当成首页。 */
function reportPath(u: unknown) {
  if (typeof u !== 'string') return undefined
  const { pathname, search } = new URL(u)
  return pathname + search
}

/** 一个地址字段只能是 origin + 路径（站内路径形式也可），查询串只允许 utm_*，没有 hash */
function assertCleanAddress(value: string, where: string) {
  const url = new URL(value, 'http://relative.invalid')
  expect(url.hash, `${where} 带 hash`).toBe('')
  for (const name of url.searchParams.keys())
    expect(name, `${where} 带查询参数 ${name}`).toMatch(
      /^utm_(source|medium|campaign|term|content)$/,
    )
}

/**
 * 拦截装在浏览器上下文上（不是页面上）：页面关闭或跳走时 f.js 用 sendBeacon 发出的 page_leave
 * 也会被截获，不会漏到真实服务。外站地址（外链点击的目标）同样在本地应答。
 */
async function interceptPvuv(page: Page) {
  const reports: string[] = []
  let scriptRequests = 0
  const context = page.context()
  await context.route('https://www.pvuv.ai/f.js', async (route) => {
    scriptRequests += 1
    await route.fulfill({ response: await route.fetch() })
  })
  await context.route('https://in.pvuv.ai/**', async (route) => {
    reports.push(route.request().postData() ?? '')
    await route.fulfill({ status: 204 })
  })
  await context.route('https://external.example/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>x</title>',
    }),
  )
  // f.js 会攒批发送。只认本次导航或操作之后的新事件，避免上一页的 page_leave 提前结束等待。
  let checked = 0
  async function waitForReport(name: string, path?: string, { allowDrops = false } = {}) {
    await expect
      .poll(
        () => {
          const batch = reports.slice(checked)
          return (
            batch.length > 0 &&
            parseReports(batch).some(
              (event) => event.e === name && (path === undefined || reportPath(event.u) === path),
            )
          )
        },
        { timeout: 60_000, message: `等待 pvuv 上报 ${name} ${path ?? ''}` },
      )
      .toBe(true)
    checked = reports.length
    if (!allowDrops) await expectNoDrops(page)
  }
  return { reports, scripts: () => scriptRequests, waitForReport }
}

/** 逐条解析上报正文，检查令牌与个人数据，以及每个地址字段只剩 origin + 路径（查询串只有 utm_*、没有 hash） */
function parseReports(reports: readonly string[]) {
  expect(reports.length).toBeGreaterThan(0)
  const events: Record<string, unknown>[] = []
  for (const body of reports) {
    for (const secret of SECRETS) expect(body, `上报正文含 ${secret}`).not.toContain(secret)
    const parsed = JSON.parse(body) as Record<string, unknown> | Record<string, unknown>[]
    events.push(...(Array.isArray(parsed) ? parsed : [parsed]))
  }
  for (const event of events)
    for (const path of URL_FIELDS) {
      const value = field(event, path)
      if (typeof value === 'string') assertCleanAddress(value, `${String(event.e)}.${path}`)
    }
  return events
}

/** 走真实路由的客户端跳转（TanStack Router 在浏览器中挂在 self.__TSR_ROUTER__）。 */
async function navigateClient(page: Page, href: string) {
  // 等水合完成：营销页在首帧后才水合，开发服务器首次编译也较慢
  await page.waitForFunction(() => '__TSR_ROUTER__' in window, undefined, { timeout: 60_000 })
  await page.evaluate(async (target) => {
    const router = (
      window as unknown as { __TSR_ROUTER__: { navigate(o: { href: string }): Promise<void> } }
    ).__TSR_ROUTER__
    await router.navigate({ href: target })
  }, href)
  await page.waitForURL((url) => `${url.pathname}${url.search}` === href)
}

/**
 * 正常场景下传输闸与改写函数不应丢弃任何东西（window.__pvuvDropped，按文档计数）：
 * 丢弃意味着统计悄悄缺失，或 f.js 发出了改写规则没见过的内容。
 */
async function expectNoDrops(page: Page) {
  const counts = await page.evaluate(
    () => (window as unknown as { __pvuvDropped?: Record<string, number> }).__pvuvDropped ?? {},
  )
  expect({ requests: 0, events: 0, fields: 0, ...counts }, '丢弃计数').toEqual({
    requests: 0,
    events: 0,
    fields: 0,
  })
}

const pvuvScript = (page: Page) => page.locator('#saas-pvuv-script')

/** 空闲回调后可能还在下载分包，等初始化确实结束再核对脚本数量。 */
async function expectPvuvScriptsAfterInit(page: Page, count: 0 | 1) {
  await expect(page.locator('html[data-pvuv-settled]')).toBeAttached({ timeout: 60_000 })
  expect(await pvuvScript(page).count()).toBe(count)
  expect(await page.locator('script[src*="pvuv.ai/f.js"]').count()).toBe(count)
}
const pvuvConfig = (page: Page) => page.locator('#saas-pvuv')

test('敏感页不输出配置、不加载 f.js；跳到普通公开页后，上报正文没有令牌与个人数据', async ({
  page,
}) => {
  // 每个场景要等 f.js 攒批发出，开发服务器首次编译也慢
  test.setTimeout(180_000)
  const { reports, scripts, waitForReport } = await interceptPvuv(page)

  // 1. 普通公开页：有配置、插入 f.js（证明本用例确实启用了 pvuv）
  await page.goto('/pricing')
  await expect(pvuvConfig(page)).toHaveCount(1)
  await expectPvuvScriptsAfterInit(page, 1)
  await expect.poll(scripts).toBeGreaterThan(0)

  // HTTP 级：404 页面按访客实际请求的路径判断，敏感地址与应用区（含守卫改写成 404 的）不输出配置，普通 404 照常输出
  const prefix = PREFIX_LOCALE ? `/${PREFIX_LOCALE.toLowerCase()}` : ''
  const notFound = [
    ['/s', 0],
    ['/s/sample', 0],
    ['/admin/pvuv-e2e-space', 0],
    ...(prefix ? [[`${prefix}/app/pvuv-e2e-space`, 0] as const] : []),
    ['/__not-found', 1],
    ...(prefix ? [[`${prefix}/__not-found`, 1] as const] : []),
    ['/pvuv-e2e-missing', 1],
  ] as const
  for (const [path, count] of notFound) {
    const response = await page.request.get(path, { maxRedirects: 0 })
    expect(response.status(), path).toBe(404)
    expect((await response.text()).split('id="saas-pvuv"').length - 1, path).toBe(count)
  }

  // 2. 直接打开敏感页（邮件链接的形态）：不输出配置、不插入 f.js；再客户端跳到普通公开页
  for (const path of [
    `/reset-password?token=${TOKEN}`,
    `/accept-invitation?id=${INVITE}`,
    `/login?redirect=${encodeURIComponent(`/accept-invitation?id=${INVITE}`)}`,
    `/s/sample/${TOKEN}`,
  ]) {
    await page.goto(path)
    await expect(pvuvConfig(page)).toHaveCount(0)
    await expectPvuvScriptsAfterInit(page, 0)
    await navigateClient(page, '/')
    await expect(pvuvScript(page)).toHaveCount(1, { timeout: 60_000 })
    await waitForReport('pageview', '/')
  }

  // 3. 普通公开页带着外部传入的个人数据与 hash：页面照常统计，上报地址只剩路径与 utm_source
  await page.goto(`/pricing?utm_source=e2e&email=${encodeURIComponent(PERSONAL)}#r=${TOKEN}`)
  await expect(pvuvScript(page)).toHaveCount(1, { timeout: 60_000 })
  await waitForReport('pageview', '/pricing?utm_source=e2e')
  await navigateClient(page, '/')
  await waitForReport('pageview', '/')

  // 4. f.js 已在运行时客户端跳进敏感页，再跳出（被排除页的地址会成为下一页的 referrer）
  await page.goto('/')
  await expect(pvuvScript(page)).toHaveCount(1, { timeout: 60_000 })
  await waitForReport('pageview', '/')
  await navigateClient(page, `/reset-password?token=${TOKEN}`)
  await navigateClient(page, '/pricing')
  await waitForReport('pageview', '/pricing')

  // 5. 离开页面触发 page_leave（sendBeacon）
  await page.goto('about:blank')

  // 确实有上报到达（证明本用例覆盖了改写后的真实请求），且每条正文都不含令牌与个人数据
  const events = parseReports(reports)
  // 正向：带 utm 的公开页只剩 origin + 路径 + utm_source
  const pages = events.filter((event) => event.e === 'pageview').map((event) => event.u)
  expect(pages.map(reportPath)).toContain('/pricing?utm_source=e2e')
})

test('f.js 已在运行时客户端跳进带语言前缀或大小写变体的应用区：该页事件整条丢弃，下一页来源只留前缀', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { reports, waitForReport } = await interceptPvuv(page)
  await page.goto('/')
  await expect(pvuvScript(page)).toHaveCount(1, { timeout: 60_000 })
  await waitForReport('pageview', '/')
  // data-exclude 只认小写、未编码、无语言前缀的 /app：这些地址 f.js 照常发出页面浏览，由改写阶段丢弃。
  // 模板路由器会去掉语言前缀、应用区要登录，所以直接 pushState（f.js 监听的正是 history 变化）模拟单页应用跳进去
  const appPaths = ['/APP/pvuv-e2e-space', '/%61pp/pvuv-e2e-space']
  // 带语言前缀（大写变体）的应用区：/zh/app/…、/ZH/ACCOUNT/… 这类
  if (PREFIX_LOCALE)
    appPaths.unshift(
      `/${PREFIX_LOCALE.toLowerCase()}/app/pvuv-e2e-space`,
      `/${PREFIX_LOCALE.toUpperCase()}/ACCOUNT/pvuv-e2e-space`,
    )
  for (const path of appPaths) {
    await page.evaluate((target) => history.pushState(null, '', target), path)
    await navigateClient(page, '/pricing')
    await waitForReport('pageview', '/pricing', { allowDrops: true })
    await navigateClient(page, '/')
    await waitForReport('pageview', '/', { allowDrops: true })
  }
  // 丢弃的只有应用区那几页的事件，没有字段级删除与整请求丢弃以外的意外
  const counts = await page.evaluate(
    () => (window as unknown as { __pvuvDropped?: Record<string, number> }).__pvuvDropped ?? {},
  )
  expect(counts.events ?? 0, '应用区事件应被丢弃').toBeGreaterThan(0)
  expect(counts.fields ?? 0).toBe(0)
  await page.goto('about:blank')
  const events = parseReports(reports)
  expect(JSON.stringify(events)).not.toContain('pvuv-e2e-space')
  for (const event of events)
    expect(reportPath(event.u), String(event.e)).not.toMatch(/^\/(?:[^/]+\/)?(?:app|account)\b/i)
  const referrers = events
    .filter((event) => event.e === 'pageview' && reportPath(event.u) === '/pricing')
    .map((event) => reportPath(event.r))
  expect(referrers).toContain('/app')
  if (PREFIX_LOCALE) expect(referrers).toContain('/account')
})

test('f.js 已在运行时客户端跳进大小写变体的分享页与认证页：该页事件整条丢弃，下一页来源脱敏', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { reports, waitForReport } = await interceptPvuv(page)
  await page.goto('/')
  await expect(pvuvScript(page)).toHaveCount(1, { timeout: 60_000 })
  await waitForReport('pageview', '/')
  // data-exclude 区分大小写：这些地址 f.js 照常发出页面浏览，由改写阶段按门禁同一判定（isPvuvBlockedPath）丢弃。
  // 带语言前缀的写法由 pvuv-rewrite.test.ts 覆盖：停在带前缀的地址时客户端跳转会被改写到同一语言，等不到 /pricing
  const sensitive = [`/S/sample/${TOKEN}`, `/Login?redirect=%2Fapp%2F${TOKEN}`]
  for (const path of sensitive) {
    await page.evaluate((target) => history.pushState(null, '', target), path)
    await navigateClient(page, '/pricing')
    await waitForReport('pageview', '/pricing', { allowDrops: true })
    await navigateClient(page, '/')
    await waitForReport('pageview', '/', { allowDrops: true })
  }
  const counts = await page.evaluate(
    () => (window as unknown as { __pvuvDropped?: Record<string, number> }).__pvuvDropped ?? {},
  )
  expect(counts.events ?? 0, '敏感页事件应被丢弃').toBeGreaterThan(0)
  await page.goto('about:blank')
  const events = parseReports(reports)
  expect(JSON.stringify(events)).not.toContain(TOKEN)
  for (const event of events)
    expect(reportPath(event.u), String(event.e)).not.toMatch(/^\/(?:s|login)\b/i)
  const referrers = events
    .filter((event) => event.e === 'pageview' && reportPath(event.u) === '/pricing')
    .map((event) => reportPath(event.r))
  expect(referrers).toContain('/S/:token')
  expect(referrers).toContain('/Login')
})

test('自定义事件、外链点击与 not_found：属性与来源里的地址同样改写，不含令牌与个人数据', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { reports, waitForReport } = await interceptPvuv(page)
  await page.context().clearCookies()

  // 首触落地在分享页：之后自定义事件的 landing_path 属性来自这个带令牌的路径
  await page.goto(`/s/sample/${TOKEN}`)
  await expectPvuvScriptsAfterInit(page, 0)
  await navigateClient(page, '/pricing')
  await expect(pvuvScript(page)).toHaveCount(1, { timeout: 60_000 })
  await waitForReport('paywall_view')
  // 自定义事件：定价页的 paywall_view 由模板 trackEvent 转发；再直接调用 f.js 的接口发一条带地址属性的事件
  await page.evaluate((token) => {
    const pvuv = (window as unknown as { pvuv: (...args: unknown[]) => void }).pvuv
    pvuv('event', 'e2e_custom', {
      href: `${location.origin}/reset-password?token=${token}`,
      landing_path: `/s/sample/${token}`,
      plan: 'pro',
    })
  }, TOKEN)
  await waitForReport('e2e_custom')

  // 外链点击：f.js 记录外链完整地址（p.href），改写后只剩外站 origin
  await page.evaluate((token) => {
    const link = document.createElement('a')
    link.id = 'e2e-outbound'
    link.href = `https://external.example/callback?token=${token}#frag`
    link.target = '_blank'
    link.textContent = 'external'
    document.body.appendChild(link)
  }, TOKEN)
  const popup = page.waitForEvent('popup')
  await page.click('#e2e-outbound')
  await (await popup).close()
  await waitForReport('outbound_click')

  // not_found：来源（p.referrer）是上一个完整地址，带外部传入的邮箱；当前地址带令牌
  await navigateClient(page, `/?email=${encodeURIComponent(PERSONAL)}`)
  await navigateClient(page, `/no-such-page-e2e?token=${TOKEN}`)
  await page.evaluate(() => (window as unknown as { pvuv: (name: string) => void }).pvuv('404'))
  await waitForReport('not_found')
  await page.goto('about:blank')

  const events = parseReports(reports)
  const names = new Set(events.map((event) => event.e))
  for (const name of ['paywall_view', 'e2e_custom', 'outbound_click', 'not_found'])
    expect(names, `缺少 ${name} 事件`).toContain(name)
  const custom = events.find((event) => event.e === 'e2e_custom')
  expect(custom?.p).toMatchObject({ plan: 'pro', landing_path: '/s/:token' })
  const outbound = events.find((event) => event.e === 'outbound_click')
  expect(field(outbound ?? {}, 'p.href')).toBe('https://external.example')
  const notFound = events.find((event) => event.e === 'not_found')
  expect(reportPath(notFound?.u)).toBe('/no-such-page-e2e')
})

test('首触来源是另一个站：外站地址只留 origin，来源主机名照常保留，事件不被丢弃', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { reports, waitForReport } = await interceptPvuv(page)
  await page.context().clearCookies()
  const target = `/pricing?utm_source=other.example`
  // 本站 origin 取自 Playwright 配置的 baseURL：不先打开本站页面，外站才是首次来源
  const base = new URL(String(test.info().project.use.baseURL)).origin
  await page.context().route('https://other.example/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><meta name="referrer" content="unsafe-url"><a id="go" href="${base}${target}">go</a>`,
    }),
  )
  await page.goto(`https://other.example/landing/${TOKEN}?q=${encodeURIComponent(PERSONAL)}`)
  await page.click('#go')
  await page.waitForURL((url) => `${url.pathname}${url.search}` === target)
  // 确认浏览器确实把完整外站地址交给了页面，否则本用例证明不了改写
  expect(await page.evaluate(() => document.referrer)).toContain(`/landing/${TOKEN}`)
  await expect(pvuvScript(page)).toHaveCount(1, { timeout: 60_000 })
  // 等 f.js 真正发出页面浏览与模板转发的 paywall_view（机器负载高时脚本加载较慢）
  await waitForReport('paywall_view')
  await page.goto('about:blank')

  const events = parseReports(reports)
  const pageview = events.find((event) => event.e === 'pageview' && reportPath(event.u) === target)
  expect(pageview?.r).toBe('https://other.example')
  expect(field(pageview ?? {}, 'ft.r')).toBe('https://other.example')
  expect(field(pageview ?? {}, 'ft.s')).toBe('other.example')
  // 模板 trackEvent 转发的自定义事件：首触来源只是主机名，照常保留，事件不被丢弃
  const paywall = events.find((event) => event.e === 'paywall_view')
  expect(field(paywall ?? {}, 'p.source')).toBe('other.example')
})
