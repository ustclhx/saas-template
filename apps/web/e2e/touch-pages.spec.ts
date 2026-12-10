/// <reference lib="dom" />
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'
import { MODEL_CACHE_KEY } from '@saas/ai'
import { grant } from '@saas/credits'
import { createDb, scoped, studioWork, writeNotification } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import {
  seedStudioOutput,
  seedStudioWorkspace,
} from '../../../plugins/studio/test/works-fixtures.ts'
import templateConfig from '../../../template.config.ts'
import { actor, reply, requestData } from './billing-actions-helper.ts'
import {
  adminMessage,
  fixtureDb,
  grantStepUp,
  hydrated,
  message,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { expectNoTouchHitOverlap } from './touch-hit.ts'
import { stubTurnstile } from './turnstile.ts'
import { changeWorkspaceName } from './workspace-switch.ts'

// 触屏页面排查截图（openspec add-ui-touch-targets 第 5 组）：第 3 组脚本（touch-targets.spec.ts）没有覆盖的页面，
// 以及 5.8 小目标的实测高度与相邻间距。只截图与测量，不断言版面（高度断言在 touch-targets.spec.ts）。
// 截图一律「拉高视口截整页」，不用 fullPage（会关掉触屏模拟，见任务 3.6）；每张另存 `-hit` 点击区域叠加图。
// 运行：pnpm --filter @saas/web exec playwright test -c playwright.touch-targets.config.ts touch-pages
// 输出：${EVIDENCE_DIR:-test-results/evidence}/pages/<git 短 SHA>/<名称>-<设备>-<明暗>[-hit].png，测量结果 <名称>-measure.json。

test.skip(!templateConfig.plugins.studio, 'studio 插件未启用时 studio 页面无从截图')

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot })
  .toString()
  .trim()
const evidenceDir = resolve(
  process.env.EVIDENCE_DIR ?? join(repoRoot, 'test-results/evidence'),
  'pages',
  sha,
)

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

