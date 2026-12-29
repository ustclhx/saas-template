import { createHmac, randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import {
  APP_URL,
  fixtureDb,
  hydrated,
  message,
  PASSWORD,
  register,
  signOutFromAccountMenu,
  simulateClientIp,
} from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 打开 auth.twoFactor 后的登录第二步（openspec add-two-factor-sign-in）。
// 用 playwright.two-factor.config.ts 运行：默认配置的 dev 服务器里开关是关的。

const NAME = 'Two Factor Owner'

/** otpauth 地址里的密钥是 Base32 */
function base32(value: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = [...value.replace(/=+$/, '')]
    .map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0'))
    .join('')
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)))
}

/** 验证器此刻显示的 6 位数字（RFC 6238，30 秒、SHA-1） */
function authenticatorCode(totpURI: string) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const digest = createHmac('sha1', base32(new URL(totpURI).searchParams.get('secret') ?? ''))
    .update(counter)
    .digest()
  const offset = (digest.at(-1) ?? 0) & 15
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

const wrongCode = (totpURI: string) =>
  authenticatorCode(totpURI) === '000000' ? '111111' : '000000'

const passwordForm = (page: Page) =>
  page.getByRole('form', { name: message('auth_sign_in_with_password') })
const secondStep = (page: Page) =>
  page.getByRole('form', { name: message('auth_two_factor_title') })
const submit = (page: Page) =>
  secondStep(page)
    .getByRole('button', { name: message('auth_sign_in'), exact: true })
    .click()

/** 注册、在「个人资料与安全」页开启两步验证，并核对状态文字不刷新就变 */
async function accountWithTwoFactor(page: Page) {
  await simulateClientIp(page)
  await stubTurnstile(page)
  const email = `two-factor-${randomUUID()}@example.com`
  await register(page, email, NAME)
  await page.goto('/account')
  await hydrated(page)
  const section = page.getByRole('region', { name: message('account_twofactor_heading') })
  await expect(section.getByText(message('account_twofactor_disabled'))).toBeVisible()
  await section.getByLabel(message('account_twofactor_password')).fill(PASSWORD)
  await section.getByRole('button', { name: message('account_twofactor_enable') }).click()
  const codes = section.locator('code')
  await expect(codes).toHaveCount(11)
  const [totpURI = '', ...backupCodes] = await codes.allTextContents()
  await section.getByLabel(message('account_twofactor_code')).fill(authenticatorCode(totpURI))
  await section.getByRole('button', { name: message('account_twofactor_verify') }).click()
  await expect(
    section.getByText(message('account_twofactor_enabled'), { exact: true }),
  ).toBeVisible()
  await expect(section.getByText(message('account_twofactor_disabled'))).toHaveCount(0)
  return { email, totpURI, backupCodes, section }
}

async function signOut(page: Page) {
  await page.goto('/app')
  await expect(page).toHaveURL(APP_URL)
  await signOutFromAccountMenu(page, NAME)
}

async function enterPassword(page: Page, email: string, path = '/login') {
  await page.goto(path)
  await passwordForm(page).getByLabel(message('auth_email'), { exact: true }).fill(email)
  await resubmitPassword(page)
}

async function resubmitPassword(page: Page) {
  await passwordForm(page).getByLabel(message('auth_password'), { exact: true }).fill(PASSWORD)
  await passwordForm(page)
    .getByRole('button', { name: message('auth_sign_in'), exact: true })
    .click()
  await expect(secondStep(page)).toBeVisible()
}

const codeInput = (page: Page) => secondStep(page).getByLabel(message('auth_two_factor_code'))
const backupInput = (page: Page) =>
  secondStep(page).getByLabel(message('auth_two_factor_backup_code'))

