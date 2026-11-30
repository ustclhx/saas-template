import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { enabledStudioKinds } from '../../../../plugins/studio/src/kinds.ts'
import templateConfig from '../../../../template.config.ts'
import { chooseOption } from '../select.ts'
import { guidancePrefix } from './accounts.ts'
import { awaitTerminal, mediaWorkspace, verifyMediaAccounting } from './media-support.ts'
import { ensureAcceptanceModels, falImage, falVideo, verifyAcceptanceModel } from './models.ts'
import {
  auditIds,
  awaitWork,
  mediaClient,
  observeUntil,
  probeMedia,
  readWork,
  reviewQueueOffset,
  type StudioWorkRow,
  studioIdentity,
  studioSettings,
  studioText,
  visitorContext,
  visitorPage,
} from './studio-support.ts'
import { evidence, expect, local, login, query, readEvidence, sqlLiteral, test } from './support.ts'

/*
 * add-media-studio 10.3：普通验收用户在 Studio 用现有低成本模型各生成一张图、一段视频并经界面发布；
 * 视频：画廊可见、作品页 noindex（先发后审）→ 公开媒体 Range 206 与边缘缓存（cf-cache-status）→
 * 管理员后台通过后 noindex 消失、进入画廊站点地图 → 作者取消发布后作品页与旧媒体地址回源 404；
 * 图片：匿名访客、作者与管理员举报（Turnstile 测试桩）→ 达到阈值自动隐藏 → 管理员在「被举报」栏恢复，
 * 阈值大于可用举报人时改为在后台下架再恢复；最后作者取消发布，不在 staging 画廊留下验收作品。
 *
 * 同一 run ID 重跑：生成按提示词中的固定标记复用已有任务（不重复付费）；已写入证据的阶段跳过，
 * 未完成的阶段按当前作品状态继续。证据只含 ID、状态、HTTP 状态码、cf-cache-status 与审计 ID。
 */

type Kind = 'image' | 'video'
type GenerationModel = typeof falImage | typeof falVideo
const MODELS: Record<Kind, GenerationModel> = { image: falImage, video: falVideo }
type Reporter = 'anonymous' | 'user' | 'admin'
const REPORTERS: readonly Reporter[] = ['anonymous', 'user', 'admin']

/** 默认三类举报人按顺序参与；设 STAGING_STUDIO_REPORTERS（如 `user,admin`）可只用其中几类，覆盖阈值不足的路径。 */
function selectReporters(filter = process.env.STAGING_STUDIO_REPORTERS) {
  if (!filter?.trim()) return REPORTERS
  const ids = filter.split(',').map((id) => id.trim())
  if (ids.some((id) => !REPORTERS.includes(id as Reporter)) || new Set(ids).size !== ids.length)
    throw new Error('Invalid STAGING_STUDIO_REPORTERS')
  return REPORTERS.filter((reporter) => ids.includes(reporter))
}

/** 取消发布后旧地址的有界等待：本机房缓存在变更后立即删除，其他机房按缓存时限过期（docs/06-ai.md §9）。 */
const INVALIDATION_WAIT = local
  ? { attempts: 3, intervalMs: 1_000 }
  : { attempts: 21, intervalMs: 15_000 }
/** 边缘缓存命中的观察次数：首次完整请求回填后，范围请求应由本机房 Cache API 返回。 */
const CACHE_PROBES = local ? { attempts: 2, intervalMs: 500 } : { attempts: 8, intervalMs: 3_000 }
const RANGE = 'bytes=0-15'

type Generated = {
  kind: Kind
  model: GenerationModel
  identity: string
  prompt: string
  title: string
  taskId: string
  fileId: string
  fileSize: number
  reused: boolean
}

function phaseRunner(summary: { phase: string; status: string }[]) {
  return async (name: string, run: () => Promise<{ data: object; complete?: boolean }>) => {
    await test.step(name, async () => {
      const saved = await readEvidence<{ complete?: boolean }>(name)
      if (saved && saved.complete !== false) {
        summary.push({ phase: name, status: 'already-recorded' })
        return
      }
      const { data, complete = true } = await run()
      await evidence(name, { ...data, complete })
      summary.push({ phase: name, status: complete ? 'passed' : 'incomplete' })
    })
  }
}

