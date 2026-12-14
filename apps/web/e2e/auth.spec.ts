import { expect, type Page, type Response, test } from '@playwright/test'
import { EMAIL_OTP_EXPIRES_IN_MINUTES } from '@saas/auth/otp-expiry'
import templateConfig from '../../../template.config.ts'
import { message, simulateClientIp, siteverifyFixtureResults } from './fixtures.ts'
import { DUMMY_TURNSTILE_TOKEN, SITEVERIFY_BRANCH_TOKENS, stubTurnstile } from './turnstile.ts'

/**
 * tasks.md 7.2 的 e2e：
 * - 登录页只显示模板配置中启用的登录方式（默认配置关闭魔法链接）；
 * - 注册 → 进入 /app；退出后用邮箱密码登录 → 进入 /app（个人空间）；
 * - 认证请求带 Turnstile 令牌，接口错误按错误码提示；
 * - update-turnstile-unavailable 4.2：校验服务不可用时注册返回 503 并提示稍后重试，令牌被拒仍为 403，
 *   换新令牌后注册成功。
 */

const { auth } = templateConfig
const PASSWORD = 'correct-horse-battery'

/** 跳到 /app（p1-workspace 合并后会再重定向到 /app/<slug>） */
const APP_URL = /\/app\/u-[a-z0-9]+\/?$/

test.beforeEach(async ({ page }) => {
  await stubTurnstile(page)
})

function uniqueEmail() {
  return `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`
}

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login')
  const form = page.getByRole('form', { name: 'Sign in with password' })
  await form.getByLabel('Email').fill(email)
  await form.getByLabel('Password').fill(password)
  // 拿到 Turnstile 令牌前提交按钮禁用；click 会等待按钮可用
  await form.getByRole('button', { name: 'Sign in' }).click()
}

test('登录页只显示启用的登录方式', async ({ page }) => {
  await page.goto('/login')
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()

  const expectShown = async (name: string, shown: boolean) => {
    if (shown) await expect(page.getByRole('button', { name })).toBeVisible()
    else await expect(page.getByRole('button', { name })).toHaveCount(0)
  }
  // 默认首个启用的方式（邮箱密码）直接显示表单，其余方式为切换按钮
  await expect(page.getByRole('form', { name: 'Sign in with password' })).toHaveCount(
    auth.emailPassword ? 1 : 0,
  )
  await expectShown('Sign in with email code', auth.emailOtp)
  await expectShown(message('auth_sign_in_with_magic_link'), auth.magicLink)
  await expectShown('Continue with Google', auth.oauth.includes('google'))
  await expectShown('Continue with GitHub', auth.oauth.includes('github'))
  // 默认配置关闭魔法链接（界面叫「邮箱登录链接」）：入口按钮、表单与发送按钮都不渲染
  if (!auth.magicLink) {
    await expect(
      page.getByRole('button', { name: message('auth_sign_in_with_magic_link') }),
    ).toHaveCount(0)
    await expect(
      page.getByRole('form', { name: message('auth_sign_in_with_magic_link') }),
    ).toHaveCount(0)
    await expect(page.getByRole('button', { name: message('auth_send_magic_link') })).toHaveCount(0)
  }

  if (auth.emailOtp) {
    await page.getByRole('button', { name: 'Sign in with email code' }).click()
    const otp = page.getByRole('form', { name: 'Sign in with email code' })
    await expect(otp.getByRole('button', { name: 'Send code' })).toBeVisible()
  }
})

/** 带 {name} 占位的文案转成匹配任意数字的正则 */
function messagePattern(key: string, placeholder: string) {
  const [before = '', after = ''] = message(key)
    .split(`{${placeholder}}`)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`^${before}\\d+${after}$`)
}

