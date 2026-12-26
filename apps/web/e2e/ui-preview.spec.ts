/// <reference lib="dom" />
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { expect, type Locator, type Page, test } from '@playwright/test'
import { simulateClientIp } from './fixtures.ts'
import { chooseOption } from './select.ts'
import { expectNoTouchHitOverlap } from './touch-hit.ts'

// 每次访问 /dev/ui 都会加载分享卡片预览，按用例隔离真实限流桶。
test.beforeEach(async ({ page }) => {
  await simulateClientIp(page)
})

// 组件预览页（add-ui-design-system D6）：开发环境 wrangler 顶层设 UI_PREVIEW=true，页面可达且不被索引；
// 关闭时的 404 由 smoke.spec.ts（UI_PREVIEW=false）覆盖。
test('component preview renders every section in development', async ({ page }) => {
  const response = await page.goto('/dev/ui')
  expect(response?.status()).toBe(200)
  await expect(page.getByRole('heading', { level: 1, name: 'Component preview' })).toBeVisible()
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex, nofollow')
  for (const name of [
    'Button',
    'Combobox',
    'Tabs',
    'Dropdown',
    'Command Menu',
    'Toast',
    'Sidebar',
  ]) {
    await expect(page.getByRole('heading', { level: 2, name, exact: true })).toBeVisible()
  }
  // 运行时切换预设写入 <html data-preset>
  await chooseOption(page.getByRole('combobox', { name: 'Preset', exact: true }), 'violet')
  await expect(page.locator('html')).toHaveAttribute('data-preset', 'violet')
})

// 分享卡片预览（add-og-images 6.1）：中/英/长标题与默认分享图 × 浅/深，均由真实渲染器输出 1200×630。
test('share card previews render every variant at 1200x630', async ({ page }) => {
  await page.goto('/dev/ui#share-cards')
  const previews = page.locator('img[data-share-card-preview]')
  await expect(previews).toHaveCount(8)
  for (const variant of ['zh', 'en', 'long', 'default'])
    for (const mode of ['light', 'dark']) {
      const image = page.locator(`img[data-share-card-preview="${variant}-${mode}"]`)
      await image.scrollIntoViewIfNeeded()
      await expect
        .poll(
          () => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth),
          {
            timeout: 30_000,
          },
        )
        .toBe(1200)
      expect(await image.evaluate((node: HTMLImageElement) => node.naturalHeight)).toBe(630)
    }
})

// 对话组件一节（add-ai-chat-components 6.1、6.2）：断言只依赖 data-* 属性、ARIA 状态与元素结构，不依赖文案语言。
// 截图与 axe 结果写入证据目录（EVIDENCE_DIR，未设置时为已忽略的 test-results/evidence），与设计稿副本
// docs/design-system/prototypes/chat-components/States.dc.html 人工对照。
const chatEvidenceDir = resolve(
  process.env.EVIDENCE_DIR ??
    fileURLToPath(new URL('../../../test-results/evidence', import.meta.url)),
  'ai-chat-components',
)

async function openChatSection(page: Page) {
  await page.goto('/dev/ui#chat')
  const section = page.locator('#chat')
  // 本节懒加载：等到最后一个示例出现
  await expect(section.locator('[data-preview-width="388"]')).toBeVisible({ timeout: 30_000 })
  // 流式模拟开始推进说明本节已水合，之后的点击才会生效
  await expect
    .poll(() => section.locator('[data-stream-progress]').getAttribute('data-stream-progress'), {
      timeout: 30_000,
    })
    .not.toBe('0')
  return section
}

