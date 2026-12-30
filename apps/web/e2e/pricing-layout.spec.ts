import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Browser, expect, type Page, test } from '@playwright/test'
import templateConfig from '../../../template.config.ts'
import { hydrated, message } from './fixtures.ts'
import { hasRouterLink } from './header-link.ts'
import { enabledLocales, localePath } from './locales.ts'
import {
  availableKinds,
  catalogOf,
  type Kind,
  pricingArea,
  routePricing,
} from './pricing-catalog.ts'
import { PRICING_KIND_PARAM } from './pricing-kind.ts'

/**
 * 服务端等不到正式目录时，定价页先显示加载态，再换成真实价格（add-front-worker design §7.2）：换上去时页面不能大跳。
 * 上限取「良好」的 0.1（https://web.dev/articles/cls ，2026-12-24 核对）；这里把全部移动直接相加，比官方按时间窗取最大更严。
 * 失败时先看骨架与真实内容是否还共用布局（features/marketing/pricing-frame.tsx 的 PricingColumns 等）。
 */
const MAX_LAYOUT_SHIFT = 0.1
const DEVICES = {
  desktop: { viewport: { width: 1280, height: 720 } },
  mobile: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
} as const
type Device = keyof typeof DEVICES
async function openPricing(
  browser: Browser,
  baseURL: string | undefined,
  { kind, device, locale }: { kind: Kind; device: Device; locale: string },
) {
  const context = await browser.newContext({ ...(baseURL && { baseURL }), ...DEVICES[device] })
  const page = await context.newPage()
  // 失败用例快进重读间隔，不真等
  await page.clock.install()
  // 目录读取由用例决定何时成功或失败，页面先停在加载态
  let settle: (ok: boolean) => void = () => {}
  let outcome = new Promise<boolean>((resolve) => {
    settle = resolve
  })
  await routePricing(page, async () => ((await outcome) ? catalogOf(kind) : undefined))
  await page.addInitScript(() => {
    const shifts: number[] = []
    Object.assign(window, { layoutShifts: shifts })
    // 点击重试后半秒内的移动官方不计，这里照样计入
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        shifts.push((entry as PerformanceEntry & { value: number }).value)
    }).observe({ type: 'layout-shift', buffered: true })
  })
  await page.goto(`${localePath(locale, '/pricing')}?${PRICING_KIND_PARAM}=${kind}`)
  await hydrated(page)
  await expect(pricingArea(page, 'loading')).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  return {
    page,
    /** 之后的读取全部成功或失败；已在等待的读取也按它结束 */
    read(ok: boolean) {
      settle(ok)
      outcome = Promise.resolve(ok)
    },
    close: () => context.close(),
  }
}

async function layoutShift(page: Page) {
  // 移动在下一帧绘制后才上报
  await page.waitForTimeout(500)
  const shifts = await page.evaluate(
    () => (window as unknown as { layoutShifts: number[] }).layoutShifts,
  )
  return shifts.reduce((sum, value) => sum + value, 0)
}

function shiftCount(page: Page) {
  return page.evaluate(() => (window as unknown as { layoutShifts: number[] }).layoutShifts.length)
}

async function screenshot(page: Page, name: string) {
  const dir = process.env.PRICING_LAYOUT_SCREENSHOTS
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  // 整页截图会临时改窗口高度，把页头和正文挪一下；这段移动与页面无关，拍完丢掉
  const before = await shiftCount(page)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    // 换深浅色有颜色过渡，直接拍到终态
    await page.screenshot({
      path: join(dir, `${name}-${colorScheme}.png`),
      fullPage: true,
      animations: 'disabled',
    })
  }
  await page.emulateMedia({ colorScheme: null })
  await page.waitForTimeout(500)
  await page.evaluate((count) => {
    ;(window as unknown as { layoutShifts: number[] }).layoutShifts.length = count
  }, before)
}

test.skip(!templateConfig.billing.enabled, '关闭计费的项目没有定价页')

// 首次打开要等 dev 服务器编译整页，负载高时超过 hydrated 的 30 秒；先预热，不占用用例的时限
test.beforeAll(async ({ browser, baseURL }) => {
  const [locale] = enabledLocales
  if (locale === undefined || !templateConfig.billing.enabled) return
  test.setTimeout(180_000)
  const page = await browser.newPage(baseURL ? { baseURL } : {})
  await page.goto(localePath(locale, '/pricing'), { timeout: 120_000 })
  await expect(page.locator('html[data-hydrated]')).toBeAttached({ timeout: 120_000 })
  await page.close()
})

