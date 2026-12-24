/// <reference lib="dom" />
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'
import { newId } from '@saas/shared'
import { actor } from './billing-actions-helper.ts'
import { newConversation, removeModel, seedChatModel } from './chat-fixtures.ts'
import {
  fixtureDb,
  grantStepUp,
  hydrated,
  message,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { expectNoTouchHitOverlap } from './touch-hit.ts'
import { stubTurnstile } from './turnstile.ts'

// 触屏验收截图（openspec add-ui-touch-targets 任务 2.1、design 决策 8）：
// 390 宽触屏模拟（pointer: coarse）与 1440 宽桌面对照，浅色与深色，截图写入证据目录供设计师评审。
// 高度断言（任务 3.6）：触屏上登录表单的输入框与提交按钮 44、后台行操作 sm 按钮仍为 32、
// 菜单项不低于 44；桌面上常规按钮与输入框仍为 36。每个触屏页面另做点击区域相交检查（e2e/touch-hit.ts）。
// 第 4 组（任务 4.1–4.5）：抽屉导航项 44、分页三项 44 且不折行、复选框整行 44、紧凑模型选择器的选项行 44；
// 桌面组同样截这些页面，与改动前的基线逐像素对照。
// 运行：pnpm --filter @saas/web exec playwright test -c playwright.touch-targets.config.ts
// TOUCH_HIT_OVERLAY=1 时每页另存一张带点击区域叠加的 `-hit` 截图，用于核对相邻控件规则。

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot })
  .toString()
  .trim()
const evidenceDir = resolve(
  process.env.EVIDENCE_DIR ?? join(repoRoot, 'test-results/evidence'),
  'touch-targets',
  sha,
)
const hitOverlay = process.env.TOUCH_HIT_OVERLAY === '1'

// 叠加图：`::after` 是触屏扩大的点击区域（第 3 组的 touchHitClass），画成半透明洋红；
// 交互控件的可见外框画成蓝线，两者对照即可看出点击区域是否盖住相邻控件。
const HIT_OVERLAY_CSS = `
*::after {
  background-color: rgb(236 72 153 / 0.3) !important;
  outline: 1px dashed rgb(236 72 153) !important;
}
:is(button, a[href], input, select, textarea, [role='button'], [role='menuitem'], [role='option'],
  [role='tab'], [role='checkbox'], [role='switch'], [role='radio']) {
  outline: 1px solid rgb(14 165 233) !important;
}
`

type Scheme = 'light' | 'dark'
type Device = 'mobile' | 'desktop'

/** 截图前确认指针类型，避免把鼠标模式的画面当成触屏证据 */
async function expectPointer(page: Page, device: Device) {
  const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
  expect(coarse, `${device} 组的 pointer: coarse`).toBe(device === 'mobile')
}

/**
 * 整页截图。触屏组不能用 Playwright 的 fullPage：Chromium 截取视口之外的内容时会关掉触屏模拟，
 * 截出的是鼠标外观，且之后 pointer: coarse 一直为 false（2026-12-02 用最小页面验证）。
 * 改为把视口拉高到页面高度后截视口，截完恢复；桌面组保持 fullPage，与基线的截法一致。
 */
async function capture(
  page: Page,
  path: string,
  device: Device,
  fullPage: boolean,
  section?: string,
) {
  const viewport = page.viewportSize()
  // 桌面组截视口内的浮层（如展开的选择器）：直接截元素，改视口会让弹出层关闭
  if (section && device === 'desktop' && !fullPage) {
    await page.locator(section).screenshot({ path, animations: 'disabled' })
    return
  }
  if (!section && (!fullPage || device === 'desktop' || !viewport)) {
    await page.screenshot({ path, fullPage, animations: 'disabled' })
    return
  }
  if (!viewport) throw new Error('截图需要固定视口')
  const height = await page.evaluate(() => document.documentElement.scrollHeight)
  await page.setViewportSize({ width: viewport.width, height: Math.max(height, viewport.height) })
  try {
    await expectPointer(page, device)
    // 只截一个区块时，整页已在视口内，元素截图不需要截取视口之外的内容
    if (section) await page.locator(section).screenshot({ path, animations: 'disabled' })
    else await page.screenshot({ path, animations: 'disabled' })
  } finally {
    await page.setViewportSize(viewport)
  }
}