test('chat section shows every component state', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const chat = await openChatSection(page)

  // ChatMessage：两种角色 × 四种结束状态；流式中正文带光标标记与 aria-busy
  for (const role of ['user', 'assistant'])
    for (const status of ['aborted', 'incomplete', 'failed', 'retrying'])
      await expect(
        chat.locator(`[data-chat-role="${role}"] [data-chat-status="${status}"]`).first(),
      ).toBeVisible()
  const streaming = chat.locator('[data-chat-role="assistant"][data-status="streaming"]').first()
  await expect(streaming).toHaveAttribute('aria-busy', 'true')
  await expect(streaming.locator('[data-chat-streaming] [data-chat-tail]')).toHaveCount(1)
  await expect(chat.locator('[data-chat-role="user"][data-status="streaming"]')).toHaveCount(1)
  await expect(chat.locator('[data-thinking-indicator]')).toBeVisible()

  // ThinkingSteps：折叠 / 展开 / 进行中，按钮可切换
  const steps = (state: string) =>
    chat.locator(`[data-preview-steps="${state}"] [data-thinking-steps-trigger]`)
  await expect(steps('collapsed')).toHaveAttribute('aria-expanded', 'false')
  await expect(steps('expanded')).toHaveAttribute('aria-expanded', 'true')
  await expect(steps('busy')).toHaveAttribute('aria-expanded', 'true')
  await steps('collapsed').click()
  await expect(steps('collapsed')).toHaveAttribute('aria-expanded', 'true')

  // ToolCall：四态 + 通用名称；只有带详情的「已完成」有展开按钮
  await expect(chat.locator('[data-preview-tool]')).toHaveCount(5)
  for (const state of ['pending', 'running', 'error', 'generic'])
    await expect(chat.locator(`[data-preview-tool="${state}"] button`)).toHaveCount(0)
  const toolToggle = chat.locator('[data-preview-tool="done"] button')
  await expect(toolToggle).toHaveAttribute('aria-expanded', 'true')
  await toolToggle.click()
  await expect(toolToggle).toHaveAttribute('aria-expanded', 'false')

  // InputMessage 四态（最后一个按钮为发送 / 停止）
  const input = (state: string) => chat.locator(`[data-preview-input="${state}"]`)
  await expect(input('empty').locator('button').last()).toBeDisabled()
  expect(await input('multiline').locator('textarea').inputValue()).toContain('\n')
  await expect(input('busy')).toHaveAttribute('data-busy', 'true')
  await expect(input('busy').locator('button').last()).toBeEnabled()
  await expect(input('disabled').locator('textarea')).toBeDisabled()
  // 预览格是 flex-col flex-wrap：输入区高度等于内容高度，不被查询容器撑大
  for (const state of ['empty', 'multiline', 'busy', 'disabled']) {
    const heights = await input(state).evaluate((root) => ({
      root: (root as HTMLElement).offsetHeight,
      body: (root.querySelector('[data-input-message-body]') as HTMLElement).offsetHeight,
      parentWrap: getComputedStyle(root.parentElement as HTMLElement).flexWrap,
    }))
    expect(heights.parentWrap).toBe('wrap')
    expect(heights.root - heights.body).toBeLessThanOrEqual(2)
  }
  await input('empty').locator('textarea').fill('hello')
  await input('empty').locator('textarea').press('Enter')
  await expect(input('empty').locator('textarea')).toHaveValue('')

  // ChatMarkdown：危险内容不产生元素；外链带 rel；表格与代码块为可聚焦的滚动区域；复制不含语言名
  const safety = chat.locator('[data-preview-safety]')
  await expect(safety.locator('img, script, iframe')).toHaveCount(0)
  await expect(safety.locator('a[href^="javascript:"], a[href^="data:"]')).toHaveCount(0)
  await expect(chat.locator('a[href^="https://example.com/reports"]').first()).toHaveAttribute(
    'rel',
    /noopener/,
  )
  const table = chat.locator('[data-preview-table]')
  await expect(table.locator('table')).toHaveCount(1)
  await expect(table.locator('[role="group"][tabindex="0"]:has(table)')).toHaveCount(1)
  const code = table.locator('[data-chat-code]')
  await expect(code.locator('[role="group"][tabindex="0"]')).toHaveCount(1)
  await code.locator('button').click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied.startsWith('def cac(')).toBe(true)

  // 流式模拟：暂停后不再增长，继续后播放到结束
  await chat.locator('[data-stream-control="pause"]').click()
  const progress = chat.locator('[data-stream-progress]')
  const paused = await progress.getAttribute('data-stream-progress')
  await page.waitForTimeout(400)
  await expect(progress).toHaveAttribute('data-stream-progress', paused ?? '')
  await expect(chat.locator('[data-preview-stream]')).toHaveAttribute('data-status', 'streaming')
  await chat.locator('[data-stream-control="resume"]').click()
  await expect(chat.locator('[data-stream-control="restart"]')).toBeVisible({ timeout: 30_000 })
  await expect(chat.locator('[data-preview-stream]')).not.toHaveAttribute('data-status', /./)
  await expect(chat.locator('[data-preview-stream] table')).toHaveCount(1)
})