for (const kind of availableKinds())
  for (const device of Object.keys(DEVICES) as Device[])
    for (const locale of enabledLocales) {
      test(`真实价格换掉加载态时页面不大跳：${kind} ${device} ${locale}`, async ({
        browser,
        baseURL,
      }) => {
        test.setTimeout(90_000)
        const pricing = await openPricing(browser, baseURL, { kind, device, locale })
        const { page } = pricing
        const name = `${kind}-${device}-${locale}`
        await screenshot(page, `${name}-loading`)
        pricing.read(true)
        await expect(pricingArea(page, 'ready')).toBeVisible()
        await expect(page.getByText('$').first()).toBeVisible()
        const shift = await layoutShift(page)
        test.info().annotations.push({ type: 'layout-shift', description: shift.toFixed(4) })
        console.log(`[layout-shift] ${name} ${shift.toFixed(4)}`)
        await screenshot(page, `${name}-ready`)
        expect(shift).toBeLessThanOrEqual(MAX_LAYOUT_SHIFT)
        await pricing.close()
      })

      test(`读取失败、重试到成功时页面不大跳：${kind} ${device} ${locale}`, async ({
        browser,
        baseURL,
      }) => {
        test.setTimeout(120_000)
        const pricing = await openPricing(browser, baseURL, { kind, device, locale })
        const { page } = pricing
        const name = `${kind}-${device}-${locale}-failed`
        const retry = page.getByRole('button', { name: message('pricing_page_retry', locale) })
        pricing.read(false)
        // 四次间隔重读用尽才显示重试：每次快进都超过最长间隔（8 秒的 1.5 倍）
        await expect(async () => {
          await page.clock.fastForward(12_000)
          await expect(retry).toBeVisible({ timeout: 500 })
        }).toPass({ timeout: 40_000 })
        const failed = await layoutShift(page)
        await screenshot(page, name)
        pricing.read(true)
        // 键盘重试：按钮随失败提示消失后，焦点落在目录区，不回到页面开头
        await retry.focus()
        await page.keyboard.press('Enter')
        await expect(page.locator('[data-pricing-state]')).toBeFocused()
        await expect(pricingArea(page, 'ready')).toBeVisible()
        await expect(retry).toHaveCount(0)
        const shift = await layoutShift(page)
        console.log(`[layout-shift] ${name} ${failed.toFixed(4)} retried ${shift.toFixed(4)}`)
        expect(shift).toBeLessThanOrEqual(MAX_LAYOUT_SHIFT)
        await pricing.close()
      })
    }

test('站内进入时读取失败：读屏能听到失败提示，键盘重试后焦点落在目录区并显示价格', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const [locale = ''] = enabledLocales
  const [kind = 'both'] = availableKinds()
  let online = false
  await page.clock.install()
  await routePricing(page, () => (online ? catalogOf(kind) : undefined))
  await page.goto(localePath(locale, '/'))
  await hydrated(page)
  // 页头的定价链接在有的项目里是普通链接、点击即整页打开，博客也可能关闭；站内进入由路由切换地址，不依赖项目的链接写法
  await page.evaluate(
    (path) => {
      Object.assign(window, { sameDocument: true })
      window.history.pushState({}, '', path)
    },
    localePath(locale, '/pricing'),
  )
  const status = page.locator('[data-pricing-state] > [role="status"]')
  await expect(status).toHaveText(message('pricing_page_loading', locale))
  // 状态区从加载到失败是同一个元素，只换文字，读屏才会播报
  await status.evaluate((element) => Object.assign(window, { pricingStatus: element }))
  const retry = page.getByRole('button', { name: message('pricing_page_retry', locale) })
  await expect(async () => {
    await page.clock.fastForward(12_000)
    await expect(retry).toBeVisible({ timeout: 500 })
  }).toPass({ timeout: 40_000 })
  await expect(status).toContainText(message('pricing_page_error_title', locale))
  expect(
    await status.evaluate(
      (element) => (window as unknown as { pricingStatus: Element }).pricingStatus === element,
    ),
  ).toBe(true)
  online = true
  await retry.focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-pricing-state]')).toBeFocused()
  await expect(pricingArea(page, 'ready')).toBeVisible()
  await expect(page.locator('[data-pricing-state]')).toBeFocused()
  await expect(page.getByText('$').first()).toBeVisible()
  // 全程没有整页刷新，走的确实是站内跳转
  expect(await page.evaluate(() => 'sameDocument' in window)).toBe(true)
})

const HEADER = new URL('../src/features/marketing/site-header.tsx', import.meta.url)
/** 由模板生成的项目根目录有这个文件，页头可能换成了自己的写法 */
const root = fileURLToPath(new URL('../../..', import.meta.url))
const derived = existsSync(join(root, '.template-base.json'))

test('认得出页头定价链接是不是路由链接，写法不同不影响', () => {
  const header = (link: string, name = 'Link') =>
    `import { ${name} } from '@tanstack/react-router'\nexport const Header = () => <nav>${link}</nav>`
  for (const link of [
    '<Link to="/pricing">x</Link>',
    `<Link to={"/pricing"}>x</Link>`,
    '<Link to={`/pricing`} className="a">x</Link>',
    '<Link className={a > b ? c : d} to="/pricing" />',
  ])
    expect(hasRouterLink(header(link), '/pricing'), link).toBe(true)
  expect(hasRouterLink(header('<Go to="/pricing" />', 'Link as Go'), '/pricing')).toBe(true)
  for (const link of ['<a href="/pricing">x</a>', '<Link to="/blog">x</Link>'])
    expect(hasRouterLink(header(link), '/pricing'), link).toBe(false)
  expect(hasRouterLink('const Link = "a"; <Link to="/pricing" />', '/pricing')).toBe(false)
})

test('点页头的定价链接打开定价页；路由链接是站内打开，不整页刷新', async ({ page }) => {
  const [locale = ''] = enabledLocales
  const path = localePath(locale, '/pricing')
  await page.goto(localePath(locale, '/'))
  await hydrated(page)
  const link = page.locator(`header a[href="${path}"]:visible`).first()
  test.skip(derived && (await link.count()) === 0, '本项目的页头没有定价链接')
  await page.evaluate(() => Object.assign(window, { sameDocument: true }))
  await link.click()
  await expect(page).toHaveURL((url) => url.pathname === path)
  await expect(page.locator('[data-pricing-state]')).toBeVisible()
  // 模板的页头必须站内打开；生成的项目改成普通链接的，点击即整页打开，只核对到达
  if (!derived || (existsSync(HEADER) && hasRouterLink(readFileSync(HEADER, 'utf8'), '/pricing')))
    expect(await page.evaluate(() => 'sameDocument' in window)).toBe(true)
})
