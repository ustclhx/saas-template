import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { type Browser, expect, type Page, test } from '@playwright/test'
import templateConfig from '../../../template.config.ts'
import { examplePricingCatalog } from '../scripts/pricing-snapshot.ts'
import { hydrated, message } from './fixtures.ts'
import { defaultLocale, enabledLocales, localePath } from './locales.ts'
import { PRICING_KIND_PARAM, PRICING_KINDS } from './pricing-kind.ts'

/**
 * 定价页预渲染后每次打开都先显示加载态，再换成真实价格（add-front-worker 1.5）：换上去时页面不能大跳。
 * 上限取「良好」的 0.1（https://web.dev/articles/cls ，2026-12-24 核对）；这里把全部移动直接相加，比官方按时间窗取最大更严。
 * 失败时先看骨架与真实内容是否还共用布局（features/marketing/pricing-page.tsx 的 PricingColumns 等）。
 */
const MAX_LAYOUT_SHIFT = 0.1
const DEVICES = {
  desktop: { viewport: { width: 1280, height: 720 } },
  mobile: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
} as const
type Device = keyof typeof DEVICES
type Kind = (typeof PRICING_KINDS)[number]

const types = {
  both: ['subscription', 'credit_pack'],
  subscriptions: ['subscription'],
  packs: ['credit_pack'],
} as const satisfies Record<Kind, readonly string[]>

/** 项目的示例目录里属于这种类型的部分，按正式目录返回 */
function catalogOf(kind: Kind) {
  const { plans, prices } = examplePricingCatalog()
  const kept = plans.filter((plan) => types[kind].some((type) => type === plan.type))
  return {
    plans: kept,
    prices: prices.filter((price) => kept.some((plan) => plan.id === price.planId)),
    providers: [{ id: 'stripe', available: true }],
  }
}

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
  await page.route('**/_serverFn/**', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/_serverFn/')[1] ?? ''
    if (!Buffer.from(id, 'base64url').toString().includes('getMarketingPricing'))
      return route.continue()
    if (await outcome) await route.fulfill({ json: { result: catalogOf(kind), context: {} } })
    else await route.abort()
  })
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
  const loading = page.getByRole('status', {
    name: message('pricing_page_loading', locale),
  })
  await expect(loading).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  return {
    page,
    loading,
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

async function screenshot(page: Page, name: string) {
  const dir = process.env.PRICING_LAYOUT_SCREENSHOTS
  if (!dir) return
  mkdirSync(dir, { recursive: true })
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
}

test.skip(!templateConfig.billing.enabled, '关闭计费的项目没有定价页')

// 首次打开要等 dev 服务器编译整页，负载高时超过 hydrated 的 30 秒；先预热，不占用用例的时限
test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  const page = await browser.newPage(baseURL ? { baseURL } : {})
  await page.goto('/pricing', { timeout: 120_000 })
  await expect(page.locator('html[data-hydrated]')).toBeAttached({ timeout: 120_000 })
  await page.close()
})

for (const kind of PRICING_KINDS)
  for (const device of Object.keys(DEVICES) as Device[]) {
    for (const locale of enabledLocales)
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
        await expect(pricing.loading).toHaveCount(0)
        await expect(page.getByText('$').first()).toBeVisible()
        const shift = await layoutShift(page)
        test.info().annotations.push({ type: 'layout-shift', description: shift.toFixed(4) })
        console.log(`[layout-shift] ${name} ${shift.toFixed(4)}`)
        await screenshot(page, `${name}-ready`)
        expect(shift).toBeLessThanOrEqual(MAX_LAYOUT_SHIFT)
        await pricing.close()
      })

    test(`读取失败、重试到成功时页面不大跳：${kind} ${device}`, async ({ browser, baseURL }) => {
      test.setTimeout(120_000)
      const pricing = await openPricing(browser, baseURL, { kind, device, locale: defaultLocale })
      const { page } = pricing
      const name = `${kind}-${device}-failed`
      const retry = page.getByRole('button', { name: message('pricing_page_retry') })
      pricing.read(false)
      // 四次间隔重读用尽才显示重试：每次快进都超过最长间隔（8 秒的 1.5 倍）
      await expect(async () => {
        await page.clock.fastForward(12_000)
        await expect(retry).toBeVisible({ timeout: 500 })
      }).toPass({ timeout: 40_000 })
      const failed = await layoutShift(page)
      await screenshot(page, name)
      pricing.read(true)
      await retry.click()
      await expect(page.getByText('$').first()).toBeVisible()
      await expect(retry).toHaveCount(0)
      const shift = await layoutShift(page)
      console.log(`[layout-shift] ${name} ${failed.toFixed(4)} retried ${shift.toFixed(4)}`)
      expect(shift).toBeLessThanOrEqual(MAX_LAYOUT_SHIFT)
      await pricing.close()
    })
  }