test('验证码第二步：冷却中显示倒计时，结束后用同一邮箱重发；标签页标题带站名', async ({ page }) => {
  test.skip(!auth.emailOtp, '模板配置关闭了邮箱验证码')
  await page.clock.install()
  await page.goto('/login')
  await expect(page).toHaveTitle(`${message('auth_sign_in')} | ${templateConfig.app.name}`)
  const modeButton = page.getByRole('button', { name: message('auth_sign_in_with_email_code') })
  if (await modeButton.isVisible()) await modeButton.click()
  const form = page.getByRole('form', { name: message('auth_sign_in_with_email_code') })
  const email = uniqueEmail()
  await form.getByLabel(message('auth_email')).fill(email)
  const sent = page.waitForResponse('**/api/auth/email-otp/send-verification-otp')
  await form.getByRole('button', { name: message('auth_send_code') }).click()
  expect((await sent).status()).toBe(200)
  // 提示里的有效期与插件实际 expiresIn 同一来源
  await expect(
    form.getByText(
      message('auth_we_sent_a_6_digit_code_to_it')
        .replace('{email}', email)
        .replace('{minutes}', String(EMAIL_OTP_EXPIRES_IN_MINUTES)),
    ),
  ).toBeVisible()

  const countdown = form.getByRole('button', {
    name: messagePattern('auth_resend_code_in', 'seconds'),
  })
  await expect(countdown).toBeDisabled()
  await expect(
    form.getByRole('button', { name: message('auth_use_a_different_email') }),
  ).toBeVisible()

  await page.clock.fastForward(61_000)
  const resend = form.getByRole('button', { name: message('auth_resend_code'), exact: true })
  await expect(resend).toBeEnabled()
  const again = page.waitForResponse('**/api/auth/email-otp/send-verification-otp')
  await resend.click()
  const response = await again
  expect(response.status()).toBe(200)
  expect(response.request().postDataJSON()).toEqual({ email, type: 'sign-in' })
  if (auth.turnstile) expect(response.request().headers()['x-turnstile-token']).toBeTruthy()
  await expect(countdown).toBeDisabled()
})

test('验证码第二步：重发的人机验证失败后留在第二步重试，拿到新令牌只发送一次', async ({ page }) => {
  test.skip(!auth.emailOtp || !auth.turnstile, '需要邮箱验证码与人机验证')
  test.skip(process.env.E2E_REAL_TURNSTILE === '1', '用本地桩模拟小组件失败')
  // send-otp 第 1 次渲染是第一步发码，第 2 次是第一次点重发（失败），第 3 次是重试
  await stubTurnstile(page, { failRenders: { 'send-otp': [2] } })
  await page.clock.install()
  await page.goto('/login')
  const modeButton = page.getByRole('button', { name: message('auth_sign_in_with_email_code') })
  if (await modeButton.isVisible()) await modeButton.click()
  const form = page.getByRole('form', { name: message('auth_sign_in_with_email_code') })
  const email = uniqueEmail()
  await form.getByLabel(message('auth_email')).fill(email)
  const first = page.waitForResponse('**/api/auth/email-otp/send-verification-otp')
  await form.getByRole('button', { name: message('auth_send_code') }).click()
  expect((await first).status()).toBe(200)

  const codeInput = form.getByLabel(message('auth_verification_code'))
  await codeInput.fill('123')
  const sends: string[] = []
  page.on('request', (request) => {
    if (request.url().endsWith('/api/auth/email-otp/send-verification-otp'))
      sends.push(request.url())
  })
  await page.clock.fastForward(61_000)
  const resend = form.getByRole('button', { name: message('auth_resend_code'), exact: true })
  await resend.click()
  await expect(
    form.getByText(message('auth_human_verification_could_not_load_refresh_the_page')),
  ).toBeVisible()
  await expect(resend).toBeEnabled()
  expect(sends).toEqual([])
  await expect(codeInput).toHaveValue('123')

  const again = page.waitForResponse('**/api/auth/email-otp/send-verification-otp')
  await resend.click()
  const response = await again
  expect(response.status()).toBe(200)
  expect(response.request().postDataJSON()).toEqual({ email, type: 'sign-in' })
  await expect(
    form.getByRole('button', { name: messagePattern('auth_resend_code_in', 'seconds') }),
  ).toBeDisabled()
  await page.clock.runFor(2_000)
  expect(sends).toHaveLength(1)
  await expect(codeInput).toHaveValue('123')
})