// ChatMessage 的窄 / 宽版式按消息自身宽度切换（--container-chat-message = 23rem = 368px）
test('chat message layout switches at the 23rem container threshold', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const chat = await openChatSection(page)
  const layout = (width: string) =>
    chat.locator(`[data-preview-width="${width}"]`).evaluate((box) => {
      const message = box.querySelector('[data-chat-role="assistant"]') as HTMLElement
      const rect = (selector: string) =>
        (box.querySelector(selector) as HTMLElement).getBoundingClientRect()
      const avatar = rect('[data-chat-avatar-cell]')
      const body = rect('[data-chat-body]')
      // 窄版式：正文通栏在头像行之下（左缘与头像对齐）；宽版式：正文在头像右侧的内容列
      return {
        width: message.offsetWidth,
        stacked: body.left <= avatar.left + 1 && body.top >= avatar.bottom,
      }
    })
  expect(await layout('358')).toEqual({ width: 358, stacked: true })
  expect(await layout('388')).toEqual({ width: 388, stacked: false })
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`chat section fits 390px and passes axe (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 390, height: 844 })
    const chat = await openChatSection(page)
    await expect(chat.locator('[data-stream-control="restart"]')).toBeVisible({ timeout: 30_000 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

    await mkdir(chatEvidenceDir, { recursive: true })
    await chat.screenshot({ path: resolve(chatEvidenceDir, `chat-390-${colorScheme}.png`) })
    await page.setViewportSize({ width: 1280, height: 900 })
    await chat.screenshot({ path: resolve(chatEvidenceDir, `chat-1280-${colorScheme}.png`) })
    await page
      .locator('#business-chat')
      .screenshot({ path: resolve(chatEvidenceDir, `business-chat-1280-${colorScheme}.png`) })

    // axe：对话组件一节与改用对话组件的嵌入式对话示例，桌面与 390px 各一次
    // 本节同时有多个表格与代码块（表格示例与流式模拟各一组）：滚动容器不能成为重名地标
    expect(await chat.locator('[data-chat-code]').count()).toBeGreaterThanOrEqual(2)
    expect(await chat.locator('table').count()).toBeGreaterThanOrEqual(2)
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 })
      const results = await new AxeBuilder({ page })
        .include('#chat')
        .include('#business-chat')
        .analyze()
      await writeFile(
        resolve(chatEvidenceDir, `axe-${width}-${colorScheme}.json`),
        JSON.stringify(
          {
            url: page.url(),
            colorScheme,
            width,
            passes: results.passes.map((rule) => rule.id),
            violations: results.violations.map((rule) => ({
              id: rule.id,
              impact: rule.impact,
              nodes: rule.nodes.map((node) => ({
                target: node.target,
                summary: node.failureSummary,
              })),
            })),
          },
          null,
          2,
        ),
      )
      const relevant = results.violations
        .filter(
          (rule) =>
            rule.id === 'scrollable-region-focusable' ||
            rule.id === 'color-contrast' ||
            rule.id === 'landmark-unique' ||
            rule.id === 'region' ||
            rule.id.startsWith('aria-'),
        )
        .map((rule) => ({ id: rule.id, targets: rule.nodes.map((node) => node.target) }))
      expect(relevant).toEqual([])
    }
  })
}

/** 当前行（焦点或 aria-activedescendant）伸出列表可视区、伸进渐隐的像素数；已滚到头的一侧没有渐隐 */
function measureRow(page: Page) {
  return page.evaluate(() => {
    const active = document.activeElement
    const id = active?.getAttribute('aria-activedescendant')
    const row = id ? document.getElementById(id) : active
    const viewport = row?.closest<HTMLElement>('.scroll-fade')
    if (!row || !viewport || row === viewport) return null
    const r = row.getBoundingClientRect()
    const v = viewport.getBoundingClientRect()
    // 与 globals.css 的 --sf-size 同一算法
    const declared = Number.parseFloat(
      getComputedStyle(viewport).getPropertyValue('--scroll-fade-size') || '48',
    )
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    const fade = Math.min(declared, Math.max(0, (v.height - 2.75 * rem) / 2))
    const max = viewport.scrollHeight - viewport.clientHeight
    return {
      height: v.height,
      max,
      scrollTop: viewport.scrollTop,
      // 列表自身有 0.25rem 内边距；滚动内边距比它还小时（大字号的矮列表），首末行露全后就停，差的这点是空白
      slack: Math.max(0, 0.25 * rem - fade),
      outside: Math.max(0, v.top - r.top, r.bottom - v.bottom),
      covered: Math.max(
        0,
        viewport.scrollTop > 1 ? v.top + fade - r.top : 0,
        viewport.scrollTop < max - 1 ? r.bottom - (v.bottom - fade) : 0,
      ),
    }
  })
}

/** 整行在可视区内且不在渐隐里；取不到当前行算失败 */
async function expectRowClear(page: Page, message: string) {
  await expect
    .poll(
      async () => {
        const row = await measureRow(page)
        return row ? Math.max(row.outside, row.covered) : Number.POSITIVE_INFINITY
      },
      { message },
    )
    .toBeLessThanOrEqual(1)
}

/** 等焦点（或 aria-activedescendant）确实落到这一行：方向键移动是异步的，连按会丢步、量到上一行 */
async function expectCurrentRow(row: Locator, message: string) {
  await expect
    .poll(
      () =>
        row.evaluate((node) => {
          const active = document.activeElement
          return (
            active === node ||
            (node.id !== '' && active?.getAttribute('aria-activedescendant') === node.id)
          )
        }),
      { message },
    )
    .toBe(true)
}

/** 按一次键，等当前行变成预期的那一行，再量它的位置 */
async function pressToRow(page: Page, key: string, row: Locator, message: string) {
  await page.keyboard.press(key)
  await expectCurrentRow(row, message)
  await expectRowClear(page, message)
}

test.describe('short touch window', () => {
  test.use({ viewport: { width: 700, height: 212 }, hasTouch: true, isMobile: true })
  // 150%：浏览器放大字号时行高跟着变，渐隐给整行留的高度也要跟着变
  for (const fontSize of ['100%', '150%'])
    test(`a list only a row or two tall keeps the whole current row visible (${fontSize} text)`, async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.goto('/dev/ui')
      await page.addStyleTag({ content: `html { font-size: ${fontSize} !important; }` })
      const trigger = page.locator('[data-preview="long-select"]')
      await expect(trigger).toBeEnabled({ timeout: 30_000 })
      // 触发器放在距视口顶部 84px 处，弹层的可用高度只剩一两行
      await trigger.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().top - 84))
      await trigger.press('Enter')
      await expect(
        page.locator('[data-radix-popper-content-wrapper] [role="listbox"]'),
      ).toBeVisible()
      const rows = page.locator('[data-radix-popper-content-wrapper] [role="option"]')
      await expect(rows).toHaveCount(15)
      // 默认值 8 是下标 7
      await expectCurrentRow(rows.nth(7), 'open')
      await expectRowClear(page, 'open')
      expect((await measureRow(page))?.height, '列表要矮到放不下两端完整渐隐').toBeLessThan(108)
      for (let i = 8; i <= 14; i++) await pressToRow(page, 'ArrowDown', rows.nth(i), `down ${i}`)
      for (let i = 13; i >= 0; i--) await pressToRow(page, 'ArrowUp', rows.nth(i), `up ${i}`)
      await pressToRow(page, 'End', rows.nth(14), 'End')
      await expect
        .poll(async () => {
          const row = await measureRow(page)
          return row ? row.max - row.scrollTop - row.slack : Number.POSITIVE_INFINITY
        })
        .toBeLessThanOrEqual(1)
      await pressToRow(page, 'Home', rows.nth(0), 'Home')
      await expect
        .poll(async () => {
          const row = await measureRow(page)
          return row ? row.scrollTop - row.slack : Number.POSITIVE_INFINITY
        })
        .toBeLessThanOrEqual(1)
    })
})

// 滚动列表的渐隐不能盖住键盘停留的行：把弹层视口压矮逼出滚动，逐行走到底再走回来量几何位置。
test('keyboard rows in scrolled lists stay clear of the edge fade', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/dev/ui')
  await page.addStyleTag({
    content: '[data-slot="scroll-area-viewport"].scroll-fade { max-height: 150px !important; }',
  })
  /** 从第一行逐行走到末行再走回来；只按 行数 − 1 次，不依赖到头后停住还是绕回 */
  const walk = async (name: string, rows: Locator, count: number) => {
    await expect(rows).toHaveCount(count)
    await expectCurrentRow(rows.nth(0), `${name} 起始行`)
    let scrolled = false
    const step = async (key: string, index: number) => {
      await pressToRow(page, key, rows.nth(index), `${name} ${key} ${index}`)
      scrolled ||= ((await measureRow(page))?.scrollTop ?? 0) > 0
    }
    for (let i = 1; i < count; i++) await step('ArrowDown', i)
    for (let i = count - 2; i >= 0; i--) await step('ArrowUp', i)
    expect(scrolled, `${name} 没有滚动，检查空转`).toBe(true)
  }

  // 页面里常驻内联命令菜单的 listbox，弹层里的要限定在 popper 里
  const popup = page.locator('[data-radix-popper-content-wrapper] [role="listbox"]')
  const options = popup.getByRole('option')
  const select = page.locator('#select').getByRole('combobox').nth(1)
  await expect(select).toBeEnabled({ timeout: 30_000 })
  await select.press('Enter')
  await expect(popup).toBeVisible()
  await walk('select rows', options, 6)

  // 悬停贴边的行不带动滚动
  const viewport = popup.locator('.scroll-fade')
  await pressToRow(page, 'Home', options.nth(0), 'hover Home')
  await expect.poll(() => viewport.evaluate((node) => node.scrollTop)).toBe(0)
  // 贴着下边缘、露出部分落在渐隐里的那个选项：它要是被带进视野，滚动位置一定会变
  const edge = await viewport.evaluate((node) => {
    const v = node.getBoundingClientRect()
    const rows = [...node.querySelectorAll('[role="option"]')]
    const index = rows.findLastIndex((row) => row.getBoundingClientRect().top <= v.bottom - 12)
    const r = rows[index]?.getBoundingClientRect()
    if (!r) return null
    const x = r.left + r.width / 2
    const y = Math.min(r.bottom, v.bottom) - 6
    return {
      index,
      x,
      y,
      inFade: r.bottom > v.bottom - 32,
      hit: document.elementFromPoint(x, y)?.closest('[role="option"]') === rows[index],
    }
  })
  if (!edge) throw new Error('No option at the bottom edge')
  expect(edge, '鼠标坐标要命中贴边的选项').toMatchObject({ inFade: true, hit: true })
  await page.mouse.move(edge.x, edge.y - 2)
  await page.mouse.move(edge.x + 4, edge.y)
  // Radix 悬停即聚焦：焦点离开第一行说明悬停事件已经处理完
  await expect(options.nth(0)).not.toBeFocused()
  expect(await viewport.evaluate((node) => node.scrollTop), '悬停不带动滚动').toBe(0)
  await expectCurrentRow(options.nth(edge.index), 'hover')
  await page.keyboard.press('Escape')
  await expect(popup).toHaveCount(0)

  await page.locator('#dropdown').getByRole('button').first().press('Enter')
  const menu = page.getByRole('menu')
  await expect(menu).toBeVisible()
  // 末尾的删除项是禁用的，方向键到不了
  await walk('dropdown rows', menu.locator('[role="menuitem"]:not([aria-disabled="true"])'), 3)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)

  await page.locator('#combobox').getByRole('combobox').first().click()
  await expect(popup).toBeVisible()
  await walk('combobox rows', options, 8)
  await page.keyboard.press('Escape')
  await expect(popup).toHaveCount(0)

  await page.locator('#command-menu').getByRole('combobox').first().focus()
  const commands = page.locator('#command-menu [role="option"]:not([aria-disabled="true"])')
  await walk('command menu rows', commands, 6)

  // 侧边栏的方向键在一组菜单内移动
  const group = page.locator('#sidebar [data-sidebar="content"]').first()
  const buttons = group
    .locator('[data-sidebar="menu"]')
    .first()
    .locator('[data-sidebar="menu-button"]')
  await buttons.first().focus()
  await walk('sidebar rows', buttons, 3)
})

// 触屏点击区域相交（add-ui-touch-targets 规则 1、2，评审 R1）：预览页渲染了几乎全部共享组件，
// 在 390 宽触屏模拟下逐个检查小号按钮扩大的点击区域是否盖住相邻控件的可见区域。
test.describe('touch hit areas', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  test('a truncated breadcrumb ancestor is still 44px tall to touch', async ({ page }) => {
    await page.goto('/dev/ui#linking')
    const nav = page.locator('#linking nav[data-slot="breadcrumb"]').first()
    await nav.scrollIntoViewIfNeeded()
    // 压窄到最后一级上级放不下
    await nav
      .locator('a')
      .last()
      .evaluate((node: HTMLElement) => {
        const item = node.parentElement as HTMLElement
        item.style.maxWidth = '24px'
      })
    const link = nav.locator('a').last()
    const result = await link.evaluate((node) => {
      node.scrollIntoView({ block: 'center' })
      const r = node.getBoundingClientRect()
      const x = r.left + r.width / 2
      const y = r.top + r.height / 2
      const span = (node.firstElementChild ?? node) as HTMLElement
      return {
        truncated: span.scrollWidth > span.clientWidth,
        hits: [-21, 21].map((dy) => node.contains(document.elementFromPoint(x, y + dy))),
      }
    })
    expect(result).toEqual({ truncated: true, hits: [true, true] })
  })

  test('small buttons do not cover neighbouring controls on /dev/ui', async ({ page }) => {
    await page.goto('/dev/ui')
    await expect(page.getByRole('heading', { level: 1, name: 'Component preview' })).toBeVisible()
    // 视口拉高到整页：懒加载的分节全部进入视口；不用 fullPage 截图，它会关掉触屏模拟
    const height = await page.evaluate(() => document.documentElement.scrollHeight)
    await page.setViewportSize({ width: 390, height })
    await expect(page.locator('#chat [data-preview-width="388"]')).toBeVisible({ timeout: 30_000 })
    // 2026-12-02 实测 81 个扩展区；下限留出预览页增减的余量，选择器或样式失效时（0 个）仍会失败
    await expectNoTouchHitOverlap(page, { minTargets: 60 })
  })
})

// 品牌层按钮圆角（--button-radius）：原生按钮、链接样式的原生按钮与 asChild 链接在设变量前后的圆角，
// 含键盘焦点态（焦点框跟着元素圆角走）。不设时保持各自默认值，设成 9999px 时全部变全圆角。
test('button radius follows the --button-radius brand token, including link buttons and focus', async ({
  page,
}) => {
  await page.goto('/dev/ui')
  await expect(page.getByRole('heading', { level: 1, name: 'Component preview' })).toBeVisible()
  // 懒加载分节（业务组件、长文阅读器）全部进入视口
  const height = await page.evaluate(() => document.documentElement.scrollHeight)
  await page.setViewportSize({ width: 1280, height })
  const targets = {
    button: page
      .locator(
        'button[data-slot="button"]:not(.underline-offset-4):not(:disabled):not([data-theme-option]):visible',
      )
      .first(),
    linkButton: page
      .locator('button[data-slot="button"].underline-offset-4:not(:disabled):visible')
      .first(),
    asChildLink: page.locator('a[data-slot="button"].underline-offset-4:visible').first(),
  }
  for (const target of Object.values(targets))
    await expect(target).toBeAttached({ timeout: 30_000 })
  const radius = async (focused: boolean) => {
    const result: Record<string, string> = {}
    for (const [name, target] of Object.entries(targets)) {
      if (focused) {
        // 先按一次键盘，让程序聚焦按键盘焦点（:focus-visible）处理
        await page.keyboard.press('Shift')
        await target.focus()
        await expect(target).toBeFocused()
        expect(await target.evaluate((el) => el.matches(':focus-visible')), name).toBe(true)
      }
      result[name] = await target.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)
    }
    return result
  }
  const defaults = await radius(false)
  expect(defaults.button).not.toBe('9999px')
  // 链接样式默认不加圆角（与主分支一致）
  expect(defaults.linkButton).toBe('0px')
  expect(defaults.asChildLink).toBe('0px')
  // 焦点态默认由全局焦点样式给圆角（如链接 8px / 2px），只要求不是品牌值
  for (const value of Object.values(await radius(true))) expect(value).not.toBe('9999px')
  await page.addStyleTag({ content: ':root { --button-radius: 9999px; }' })
  const full = { button: '9999px', linkButton: '9999px', asChildLink: '9999px' }
  expect(await radius(false)).toEqual(full)
  expect(await radius(true)).toEqual(full)
})

// 图表组件（admin-charts-console 2.4）：390 宽不撑出横向滚动、浅深色 axe 无违例、键盘逐点查看数值
const chartsEvidenceDir = resolve(
  process.env.EVIDENCE_DIR ??
    resolve(fileURLToPath(new URL('../../..', import.meta.url)), 'test-results/evidence'),
  'admin-charts-2',
)

for (const colorScheme of ['light', 'dark'] as const) {
  test(`charts section fits 390px, passes axe and reads values by keyboard (${colorScheme})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/dev/ui#charts')
    const charts = page.locator('#charts')
    await expect(charts.locator('[data-slot="chart-plot"]').first()).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await mkdir(chartsEvidenceDir, { recursive: true })
    await charts.screenshot({
      path: resolve(chartsEvidenceDir, `e2e-charts-390-${colorScheme}.png`),
    })

    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 })
      const results = await new AxeBuilder({ page }).include('#charts').analyze()
      expect(results.violations.map(({ id, nodes }) => `${id} × ${nodes.length}`)).toEqual([])
    }

    // 第一张图（示例数据的新注册）：聚焦后显示最近一天，左移一格换成前一天
    const plot = charts.locator('[data-slot="chart-plot"]').first()
    const status = plot.getByRole('status')
    // 开发服务器下水合可能晚于首次聚焦：失焦再聚焦直到提示出现
    await expect(async () => {
      await plot.blur()
      await plot.focus()
      await expect(status).not.toBeEmpty({ timeout: 1_000 })
    }).toPass()
    const last = await status.textContent()
    await page.keyboard.press('ArrowLeft')
    await expect(status).not.toHaveText(last ?? '')
    await page.keyboard.press('Escape')
    await expect(status).toBeEmpty()

    // 提示开启时也不撑出 390 宽：收入图（两个系列，提示最宽）逐点走一遍
    const revenue = charts.locator('[data-slot="chart-plot"]').nth(1)
    await revenue.focus()
    await page.keyboard.press('Home')
    const count = await revenue.evaluate(
      (plot) => plot.closest('.sc-plot-col')?.querySelectorAll('.sc-tick').length ?? 0,
    )
    expect(count).toBeGreaterThan(0)
    for (let step = 0; step < 31; step++) {
      await expect(revenue.getByRole('status')).not.toBeEmpty()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      )
      await page.keyboard.press('ArrowRight')
    }
  })
}