async function shoot(
  page: Page,
  name: string,
  device: Device,
  scheme: Scheme,
  fullPage: boolean,
  section?: string,
) {
  await expectPointer(page, device)
  await page.evaluate(() => document.fonts.ready)
  mkdirSync(evidenceDir, { recursive: true })
  const base = join(evidenceDir, `${name}-${device}-${scheme}`)
  await capture(page, `${base}.png`, device, fullPage, section)
  // 截图后再确认一次：指针类型在截图过程中被改掉时，这张截图不能当作触屏证据
  await expectPointer(page, device)
  if (!hitOverlay) return
  await page.addStyleTag({ content: HIT_OVERLAY_CSS })
  await capture(page, `${base}-hit.png`, device, fullPage, section)
  await expectPointer(page, device)
}

// 管理员夹具只建一次：注册、提升为管理员并写一条带共享同意的反馈，
// 后台列表行里同时出现「查看对话」与「删除」两个 sm 行操作按钮。
const NAME = 'Touch Tester'
let session: {
  cookies: Awaited<ReturnType<BrowserContext['cookies']>>
  slug: string
  modelIds: string[]
}

test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(90_000)
  const { baseURL } = testInfo.project.use
  const context = await browser.newContext(baseURL ? { baseURL } : {})
  const page = await context.newPage()
  const sql = fixtureDb()
  try {
    await simulateClientIp(page)
    await stubTurnstile(page)
    const email = `touch-targets-${randomUUID()}@example.com`
    await register(page, email, NAME)
    const { userId, workspaceId, slug } = await actor(email)
    await sql`update "user" set role='admin' where id=${userId}`
    await grantStepUp(sql, userId)
    const conversationId = newId()
    const messageId = newId()
    await sql`insert into ai_conversation (id, workspace_id, user_id, title, model_key)
      values (${conversationId}, ${workspaceId}, ${userId}, 'Touch target baseline', 'e2e-touch')`
    await sql`insert into ai_message (id, conversation_id, workspace_id, role, parts, model_key)
      values (${messageId}, ${conversationId}, ${workspaceId}, 'assistant',
        ${sql.json([{ type: 'text', text: 'Baseline reply.' }])}, 'e2e-touch')`
    await sql`insert into ai_message_feedback (id, workspace_id, message_id, user_id, rating,
        comment, reason, share_conversation, shared_at, model_key)
      values (${newId()}, ${workspaceId}, ${messageId}, ${userId}, 'down', 'Touch target baseline feedback',
        'incomplete', true, now(), 'e2e-touch')`
    // 对话页的紧凑模型选择器（任务 4.5）：一个测试模型（每次写入各带一个套餐，空间只按其中一个套餐取模型）
    const models = [await seedChatModel(slug)]
    session = { cookies: await context.cookies(), slug, modelIds: models.map((m) => m.modelId) }
  } finally {
    await sql.end()
    await context.close()
  }
})

test.afterAll(async () => {
  for (const id of session?.modelIds ?? []) await removeModel(id)
})

async function signIn(page: Page) {
  await page.context().addCookies(session.cookies)
}

/** 每个元素的布局高度（offsetHeight，CSS 像素）：弹出菜单的入场缩放仍在进行时
 *  getBoundingClientRect 会带上 transform，量到的不是控件本身的高度 */
async function heights(locator: Locator) {
  await expect(locator.first()).toBeVisible()
  return locator.evaluateAll((elements) =>
    elements.map((element) => (element as HTMLElement).offsetHeight),
  )
}

/** 登录表单的可见输入框与提交按钮：触屏 44、桌面 36 */
async function expectLoginHeights(page: Page, height: number) {
  const form = page.getByRole('form', { name: 'Sign in with password' })
  const inputs = await heights(form.locator('input:visible'))
  expect(inputs.length, '邮箱与密码输入框').toBeGreaterThanOrEqual(2)
  for (const h of inputs) expect(h).toBe(height)
  expect(await heights(form.locator('button[type="submit"]'))).toEqual([height])
}

/** 后台列表行操作是 sm 按钮：触屏上外观仍为 32，只扩大点击区域 */
async function expectRowActionHeights(page: Page) {
  const actions = page
    .getByRole('row')
    .getByRole('button', { name: /^(View conversation|Delete)$/ })
  const values = await heights(actions)
  expect(values.length).toBeGreaterThanOrEqual(2)
  for (const h of values) expect(h).toBe(32)
}

