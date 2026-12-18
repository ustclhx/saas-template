import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, type Page, test } from '@playwright/test'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import type { MediaTask } from '../../../plugins/media/src/web/ai-media/tasks-client.ts'
import templateConfig from '../../../template.config.ts'
import {
  expectHeadingsWithoutSkips,
  expectPageTitle,
  fillMessage,
  fixtureDb,
  hydrated,
  message,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { chooseOption } from './select.ts'
import { stubTurnstile } from './turnstile.ts'
import { workersAiSkipReason } from './workers-ai.ts'

test.skip(!templateConfig.plugins.media, 'The media plugin is disabled')

const RESULT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPZkAAAAASUVORK5CYII=',
  'base64',
)

// 真实本地认证、空间与提交页 loader；任务 API 用浏览器 mock，不能替代 Workflow 集成验收。
test.beforeEach(async ({ page }) => {
  await simulateClientIp(page)
  await stubTurnstile(page)
})

test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus)
    await page.screenshot({ path: info.outputPath('failure.png'), fullPage: true })
})

async function workspaceFixture(page: Page) {
  const email = `media-${randomUUID()}@example.com`
  await register(page, email)
  const slug = new URL(page.url()).pathname.split('/')[2] ?? ''
  const sql = fixtureDb()
  try {
    const [row] = await sql`select o.id as "workspaceId", u.id as "userId"
      from organization o join member m on m.organization_id = o.id
      join "user" u on u.id = m.user_id where o.slug = ${slug} and u.email = ${email}`
    if (!row) throw new Error('Registered workspace fixture missing')
    return { slug, workspaceId: String(row.workspaceId), userId: String(row.userId) }
  } finally {
    await sql.end()
  }
}

function taskFixture(
  workspace: { workspaceId: string; userId: string },
  values: Partial<MediaTask> = {},
): MediaTask {
  const now = new Date().toISOString()
  return {
    ...workspace,
    id: newId(),
    kind: 'image',
    modelKey: 'e2e-media',
    status: 'queued',
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
    deadlineAt: new Date(Date.now() + 7_200_000).toISOString(),
    creditsCharged: 0,
    cancelBilling: null,
    errorCode: null,
    errorMessage: null,
    params: { prompt: 'A forest' },
    files: [],
    canCancel: true,
    ...values,
  }
}

/**
 * 详情页首屏会在服务端确认任务存在（不存在返回 404），任务接口仍由浏览器 mock；
 * 这里只写入同 id 的终态任务行，状态与内容以 mock 为准。
 */
async function persistTasks(...tasks: MediaTask[]) {
  const sql = fixtureDb()
  try {
    for (const task of tasks)
      await sql`insert into ai_task (id,workspace_id,user_id,kind,model_key,pricing,status,input,
        provider,provider_request_key,deadline_at,finished_at)
        values (${task.id},${task.workspaceId},${task.userId},${task.kind},${task.modelKey},
          ${sql.json({ mode: 'per_call', credits: 2 })},'canceled',${sql.json({ params: {} })},
          'workers-ai',${task.id},now()+interval '2 hours',now())`
  } finally {
    await sql.end()
  }
}