const PREVIEW_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d4d4d8"/><stop offset="1" stop-color="#71717a"/></linearGradient></defs>
<rect width="1024" height="1024" fill="url(#g)"/><circle cx="720" cy="300" r="120" fill="#fafafa" opacity=".6"/></svg>`

type Device = 'mobile' | 'tablet' | 'desktop'
const DEVICES = {
  mobile: { viewport: { width: 390, height: 844 }, touch: true },
  // 平板竖屏（md 以上）：md 断点下才出现的小号控件在触屏平板上同样命中
  tablet: { viewport: { width: 820, height: 1180 }, touch: true },
  desktop: { viewport: { width: 1440, height: 900 }, touch: false },
} as const

async function expectPointer(page: Page, device: Device) {
  const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
  expect(coarse, `${device} 的 pointer: coarse`).toBe(DEVICES[device].touch)
}

/** 拉高视口截整页（触屏不能用 fullPage）；`fixed` 为浮层时只截当前视口 */
async function capture(page: Page, path: string, device: Device, fixed: boolean, section?: string) {
  const viewport = page.viewportSize()
  if (!viewport) throw new Error('截图需要固定视口')
  if (fixed) {
    await page.screenshot({ path, animations: 'disabled' })
    return
  }
  const height = await page.evaluate(() => document.documentElement.scrollHeight)
  await page.setViewportSize({ width: viewport.width, height: Math.max(height, viewport.height) })
  try {
    await expectPointer(page, device)
    // 只截一个区块时整页已在视口内，元素截图不需要截取视口之外的内容
    if (section) await page.locator(section).screenshot({ path, animations: 'disabled' })
    else await page.screenshot({ path, animations: 'disabled' })
  } finally {
    await page.setViewportSize(viewport)
  }
}

async function shoot(page: Page, name: string, device: Device, fixed = false, section?: string) {
  await expectPointer(page, device)
  await page.evaluate(() => document.fonts.ready)
  // 等颜色过渡结束（按钮与行带 transition-colors）
  await page.waitForTimeout(300)
  mkdirSync(evidenceDir, { recursive: true })
  const scheme = await page.evaluate(() =>
    matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  )
  // TOUCH_SHOT_SUFFIX（如 `-before`）：同一提交上对照改动前后时给文件名加后缀
  const base = join(
    evidenceDir,
    `${name}${process.env.TOUCH_SHOT_SUFFIX ?? ''}-${device}-${scheme}`,
  )
  await capture(page, `${base}.png`, device, fixed, section)
  await expectPointer(page, device)
  if (device === 'desktop') return
  const overlay = await page.addStyleTag({ content: HIT_OVERLAY_CSS })
  await capture(page, `${base}-hit.png`, device, fixed, section)
  await overlay.evaluate((element) => (element as Element).remove())
  await expectPointer(page, device)
}

const INTERACTIVE =
  'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="checkbox"], [role="switch"]'

/**
 * 测量（任务 5.8）：每个目标的可见外框，以及与最近的其他可点元素在四个方向上的间距
 * （只算投影重叠的元素：上下方向要求横向有交叠，左右方向要求纵向有交叠）。
 */
async function measure(name: string, targets: Record<string, Locator>) {
  const result: Record<string, unknown[]> = {}
  for (const [label, locator] of Object.entries(targets)) {
    await expect(locator.first()).toBeVisible()
    result[label] = await locator.evaluateAll((elements, interactive) => {
      const others = [...document.querySelectorAll(interactive)].filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 1 && r.height > 1 && el.checkVisibility({ visibilityProperty: true })
      })
      const round = (n: number) => Math.round(n * 10) / 10
      return elements
        .filter((el) => el.checkVisibility({ visibilityProperty: true }))
        .map((el) => {
          const r = el.getBoundingClientRect()
          const gap = { above: Infinity, below: Infinity, left: Infinity, right: Infinity }
          for (const other of others) {
            if (other === el || other.contains(el) || el.contains(other)) continue
            const o = other.getBoundingClientRect()
            const xOverlap = Math.min(r.right, o.right) - Math.max(r.left, o.left) > 0
            const yOverlap = Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top) > 0
            if (xOverlap && o.bottom <= r.top + 0.5)
              gap.above = Math.min(gap.above, r.top - o.bottom)
            if (xOverlap && o.top >= r.bottom - 0.5)
              gap.below = Math.min(gap.below, o.top - r.bottom)
            if (yOverlap && o.right <= r.left + 0.5) gap.left = Math.min(gap.left, r.left - o.right)
            if (yOverlap && o.left >= r.right - 0.5)
              gap.right = Math.min(gap.right, o.left - r.right)
          }
          // 触屏扩展区（::after）的尺寸：没有扩展区时为 null；inline 元素取不到数值时按 min 尺寸估算
          const after = getComputedStyle(el, '::after')
          const hit =
            after.position === 'absolute' && after.display !== 'none'
              ? {
                  width: round(
                    Number.parseFloat(after.width) ||
                      Math.max(r.width, Number.parseFloat(after.minWidth) || 0),
                  ),
                  height: round(
                    Number.parseFloat(after.height) ||
                      Math.max(r.height, Number.parseFloat(after.minHeight) || 0),
                  ),
                }
              : null
          return {
            text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40),
            width: round(r.width),
            height: round(r.height),
            hit,
            gaps: Object.fromEntries(
              Object.entries(gap).map(([k, v]) => [k, Number.isFinite(v) ? round(v) : null]),
            ),
          }
        })
    }, INTERACTIVE)
  }
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(join(evidenceDir, `${name}-measure.json`), `${JSON.stringify(result, null, 2)}\n`)
  return result
}

/**
 * 滚动容器（任务 5.7，规则 3）：绝对定位的 `::after` 计入滚动容器的可滚动区域。
 * 对页面上每个 overflow 为 auto / scroll 的元素（含文档本身），比较隐藏全部 `::after` 前后的滚动尺寸，
 * 列出因扩展区多出滚动范围的容器。
 */
async function scrollGrowth(page: Page, name: string) {
  const growth = await page.evaluate(() => {
    const scrollers = [
      document.documentElement,
      ...[...document.querySelectorAll('body *')].filter((el) => {
        const style = getComputedStyle(el)
        return /(auto|scroll)/.test(`${style.overflowX} ${style.overflowY}`)
      }),
    ]
    const size = () => scrollers.map((el) => [el.scrollWidth, el.scrollHeight] as const)
    const withHit = size()
    const probe = document.createElement('style')
    probe.textContent = '*::after { display: none !important; }'
    document.head.append(probe)
    const withoutHit = size()
    probe.remove()
    return scrollers.flatMap((el, index) => {
      const [w1, h1] = withHit[index] ?? [0, 0]
      const [w0, h0] = withoutHit[index] ?? [0, 0]
      if (w1 === w0 && h1 === h0) return []
      const label =
        el === document.documentElement
          ? 'document'
          : `<${el.tagName.toLowerCase()} class="${(el.getAttribute('class') ?? '').slice(0, 80)}">`
      return [{ container: label, extraWidth: w1 - w0, extraHeight: h1 - h0 }]
    })
  })
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(join(evidenceDir, `${name}-scroll.json`), `${JSON.stringify(growth, null, 2)}\n`)
  return growth
}

// ---- 夹具：管理员兼工作台用户、通知、studio 模型与作品、待审核作品 ----

const NAME = 'Touch Tester'
let session: {
  cookies: Awaited<ReturnType<BrowserContext['cookies']>>
  slug: string
  workspaceId: string
  userId: string
  imageModel: { id: string; key: string; name: string }
  gallerySlug: string
  conversationId: string
}

let seededModels: string[] = []

/** 原生 SQL 与 Drizzle 各用一个连接：同一个 postgres 客户端交给 createDb 后，sql.json 参数序列化会出错 */
function actionDb() {
  const sql = fixtureDb()
  const client = fixtureDb()
  return { sql, client, db: createDb(client) }
}

/** 直接写模型夹具后，清除本地 Worker 的模型列表缓存（同 studio.spec.ts） */
function clearModelCache() {
  execFileSync(
    'pnpm',
    [
      'exec',
      'wrangler',
      'kv',
      'key',
      'delete',
      MODEL_CACHE_KEY,
      '--config',
      'wrangler.jsonc',
      '--binding',
      'CACHE',
      '--local',
      '--persist-to',
      '.wrangler/state',
    ],
    { cwd: new URL('../', import.meta.url), timeout: 90_000 },
  )
}

test.beforeAll(async ({ browser }, testInfo) => {
  test.setTimeout(120_000)
  const { baseURL } = testInfo.project.use
  const context = await browser.newContext(baseURL ? { baseURL } : {})
  const page = await context.newPage()
  const { sql, client, db } = actionDb()
  try {
    await simulateClientIp(page)
    await stubTurnstile(page)
    const email = `touch-pages-${randomUUID()}@example.com`
    await register(page, email, NAME)
    const { userId, workspaceId, slug } = await actor(email)
    await sql`update "user" set role='admin' where id=${userId}`
    await grantStepUp(sql, userId)

    // 定价页月付 / 年付切换用的年付价格由本配置的 globalSetup（e2e/touch-targets-setup.ts）在任何用例之前启用、
    // 全部用例后恢复：开发服务器把公开价格目录缓存 1 小时，在这里改会依赖用例顺序

    // 通知：铃铛弹层里有未读行（行尾「标为已读」小图标按钮）
    for (const title of ['Export finished', 'Credits granted', 'Weekly summary'])
      await writeNotification(db, workspaceId, { userId, type: 'test.completed', title })

    // 对话页标题行（5.3）：一条带回复的对话
    const conversationId = newId()
    await sql`insert into ai_conversation (id, workspace_id, user_id, title, model_key)
      values (${conversationId}, ${workspaceId}, ${userId}, 'Touch target review', 'e2e-touch')`
    for (const [role, text] of [
      ['user', 'Summarize the touch target rules.'],
      ['assistant', 'Controls are 44 px tall on touch screens; small buttons keep their size.'],
    ] as const)
      await sql`insert into ai_message (id, conversation_id, workspace_id, role, parts, model_key)
        values (${newId()}, ${conversationId}, ${workspaceId}, ${role},
          ${sql.json([{ type: 'text', text }])}, 'e2e-touch')`

    // studio：本空间可用的图片模型（套餐授权）与余额
    const suffix = randomUUID().slice(0, 8)
    const image = { id: newId(), key: `touch-image-${suffix}`, name: `Touch Image ${suffix}` }
    // 对话页模型选择器（#576 设计师评审）：至少 6 个文本模型，看弹层在屏幕底部放不下时的展开方向
    const textKeys = [
      'gpt-touch-mini',
      'gpt-touch-pro',
      'claude-touch-fast',
      'claude-touch-deep',
      'gemini-touch-flash',
      'gemini-touch-ultra',
      'llama-touch-open',
    ].map((key) => `${key}-${suffix}`)
    const planId = newId()
    const priceId = newId()
    await sql`insert into plan (id,key,name,type,credits,features,sort,active)
      values (${planId},${`touch-${suffix}`},'Touch studio','subscription',0,
        ${sql.json({ ...DEFAULT_FREE_FEATURES, models: [image.key, ...textKeys] })},1000,false)`
    await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency,active)
      values (${priceId},${planId},'stripe',${`touch:${priceId}`},'month',0,'usd',false)`
    await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,
      provider_subscription_id,status,current_period_start,current_period_end,
      cancel_at_period_end,canceled_at,last_event_at)
      values (${newId()},${workspaceId},${planId},${priceId},'stripe',${`touch:${planId}`},
        'canceled',now(),now()+interval '1 day',true,now(),now())`
    await sql`insert into ai_model (id,key,kind,provider,provider_model_id,display_name,pricing,
      min_plan_features,params_schema,sort)
      values (${image.id},${image.key},'image','fal','fal-ai/touch-image',${image.name},
        ${sql.json({ mode: 'per_call', credits: 4 })},${sql.json([image.key])},
        ${sql.json({
          type: 'object',
          properties: {
            prompt: { type: 'string', title: 'Prompt', minLength: 1 },
            aspect_ratio: {
              type: 'string',
              title: 'Aspect ratio',
              enum: ['1:1', '16:9'],
              default: '1:1',
            },
          },
          required: ['prompt'],
        })},-1000)`
    for (const [index, key] of textKeys.entries())
      await sql`insert into ai_model (id,key,kind,provider,provider_model_id,pricing,min_plan_features,sort)
        values (${newId()},${key},'text','openai','gpt-fixture',
          ${sql.json({ mode: 'per_call', credits: 2, limits: { maxInputTokens: 8000, maxOutputTokens: 2000 } })},
          ${sql.json([key])},${-1000 + index})`
    // 后台模型回退的参数映射行（5.6 Remove mapping）：主模型的备用须是同类、不同服务商的模型
    await sql`insert into ai_model (id,key,kind,provider,provider_model_id,display_name,pricing,
      min_plan_features,params_schema,sort)
      values (${newId()},${`touch-image-alt-${suffix}`},'image','replicate','touch/alt-image',
        ${`Touch Image Alt ${suffix}`},${sql.json({ mode: 'per_call', credits: 4 })},${sql.json([])},
        ${sql.json({ type: 'object', properties: { prompt: { type: 'string', title: 'Prompt' } } })},-999)`
    await grant(db, { workspaceId, source: 'admin', sourceRef: `touch:${newId()}`, amount: 100 })

    // 抽屉顶部的空间切换（#576 设计师评审）：只在开启团队空间且有两个以上空间时可点，另建一个团队空间
    if (templateConfig.tenancy.multiTenant) {
      const teamId = newId()
      await sql`insert into organization (id,name,slug,is_personal,created_at)
        values (${teamId},'Acme Studio',${`acme-${suffix}`},false,now())`
      await sql`insert into member (id,organization_id,user_id,role,created_at)
        values (${newId()},${teamId},${userId},'owner',now())`
    }

    // 我的作品：一件已公开、一件待审核、两件未发布
    const works: [string, Partial<typeof studioWork.$inferInsert> | null][] = [
      ['Mountain cabin at dawn', { moderation: 'approved' }],
      ['Neon city street', { moderation: 'pending' }],
      ['Quiet lake', null],
      ['Paper boats', null],
    ]
    let gallerySlug = ''
    for (const [title, work] of works) {
      const output = await seedStudioOutput(db, { workspaceId, userId })
      const workSlug = `touch-${suffix}-${randomUUID()}`
      if (work?.moderation === 'approved') gallerySlug = workSlug
      if (work)
        await scoped(db, workspaceId).insert(studioWork, {
          id: randomUUID(),
          fileId: output.fileId,
          taskId: output.taskId,
          userId,
          site: 'default',
          kind: 'image',
          modelKey: 'studio-fixture-image',
          title,
          prompt: `${title} prompt`,
          slug: workSlug,
          visibility: 'public',
          ...work,
        })
    }
    // 后台待审核：另一作者的三件作品，批量操作需要先勾选
    const author = await seedStudioWorkspace(db)
    for (const title of ['Retro poster', 'Night market', 'Cat nap']) {
      const output = await seedStudioOutput(db, author)
      await scoped(db, author.workspaceId).insert(studioWork, {
        id: randomUUID(),
        fileId: output.fileId,
        taskId: output.taskId,
        userId: author.userId,
        site: 'default',
        kind: 'image',
        modelKey: 'studio-fixture-image',
        title: `${title} ${suffix}`,
        prompt: `${title} prompt`,
        slug: `touch-${suffix}-${randomUUID()}`,
        publishedAt: new Date(Date.UTC(2000, 0, 1)),
      })
    }
    seededModels = [image.key, `touch-image-alt-${suffix}`, ...textKeys]
    clearModelCache()
    session = {
      cookies: await context.cookies(),
      slug,
      workspaceId,
      userId,
      imageModel: image,
      gallerySlug,
      conversationId,
    }
  } finally {
    await sql.end()
    await client.end()
    await context.close()
  }
})

// 用例结束后恢复共享的 worktree 库：停用本文件写入的模型（同 chat-fixtures 的 removeModel）并清掉模型列表缓存；
// 同一次运行中随后的 touch-targets 用例（模型选择器）不受这些夹具影响
test.afterAll(async () => {
  const sql = fixtureDb()
  try {
    if (seededModels.length > 0)
      await sql`update ai_model set enabled=false where key in ${sql(seededModels)}`
  } finally {
    await sql.end()
  }
  if (seededModels.length > 0) clearModelCache()
})

async function signIn(page: Page) {
  await page.context().addCookies(session.cookies)
  for (const pattern of ['**/api/files/**', '**/media/w/**'])
    await page.route(pattern, (route) =>
      route.fulfill({ contentType: 'image/svg+xml', body: PREVIEW_SVG }),
    )
}

/** 后台页面水合完成（手机上退出按钮在导航抽屉里，不能用它判断） */
const adminHydrated = (page: Page) => hydrated(page)

// ---- 页面 ----

interface PageCase {
  name: string
  devices: readonly Device[]
  /** 截当前视口（打开的浮层） */
  fixed?: boolean
  /** 只截页面中的一个区块（CSS 选择器） */
  section?: string
  open(page: Page, device: Device): Promise<void>
  /** 5.8：要测量的小目标 */
  measure?(page: Page): Record<string, Locator>
}

const cases: PageCase[] = [
  // 5.8 登录页的文字链接
  {
    name: 'login-links',
    devices: ['mobile'],
    async open(page) {
      await stubTurnstile(page)
      await page.goto('/login')
      await hydrated(page)
    },
    measure: (page) => ({
      forgotPassword: page.getByRole('link', { name: 'Forgot password?' }),
      signUp: page.getByRole('link', { name: 'Sign up' }),
    }),
  },
  // 5.8 公开页页头导航与面包屑；5.10 定价页月付 / 年付切换（目录夹具带年付价格，e2e/catalog-setup.ts；
  // 年付价格由 e2e/touch-targets-setup.ts 在全部用例之前启用）
  {
    name: 'pricing-yearly',
    devices: ['mobile', 'desktop'],
    async open(page) {
      await page.goto('/pricing')
      await hydrated(page)
      const yearly = page.getByRole('button', { name: /^Yearly/ })
      await expect(yearly).toBeVisible()
      await yearly.click()
      await expect(yearly).toHaveAttribute('aria-pressed', 'true')
    },
    measure: (page) => ({
      headerNav: page.getByRole('banner').getByRole('navigation').getByRole('link'),
      breadcrumb: page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link'),
      cycleToggle: page.getByRole('group', { name: 'Billing period' }).getByRole('button'),
    }),
  },
  // 5.8 后台在手机上的导航：菜单按钮与抽屉里的栏目（admin-charts-console 5.3）
  {
    name: 'admin-nav',
    devices: ['mobile'],
    fixed: true,
    async open(page) {
      await signIn(page)
      await page.goto('/admin')
      await hydrated(page)
      await page.getByRole('button', { name: adminMessage('admin_nav_open'), exact: true }).click()
    },
    measure: (page) => ({
      adminNav: page
        .getByRole('navigation', { name: adminMessage('admin_admin_sections'), exact: true })
        .getByRole('link'),
    }),
  },
  // 5.8 推荐追问药丸按钮（/dev/ui 的业务组件示例）
  {
    name: 'suggestion-chips',
    devices: ['mobile'],
    // 只截这个区块：整个 /dev/ui 拉高视口后约 3.5 万像素高，图片查看器打不开（收尾 PR 重截）
    section: '#business-chat',
    async open(page) {
      await page.goto('/dev/ui#business-chat')
      await hydrated(page)
      await page.locator('#business-chat').scrollIntoViewIfNeeded()
    },
    measure: (page) => ({
      chips: page.locator('#business-chat [role="group"] > button'),
    }),
  },
  // 5.8「Thought for … seconds」展开按钮（/dev/ui 的对话示例）
  {
    name: 'thinking-toggle',
    devices: ['mobile'],
    section: '#chat',
    async open(page) {
      await page.goto('/dev/ui#chat')
      await expect(page.locator('#chat [data-preview-width="388"]')).toBeVisible({
        timeout: 30_000,
      })
    },
    measure: (page) => ({
      thoughtFor: page.locator('#chat').getByRole('button', { name: /^Thought for/ }),
    }),
  },
  // 5.6 后台筛选条：Apply、Reset 与输入框、选择器并排
  {
    name: 'admin-filters-users',
    devices: ['mobile', 'desktop'],
    async open(page) {
      await signIn(page)
      await page.goto('/admin/users')
      await adminHydrated(page)
      await expect(page.getByRole('form', { name: /filter/i })).toBeVisible()
    },
    measure: (page) => ({
      filterControls: page
        .getByRole('form', { name: /filter/i })
        .locator('input:visible, button:visible'),
    }),
  },
  {
    name: 'admin-filters-feedback',
    devices: ['mobile', 'desktop'],
    async open(page) {
      await signIn(page)
      await page.goto('/admin/feedback')
      await adminHydrated(page)
      await expect(page.getByRole('form', { name: /filter/i })).toBeVisible()
    },
    measure: (page) => ({
      filterControls: page
        .getByRole('form', { name: /filter/i })
        .locator('input:visible, button:visible'),
    }),
  },
  // 5.10 studio 后台批量操作（勾选两行后出现）
  {
    name: 'studio-admin-batch',
    devices: ['mobile', 'tablet'],
    async open(page) {
      await signIn(page)
      await page.goto('/admin/studio')
      await adminHydrated(page)
      const table = page.getByRole('table', { name: 'Works under review' })
      for (const box of (await table.getByRole('checkbox', { name: /^Select: / }).all()).slice(
        0,
        2,
      ))
        await box.click()
      await expect(page.getByRole('button', { name: /^Approve/ }).first()).toBeVisible()
    },
    measure: (page) => ({
      selection: page.getByRole('table', { name: 'Works under review' }).getByRole('checkbox'),
    }),
  },
  // 5.10 我的作品：筛选与作品卡片（卡片底部的 compact 按钮只在 md 以上显示）
  {
    name: 'studio-works',
    devices: ['mobile', 'tablet'],
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}/studio/works`)
      await hydrated(page)
      await expect(page.getByRole('article').first()).toBeVisible()
    },
  },
  // 5.10 通知铃铛弹层在平板宽度触屏下（md 以上为弹层，手机上是底部抽屉）
  {
    name: 'bell-popover',
    devices: ['tablet', 'mobile'],
    fixed: true,
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}`)
      await hydrated(page)
      const bell = page.getByTestId('notification-bell')
      await expect(bell).toHaveAttribute('aria-haspopup', 'dialog', { timeout: 30_000 })
      await bell.click()
      await expect(page.getByRole('dialog').getByRole('listitem').first()).toBeVisible()
    },
  },
  // 5.4 工作台手机抽屉底部的空间入口与账户入口（自写的 <button>）
  {
    name: 'drawer-entries',
    devices: ['mobile'],
    fixed: true,
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}`)
      const menu = page.getByRole('button', { name: 'Open navigation' })
      await expect(menu).toHaveAttribute('aria-haspopup', 'dialog', { timeout: 30_000 })
      await menu.click()
      await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible()
    },
    measure: (page) => {
      const drawer = page.getByRole('dialog', { name: 'Navigation' })
      return {
        accountEntry: drawer.getByRole('button', {
          name: message('app_shell_account_menu').replace('{name}', NAME),
        }),
        // 只有一个空间时入口是不可点的 <div>，有多个空间时是按钮；两者同一套类名
        workspaceEntry: drawer
          .getByTestId('workspace-name')
          .locator('xpath=ancestor::*[contains(@class, "rounded-lg")][1]'),
      }
    },
  },
  // 5.4 通知行（自写的 <button>）
  {
    name: 'bell-rows',
    devices: ['tablet'],
    fixed: true,
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}`)
      await hydrated(page)
      const bell = page.getByTestId('notification-bell')
      await expect(bell).toHaveAttribute('aria-haspopup', 'dialog', { timeout: 30_000 })
      await bell.click()
      await expect(page.getByRole('dialog').getByRole('listitem').first()).toBeVisible()
    },
    measure: (page) => ({
      rows: page
        .getByRole('list', { name: 'Recent notifications' })
        .locator('li > button:first-child'),
    }),
  },
  // 5.4 创建 API 令牌对话框中的期限分段按钮（自写的 <button>）
  {
    name: 'api-token-terms',
    devices: ['mobile'],
    fixed: true,
    async open(page) {
      await signIn(page)
      await page.goto('/admin/api-tokens')
      await adminHydrated(page)
      await page.getByRole('button', { name: 'Create token' }).first().click()
      await expect(page.getByRole('group', { name: 'Expires in' })).toBeVisible()
    },
    measure: (page) => ({
      terms: page.getByRole('group', { name: 'Expires in' }).getByRole('button'),
    }),
  },
  // 5.3 固定高度的顶部条：营销页页头、工作台顶部条、对话页标题行
  {
    name: 'marketing-home',
    devices: ['mobile'],
    async open(page) {
      await page.goto('/')
      await hydrated(page)
    },
  },
  {
    name: 'app-home',
    devices: ['mobile', 'tablet'],
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}`)
      await hydrated(page)
      await expect(page.getByTestId('notification-bell')).toBeVisible()
    },
  },
  {
    name: 'chat',
    devices: ['mobile'],
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}/chat/${session.conversationId}`)
      await hydrated(page)
      await expect(page.getByText('Controls are 44 px tall').first()).toBeVisible({
        timeout: 30_000,
      })
    },
    measure: (page) => ({
      backLink: page.getByRole('link', { name: 'All chats' }),
      modelPicker: page.locator('[data-model-picker] [role="combobox"]'),
    }),
  },
  // 对话输入区的模型选择器展开（#576 设计师评审）：7 个模型，输入区在屏幕底部
  {
    name: 'chat-model-picker',
    devices: ['mobile'],
    fixed: true,
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}/chat/${session.conversationId}`)
      await hydrated(page)
      const trigger = page.locator('[data-model-picker] [role="combobox"]')
      await expect(trigger).toBeEnabled({ timeout: 30_000 })
      await trigger.click()
      await expect(page.getByRole('listbox').getByRole('option')).toHaveCount(7)
    },
    measure: (page) => ({
      options: page.getByRole('listbox').getByRole('option'),
    }),
  },
  // 多空间时抽屉顶部的空间切换（只在 tenancy.multiTenant 开启时运行）
  {
    name: 'drawer-workspaces',
    devices: ['mobile'],
    fixed: true,
    async open(page) {
      test.skip(!templateConfig.tenancy.multiTenant, '空间切换只在开启团队空间时可点')
      await signIn(page)
      await page.goto(`/app/${session.slug}`)
      const menu = page.getByRole('button', { name: 'Open navigation' })
      await expect(menu).toHaveAttribute('aria-haspopup', 'dialog', { timeout: 30_000 })
      await menu.click()
      await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible()
    },
    measure: (page) => ({
      workspaceSwitch: page
        .getByRole('dialog', { name: 'Navigation' })
        .getByRole('button', { name: changeWorkspaceName }),
    }),
  },
  // 5.6 参数映射行的 Remove mapping（与两个输入框同一行，改常规尺寸）
  {
    name: 'admin-fallback-mapping',
    devices: ['mobile', 'desktop'],
    // 只截主模型这一节（编辑页一页一个模型，节内即编辑卡）。
    // session 在 beforeAll 中写入，用 getter 在用例运行时取
    get section() {
      return `#model-${session.imageModel.id}`
    },
    async open(page) {
      await signIn(page)
      await page.goto(`/admin/models/${session.imageModel.id}`)
      await adminHydrated(page)
      const section = page.locator(`#model-${session.imageModel.id}`)
      await expect(section).toBeVisible()
      await section.getByRole('button', { name: 'Add fallback model' }).click()
      await section.getByRole('button', { name: 'Add mapping' }).click()
      const remove = section.getByRole('button', { name: 'Remove mapping' })
      await expect(remove).toBeVisible()
      await remove.scrollIntoViewIfNeeded()
    },
    measure: (page) => ({
      removeMapping: page.getByRole('button', { name: 'Remove mapping' }),
    }),
  },
  {
    name: 'agents-list',
    devices: ['mobile'],
    async open(page) {
      await signIn(page)
      await page.goto(`/app/${session.slug}/agents`)
      await hydrated(page)
      await expect(page.getByRole('heading').first()).toBeVisible()
    },
  },
  // 5.2 作品页手机操作栏（已手写 44）与后台空间详情页的 actions
  {
    name: 'gallery-work',
    devices: ['mobile'],
    async open(page) {
      await signIn(page)
      await page.goto(`/gallery/${session.gallerySlug}`)
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    },
  },
  {
    name: 'admin-workspace',
    devices: ['mobile'],
    async open(page) {
      await signIn(page)
      await page.goto(`/admin/workspaces/${session.workspaceId}`)
      await adminHydrated(page)
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    },
  },
  // 5.2 /dev/ui 的按钮与浮层示例；5.9 触屏下的 Tabs；5.6 DataTable 示例的筛选条
  ...(['button', 'toast', 'tabs', 'data-table', 'choice'] as const).map(
    (id): PageCase => ({
      name: `ui-${id}`,
      devices: ['mobile'],
      section: `#${id}`,
      async open(page) {
        await page.goto(`/dev/ui#${id}`)
        await hydrated(page)
        await expect(page.locator(`#${id}`)).toBeVisible()
      },
    }),
  ),
]

