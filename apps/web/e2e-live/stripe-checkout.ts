import { expect, type FrameLocator, type Locator, type Page } from '@playwright/test'
import { message } from '../e2e/fixtures.ts'
import { chooseOption } from '../e2e/select.ts'

/** 带占位符的文案取占位符之前的一段，转成从开头匹配的正则（如「Current plan: {plan}」后接套餐名） */
export function messageStart(key: string, after = ''): RegExp {
  const head = message(key).split('{')[0] ?? ''
  return new RegExp(`^${head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${after}`)
}

/** 账单页报价选项：「套餐名 … · 金额 / 周期」，周期文字取文案键（billing_page_per_month / per_year） */
export function priceOption(plan: string, amount: string, interval: 'month' | 'year'): RegExp {
  const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const per = message(interval === 'month' ? 'billing_page_per_month' : 'billing_page_per_year')
  return new RegExp(`^${plan}\\b.* · ${escapeRegExp(amount)} ${escapeRegExp(per)}$`)
}

// Stripe 托管结账页的操作，供 10.1 与 staging 的 11.1 场景复用。
// 只用于测试模式：卡号为 Stripe 官方测试卡，服务端运行时也只接受 sk_test_ 密钥。
export const STRIPE_TEST_CARDS = {
  success: '4242 4242 4242 4242',
  declined: '4000 0000 0000 0002',
} as const

/**
 * 在账单页选择 Stripe 与匹配的报价并进入托管结账页。报价按正则匹配选项文字，
 * 因为套餐名来自 seed 数据（模板默认为 `Pro (template example)`），派生项目会改名。
 */
export async function startStripeCheckout(page: Page, slug: string, price: RegExp) {
  await page.goto(`/app/${slug}/billing`)
  await chooseOption(
    page.getByRole('combobox', { name: message('billing_page_payment_method'), exact: true }),
    {
      value: 'stripe',
    },
  )
  await chooseOption(
    page.getByRole('combobox', { name: message('billing_page_plan'), exact: true }),
    price,
  )
  await page.getByRole('button', { name: message('billing_page_checkout') }).click()
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 60_000 })
}

/**
 * 托管结账页的表单：旧版直接在页面上，新版（2026-12 起实测）整个表单在一层 iframe 里。
 * 两处都等，先出现卡号输入框的就是表单所在的位置。
 */
async function checkoutForm(page: Page): Promise<Page | FrameLocator> {
  const card = (scope: Page | FrameLocator): Locator =>
    scope
      .getByRole('textbox', { name: 'Card number' })
      .or(scope.getByPlaceholder('1234 1234 1234 1234'))
      .first()
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    // 页面本身和每个直属 iframe 都找一遍（顶层可能有多个 iframe，付款表单不一定排第一）
    const frames = await page.locator('iframe').count()
    const candidates: (Page | FrameLocator)[] = [
      page,
      ...Array.from({ length: frames }, (_, i) => page.frameLocator('iframe').nth(i)),
    ]
    for (const scope of candidates)
      if (
        await card(scope)
          .isVisible()
          .catch(() => false)
      )
        return scope
    await page.waitForTimeout(500)
  }
  throw new Error('Stripe Checkout card form did not appear')
}