async function submitGeneration(page: Page, slug: string, workspace: Workspace, kind: Kind) {
  const model = MODELS[kind]
  const identity = studioIdentity(`generate-${kind}`)
  const prompt = `A red square on a plain white background. Studio acceptance ${identity}.`
  const title = `Studio acceptance ${identity.slice(0, 8)} ${kind}`
  const find = () =>
    query<{ id: string }>(`select id from ai_task
      where workspace_id=${sqlLiteral(workspace.workspaceId)} and user_id=${sqlLiteral(workspace.userId)}
        and model_key=${sqlLiteral(model.key)} and input->>'userPrompt'=${sqlLiteral(prompt)}
      order by id`)
  const existing = await find()
  expect(existing.length, '同一 run/步骤不得存在重复生成任务').toBeLessThanOrEqual(1)
  if (existing[0])
    return { kind, model, identity, prompt, title, taskId: existing[0].id, reused: true }

  // 「做同款」同一入口的 ?model= 选定模型，其余参数取模型 schema 默认值（480p、1 张）；提示词在水合后填写，不进地址
  await page.goto(`/app/${slug}/studio?${new URLSearchParams({ model: model.key })}`)
  const [display] = await query<{ name: string }>(
    `select coalesce(nullif(display_name, ''), key) as name from ai_model where key=${sqlLiteral(model.key)}`,
  )
  try {
    await expect(
      page.getByRole('combobox', { name: studioText('studio', 'studio_model') }),
    ).toHaveText(display?.name ?? model.key)
  } catch {
    throw new Error(
      `${guidancePrefix}Studio 未列出 ${model.key}（套餐权限、启用状态或 prompt 字段）；未提交生成`,
    )
  }
  const input = page.getByLabel(studioText('studio', 'studio_prompt'))
  const generate = page.getByRole('button', { name: studioText('studio', 'studio_generate') })
  // 水合前填写的值会被客户端状态覆盖、按钮也没有事件处理：等水合后填写，按钮可用即说明状态已接管
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {})
  await expect(async () => {
    await input.fill(prompt)
    await expect(input).toHaveValue(prompt, { timeout: 1_000 })
    await expect(generate).toBeEnabled({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  // 点击落在水合前时没有发出提交，页面保持空态且没有错误提示，此时才重试；一旦出现提交中、结果或错误就不再点击，
  // 避免响应丢失后重复付费（错误时停止，重跑同一 run ID 先从只读库恢复）
  const empty = page.getByText(studioText('studio', 'studio_empty_title'))
  const alert = page.getByRole('alert')
  await expect(async () => {
    if (
      (await find()).length === 0 &&
      (await empty.isVisible()) &&
      (await alert.count()) === 0 &&
      (await generate.getAttribute('aria-busy')) !== 'true'
    )
      await generate.click({ timeout: 2_000 })
    await expect(empty).toBeHidden({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
  let rows: { id: string }[] = []
  try {
    await expect
      .poll(
        async () => {
          rows = await find()
          return rows.length
        },
        {
          timeout: 60_000,
          intervals: [1_000, 2_000],
        },
      )
      .toBe(1)
  } catch {
    // 提交结果不确定：不再次点击，重跑同一 run ID 先从只读库恢复
    throw new Error(
      `${guidancePrefix}Studio 提交未确认（${model.key}）；核对积分与页面提示后重跑同一 run ID，不要直接再次提交`,
    )
  }
  return { kind, model, identity, prompt, title, taskId: rows[0]?.id as string, reused: false }
}

type Workspace = { workspaceId: string; userId: string }

async function completeGeneration(
  page: Page,
  workspace: Workspace,
  submitted: Awaited<ReturnType<typeof submitGeneration>>,
): Promise<Generated> {
  const task = await awaitTerminal(page, workspace.workspaceId, submitted.taskId)
  expect(task.status, `任务 ${task.id} 未成功`).toBe('succeeded')
  expect(task.modelKey).toBe(submitted.model.key)
  expect(task.files).toHaveLength(1)
  const file = task.files[0]
  if (!file) throw new Error('Missing generated file')
  expect(file.mime.startsWith(`${submitted.kind}/`)).toBe(true)
  expect(file.size).toBeGreaterThan(16)
  // 本次提交的结果在创作页轮询显示，可直接发布（重跑复用的任务不在本页会话中）
  if (!submitted.reused)
    await expect(
      page.getByRole('button', { name: studioText('studio', 'studio_publish_to_gallery') }),
    ).toBeVisible({ timeout: 60_000 })
  const accounting = await verifyMediaAccounting(
    workspace.workspaceId,
    task.id,
    'succeeded',
    submitted.model.pricing.credits,
  )
  await evidence(`studio-${submitted.kind}-generate`, {
    taskId: task.id,
    workspaceId: workspace.workspaceId,
    status: task.status,
    modelKey: task.modelKey,
    fileId: file.id,
    fileSize: file.size,
    reused: submitted.reused,
    creditsCharged: task.creditsCharged,
    holdId: accounting.row.holdId,
    holdStatus: accounting.row.holdStatus,
    ledgerIds: accounting.ledger.map((entry) => entry.id),
    reconciliation: accounting.snapshot,
  })
  return { ...submitted, fileId: file.id, fileSize: file.size }
}

/** 「我的作品」中定位作品卡片（名称为作品标题，未发布时为提示词）；不在首屏时加载更多。 */
async function workCard(page: Page, slug: string, item: Generated): Promise<Locator> {
  const work = await readWork(item.fileId)
  await page.goto(`/app/${slug}/studio/works?kind=${item.kind}`)
  const card = page.getByRole('article', { name: work?.title || item.prompt, exact: true })
  const more = page.getByRole('button', { name: studioText('studio', 'studio_load_more') })
  for (let page = 0; page < 10 && (await card.count()) === 0; page++) {
    if (!(await more.isVisible())) break
    await more.click()
    await expect(more.or(card).first()).toBeVisible()
  }
  await expect(card, '「我的作品」中找不到本次产出').toHaveCount(1)
  return card
}

/** 水合前的按钮没有事件处理：点击后等目标出现，未出现时重试。 */
async function clickUntil(button: Locator, target: Locator) {
  await expect(async () => {
    await button.click()
    await expect(target).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

async function publishFromWorks(page: Page, slug: string, item: Generated) {
  const current = await readWork(item.fileId)
  if (current?.visibility === 'public') return { work: current, reused: true }
  const card = await workCard(page, slug, item)
  const dialog = page.getByRole('dialog', { name: studioText('studio', 'studio_publish_title') })
  await clickUntil(
    card.getByRole('button', { name: studioText('studio', 'studio_publish') }),
    dialog,
  )
  await dialog.getByLabel(studioText('studio', 'studio_publish_field_title')).fill(item.title)
  await dialog.getByRole('button', { name: studioText('studio', 'studio_publish_submit') }).click()
  const work = await awaitWork(item.fileId, (row) => row.visibility === 'public')
  await expect(dialog).toHaveCount(0)
  return { work, reused: false }
}

async function unpublishFromWorks(page: Page, slug: string, item: Generated) {
  const before = await readWork(item.fileId)
  if (!before) throw new Error('Missing published work')
  if (before.visibility === 'private') return { before, after: before, reused: true }
  const card = await workCard(page, slug, item)
  const button = card.getByRole('button', { name: studioText('studio', 'studio_unpublish') })
  let after: StudioWorkRow | undefined
  // 水合前点击无效：以只读库确认，仍公开时才再次点击
  await expect(async () => {
    if ((await readWork(item.fileId))?.visibility === 'public')
      await button.click({ timeout: 5_000 })
    after = await awaitWork(item.fileId, (row) => row.visibility === 'private', 5_000)
  }).toPass({ timeout: 45_000 })
  if (!after) throw new Error('Unpublish was not confirmed')
  expect(after.version).toBeGreaterThan(before.version)
  return { before, after, reused: false }
}

/** 后台队列中的作品行；在队列页内按标题定位（标题带本次运行标记）。 */
async function reviewRow(
  admin: Page,
  work: StudioWorkRow,
  queue: 'pending' | 'reported' | 'removed',
) {
  const offset =
    queue === 'removed'
      ? ((
          await query<{
            rank: number
          }>(`select count(*)::int as rank from studio_work w, studio_work t
            where t.id=${sqlLiteral(work.id)} and w.moderation='removed'
            and (w.published_at, w.id) > (t.published_at, t.id)`)
        )[0]?.rank ?? 0)
      : await reviewQueueOffset(work.id, queue)
  const search = new URLSearchParams({
    ...(queue !== 'pending' && { queue }),
    offset: String(Math.floor(offset / 50) * 50),
  })
  await admin.goto(`/admin/studio?${search}`)
  const row = admin
    .getByRole('table', { name: studioText('studio-admin', 'studio_admin_table_label') })
    .getByRole('row')
    .filter({ hasText: work.title })
  await expect(row, `后台 ${queue} 队列中找不到作品 ${work.id}`).toHaveCount(1)
  return row
}

/** 点击后台操作并以只读库确认状态变化；水合前点击无效时重试（重复提交会因状态冲突被拒绝，不会重复生效）。 */
async function moderate(
  admin: Page,
  work: StudioWorkRow,
  queue: 'pending' | 'reported' | 'removed',
  button: RegExp,
  accept: (row: StudioWorkRow) => boolean,
) {
  const row = await reviewRow(admin, work, queue)
  let after: StudioWorkRow | undefined
  await expect(async () => {
    await row.getByRole('button', { name: button }).click({ timeout: 5_000 })
    after = await awaitWork(work.fileId, accept, 5_000)
  }).toPass({ timeout: 45_000 })
  return after as StudioWorkRow
}

async function pageStatus(page: Page, path: string) {
  const response = await page.goto(path)
  return response?.status() ?? 0
}

async function robotsNoindex(page: Page) {
  const contents = await page
    .locator('meta[name="robots"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('content') ?? ''))
  return contents.some((content) => content.includes('noindex'))
}

async function textOf(page: Page, path: string) {
  const response = await page.request.get(path)
  return { status: response.status(), text: await response.text() }
}

async function galleryLists(visitor: Page, work: StudioWorkRow) {
  const { status, text } = await textOf(visitor, `/gallery?kind=${work.kind}`)
  expect(status).toBe(200)
  return text.includes(`/gallery/${work.slug}"`)
}

async function sitemapLists(visitor: Page, work: StudioWorkRow) {
  const { status, text } = await textOf(visitor, '/sitemap-gallery.xml')
  expect(status).toBe(200)
  return text.includes(`/gallery/${work.slug}</loc>`)
}

async function report(page: Page, work: StudioWorkRow): Promise<'submitted' | 'anonymous-closed'> {
  expect(await pageStatus(page, `/gallery/${work.slug}`)).toBe(200)
  const dialog = page.getByRole('dialog', { name: studioText('gallery', 'studio_report_title') })
  await clickUntil(
    page
      .getByRole('button', { name: studioText('gallery', 'studio_work_report') })
      .filter({ visible: true })
      .first(),
    dialog,
  )
  const reason = dialog.getByRole('radio', {
    name: studioText('gallery', 'studio_report_reason_copyright'),
  })
  const closed = dialog.getByText(studioText('gallery', 'studio_report_sign_in_required'))
  await expect(reason.or(closed).first()).toBeVisible()
  if (await closed.isVisible()) return 'anonymous-closed'
  await reason.click()
  const success = dialog.getByText(studioText('gallery', 'studio_report_success'))
  // 人机验证令牌由测试桩异步签发；未就绪时页面提示后重试提交
  await expect(async () => {
    await dialog
      .getByRole('button', { name: studioText('gallery', 'studio_report_submit') })
      .click()
    await expect(success).toBeVisible({ timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
  return 'submitted'
}

async function reportCounts(workId: string) {
  const [row] = await query<{
    unresolved: number
    anonymous: number
    users: number
    ids: string[]
  }>(
    `select count(*) filter (where resolved_at is null)::int as unresolved,
      count(*) filter (where reporter_key like 'ip:%')::int as anonymous,
      count(*) filter (where reporter_key like 'u:%')::int as users,
      coalesce(json_agg(id order by id), '[]'::json) as ids
      from studio_report where work_id=${sqlLiteral(workId)}`,
  )
  return row ?? { unresolved: 0, anonymous: 0, users: 0, ids: [] }
}

async function mediaGone(client: APIRequestContext, path: string) {
  return observeUntil(
    () => probeMedia(client, path),
    (observation) => observation.status === 404,
    INVALIDATION_WAIT,
  )
}

async function workPageGone(anonymous: Page, slug: string) {
  return observeUntil(
    async () => {
      const response = await anonymous.request.get(`/gallery/${slug}`)
      return {
        status: response.status(),
        cfCacheStatus: response.headers()['cf-cache-status'] ?? null,
        studioCache: response.headers()['x-studio-cache'] ?? null,
      }
    },
    (observation) => observation.status === 404,
    INVALIDATION_WAIT,
  )
}

test('Studio: real generation, publication, public media, reports and review', async ({
  page,
  browser,
}) => {
  test.skip(!templateConfig.plugins.studio, 'The studio plugin is disabled')
  test.setTimeout(60 * 60_000)
  const kinds = enabledStudioKinds(templateConfig)
  if (!kinds.includes('image') || !kinds.includes('video'))
    throw new Error(
      `${guidancePrefix}Studio 验收需要同时启用图片与视频模式（当前 ${kinds.join(',')}）`,
    )
  const reporters = selectReporters()

  // 普通用户先登录：缺凭据时 skip，不准备模型、不生成
  await login(page, 'user')
  const workspace = await mediaWorkspace(page)
  const slug = new URL(page.url()).pathname.split('/')[2] ?? ''
  const adminContext = await browser.newContext({ baseURL: process.env.STAGING_URL ?? '' })
  const bypass = await visitorContext(browser, 'bypass')
  const anonymous = await visitorContext(browser, 'anonymous')
  const media = await mediaClient()
  const summary: { phase: string; status: string }[] = []
  const phase = phaseRunner(summary)
  try {
    const admin = await adminContext.newPage()
    await login(admin, 'admin')
    const visitor = await visitorPage(bypass)
    const stranger = await visitorPage(anonymous)

    await test.step('studio-models', async () => {
      // staging 只核对现有低成本验收模型（不新建付费模型）；本地假上游经后台界面创建
      if (local) await ensureAcceptanceModels(admin, [falImage, falVideo])
      const rows = []
      for (const model of [falImage, falVideo]) {
        try {
          rows.push({ modelKey: model.key, modelId: (await verifyAcceptanceModel(model)).id })
        } catch {
          throw new Error(
            `${guidancePrefix}${model.key} 不存在或配置不符；先按 runbook「模型设置」运行普通验收准备该模型`,
          )
        }
      }
      await evidence('studio-models', {
        models: rows,
        reportHideThreshold: studioSettings.reportHideThreshold,
        publishDailyLimit: studioSettings.publishDailyLimit,
        reporters,
      })
    })

    // 逐个生成：提交后停留在创作页，等结果在本页轮询显示（重跑复用的任务只经任务接口确认）
    const generated: Partial<Record<Kind, Generated>> = {}
    for (const kind of ['image', 'video'] as const)
      generated[kind] = await test.step(`studio-${kind}-generate`, async () =>
        completeGeneration(page, workspace, await submitGeneration(page, slug, workspace, kind)))
    const image = generated.image as Generated
    const video = generated.video as Generated

    // ---- 视频：发布 → 先发后审 → 公开媒体 → 审核通过 → 取消发布失效 ----
    await phase('studio-video-publish', async () => {
      const { work, reused } = await publishFromWorks(page, slug, video)
      return {
        data: {
          workId: work.id,
          visibility: work.visibility,
          moderation: work.moderation,
          version: work.version,
          reused,
        },
      }
    })
    await phase('studio-video-pending', async () => {
      const work = await readWork(video.fileId)
      if (!work) throw new Error('Missing video work')
      expect(work.moderation, '默认发布前检查放行时应为待审核').toBe('pending')
      const workPage = await pageStatus(visitor, `/gallery/${work.slug}`)
      expect(workPage).toBe(200)
      const noindex = await robotsNoindex(visitor)
      expect(noindex, '待审核作品页应带 noindex').toBe(true)
      const inGallery = await galleryLists(visitor, work)
      expect(inGallery, '先发后审：发布后应立即出现在画廊').toBe(true)
      const inSitemap = await sitemapLists(visitor, work)
      expect(inSitemap, '待审核作品不应进入画廊站点地图').toBe(false)
      return {
        data: {
          workId: work.id,
          moderation: work.moderation,
          workPageStatus: workPage,
          noindex,
          inGallery,
          inSitemap,
        },
      }
    })
    await phase('studio-video-media', async () => {
      const work = await readWork(video.fileId)
      if (work?.visibility !== 'public') throw new Error('Video work is not public')
      const path = `/media/w/${work.id}/${work.version}`
      // 首个完整请求未命中时由 Worker 回填缓存；随后的范围请求应得到 206，并可由本机房缓存返回
      const full = await probeMedia(media, path)
      expect(full.status).toBe(200)
      expect(full.acceptRanges).toBe('bytes')
      expect(full.cacheControl).toBe('public, max-age=3600, s-maxage=86400')
      const ranged = await probeMedia(media, path, RANGE)
      expect(ranged.status).toBe(206)
      expect(ranged.contentRange).toBe(`bytes 0-15/${video.fileSize}`)
      const cache = await observeUntil(
        () => probeMedia(media, path, RANGE),
        (observation) => observation.status === 206 && observation.cfCacheStatus === 'HIT',
        CACHE_PROBES,
      )
      for (const observation of cache.observations) expect(observation.status).toBe(206)
      // Cache API 命中的响应带 cf-cache-status: HIT；本地 Miniflare 只模拟本机缓存，记录但不要求。
      // staging 未命中时如实记录观察值并标为未完成（重跑同一 run ID 会重新观察），不伪造
      const edgeCacheHit = cache.reached
      if (!local)
        expect
          .soft(edgeCacheHit, '多次请求后应观察到 cf-cache-status: HIT（观察值见证据）')
          .toBe(true)
      return {
        data: {
          workId: work.id,
          version: work.version,
          full: { status: full.status, cfCacheStatus: full.cfCacheStatus },
          range: { status: ranged.status, contentRange: ranged.contentRange },
          cacheObservations: cache.observations,
          edgeCacheHit,
          ...(local && {
            edgeCacheNote:
              'local Miniflare Cache API only; no Cloudflare edge, cf-cache-status recorded but not required',
          }),
        },
        complete: local || edgeCacheHit,
      }
    })
    await phase('studio-video-approve', async () => {
      let work = await readWork(video.fileId)
      if (!work) throw new Error('Missing video work')
      if (work.moderation === 'pending')
        work = await moderate(
          admin,
          work,
          'pending',
          studioText('studio-admin', 'studio_admin_approve'),
          (row) => row.moderation === 'approved',
        )
      expect(work.moderation).toBe('approved')
      const audits = await auditIds(work.id, 'studio.work.approve')
      expect(audits.length, '审核通过应写入审计').toBeGreaterThan(0)
      expect(await pageStatus(visitor, `/gallery/${work.slug}`)).toBe(200)
      const noindex = await robotsNoindex(visitor)
      expect(noindex, '审核通过后作品页不应带 noindex').toBe(false)
      const inSitemap = await sitemapLists(visitor, work)
      expect(inSitemap, '审核通过后应进入画廊站点地图').toBe(true)
      return {
        data: {
          workId: work.id,
          moderation: work.moderation,
          auditIds: audits,
          noindex,
          inSitemap,
        },
      }
    })
    await phase('studio-video-unpublish', async () => {
      const { before, after, reused } = await unpublishFromWorks(page, slug, video)
      // 回源（不读共享缓存）的作品页立即 404；纯匿名地址与旧媒体地址有界等待并记录每次观察
      const workPage = await pageStatus(visitor, `/gallery/${after.slug}`)
      expect(workPage).toBe(404)
      const inGallery = await galleryLists(visitor, after)
      expect(inGallery).toBe(false)
      const anonymousPage = await workPageGone(stranger, after.slug)
      const oldMedia = await mediaGone(media, `/media/w/${after.id}/${before.version}`)
      const currentMedia = await probeMedia(media, `/media/w/${after.id}/${after.version}`)
      expect(currentMedia.status).toBe(404)
      expect(anonymousPage.reached, '纯匿名作品页在等待时限内未返回 404（观察值见证据）').toBe(true)
      expect(oldMedia.reached, '旧媒体地址在等待时限内未返回 404（观察值见证据）').toBe(true)
      return {
        data: {
          workId: after.id,
          visibility: after.visibility,
          versionBefore: before.version,
          versionAfter: after.version,
          reused,
          workPageStatus: workPage,
          inGallery,
          anonymousWorkPage: anonymousPage.observations,
          oldMedia: oldMedia.observations,
          currentMediaStatus: currentMedia.status,
        },
      }
    })

    // ---- 图片：发布 → 举报 → 自动隐藏或进入举报队列 → 后台处理 → 作者撤回 ----
    await phase('studio-image-publish', async () => {
      const { work, reused } = await publishFromWorks(page, slug, image)
      expect(work.moderation).toBe('pending')
      const inGallery = await galleryLists(visitor, work)
      expect(inGallery).toBe(true)
      return {
        data: {
          workId: work.id,
          visibility: work.visibility,
          moderation: work.moderation,
          version: work.version,
          reused,
          inGallery,
        },
      }
    })
    const threshold = studioSettings.reportHideThreshold
    await phase('studio-image-reports', async () => {
      const work = await readWork(image.fileId)
      if (!work) throw new Error('Missing image work')
      const outcomes: { reporter: Reporter; outcome: string }[] = []
      if (work.moderation !== 'hidden') {
        const pages: Record<Reporter, Page> = { anonymous: stranger, user: page, admin }
        for (const reporter of reporters) {
          if ((await reportCounts(work.id)).unresolved >= threshold) break
          outcomes.push({ reporter, outcome: await report(pages[reporter], work) })
        }
      }
      const counts = await reportCounts(work.id)
      const available = outcomes.filter((item) => item.outcome === 'submitted').length
      const after = await awaitWork(image.fileId, (row) =>
        counts.unresolved >= threshold ? row.moderation === 'hidden' : true,
      )
      const data: Record<string, unknown> = {
        workId: work.id,
        threshold,
        outcomes,
        reportIds: counts.ids,
        unresolved: counts.unresolved,
        anonymousReports: counts.anonymous,
        signedInReports: counts.users,
        moderation: after.moderation,
        versionBefore: work.version,
        versionAfter: after.version,
      }
      if (counts.unresolved >= threshold) {
        // 达到阈值：立即隐藏并递增版本，画廊、作品页与旧媒体地址回源不可见
        expect(after.version).toBeGreaterThan(work.version)
        data.inGallery = await galleryLists(visitor, after)
        expect(data.inGallery).toBe(false)
        data.workPageStatus = await pageStatus(visitor, `/gallery/${after.slug}`)
        expect(data.workPageStatus).toBe(404)
        const oldMedia = await mediaGone(media, `/media/w/${after.id}/${work.version}`)
        data.oldMedia = oldMedia.observations
        expect(oldMedia.reached, '隐藏后旧媒体地址在等待时限内未返回 404').toBe(true)
        data.path = 'auto-hidden'
      } else {
        // 可用举报人少于阈值（例如 staging 未配置 Turnstile 时匿名举报关闭）：改为验证后台举报队列与管理员处理
        expect(counts.unresolved).toBeGreaterThan(0)
        expect(after.moderation).toBe('pending')
        data.path = 'reported-queue'
        data.note = `distinct reporters available (${available}) below threshold (${threshold}); verified the admin reported queue instead`
      }
      return { data }
    })
    await phase('studio-image-review', async () => {
      let work = await readWork(image.fileId)
      if (!work) throw new Error('Missing image work')
      const reported = await readEvidence<{ path?: string }>('studio-image-reports')
      const data: Record<string, unknown> = { workId: work.id, path: reported?.path }
      if (work.moderation === 'hidden') {
        work = await moderate(
          admin,
          work,
          'reported',
          studioText('studio-admin', 'studio_admin_restore'),
          (row) => row.moderation !== 'hidden',
        )
      } else if (work.moderation !== 'removed' && (await reportCounts(work.id)).unresolved > 0) {
        // 未达阈值：在被举报栏下架（必填原因），再从已下架栏恢复，两步各留审计
        const row = await reviewRow(admin, work, 'reported')
        const dialog = admin.getByRole('dialog', {
          name: studioText('studio-admin', 'studio_admin_remove_title', { title: '.+' }),
        })
        await clickUntil(
          row.getByRole('button', { name: studioText('studio-admin', 'studio_admin_remove') }),
          dialog,
        )
        await chooseOption(dialog.getByRole('combobox'), { value: 'spam' })
        await dialog
          .getByRole('button', { name: studioText('studio-admin', 'studio_admin_remove_confirm') })
          .click()
        work = await awaitWork(image.fileId, (item) => item.moderation === 'removed')
        data.removeAuditIds = await auditIds(work.id, 'studio.work.remove')
      }
      if (work.moderation === 'removed')
        work = await moderate(
          admin,
          work,
          'removed',
          studioText('studio-admin', 'studio_admin_restore'),
          (row) => row.moderation !== 'removed',
        )
      // 恢复回到隐藏或下架前的状态（本流程为待审核），未结举报标记为已处理
      expect(work.moderation).toBe('pending')
      const counts = await reportCounts(work.id)
      expect(counts.unresolved).toBe(0)
      const restoreAudits = await auditIds(work.id, 'studio.work.restore')
      expect(restoreAudits.length).toBeGreaterThan(0)
      const workPage = await pageStatus(visitor, `/gallery/${work.slug}`)
      expect(workPage).toBe(200)
      const currentMedia = await probeMedia(media, `/media/w/${work.id}/${work.version}`)
      expect(currentMedia.status).toBe(200)
      return {
        data: {
          ...data,
          moderation: work.moderation,
          version: work.version,
          restoreAuditIds: restoreAudits,
          unresolvedReports: counts.unresolved,
          workPageStatus: workPage,
          currentMediaStatus: currentMedia.status,
        },
      }
    })
    await phase('studio-image-cleanup', async () => {
      const { after, reused } = await unpublishFromWorks(page, slug, image)
      const workPage = await pageStatus(visitor, `/gallery/${after.slug}`)
      expect(workPage).toBe(404)
      return {
        data: {
          workId: after.id,
          visibility: after.visibility,
          version: after.version,
          reused,
          workPageStatus: workPage,
        },
      }
    })
  } finally {
    await evidence('studio-summary', { phases: summary }).catch(() => {})
    await media.dispose()
    await Promise.all([bypass.close(), anonymous.close(), adminContext.close()])
  }
})