// 触屏点按图表按坐标选点：点左端显示第一天（与键盘 Home 一致），不是聚焦默认的最后一天
test.describe('charts on touch screens', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('tapping the left end of a chart shows the first day', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/dev/ui#charts')
    // 等水合完成：390 宽英文示例数据的数字卡片放不下，KpiGrid 在客户端标出整排换行
    await expect(page.locator('#charts [data-slot="kpi-grid"]').first()).toHaveAttribute(
      'data-kpi-stack',
      { timeout: 30_000 },
    )
    // 第二张图（收入）：页面上第一次点按，触屏抬手的「离开」早于聚焦，不能清掉点中的那一天
    const plot = page.locator('#charts [data-slot="chart-plot"]').nth(1)
    const status = plot.getByRole('status')
    await plot.scrollIntoViewIfNeeded()
    await plot.tap({ position: { x: 4, y: 90 } })
    await expect(status).not.toBeEmpty()
    const tapped = await status.textContent()
    await page.keyboard.press('Home')
    await expect(status).toHaveText(tapped ?? '')
    await page.keyboard.press('End')
    await expect(status).not.toHaveText(tapped ?? '')
  })

  // 在图上向上滑动页面：浏览器接管滚动并取消指针，不选点、不留提示
  test('swiping up over a chart scrolls the page without leaving a tooltip', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto('/dev/ui#charts')
    await expect(page.locator('#charts [data-slot="kpi-grid"]').first()).toHaveAttribute(
      'data-kpi-stack',
      { timeout: 30_000 },
    )
    const plot = page.locator('#charts [data-slot="chart-plot"]').nth(1)
    await plot.scrollIntoViewIfNeeded()
    const box = await plot.boundingBox()
    if (!box) throw new Error('chart plot has no box')
    const x = box.x + box.width * 0.8
    const y = box.y + box.height * 0.8
    const scrollBefore = await page.evaluate(() => window.scrollY)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    for (let step = 1; step <= 10; step++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: y - step * 15 }],
      })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrollBefore)
    await expect(plot.getByRole('status')).toBeEmpty()
  })
})