/** 抽屉里的侧边栏导航项（任务 4.1）：触屏 44 */
async function expectDrawerRowHeights(page: Page) {
  const drawer = page.getByRole('dialog', { name: 'Navigation' })
  const rows = await heights(drawer.locator('[data-sidebar="menu-button"]'))
  expect(rows.length, '抽屉导航项').toBeGreaterThan(0)
  for (const h of rows) expect(h).toBe(44)
}

/** 分页（任务 4.2）：每一组分页的项高 44（页码宽 44），且在 390 宽内同一行、不折行 */
async function expectPaginationRows(page: Page, height: number) {
  const navs = page.locator('#linking nav[data-slot="pagination"]')
  await expect(navs.first()).toBeVisible()
  const rows = await navs.evaluateAll((elements) =>
    elements.map((nav) =>
      [...nav.querySelectorAll<HTMLElement>('a, [aria-current="page"]')]
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({ top: el.offsetTop, height: el.offsetHeight, width: el.offsetWidth })),
    ),
  )
  expect(rows.length).toBeGreaterThanOrEqual(3)
  for (const items of rows) {
    expect(items.length, '上一页、当前页、下一页').toBeGreaterThanOrEqual(2)
    for (const item of items) expect(item.height).toBe(height)
    expect(new Set(items.map((item) => item.top)).size, '不折行').toBe(1)
  }
}

/** 后台设置页（任务 4.3）：包住复选框的 Label 整行触屏 44（鼠标设备由桌面截图与基线对照） */
async function expectCheckboxRow(page: Page, height: number) {
  const rows = await heights(page.locator('label:has([data-slot="checkbox"])'))
  expect(rows.length, '注册开关与各项复选框').toBeGreaterThan(0)
  for (const h of rows) expect(h).toBe(height)
}

/** 对话页的紧凑模型选择器（任务 4.5）：触发器保持紧凑尺寸 28，展开后的选项行触屏 44 */
async function expectModelPickerRows(page: Page, row: number) {
  const trigger = page.locator('[data-model-picker] [role="combobox"]')
  expect(await heights(trigger)).toEqual([28])
  const options = await heights(page.getByRole('listbox').getByRole('option'))
  expect(options.length).toBeGreaterThan(0)
  for (const h of options) expect(h).toBe(row)
}

async function openModelPicker(page: Page) {
  await signIn(page)
  await newConversation(page, session.slug)
  const trigger = page.locator('[data-model-picker] [role="combobox"]')
  // 模型列表经 KV 缓存（TTL 60 秒），刷新直到测试模型出现在选项中（同 chooseSeededModel）
  await expect(async () => {
    await page.reload()
    await expect(trigger).toBeEnabled()
    await expect(async () => {
      if (!(await page.getByRole('listbox').isVisible())) await trigger.click({ timeout: 1_000 })
      await expect(page.getByRole('listbox')).toBeVisible({ timeout: 500 })
    }).toPass({ timeout: 10_000, intervals: [100, 250, 500] })
    for (const id of session.modelIds)
      expect(await page.locator(`[role="option"][data-value="${id}"]`).count()).toBe(1)
  }).toPass({ timeout: 90_000, intervals: [2_000, 5_000] })
  // 等弹出层的入场动画结束再截图
  await page.waitForTimeout(400)
}

async function openAdminSettings(page: Page) {
  await signIn(page)
  await page.goto('/admin/settings')
  await hydrated(page)
  await expect(page.locator('label:has(#registration-enabled)')).toBeVisible()
  // 运营通知表单在客户端读取已保存的设置后才可用；等它可用再截图，与基线的状态一致
  await expect(page.getByRole('button', { name: 'Save operations notifications' })).toBeEnabled()
}

/** /dev/ui 的一个区块（预览页按需加载，等区块出现） */
async function openPreview(page: Page, id: string) {
  await page.goto(`/dev/ui#${id}`)
  await hydrated(page)
  await expect(page.locator(`#${id}`)).toBeVisible()
}

async function openLogin(page: Page) {
  // 本地桩替换 Turnstile 脚本，不访问外部服务，各次截图一致
  await stubTurnstile(page)
  await page.goto('/login')
  await hydrated(page)
  await expect(page.getByRole('form', { name: 'Sign in with password' })).toBeVisible()
}

async function openAdminFeedback(page: Page) {
  await signIn(page)
  await page.goto('/admin/feedback')
  await hydrated(page)
  await expect(page.getByText('Touch target baseline feedback').first()).toBeVisible()
}