test('注册 → 进入 /app；退出后登录 → 进入 /app', async ({ page, context }) => {
  test.skip(!auth.emailPassword, '模板配置关闭了邮箱密码')
  test.skip(auth.requireEmailVerification, '强制验证邮箱时注册后需先验证，见 8.1 的完整流程')
  const email = uniqueEmail()

  await page.goto('/register')
  const form = page.getByRole('form', { name: 'Create an account' })
  await form.getByLabel('Name').fill('E2E User')
  await form.getByLabel('Email').fill(email)
  await form.getByLabel('Password').fill(PASSWORD)
  const signUp = page.waitForRequest('**/api/auth/sign-up/email')
  await form.getByRole('button', { name: 'Create account' }).click()
  const signUpHeaders = (await signUp).headers()
  if (auth.turnstile) {
    expect(signUpHeaders['x-turnstile-token']).toBeTruthy()
    if (process.env.E2E_REAL_TURNSTILE !== '1') {
      expect(signUpHeaders['x-turnstile-token']).toBe(DUMMY_TURNSTILE_TOKEN)
    }
  }
  await expect(page).toHaveURL(APP_URL)
  await expect(page.getByTestId('current-user')).toContainText(email)
  await expect(page.getByText(message('app_personal_workspace'), { exact: true })).toBeVisible()

  // 已登录：会话 Cookie 存在
  const cookies = await context.cookies()
  expect(cookies.some((c) => c.name.endsWith('session_token'))).toBe(true)

  await context.clearCookies()
  await signIn(page, email, PASSWORD)
  await expect(page).toHaveURL(APP_URL)
  await expect(page.getByTestId('current-user')).toContainText(email)
  await expect(page.getByText(message('app_personal_workspace'), { exact: true })).toBeVisible()
})

test('Worker 内拦截 siteverify：测试假令牌注册 200，其他令牌 403 TURNSTILE_FAILED', async ({
  playwright,
  baseURL,
}) => {
  test.skip(!auth.emailPassword || !auth.turnstile, '需要邮箱密码注册与 Turnstile')
  test.skip(auth.requireEmailVerification, '强制验证邮箱时注册不直接返回会话')
  test.skip(process.env.E2E_REAL_TURNSTILE === '1', '连真实 siteverify 时不拦截')
  // 单独的客户端 IP，不占用其他用例的 RL_AUTH 额度（本地 workerd 采用该请求头）
  const request = await playwright.request.newContext({
    ...(baseURL ? { baseURL } : {}),
    extraHTTPHeaders: {
      origin: baseURL ?? '',
      'cf-connecting-ip': `198.51.100.${1 + Math.floor(Math.random() * 254)}`,
    },
  })
  try {
    const before = siteverifyFixtureResults().length
    const signUp = (token: string) =>
      request.post('/api/auth/sign-up/email', {
        headers: { 'x-turnstile-token': token },
        data: { email: uniqueEmail(), password: PASSWORD, name: 'Siteverify Fixture' },
      })

    const rejected = await signUp('XXXX.NOT.THE.DUMMY.TOKEN')
    expect(rejected.status()).toBe(403)
    expect(await rejected.json()).toMatchObject({ code: 'TURNSTILE_FAILED' })
    const accepted = await signUp(DUMMY_TURNSTILE_TOKEN)
    expect(accepted.status()).toBe(200)

    // 两次结果都出自 Worker 内的拦截（dev 服务器日志），而不是外部 siteverify
    await expect.poll(() => siteverifyFixtureResults().slice(before)).toEqual([false, true])
  } finally {
    await request.dispose()
  }
})

/** 注册页：填好表单，返回提交按钮与表单内提示，以及「点一次提交并等到注册接口响应」 */
async function openRegisterForm(page: Page) {
  await page.goto('/register')
  const form = page.getByRole('form', { name: 'Create an account' })
  await form.getByLabel('Name').fill('E2E User')
  await form.getByLabel('Email').fill(uniqueEmail())
  await form.getByLabel('Password').fill(PASSWORD)
  const submit = form.getByRole('button', { name: message('auth_create_account') })
  const submitOnce = async (timeout = 15_000) => {
    const responded = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/auth/sign-up/email',
      { timeout },
    )
    // 拿到新令牌前按钮禁用，click 会等它可用：每次提交都用重新获取的令牌
    await submit.click()
    return responded
  }
  return { form, submit, alert: form.getByRole('alert'), submitOnce }
}