// 提示开着时把窗口从 1000 缩到 390：按新宽度直接跳到新位置（不走位置过渡），缩放过程中每一帧页面都不超过 390；
// 默认动效（不减少动态效果）下运行，切换数据点仍有过渡
test('an open chart tooltip stays inside the page when the window shrinks', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.setViewportSize({ width: 1000, height: 900 })
  await page.goto('/dev/ui#charts')
  const plot = page.locator('#charts [data-slot="chart-plot"]').nth(1)
  const status = plot.getByRole('status')
  await expect(async () => {
    await plot.blur()
    await plot.focus()
    await expect(status).not.toBeEmpty({ timeout: 1_000 })
  }).toPass()
  // 移到中间偏右的一点，1000 宽时提示在参考线右侧；切换数据点时提示框有位置过渡
  await page.keyboard.press('Home')
  for (let step = 0; step < 16; step++) await page.keyboard.press('ArrowRight')
  await page.waitForTimeout(200)
  // 换一个点：提示框的位置过渡真的跑完（left 的 transitionend），且途中采到起止之间的位置
  await status.evaluate((tooltip) => {
    const state = {
      start: Number.parseFloat(getComputedStyle(tooltip).left),
      lefts: [] as number[],
      ended: false,
    }
    Object.assign(window, { chartTooltipMove: state })
    tooltip.addEventListener('transitionend', (event) => {
      if ((event as TransitionEvent).propertyName === 'left') state.ended = true
    })
    const until = performance.now() + 400
    const sample = () => {
      state.lefts.push(Number.parseFloat(getComputedStyle(tooltip).left))
      if (performance.now() < until) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  await page.keyboard.press('ArrowRight')
  await page.waitForTimeout(500)
  const move = await page.evaluate(
    () =>
      (
        window as unknown as {
          chartTooltipMove: { start: number; lefts: number[]; ended: boolean }
        }
      ).chartTooltipMove,
  )
  const end = move.lefts.at(-1) ?? move.start
  expect(end).not.toBe(move.start)
  expect(move.ended).toBe(true)
  expect(
    move.lefts.some(
      (left) => left > Math.min(move.start, end) + 0.5 && left < Math.max(move.start, end) - 0.5,
    ),
  ).toBe(true)
  await page.waitForTimeout(200)
  const opened = await status.textContent()
  // 逐帧记下即将画到屏幕上的页面宽度与提示框上是否有过渡，从缩窗前一直记到读取为止。
  // 读数放在采样用 ResizeObserver 的回调里：每帧在 requestAnimationFrame 里重新 observe，
  // 回调落在同一次渲染更新的布局之后、绘制之前，并排在组件先建的观察器（提示开着时建）之后，
  // 读到的就是这一帧真正要画的布局——组件晚一帧或之后任何时候把提示框放回撑宽的位置都会被记到；
  // 窗口缩小是独立任务，不会插进这一步，不会把从没画出来的中间状态算进去
  await status.evaluate((tooltip) => {
    const samples: { viewport: number; width: number; transitioning: boolean }[] = []
    const state = { samples, stopped: false }
    Object.assign(window, { chartResizeSamples: state })
    const root = document.documentElement
    const probe = new ResizeObserver(() => {
      samples.push({
        viewport: window.innerWidth,
        width: root.scrollWidth,
        transitioning: tooltip.getAnimations().some((a) => a instanceof CSSTransition),
      })
    })
    const frame = () => {
      if (state.stopped) return probe.disconnect()
      probe.unobserve(root)
      probe.observe(root)
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })
  // 先确认缩窗前已采到帧，再缩窗
  await page.waitForFunction(
    () =>
      (window as unknown as { chartResizeSamples: { samples: unknown[] } }).chartResizeSamples
        .samples.length > 2,
  )
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(700)
  const samples = await page.evaluate(() => {
    const state = (
      window as unknown as {
        chartResizeSamples: {
          samples: { viewport: number; width: number; transitioning: boolean }[]
          stopped: boolean
        }
      }
    ).chartResizeSamples
    state.stopped = true
    return state.samples
  })
  expect(samples.filter(({ viewport }) => viewport === 1000).length).toBeGreaterThan(0)
  const afterResize = samples.filter(({ viewport }) => viewport === 390)
  expect(afterResize.length).toBeGreaterThan(5)
  expect(afterResize.map(({ width }) => width).filter((width) => width > 390)).toEqual([])
  expect(afterResize.some(({ transitioning }) => transitioning)).toBe(false)
  await expect(status).toHaveText(opened ?? '')
})