test('验证码登录：密码后停在第二步，输错有提示，通过后回到原来的页面', async ({ page }) => {
  const { email, totpURI } = await accountWithTwoFactor(page)
  await signOut(page)

  // 未登录打开空间内页会带着来源去登录页，第二步通过后回到同一页同一节
  await page.goto('/app/two-factor-return/settings?from=mail#members')
  await expect(page).toHaveURL(/\/login\?redirect=/)
  await enterPassword(page, email, page.url())
  await expect(page).toHaveURL(/\/login\?redirect=/)
  // 第二步完成前没有会话
  expect(await (await page.request.get('/api/auth/get-session')).json()).toBeNull()

  await codeInput(page).fill(wrongCode(totpURI))
  await submit(page)
  await expect(secondStep(page).getByRole('alert')).toHaveText(
    message('auth_error_two_factor_invalid_code'),
  )

  await codeInput(page).fill(authenticatorCode(totpURI))
  await submit(page)
  await expect(page).toHaveURL(/\/app\/two-factor-return\/settings\?from=mail#members$/)
  await page.goto('/account')
  await expect(
    page.getByRole('region', { name: message('account_twofactor_heading') }),
  ).toContainText(message('account_twofactor_enabled'))
})

test('备用码登录：用过的码不能再用，换一个可以', async ({ page }) => {
  const { email, backupCodes } = await accountWithTwoFactor(page)
  const [first = '', second = ''] = backupCodes
  await signOut(page)

  await enterPassword(page, email)
  await page.getByRole('button', { name: message('auth_two_factor_use_backup_code') }).click()
  await backupInput(page).fill(first)
  await submit(page)
  await expect(page).toHaveURL(APP_URL)
  await signOutFromAccountMenu(page, NAME)

  await enterPassword(page, email)
  await page.getByRole('button', { name: message('auth_two_factor_use_backup_code') }).click()
  await backupInput(page).fill(first)
  await submit(page)
  await expect(secondStep(page).getByRole('alert')).toHaveText(
    message('auth_error_two_factor_invalid_backup_code'),
  )
  // 抄写时常见的首尾空格不影响
  await backupInput(page).fill(` ${second} `)
  await submit(page)
  await expect(page).toHaveURL(APP_URL)
})

test('返回、等待过久、会话被撤销与尝试过多都回到密码步骤，账号锁定时说明要等多久', async ({
  page,
}) => {
  const { email, totpURI } = await accountWithTwoFactor(page)
  const session = (await page.context().cookies()).filter(({ name }) =>
    name.endsWith('session_token'),
  )
  expect(session).toHaveLength(1)
  await signOut(page)
  const sql = fixtureDb()
  try {
    await enterPassword(page, email)
    await page.getByRole('button', { name: message('auth_two_factor_back') }).click()
    await expect(passwordForm(page).getByLabel(message('auth_email'), { exact: true })).toHaveValue(
      email,
    )
    await expect(passwordForm(page).getByRole('alert')).toHaveCount(0)

    // 等待过久：第二步的凭据已失效
    await resubmitPassword(page)
    const [account] = await sql`select id from "user" where email=${email}`
    const userId = String(account?.id)
    await sql`update verification set expires_at = now() - interval '1 second'
      where value=${userId} and identifier like '2fa-%'`
    await codeInput(page).fill(authenticatorCode(totpURI))
    await submit(page)
    await expect(passwordForm(page).getByRole('alert')).toHaveText(
      message('auth_error_two_factor_expired'),
    )

    // 浏览器里留着已被撤销的会话（另一标签页登录后会话被撤销）
    await resubmitPassword(page)
    await page.context().addCookies(session)
    await codeInput(page).fill(authenticatorCode(totpURI))
    await submit(page)
    await expect(passwordForm(page).getByRole('alert')).toHaveText(
      message('auth_error_two_factor_expired'),
    )

    // 前面的提交已接近同一来源 IP 每分钟 10 次的上限，换一个来源
    await simulateClientIp(page)
    // 同一次登录输错超过上限
    await resubmitPassword(page)
    await sql`update verification set value='5' where identifier in (
      select '2fa-attempts-' || identifier from verification
      where value=${userId} and identifier like '2fa-%' and expires_at > now())`
    await codeInput(page).fill(authenticatorCode(totpURI))
    await submit(page)
    await expect(passwordForm(page).getByRole('alert')).toHaveText(
      message('auth_error_two_factor_too_many_attempts'),
    )

    // 多次登录累计输错，账号暂时锁定
    await resubmitPassword(page)
    await sql`update two_factor set locked_until = now() + interval '10 minutes'
      where user_id=${userId}`
    await codeInput(page).fill(authenticatorCode(totpURI))
    await submit(page)
    await expect(secondStep(page).getByRole('alert')).toHaveText(
      message('auth_error_two_factor_locked'),
    )
  } finally {
    await sql.end()
  }
})

test('关闭两步验证：状态文字立即变，之后只用密码就能登录', async ({ page }) => {
  const { email, section } = await accountWithTwoFactor(page)
  await section.getByLabel(message('account_twofactor_password')).fill(PASSWORD)
  await section.getByRole('button', { name: message('account_twofactor_disable') }).click()
  await expect(
    section.getByText(message('account_twofactor_disabled'), { exact: true }),
  ).toBeVisible()
  await expect(section.getByText(message('account_twofactor_enabled'))).toHaveCount(0)
  await signOut(page)
  await page.goto('/login')
  const form = passwordForm(page)
  await form.getByLabel(message('auth_email'), { exact: true }).fill(email)
  await form.getByLabel(message('auth_password'), { exact: true }).fill(PASSWORD)
  await form.getByRole('button', { name: message('auth_sign_in'), exact: true }).click()
  await expect(page).toHaveURL(APP_URL)
})