async function expectSignUpError(response: Response, token: string, status: number, code: string) {
  expect(response.request().headers()['x-turnstile-token']).toBe(token)
  expect(response.status()).toBe(status)
  expect(await response.json()).toMatchObject({ code })
}

test('注册时校验服务不可用：503 提示稍后重试，令牌被拒 403，换新令牌后注册成功', async ({
  page,
}) => {
  test.skip(!auth.emailPassword || !auth.turnstile, '需要邮箱密码注册与 Turnstile')
  test.skip(auth.requireEmailVerification, '强制验证邮箱时注册不直接返回会话')
  test.skip(process.env.E2E_REAL_TURNSTILE === '1', '连真实 siteverify 时不拦截')
  const { network, http500, reject } = SITEVERIFY_BRANCH_TOKENS
  // 前三次回调依次发出故障令牌，之后每次 reset 恢复为假令牌
  await stubTurnstile(page, { tokens: [network, http500, reject] })
  // 本用例发 4 次注册请求：单独的客户端 IP，不占用其他用例的 RL_AUTH 额度
  await simulateClientIp(page)
  const before = siteverifyFixtureResults().length
  const { submit, alert, submitOnce } = await openRegisterForm(page)
  const unavailable = message('auth_error_turnstile_unavailable')

  for (const [token, status, code, text] of [
    [network, 503, 'TURNSTILE_UNAVAILABLE', unavailable],
    [http500, 503, 'TURNSTILE_UNAVAILABLE', unavailable],
    [reject, 403, 'TURNSTILE_FAILED', message('auth_error_turnstile_failed')],
  ] as const) {
    await expectSignUpError(await submitOnce(), token, status, code)
    await expect(alert).toHaveText(text)
    // 请求结束后按钮恢复（不再是 pending 文案），拿到新令牌后可再次提交
    await expect(submit).toBeEnabled()
    await expect(page).toHaveURL(/\/register$/)
  }

  // 同一邮箱再次提交成功：前三次都没有创建用户（否则这里会是邮箱已存在）
  const accepted = await submitOnce()
  expect(accepted.request().headers()['x-turnstile-token']).toBe(DUMMY_TURNSTILE_TOKEN)
  expect(accepted.status()).toBe(200)
  await expect(page).toHaveURL(APP_URL)
  await expect
    .poll(() => siteverifyFixtureResults().slice(before))
    .toEqual(['network', 'http500', 'reject', true])
})

test('注册时校验服务挂起：8 s 超时后 9 s 内返回 503，按钮恢复，换新令牌后注册成功', async ({
  page,
}) => {
  test.skip(!auth.emailPassword || !auth.turnstile, '需要邮箱密码注册与 Turnstile')
  test.skip(auth.requireEmailVerification, '强制验证邮箱时注册不直接返回会话')
  test.skip(process.env.E2E_REAL_TURNSTILE === '1', '连真实 siteverify 时不拦截')
  const { hang } = SITEVERIFY_BRANCH_TOKENS
  await stubTurnstile(page, { tokens: [hang] })
  await simulateClientIp(page)
  const before = siteverifyFixtureResults().length
  const { form, submit, alert, submitOnce } = await openRegisterForm(page)
  const pending = form.getByRole('button', { name: message('auth_creating_account') })

  const started = Date.now()
  const hung = submitOnce(9_000)
  // 等待期间按钮停在 pending
  await expect(pending).toBeVisible()
  const response = await hung
  const elapsed = Date.now() - started
  await expectSignUpError(response, hang, 503, 'TURNSTILE_UNAVAILABLE')
  // 走的是服务端真实的 8 s 超时（TURNSTILE_SITEVERIFY_TIMEOUT_MS），不是别的失败
  expect(elapsed).toBeGreaterThanOrEqual(7_500)
  expect(elapsed).toBeLessThan(9_000)
  await expect(alert).toHaveText(message('auth_error_turnstile_unavailable'))
  await expect(pending).toHaveCount(0)
  await expect(submit).toBeEnabled()

  // 超时时旧令牌可能已被核销；重试用的是新令牌，注册成功
  const accepted = await submitOnce()
  expect(accepted.request().headers()['x-turnstile-token']).toBe(DUMMY_TURNSTILE_TOKEN)
  expect(accepted.status()).toBe(200)
  await expect(page).toHaveURL(APP_URL)
  await expect.poll(() => siteverifyFixtureResults().slice(before)).toEqual(['hang', true])
})

