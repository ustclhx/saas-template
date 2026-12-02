import { expect, type Page, test } from '@playwright/test'

/**
 * pvuv 敏感地址（add-growth-autoprovision 决策 7）：有 pvuv 配置时，打开带令牌 / 一次性 id 的页面，再客户端跳到普通公开页，
 * 发往上报地址的请求正文里不得出现令牌与个人数据。
 *
 * - f.js：测试时从 www.pvuv.ai 只读下载真实脚本，经路由提供给页面（真实的 pageview / referrer / page_leave 行为）。
 * - 上报：拦截 https://in.pvuv.ai/** 并记录正文，返回 204，不向真实服务上报。
 * - 改写函数接入前（pvuv-transport.ts 的占位），上报请求在浏览器里就被丢弃，记录应为空；接入后这里会收到改写后的正文，
 *   断言保持不变。
 */

const TOKEN = 'PVUV-E2E-TOKEN-0001'
const INVITE = '00000000-0000-7000-8000-00000000e2e0'
const PERSONAL = 'pvuv-e2e-person@example.com'
const SECRETS = [TOKEN, INVITE, PERSONAL, encodeURIComponent(PERSONAL)]

async function interceptPvuv(page: Page) {
  const reports: string[] = []
  let scriptRequests = 0
  await page.route('https://www.pvuv.ai/f.js', async (route) => {
    scriptRequests += 1
    await route.fulfill({ response: await route.fetch() })
  })
  await page.route('https://in.pvuv.ai/**', async (route) => {
    reports.push(route.request().postData() ?? '')
    await route.fulfill({ status: 204 })
  })
  // sendBeacon 在 Chromium 中同样经网络层发出，被上面的路由截获
  return { reports, scripts: () => scriptRequests }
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

/** f.js 把事件攒 3 秒（或满 10 条）再发；每个场景结束前等它发出，否则测试看不到本应被拦下的请求。 */
const FLUSH_MS = 3_500
const flush = (page: Page) => page.waitForTimeout(FLUSH_MS)

const pvuvScript = (page: Page) => page.locator('#saas-pvuv-script')
const pvuvConfig = (page: Page) => page.locator('#saas-pvuv')

test('敏感页不输出配置、不加载 f.js；跳到普通公开页后，上报正文没有令牌与个人数据', async ({
  page,
}) => {
  // 每个场景要等 f.js 攒批发出（FLUSH_MS），开发服务器首次编译也慢
  test.setTimeout(180_000)
  const { reports, scripts } = await interceptPvuv(page)

  // 1. 普通公开页：有配置、插入 f.js（证明本用例确实启用了 pvuv）
  await page.goto('/pricing')
  await expect(pvuvConfig(page)).toHaveCount(1)
  await expect(pvuvScript(page)).toHaveCount(1, { timeout: 60_000 })
  await expect.poll(scripts).toBeGreaterThan(0)

  // 2. 直接打开敏感页（邮件链接的形态）：不输出配置、不插入 f.js；再客户端跳到普通公开页
  for (const path of [
    `/reset-password?token=${TOKEN}`,
    `/accept-invitation?id=${INVITE}`,
    `/login?redirect=${encodeURIComponent(`/accept-invitation?id=${INVITE}`)}`,
    `/s/sample/${TOKEN}`,
    `/pricing?email=${encodeURIComponent(PERSONAL)}#r=${TOKEN}`,
  ]) {
    await page.goto(path)
    if (!path.startsWith('/pricing')) {
      await expect(pvuvConfig(page)).toHaveCount(0)
      await expect(pvuvScript(page)).toHaveCount(0)
    }
    await navigateClient(page, '/')
    await expect(pvuvScript(page)).toHaveCount(1)
    await flush(page)
  }

  // 3. f.js 已在运行时客户端跳进敏感页，再跳出（被排除页的地址会成为下一页的 referrer）
  await page.goto('/')
  await expect(pvuvScript(page)).toHaveCount(1)
  await flush(page)
  await navigateClient(page, `/reset-password?token=${TOKEN}`)
  await navigateClient(page, '/pricing')
  await flush(page)

  // 4. 离开页面触发 page_leave（sendBeacon）
  await page.goto('about:blank')

  for (const body of reports)
    for (const secret of SECRETS) expect(body, `上报正文含 ${secret}`).not.toContain(secret)
  // 改写函数接入前一律丢弃：不应有任何请求到达上报地址。
  // 反向对照（2026-12-02 本地）：把占位改成原样放行后，本用例在上面的断言处失败（上报正文含令牌）。
  expect(reports).toEqual([])
})