/** 在托管结账页用测试卡付款；字段因 Stripe 页面版本与地区而异，可选字段存在时才填写 */
export async function payOnStripeCheckout(
  page: Page,
  email: string,
  card: string = STRIPE_TEST_CARDS.success,
) {
  const form = await checkoutForm(page)
  // 已有 Stripe Customer 时邮箱只读展示（输入框禁用或没有输入框）；只在可编辑时填写
  // 可选字段不存在时 isEditable / isChecked 会一直等：先看是否可见，再带短超时判断
  const emailBox = form.getByRole('textbox', { name: 'Email' }).first()
  if (
    (await emailBox.isVisible().catch(() => false)) &&
    (await emailBox.isEditable({ timeout: 2_000 }).catch(() => false))
  )
    await emailBox.fill(email, { timeout: 2_000 })
  const field = (name: RegExp, placeholder: string | RegExp) =>
    form.getByRole('textbox', { name }).or(form.getByPlaceholder(placeholder)).first()
  // 卡号输入后 Stripe 会格式化并跳焦点：逐项填写并确认值留住了，没留住就重填
  const fills: [Locator, string][] = [
    [field(/^Card number$/i, '1234 1234 1234 1234'), card],
    [field(/^Expiration/i, 'MM / YY'), '12 / 34'],
    [field(/^(Security code|CVC)$/i, 'CVC'), '123'],
  ]
  for (const [box, value] of fills) {
    await expect(async () => {
      if (!(await box.inputValue())) await box.fill(value)
      expect(await box.inputValue()).not.toBe('')
    }).toPass({ timeout: 15_000 })
  }
  const name = form.getByRole('textbox', { name: /name on card|cardholder name/i })
  if (await name.isVisible().catch(() => false)) await name.fill('E2E Tester')
  const zip = field(/ZIP|Postal/i, /ZIP|Postal/i)
  if (await zip.isVisible().catch(() => false)) await zip.fill('94103')
  // Link「保存信息」默认勾选时要求手机号，测试中取消勾选
  const saveInfo = form.getByRole('checkbox', { name: /Save my information/i }).first()
  if (
    (await saveInfo.isVisible().catch(() => false)) &&
    (await saveInfo.isChecked({ timeout: 2_000 }).catch(() => false))
  )
    await saveInfo.uncheck({ timeout: 2_000 })
  // 提交按钮：旧版有固定 testid；新版按钮名为 Subscribe / Pay（不能匹配到「Pay securely with Link」）
  await form
    .getByTestId('hosted-payment-submit-button')
    .or(form.getByRole('button', { name: /^(Subscribe|Pay|Start trial)$/ }))
    .first()
    .click()
}

/**
 * 在账单页「购买积分包」分区用 Stripe 购买积分包（add-ui-design-system 8.7 起积分包不在 Plan 下拉中）。
 * `pack` 匹配按钮的无障碍名称「Buy {套餐名}」。
 */
export async function buyPackOnStripe(page: Page, slug: string, pack: RegExp) {
  await page.goto(`/app/${slug}/billing`)
  await chooseOption(
    page.getByRole('combobox', { name: message('billing_page_payment_method'), exact: true }),
    {
      value: 'stripe',
    },
  )
  const packs = page.getByRole('region', { name: message('billing_page_packs_title') })
  await packs.getByRole('button', { name: pack }).click()
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 60_000 })
}

/** 付款后回到应用的结账回跳页 */
export async function expectBillingReturn(page: Page, slug: string) {
  await page.waitForURL(new RegExp(`/app/${slug}/billing-return`), { timeout: 90_000 })
  await expect(page).toHaveURL(new RegExp(`/app/${slug}/billing-return`))
}

/** 已有 Stripe 订阅时在账单页选择目标报价并点击 Change plan，返回所选 plan_price id */
export async function chooseChange(page: Page, price: RegExp, notice?: RegExp) {
  await chooseOption(
    page.getByRole('combobox', { name: message('billing_page_payment_method'), exact: true }),
    {
      value: 'stripe',
    },
  )
  const planPriceId = await chooseOption(
    page.getByRole('combobox', { name: message('billing_page_plan'), exact: true }),
    price,
  )
  if (!planPriceId) throw new Error('Plan-change acceptance target price is missing')
  // 周期变更须在确认前展示生效时间说明
  if (notice) await expect(page.getByText(notice)).toBeVisible()
  await expect(
    page.getByRole('button', { name: message('billing_page_change_plan'), exact: true }),
  ).toBeEnabled()
  await page.getByRole('button', { name: message('billing_page_change_plan'), exact: true }).click()
  return planPriceId
}