test('注册表单：只显示已失焦字段的错误，修正后一次点击即可提交', async ({ page }) => {
  test.skip(!auth.emailPassword, '模板配置关闭了邮箱密码')
  test.skip(auth.requireEmailVerification, '强制验证邮箱时注册后需先验证')
  await page.goto('/register')
  const form = page.getByRole('form', { name: 'Create an account' })
  const password = form.getByLabel('Password')

  // 只编辑 Name 并失焦：未触碰的 Email / Password 不显示错误
  await form.getByLabel('Name').fill('E2E User')
  await form.getByLabel('Name').blur()
  // 在密码框输入（尚未失焦）时不提前显示它自己的错误
  await password.fill('short')
  await expect(form.getByText('Enter a valid email address')).toHaveCount(0)
  await expect(form.getByText('Password must be at least 8 characters')).toHaveCount(0)

  // 密码框失焦后才显示自己的错误
  await password.blur()
  await expect(form.getByText('Password must be at least 8 characters')).toBeVisible()
  await expect(form.getByText('Enter a valid email address')).toHaveCount(0)

  await form.getByLabel('Email').fill(uniqueEmail())
  await password.fill(PASSWORD)
  // 修正后错误在输入时即消失，失焦不会再挪动提交按钮
  await expect(form.getByText('Password must be at least 8 characters')).toHaveCount(0)
  const signUp = page.waitForRequest('**/api/auth/sign-up/email', { timeout: 10_000 })
  // 只点击一次，且点在按钮下沿附近：密码框仍有焦点，mousedown 触发的失焦若让错误消失、
  // 按钮上移，mouseup 会落到按钮外而丢失点击（中心点击可能因位移较小而侥幸命中）
  const submit = form.getByRole('button', { name: 'Create account' })
  const box = await submit.boundingBox()
  if (!box) throw new Error('提交按钮不可见')
  await submit.click({ position: { x: box.width / 2, y: box.height - 3 } })
  await signUp
  await expect(page).toHaveURL(APP_URL)
  await expect(page.getByText(message('app_personal_workspace'), { exact: true })).toBeVisible()
})

test('错误按错误码提示：密码错误', async ({ page }) => {
  test.skip(!auth.emailPassword, '模板配置关闭了邮箱密码')
  await signIn(page, uniqueEmail(), 'wrong-password-123')
  await expect(page.getByRole('alert')).toHaveText('Incorrect email or password.')
  await expect(page).toHaveURL(/\/login$/)
})

test('表单校验：非法输入不发请求', async ({ page }) => {
  await page.goto('/register')
  let requested = false
  page.on('request', (req) => {
    if (req.url().includes('/api/auth/sign-up')) requested = true
  })
  const form = page.getByRole('form', { name: 'Create an account' })
  await form.getByLabel('Email').fill('not-an-email')
  await form.getByLabel('Password').fill('short')
  await form.getByRole('button', { name: 'Create account' }).click()
  await expect(form.getByText('Enter your name')).toBeVisible()
  await expect(form.getByText('Enter a valid email address')).toBeVisible()
  await expect(form.getByText('Password must be at least 8 characters')).toBeVisible()
  expect(requested).toBe(false)
})

test('邮箱验证结果页与重置密码页按错误码提示', async ({ page }) => {
  await page.goto('/verify-email?error=TOKEN_EXPIRED')
  await expect(page.getByRole('heading', { name: 'Verification failed' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveText('This link has expired.')

  await page.goto('/verify-email')
  await expect(page.getByRole('heading', { name: 'Email verified' })).toBeVisible()

  await page.goto('/reset-password?error=INVALID_TOKEN')
  await expect(page.getByRole('alert')).toHaveText('This link is invalid or has already been used.')
  await expect(page.getByRole('link', { name: 'Request a new link' })).toBeVisible()
})
