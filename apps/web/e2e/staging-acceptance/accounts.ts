import { expect, type Locator, type Page } from '@playwright/test'
import { stubTurnstile } from '../turnstile.ts'

export const HUMAN_LOGIN_TIMEOUT = 5 * 60_000
/** 无人值守或本地时没有人工操作，表单提交与跳转只预留常规等待。 */
export const AUTOMATED_LOGIN_TIMEOUT = 60_000
export const guidancePrefix = '[验收准备] '

/**
 * 无人值守（add-media-provider-fallback D10）：专用密码验收管理员自动登录，可无头运行，
 * Turnstile 用测试桩（staging 使用 Cloudflare 官方测试 key，服务端仍真实 siteverify）。
 * 未设置时保持人工登录流程。
 */
export function isUnattended() {
  return process.env.STAGING_ACCEPTANCE_UNATTENDED === '1'
}

export type SessionUser = { id: string; email: string; role?: string }

export async function sessionUser(page: Page): Promise<SessionUser> {
  const response = await page.request.get('/api/auth/get-session')
  if (!response.ok()) throw new Error(`${guidancePrefix}无法读取当前登录会话，请重新登录`)
  const data = await response.json()
  if (
    !data?.user ||
    typeof data.user.id !== 'string' ||
    typeof data.user.email !== 'string' ||
    data.session?.impersonatedBy
  )
    throw new Error(`${guidancePrefix}需要真实用户会话，请退出模拟登录后重新登录`)
  return data.user
}

export function adminIdentity(user: SessionUser, dedicatedEmail?: string, targetId?: string) {
  if (
    !user.role
      ?.split(',')
      .map((role) => role.trim())
      .includes('admin')
  )
    throw new Error(`${guidancePrefix}当前账号不是平台管理员，请使用有 /admin 权限的账号登录`)
  if (
    (dedicatedEmail && user.email.trim().toLowerCase() === dedicatedEmail.trim().toLowerCase()) ||
    (targetId && targetId === user.id)
  )
    throw new Error(`${guidancePrefix}专用测试用户必须与当前管理员不同`)
  return user
}