/**
 * 5.10 studio 创作页：结果操作与预设条。结果来自测试替身（拦截 submitStudio，直接写成功的任务与输出文件），
 * 预设条只在 studio.project.ts 配置了预设时出现（模板默认为空，截图时临时加三条，不提交）。
 */
async function openStudioResult(page: Page) {
  await signIn(page)
  const handler = async (route: Parameters<Parameters<Page['route']>[1]>[0]) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const data = requestData(route) as Record<string, unknown>
    if (!('modelKey' in data && 'mode' in data && 'prompt' in data)) return route.fallback()
    const taskId = newId()
    const fileId = newId()
    const sql = fixtureDb()
    try {
      await sql`insert into ai_task (id,workspace_id,user_id,kind,model_key,pricing,status,input,
        provider,provider_request_key,started_at,deadline_at,credits_charged,output,finished_at)
        values (${taskId},${session.workspaceId},${session.userId},'image',${String(data.modelKey)},
          ${sql.json({ mode: 'per_call', credits: 4 })},'succeeded',
          ${sql.json({ params: { prompt: String(data.prompt) }, userPrompt: String(data.prompt) })},
          'fal',${taskId},now(),now()+interval '2 hours',4,
          ${sql.json({ files: [{ id: fileId, mime: 'image/png', size: 2048, width: 1024, height: 1024, duration: null }] })},now())`
      await sql`insert into file (id,workspace_id,user_id,purpose,status,r2_key,mime,size,width,height,source_task_id)
        values (${fileId},${session.workspaceId},${session.userId},'ai_output','ready',
          ${`ws/${session.workspaceId}/ai/${taskId}/0`},'image/png',2048,1024,1024,${taskId})`
    } finally {
      await sql.end()
    }
    await reply(route, { ok: true, taskId, status: 'running' })
  }
  await page.route('**/_serverFn/**', handler)
  await page.goto(`/app/${session.slug}/studio`)
  await expect(page.getByRole('combobox', { name: 'Model', exact: true })).toContainText(
    session.imageModel.name,
  )
  await expect(page.getByTestId('studio-balance')).toHaveText('Balance 100', { timeout: 15_000 })
  await page.getByLabel('Prompt', { exact: true }).fill('A cabin in the mountains at dawn')
  await page.getByRole('button', { name: 'Generate', exact: true }).click()
  await expect(
    page.getByRole('list', { name: 'Results' }).getByRole('img', { name: 'Generated result 1' }),
  ).toBeVisible({ timeout: 20_000 })
}