/** 工作台手机抽屉：菜单按钮在水合后的 effect 中才声明弹出对话框，之前的点击无效（app-shell.spec.ts） */
async function openDrawer(page: Page) {
  await signIn(page)
  await page.goto(`/app/${session.slug}`)
  const menu = page.getByRole('button', { name: 'Open navigation' })
  await expect(menu).toHaveAttribute('aria-haspopup', 'dialog', { timeout: 30_000 })
  await menu.click()
  const drawer = page.getByRole('dialog', { name: 'Navigation' })
  await expect(drawer).toBeVisible()
  return drawer
}

const mobilePages: ReadonlyArray<{
  name: string
  fullPage: boolean
  /** 只截页面中的一个区块（CSS 选择器） */
  section?: string
  open(page: Page): Promise<unknown>
  /** 触屏上的高度断言（任务 3.6），在截图前执行 */
  check?(page: Page): Promise<void>
  /** 相交检查至少要找到的扩展区数量（默认 1） */
  minHitTargets?: number
}> = [
  { name: 'login', fullPage: true, open: openLogin, check: (page) => expectLoginHeights(page, 44) },
  {
    name: 'settings',
    fullPage: true,
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}/settings`)
      await hydrated(page)
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        message('app_workspace_settings'),
      )
      await expect(page.getByRole('heading', { name: 'Members', level: 2 })).toBeVisible()
    },
  },
  // 设置表单（方案第 7 点）：默认单租户下空间设置页没有表单控件，个人资料表单承担这一项
  {
    name: 'account',
    fullPage: true,
    async open(page) {
      await signIn(page)
      await page.goto('/account')
      await hydrated(page)
      await expect(page.getByRole('button', { name: 'Save profile' })).toBeEnabled()
    },
  },
  {
    name: 'admin-feedback',
    fullPage: true,
    open: openAdminFeedback,
    check: expectRowActionHeights,
  },
  {
    name: 'pricing',
    fullPage: true,
    async open(page) {
      await page.goto('/pricing')
      await hydrated(page)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
      // 套餐在页面打开后才读取，量的是真实套餐卡而不是加载骨架
      await expect(
        page.getByRole('heading', { name: message('pricing_page_subscriptions') }),
      ).toBeVisible({ timeout: 20_000 })
    },
  },
  // 对话消息下方的复制、赞、踩（小图标按钮，触屏上间距 8，评审 R1）与嵌入式对话
  {
    name: 'business-chat',
    fullPage: true,
    section: '#business-chat',
    async open(page) {
      await page.goto('/dev/ui#business-chat')
      await hydrated(page)
      await expect(page.locator('#business-chat')).toBeVisible()
    },
  },
  // 每日领取提示：sm 与 icon-sm 并排（触屏上间距 8，评审 R1）
  {
    name: 'business-credits',
    fullPage: true,
    section: '#business-credits',
    async open(page) {
      await page.goto('/dev/ui#business-credits')
      await hydrated(page)
      await expect(page.locator('#business-credits')).toBeVisible()
    },
  },
  // 卡片内（inline）的空状态与错误状态：操作按钮为 sm，触屏上外观不变，只扩大点击区域
  {
    name: 'page-states',
    fullPage: true,
    section: '#page-states',
    async open(page) {
      await page.goto('/dev/ui#page-states')
      await hydrated(page)
      await expect(page.locator('#page-states')).toBeVisible()
    },
  },
  // 对话输入区（任务 3.4）：发送按钮由调用方压低到 32，触屏上保持 32（与鼠标设备一致），只扩大点击区域
  {
    name: 'chat',
    fullPage: true,
    section: '#chat',
    async open(page) {
      await page.goto('/dev/ui#chat')
      // 本节懒加载：等到最后一个示例出现（同 ui-preview.spec.ts）
      await expect(page.locator('#chat [data-preview-width="388"]')).toBeVisible({
        timeout: 30_000,
      })
    },
    async check(page) {
      const sends = await heights(page.locator('#chat [data-input-message] button[data-action]'))
      expect(sends.length).toBeGreaterThan(0)
      for (const h of sends) expect(h).toBe(32)
    },
  },
  // 抽屉与菜单是固定定位的浮层，截视口即可
  { name: 'drawer', fullPage: false, open: openDrawer, check: expectDrawerRowHeights },
  {
    name: 'account-menu',
    fullPage: false,
    async open(page) {
      const drawer = await openDrawer(page)
      await drawer
        .getByRole('button', { name: message('app_shell_account_menu').replace('{name}', NAME) })
        .click()
      await expect(page.getByRole('menu')).toBeVisible()
    },
    async check(page) {
      const items = await heights(page.getByRole('menu').getByRole('menuitem'))
      expect(items.length).toBeGreaterThan(0)
      for (const h of items) expect(h).toBeGreaterThanOrEqual(44)
    },
  },
  // 分页（任务 4.2）：模板默认只有两篇公开文章，博客 hub 没有第 2 页（/blog/page/2 为 404，见 seo.spec.ts），
  // 改截 /dev/ui 中同一 Pagination 组件的三组示例（第 5 / 12 页、第 1 / 3 页、第 2 / 2 页）
  {
    name: 'pagination',
    fullPage: true,
    section: '#linking',
    open: (page) => openPreview(page, 'linking'),
    check: (page) => expectPaginationRows(page, 44),
  },
  // 后台设置页的复选框行（任务 4.3）
  {
    name: 'admin-settings',
    fullPage: true,
    open: openAdminSettings,
    check: (page) => expectCheckboxRow(page, 44),
  },
  // Checkbox · Switch 预览（任务 4.3）：带标签的开关行与复选框行
  {
    name: 'choice',
    fullPage: true,
    section: '#choice',
    open: (page) => openPreview(page, 'choice'),
  },
  // 触屏下的 Tabs（任务 5.9）：segmentItem 36 加 p-1 为 44，独立标签 44
  {
    name: 'tabs',
    fullPage: true,
    section: '#tabs',
    open: (page) => openPreview(page, 'tabs'),
  },
  // 对话页的紧凑模型选择器展开后（任务 4.5）：弹出层固定定位，截视口
  {
    name: 'model-picker',
    fullPage: false,
    open: openModelPicker,
    check: (page) => expectModelPickerRows(page, 44),
    // 展开的 Select 是模态浮层，背景不接点击；选项行本身 44，没有扩展区
    minHitTargets: 0,
  },
]

test.describe('触屏 390×844', () => {
  // 不用 devices['iPhone 13']：它默认 WebKit，CI 与本地只安装 Chromium（docs/ci.md）
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  })
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(scheme, () => {
      test.use({ colorScheme: scheme })
      for (const { name, fullPage, section, open, check, minHitTargets } of mobilePages) {
        test(name, async ({ page }) => {
          // 对话页要等模型列表的 KV 缓存过期（最长约 60 秒）
          if (name === 'model-picker') test.setTimeout(120_000)
          await expectPointer(page, 'mobile')
          await open(page)
          await check?.(page)
          // 每页都检查：小号按钮扩大的点击区域不盖住相邻控件的可见区域（规则 1、2）
          await expectNoTouchHitOverlap(page, { minTargets: minHitTargets ?? 1 })
          await shoot(page, name, 'mobile', scheme, fullPage, section)
        })
      }
    })
  }
})

test.describe('桌面 1440×900', () => {
  test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
  test('login', async ({ page }) => {
    await openLogin(page)
    await expectPointer(page, 'desktop')
    await expectLoginHeights(page, 36)
    await shoot(page, 'login', 'desktop', 'light', true)
  })
  test('admin-feedback', async ({ page }) => {
    await openAdminFeedback(page)
    await shoot(page, 'admin-feedback', 'desktop', 'light', true)
  })
  // 第 4 组改动的组件在鼠标设备上不变：与基线逐像素对照
  test('pagination', async ({ page }) => {
    await openPreview(page, 'linking')
    await expectPaginationRows(page, 36)
    await shoot(page, 'pagination', 'desktop', 'light', true, '#linking')
  })
  test('admin-settings', async ({ page }) => {
    await openAdminSettings(page)
    await shoot(page, 'admin-settings', 'desktop', 'light', true)
  })
  test('choice', async ({ page }) => {
    await openPreview(page, 'choice')
    await shoot(page, 'choice', 'desktop', 'light', true, '#choice')
  })
  test('tabs', async ({ page }) => {
    await openPreview(page, 'tabs')
    await shoot(page, 'tabs', 'desktop', 'light', true, '#tabs')
  })
  test('model-picker', async ({ page }) => {
    test.setTimeout(120_000)
    await openModelPicker(page)
    await expectModelPickerRows(page, 28)
    // 只截弹出的选项列表：对话页其余部分（对话列表、时间）每次运行都不同，无法与基线逐像素对照
    await shoot(page, 'model-picker', 'desktop', 'light', false, '[role="listbox"]')
  })
})