export async function registerAccount(page: Page, email: string, password: string, name: string) {
  const local = process.env.STAGING_ACCEPTANCE_LOCAL === '1'
  if (local)
    await page
      .context()
      .setExtraHTTPHeaders({ 'cf-connecting-ip': `192.0.2.${1 + Math.floor(Math.random() * 254)}` })
  if (local || isUnattended()) await stubTurnstile(page)
  const timeout = local ? 20_000 : isUnattended() ? AUTOMATED_LOGIN_TIMEOUT : HUMAN_LOGIN_TIMEOUT
  await page.goto('/register')
  const form = page.getByRole('form', { name: 'Create an account' })
  await form.getByLabel('Name', { exact: true }).fill(name)
  await form.getByLabel('Email', { exact: true }).fill(email)
  await form.getByLabel('Password', { exact: true }).fill(password)
  await form.getByRole('button', { name: 'Create account', exact: true }).click({ timeout })
  await page.waitForURL(/\/app\/[^/?#]+\/?$/, { timeout })
}

// 两类测试账号共用只读存在性检查；注册成功但后续失败时，重跑也不会再次注册。
export async function ensureRegisteredAccount<T extends { id: string }>(
  page: Page,
  readAccount: () => Promise<T | undefined>,
  email: string,
  password: string,
  name: string,
): Promise<{ account: T; registered: boolean }> {
  const existing = await readAccount()
  if (existing) return { account: existing, registered: false }
  await registerAccount(page, email, password, name)
  const account = await readAccount()
  if (!account) throw new Error(`${guidancePrefix}注册后未找到测试账号，请核对注册状态后重跑`)
  return { account, registered: true }
}

export function checkUserReadiness(
  userId: string,
  workspaceId: string,
  models: readonly string[],
  requiredModels: readonly string[],
  balance: number | undefined,
  debt: number,
) {
  const missing = models.includes('*') ? [] : requiredModels.filter((key) => !models.includes(key))
  const steps = []
  if (missing.length)
    steps.push(
      `需要管理员在 /admin 为 ${userId} 的空间 ${workspaceId} 准备套餐 features.models 权限：${missing.join(', ')}`,
    )
  if (balance !== undefined && balance < 30)
    steps.push(
      `需要管理员在 /admin 为 ${userId} 的空间 ${workspaceId} 调整可用积分 ≥ 30（当前 ${balance}）`,
    )
  if (debt > 0)
    steps.push(
      `需要管理员在 /admin 为 ${userId} 的空间 ${workspaceId} 清偿积分欠费（当前 ${debt}）`,
    )
  if (steps.length) throw new Error(`${guidancePrefix}${steps.join('\n')}`)
}

// 只通过已有后台 UI 发放；先查审计再提交，同一空间/runId 重跑不会生成新的调整。
export async function ensureAcceptanceCredits(
  page: Page,
  readAdjustments: () => Promise<{ id: string }[]>,
  balance: number,
  reason: string,
) {
  const existing = await readAdjustments()
  if (existing.length > 1)
    throw new Error(`${guidancePrefix}同一 runId 存在重复测试积分审计，请管理员核对后再运行`)
  if (balance >= 30 || existing.length === 1) return
  const amount = 30 - balance
  try {
    await expect
      .poll(async () => {
        await page.getByLabel('Amount', { exact: true }).fill('')
        await page.getByLabel('Amount', { exact: true }).fill(String(amount))
        await page.getByLabel('Reason', { exact: true }).fill('')
        await page.getByLabel('Reason', { exact: true }).fill(reason)
        return page.getByRole('button', { name: 'Add credits', exact: true }).isEnabled()
      })
      .toBe(true)
    await page.getByRole('button', { name: 'Add credits', exact: true }).click()
    await passStepUpIfPrompted(page)
    await expect.poll(async () => (await readAdjustments()).length).toBe(1)
  } catch {
    // 提交响应不确定时不再次点击；重跑先从只读审计恢复。
    throw new Error(
      `${guidancePrefix}测试积分补发未确认，请管理员核对调整审计后重跑同一 runId；不要盲目再次发放`,
    )
  }
}

/**
 * 后台敏感操作（新建模型、改定价、补发积分）会弹出重新验证（step-up）。无人值守与本地时用管理员密码方式
 * 自动通过（专用验收管理员为密码账号）；人工值守时等管理员在弹出的浏览器中自行完成。
 * 先点击触发操作，再调用本函数：`done` 出现即表示未弹出或已通过。
 */
export async function passStepUpIfPrompted(page: Page, done?: Locator) {
  const dialog = page.getByRole('dialog', { name: "Confirm it's you", exact: true })
  // 没有完成标志时只短暂等待对话框；不弹出即视为该操作无需重新验证。
  if (done) await expect(dialog.or(done).first()).toBeVisible({ timeout: 30_000 })
  else await dialog.waitFor({ timeout: 5_000 }).catch(() => {})
  if (!(await dialog.isVisible())) return
  const automated = process.env.STAGING_ACCEPTANCE_LOCAL === '1' || isUnattended()
  if (!automated) {
    process.stdout.write('请在弹出的浏览器中完成后台重新验证（等待时间 5 分钟）\n')
    await expect(dialog).toHaveCount(0, { timeout: HUMAN_LOGIN_TIMEOUT })
    return
  }
  const password = process.env.STAGING_ADMIN_PASSWORD ?? ''
  if (!password) throw new Error(`${guidancePrefix}后台重新验证需要 STAGING_ADMIN_PASSWORD`)
  const tab = dialog.getByRole('tab', { name: 'Password', exact: true })
  const input = dialog.getByLabel('Account password', { exact: true })
  try {
    // 可用验证方式异步加载；多种方式时先切到 Password 标签。
    await expect(input.or(tab).first()).toBeVisible({ timeout: 15_000 })
    if (await tab.isVisible()) await tab.click()
    await expect(input).toBeVisible({ timeout: 5_000 })
  } catch {
    throw new Error(`${guidancePrefix}验收管理员没有密码重新验证方式，请核对账号类型`)
  }
  await input.fill(password)
  await dialog.getByRole('button', { name: 'Verify and continue', exact: true }).click()
  try {
    await expect(dialog).toHaveCount(0, { timeout: 30_000 })
  } catch {
    // 对话框中的错误文案不输出，只给固定指引，避免回显输入。
    throw new Error(`${guidancePrefix}后台重新验证未通过，请核对验收管理员密码或锁定状态`)
  }
}