for (const scheme of ['light', 'dark'] as const) {
  test.describe(scheme, () => {
    test.use({ colorScheme: scheme })
    for (const item of cases)
      for (const device of item.devices) {
        // 桌面对照只截浅色
        if (device === 'desktop' && scheme === 'dark') continue
        test.describe(device, () => {
          const touch = DEVICES[device].touch
          test.use({
            viewport: DEVICES[device].viewport,
            hasTouch: touch,
            isMobile: touch,
            deviceScaleFactor: 2,
          })
          test(item.name, async ({ page }) => {
            test.setTimeout(90_000)
            await expectPointer(page, device)
            await item.open(page, device)
            if (item.measure && scheme === 'light')
              await measure(
                `${item.name}${process.env.TOUCH_SHOT_SUFFIX ?? ''}-${device}`,
                item.measure(page),
              )
            if (touch && scheme === 'light') await scrollGrowth(page, `${item.name}-${device}`)
            // 小号控件扩大的点击区域不盖住相邻控件的可见区域（规则 1、2；页面上没有扩展区时不要求数量）
            if (touch) await expectNoTouchHitOverlap(page, { minTargets: 0 })
            await shoot(page, item.name, device, item.fixed, item.section)
          })
        })
      }
    for (const device of ['mobile', 'tablet'] as const)
      test.describe(device, () => {
        test.use({
          viewport: DEVICES[device].viewport,
          hasTouch: true,
          isMobile: true,
          deviceScaleFactor: 2,
        })
        test('studio-result', async ({ page }) => {
          test.setTimeout(120_000)
          await expectPointer(page, device)
          await openStudioResult(page)
          if (scheme === 'light') {
            const presets = page.getByRole('group', { name: 'Style presets' })
            await measure(`studio-result-${device}`, {
              resultActions: page.getByRole('list', { name: 'Results' }).getByRole('button'),
              taskDetails: page.getByRole('link', { name: 'Task details' }),
              ...((await presets.count()) > 0 ? { presets: presets.getByRole('button') } : {}),
            })
            await scrollGrowth(page, `studio-result-${device}`)
          }
          await expectNoTouchHitOverlap(page)
          await shoot(page, 'studio-result', device)
        })
      })
  })
}