async function seedMediaModel(workspaceId: string) {
  const sql = fixtureDb()
  const key = `e2e-media-${randomUUID().slice(0, 8)}`
  const modelId = newId()
  const planId = newId()
  const priceId = newId()
  const subscriptionId = newId()
  try {
    await sql`insert into plan (id,key,name,type,credits,features,sort,active)
      values (${planId},${key},'E2E media','subscription',0,
        ${sql.json({ ...DEFAULT_FREE_FEATURES, models: [key] })},1000,false)`
    await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency,active)
      values (${priceId},${planId},'stripe',${`e2e:${priceId}`},'month',0,'usd',false)`
    await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,
      provider_subscription_id,status,current_period_start,current_period_end,
      cancel_at_period_end,canceled_at,last_event_at)
      values (${subscriptionId},${workspaceId},${planId},${priceId},'stripe',${`e2e:${planId}`},
        'canceled',now(),now()+interval '1 day',true,now(),now())`
    await sql`insert into ai_model (id,key,kind,provider,provider_model_id,pricing,
      min_plan_features,params_schema,sort)
      values (${modelId},${key},'image','workers-ai','@cf/black-forest-labs/flux-1-schnell',
        ${sql.json({ mode: 'per_call', credits: 2 })},${sql.json([key])},
        ${sql.json({ type: 'object', properties: { prompt: { type: 'string', title: 'Prompt', minLength: 1 } }, required: ['prompt'] })},-1000)`
  } finally {
    await sql.end()
  }
  return {
    key,
    async cleanup() {
      const sql = fixtureDb()
      try {
        await sql`delete from ai_model where id = ${modelId}`
        await sql`delete from subscription where id = ${subscriptionId}`
        await sql`delete from plan_price where id = ${priceId}`
        await sql`delete from plan where id = ${planId}`
      } finally {
        await sql.end()
      }
    },
  }
}

test('submits, follows progress, previews and downloads a result, and manages its share', async ({
  page,
}) => {
  // seedMediaModel 写入 workers-ai 模型；项目未启用 Workers AI 时提交页没有可用模型。
  const skipReason = workersAiSkipReason()
  test.skip(skipReason !== null, skipReason ?? '')
  test.setTimeout(150_000)
  const workspace = await workspaceFixture(page)
  const model = await seedMediaModel(workspace.workspaceId)
  const fileId = newId()
  const downloadUrl = `/api/files/${fileId}?workspaceId=${workspace.workspaceId}`
  const sql = fixtureDb()
  // 独立本机 origin 模拟 R2：跨域重定向必须靠 attachment 响应触发下载。
  const resultServer = createServer((_request, response) => {
    response.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Disposition': 'attachment; filename="result.png"',
    })
    response.end(RESULT_PNG)
  })
  await new Promise<void>((resolve, reject) => {
    resultServer.once('error', reject)
    resultServer.listen(0, '127.0.0.1', resolve)
  })
  const resultOrigin = `http://127.0.0.1:${(resultServer.address() as AddressInfo).port}`
  try {
    // 分享使用真实 Server Function 与属于本测试的 ready 文件，不需要 R2 或服务商凭据。
    await sql`insert into file (id,workspace_id,user_id,purpose,status,r2_key,mime,size)
      values (${fileId},${workspace.workspaceId},${workspace.userId},'ai_output','ready',
        ${`ws/${workspace.workspaceId}/${fileId}`},'image/png',68)`
    await page.goto(`/app/${workspace.slug}/media/new`)
    // 模型注册表有 60 秒 KV 缓存，等待真实 loader 读到本测试模型。
    await expect(async () => {
      await page.reload()
      const trigger = page.getByRole('combobox', { name: 'Model', exact: true })
      expect(await trigger.count()).toBe(1)
      await expect(async () => {
        if (!(await page.getByRole('listbox').isVisible())) await trigger.click({ timeout: 1_000 })
        await expect(page.getByRole('listbox')).toBeVisible({ timeout: 500 })
      }).toPass({ timeout: 10_000, intervals: [100, 250, 500] })
      expect(
        await page.locator(`[role="option"][data-value=${JSON.stringify(model.key)}]`).count(),
      ).toBe(1)
      await page.keyboard.press('Escape')
      await expect(page.getByRole('listbox')).toHaveCount(0)
      await chooseOption(trigger, { value: model.key })
    }).toPass({ timeout: 90_000, intervals: [2_000, 5_000] })
    await expectPageTitle(page, 'Generate media')
    await page.getByLabel('Prompt').fill('A forest')
    await expect(page.getByTestId('media-credit-estimate')).toHaveText(
      fillMessage(message('media_estimate'), { credits: 2 }),
    )

    const task = taskFixture(workspace, { modelKey: model.key })
    await persistTasks(task)
    const submitted: unknown[] = []
    await page.route('**/api/ai/tasks', async (route) => {
      expect(route.request().method()).toBe('POST')
      submitted.push(route.request().postDataJSON())
      await route.fulfill({ json: { taskId: task.id } })
    })
    let reads = 0
    let nextStatus: MediaTask['status'] = 'queued'
    await page.route(`**/api/ai/tasks/${task.id}?*`, async (route) => {
      expect(new URL(route.request().url()).searchParams.get('workspaceId')).toBe(
        workspace.workspaceId,
      )
      reads++
      const status = nextStatus
      await route.fulfill({
        json: {
          task: {
            ...task,
            status,
            canCancel: status !== 'succeeded',
            creditsCharged: status === 'succeeded' ? 2 : 0,
            files:
              status === 'succeeded'
                ? [
                    {
                      id: fileId,
                      mime: 'image/png',
                      size: 68,
                      width: 1,
                      height: 1,
                      duration: null,
                      downloadUrl,
                    },
                  ]
                : [],
          },
        },
      })
    })
    await page.route(`**/api/files/${fileId}?*`, (route) =>
      new URL(route.request().url()).searchParams.get('download') === '1'
        ? route.fulfill({ status: 302, headers: { location: `${resultOrigin}/result.png` } })
        : route.fulfill({ contentType: 'image/png', body: RESULT_PNG }),
    )
    await page.getByRole('button', { name: 'Generate', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/app/${workspace.slug}/tasks/${task.id}$`))
    expect(submitted).toEqual([
      { workspaceId: workspace.workspaceId, modelKey: model.key, params: { prompt: 'A forest' } },
    ])
    const status = page.getByTestId('media-task-status')
    await expect(status).toHaveText('Queued')
    nextStatus = 'running'
    await expect(status).toHaveText('Running', { timeout: 5_000 })
    nextStatus = 'succeeded'
    await expect(status).toHaveText('Completed', { timeout: 7_000 })
    const results = page.getByRole('region', { name: 'Results', exact: true })
    const preview = results.getByRole('img', { name: 'Generated result 1' })
    await expect(preview).toBeVisible()
    await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
    await expectPageTitle(page, 'Task details')
    await expectHeadingsWithoutSkips(page)
    await page.screenshot({
      path: test.info().outputPath('media-task-completed.png'),
      fullPage: true,
    })
    const download = page.waitForEvent('download')
    await expect(results.getByRole('link', { name: 'Download result' })).toHaveAttribute(
      'href',
      /[?&]download=1(?:&|$)/,
    )
    await results.getByRole('link', { name: 'Download result' }).click()
    const downloaded = await download
    expect(await downloaded.failure()).toBeNull()
    expect(downloaded.suggestedFilename()).toBe('result.png')
    const downloadedPath = await downloaded.path()
    if (!downloadedPath) throw new Error('Result download missing')
    expect(readFileSync(downloadedPath).equals(RESULT_PNG)).toBe(true)
    await expect(page.getByRole('button', { name: message('media_tasks_cancel') })).toHaveCount(0)

    await results.getByRole('button', { name: message('media_tasks_share') }).click()
    const share = results.getByLabel('Public share link', { exact: true })
    await expect(share).toHaveValue(/\/api\/files\/shared\/[0-9a-f-]{36}$/)
    const shareUrl = await share.inputValue()
    const [shared] = await sql`select public_token from file where id = ${fileId}`
    expect(new URL(shareUrl).pathname.endsWith(String(shared?.public_token))).toBe(true)
    await results.getByRole('button', { name: message('media_tasks_revoke') }).click()
    await expect(results.getByText('The public share link has been revoked.')).toBeVisible()
    await expect(share).toHaveCount(0)
    const [revoked] = await sql`select public_token from file where id = ${fileId}`
    expect(revoked?.public_token).toBeNull()
    expect((await page.request.get(shareUrl)).status()).toBe(404)

    // 超过轮询最长间隔仍无请求，证明终态停止自动读取。
    const terminalReads = reads
    await page.waitForTimeout(11_000)
    expect(reads).toBe(terminalReads)
  } finally {
    await new Promise<void>((resolve, reject) =>
      resultServer.close((error) => (error ? reject(error) : resolve())),
    )
    await sql`delete from file where id = ${fileId}`
    await sql.end()
    await model.cleanup()
  }
})

test('pages through task cursors and opens details', async ({ page }) => {
  const workspace = await workspaceFixture(page)
  const recent = taskFixture(workspace, { status: 'running' })
  const older = taskFixture(workspace, { status: 'succeeded', creditsCharged: 2, canCancel: false })
  await persistTasks(older)
  const cursors: (string | null)[] = []
  await page.route('**/api/ai/tasks?*', async (route) => {
    const query = new URL(route.request().url()).searchParams
    expect(query.get('workspaceId')).toBe(workspace.workspaceId)
    cursors.push(query.get('cursor'))
    await route.fulfill({
      json:
        query.get('cursor') === recent.id
          ? { items: [older], nextCursor: null }
          : { items: [recent], nextCursor: recent.id },
    })
  })
  await page.route(`**/api/ai/tasks/${older.id}?*`, (route) =>
    route.fulfill({ json: { task: older } }),
  )
  await page.goto(`/app/${workspace.slug}/tasks`)
  // 任务列表在水合后经接口读取（本用例拦截该接口）
  await hydrated(page)
  const table = page.getByRole('table', { name: 'Media tasks' })
  await expect(table.getByRole('row').filter({ hasText: recent.id })).toContainText('Running')
  await expectPageTitle(page, 'Media tasks')
  await page.screenshot({ path: test.info().outputPath('media-task-list.png'), fullPage: true })
  await expect(page.getByRole('button', { name: 'Newer tasks' })).toBeDisabled()
  cursors.length = 0
  await page.getByRole('button', { name: 'Older tasks' }).click()
  await expect(table.getByRole('row').filter({ hasText: older.id })).toContainText('Completed')
  await expect(page.getByRole('button', { name: 'Older tasks' })).toBeDisabled()
  await page.getByRole('button', { name: 'Newer tasks' }).click()
  await expect(table.getByRole('link', { name: recent.id })).toBeVisible()
  expect(cursors).toEqual([recent.id, null])
  await page.getByRole('button', { name: 'Older tasks' }).click()
  await table.getByRole('link', { name: older.id }).click()
  await expect(page).toHaveURL(new RegExp(`/app/${workspace.slug}/tasks/${older.id}$`))
  await expect(page.getByTestId('media-task-status')).toHaveText('Completed')
  await expectPageTitle(page, 'Task details')
  await expectHeadingsWithoutSkips(page)
})

test('restores pending external cancellation after reload and explains uncertain failures', async ({
  page,
}) => {
  const workspace = await workspaceFixture(page)
  let task = taskFixture(workspace)
  await persistTasks(task)
  await page.route(`**/api/ai/tasks/${task.id}?*`, (route) => route.fulfill({ json: { task } }))
  const cancelBodies: unknown[] = []
  await page.route(`**/api/ai/tasks/${task.id}/cancel?*`, (route) =>
    route.fulfill({
      json: {
        taskId: task.id,
        cancelable: true,
        started: true,
        charged: false,
        credits: 0,
        freeStartedRemaining: 1,
      },
    }),
  )
  await page.route(`**/api/ai/tasks/${task.id}/cancel`, async (route) => {
    cancelBodies.push(route.request().postDataJSON())
    task = {
      ...task,
      status: 'canceled',
      canCancel: false,
      cancelBilling: 'free_started',
      errorCode: cancelBodies.length === 1 ? 'MEDIA_CANCEL_PENDING' : null,
    }
    await route.fulfill({
      json: {
        taskId: task.id,
        status: 'canceled',
        cancellationPending: cancelBodies.length === 1,
        cancelBilling: 'free_started',
        creditsCharged: 0,
      },
    })
  })
  await page.goto(`/app/${workspace.slug}/tasks/${task.id}`)
  await hydrated(page)
  await page.getByRole('button', { name: message('media_tasks_cancel'), exact: true }).click()
  // 先展示取消计费说明，确认后才执行取消。
  await expect(page.getByRole('alertdialog')).toContainText(
    message('media_tasks_cancel_free_started'),
  )
  expect(cancelBodies).toEqual([])
  // 媒体任务详情的确认按钮（不是 Studio 的同名操作）
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: message('media_tasks_cancel_confirm'), exact: true })
    .click()
  await expect(page.getByTestId('media-task-status')).toHaveText(message('media_tasks_canceled'))
  const pending = page.getByText(message('media_tasks_cancel_pending'))
  await expect(pending).toBeVisible()
  await page.reload()
  await hydrated(page)
  await expect(pending).toBeVisible()
  await page.getByRole('button', { name: message('media_tasks_cancel_retry') }).click()
  await expect(pending).toHaveCount(0)
  await expect(page.getByRole('button', { name: message('media_tasks_cancel_retry') })).toHaveCount(
    0,
  )
  expect(cancelBodies).toEqual([
    { workspaceId: workspace.workspaceId },
    { workspaceId: workspace.workspaceId },
  ])

  const failed = taskFixture(workspace, {
    status: 'failed',
    canCancel: false,
    errorCode: 'MEDIA_SUBMISSION_UNCERTAIN',
    // 历史任务库里存的英文原因；页面在这个状态只显示本地化说明
    errorMessage: 'Submission outcome is uncertain; credits were returned',
  })
  await persistTasks(failed)
  await page.route(`**/api/ai/tasks/${failed.id}?*`, (route) =>
    route.fulfill({ json: { task: failed } }),
  )
  await page.goto(`/app/${workspace.slug}/tasks/${failed.id}`)
  await hydrated(page)
  await expect(page.getByTestId('media-task-status')).toHaveText('Failed')
  await expect(page.getByRole('alert')).toContainText(message('media_tasks_refunded'))
  await expect(page.getByRole('alert')).toContainText(message('media_tasks_uncertain'))
  await expect(page.getByRole('alert')).not.toContainText('credits were returned')
  // 这个状态不显示内部错误码
  await expect(page.getByRole('alert')).not.toContainText('MEDIA_SUBMISSION_UNCERTAIN')
  await expect(page.getByRole('button', { name: message('media_tasks_cancel') })).toHaveCount(0)
})

test('missing, other-workspace and malformed task ids return 404', async ({ page }) => {
  const workspace = await workspaceFixture(page)
  await page.context().clearCookies()
  // 另一个空间的任务与不存在的任务对外不可区分
  const other = await workspaceFixture(page)
  const foreign = taskFixture(workspace)
  await persistTasks(foreign)
  for (const id of [newId(), foreign.id, 'not-a-task']) {
    const response = await page.goto(`/app/${other.slug}/tasks/${id}`)
    expect(response?.status()).toBe(404)
    await expect(page.getByRole('heading', { name: 'Task not found' })).toBeVisible()
    // 侧边栏布局：不存在状态下顶部条不取路由的 shellPageTitle，仍是导航项名称；正文标题为 h2，字号 text-title（16）
    if (templateConfig.ui.appLayout === 'sidebar') {
      await expect(page.locator('header').getByRole('heading', { level: 1 })).toHaveText(
        'Media tasks',
      )
      const title = page.getByRole('heading', { level: 2, name: 'Task not found' })
      await expect(title).toHaveCSS('font-size', '16px')
      await expect(title).toHaveCSS('font-weight', '600')
    } else await expect(page.getByRole('heading', { level: 1 })).toHaveText('Task not found')
    await expect(page.getByRole('link', { name: 'Back to tasks' })).toHaveAttribute(
      'href',
      `/app/${other.slug}/tasks`,
    )
  }
})
