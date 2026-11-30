import { type EntitlementSubscription, selectEntitlements } from '@saas/entitlements'
import templateConfig from '../../../../template.config.ts'
import { guidancePrefix } from './accounts.ts'
import { prepareModel } from './fault-models.ts'
import {
  awaitTerminal,
  mediaWorkspace,
  recordMedia,
  reuseOrSubmit,
  verifyMediaAccounting,
} from './media-support.ts'
import { PROVIDER_MEDIA_MODELS, PROVIDER_MEDIA_SUPPORT_MODELS } from './models.ts'
import { evidence, expect, login, query, sqlLiteral, test } from './support.ts'

/*
 * add-media-provider-fallback 8.2：Replicate 与 kie 各一张图一段视频的真实生成（普通验收用户、非故障模型），
 * 以及标准参数长期主备 acceptance-std-image / -video 的正常生成（fal 主模型直接成功、只有一个尝试、
 * 候选为完整备用链；provider-compatible-media-params 5.1 起取代 acceptance-failover-*），
 * 验证回调验签、转存与按快照结算。模型经后台 UI 创建/核对并长期保持启用（同时是切换场景的备用，协调者 2026-11-29）。
 * 只重跑部分模型时设 STAGING_PROVIDER_MEDIA_SCENARIOS（逗号分隔，如 `kie-wan-video`）；未知或重复 ID 直接拒绝。
 */
const scenarioId = (key: string) => key.replace(/^acceptance-/, '')

function selectModels(filter = process.env.STAGING_PROVIDER_MEDIA_SCENARIOS) {
  if (!filter?.trim()) return PROVIDER_MEDIA_MODELS
  const ids = filter.split(',').map((id) => id.trim())
  const known = new Set(PROVIDER_MEDIA_MODELS.map((model) => scenarioId(model.key)))
  if (ids.some((id) => !known.has(id)) || new Set(ids).size !== ids.length)
    throw new Error('Invalid STAGING_PROVIDER_MEDIA_SCENARIOS')
  return PROVIDER_MEDIA_MODELS.filter((model) => ids.includes(scenarioId(model.key)))
}

/** 产出域名不在适配器精确白名单时任务以 *_INVALID_RESPONSE 失败；不放宽白名单，报告主机名交人工核对。 */
function reportRejectedHost(task: {
  status: string
  errorCode: string | null
  errorMessage: string | null
}) {
  const host = task.errorMessage?.match(/output host is not allowed \(([a-z0-9.-]+)\)/i)?.[1]
  if (task.status === 'failed' && host)
    throw new Error(
      `${guidancePrefix}产出域名 ${host} 不在白名单，未放宽；请核对官方文档后由协调者决定是否加入精确主机名`,
    )
}

test('Provider media: Replicate and kie image/video real generation', async ({ page, browser }) => {
  test.skip(!templateConfig.plugins.media, 'The media plugin is disabled')
  test.setTimeout(60 * 60_000)
  const models = selectModels()
  // 普通用户先登录：缺凭据时 skip，不准备模型。
  await login(page, 'user')
  const workspace = await mediaWorkspace(page)
  const id = sqlLiteral(workspace.workspaceId)
  const [snapshot] = await query<{
    subscriptions: EntitlementSubscription[]
    free: Parameters<typeof selectEntitlements>[1] | null
    now: string
  }>(`select coalesce((select json_agg(json_build_object('status',s.status,
      'pastDueSince',s.past_due_since,'currentPeriodEnd',s.current_period_end,
      'plan',json_build_object('key',p.key,'sort',p.sort,'features',p.features)))
      from subscription s join plan p on p.id=s.plan_id where s.workspace_id=${id}), '[]'::json) as subscriptions,
    (select json_build_object('key',key,'sort',sort,'features',features) from plan where key='free') as free,
    now() as now`)
  if (!snapshot) throw new Error(`${guidancePrefix}无法读取普通用户权益`)
  const { features } = selectEntitlements(snapshot.subscriptions, snapshot.free ?? undefined, {
    now: new Date(snapshot.now),
    pastDueGraceDays: templateConfig.billing.pastDueGraceDays,
  })
  const missing = features.models.includes('*')
    ? []
    : models.filter((model) => !features.models.includes(model.key)).map((model) => model.key)
  if (missing.length)
    throw new Error(
      `${guidancePrefix}需要管理员在 /admin/billing/plans 为 ${workspace.userId} 的空间 ${workspace.workspaceId} 授予模型：${missing.join(', ')}`,
    )
  const adminContext = await browser.newContext({ baseURL: process.env.STAGING_URL ?? '' })
  try {
    const adminPage = await adminContext.newPage()
    await login(adminPage, 'admin')
    const prepared = []
    // 主模型的备用先于主模型准备（后台备用下拉只列已登记模型），但不单独生成。
    const fallbackKeys = new Set(
      models.flatMap((model) => (model.fallbacks ?? []).map((item) => item.modelKey)),
    )
    const support = PROVIDER_MEDIA_SUPPORT_MODELS.filter((model) => fallbackKeys.has(model.key))
    for (const model of [...support, ...models]) {
      const row = await prepareModel(adminPage, model)
      prepared.push({ modelKey: model.key, modelId: row.id })
    }
    await evidence('provider-media-models', { prepared })
    for (const model of models) {
      await test.step(scenarioId(model.key), async () => {
        const step = `provider-media-${scenarioId(model.key)}`
        const submitted = await reuseOrSubmit(page, workspace, model, step)
        const task = await awaitTerminal(page, workspace.workspaceId, submitted.taskId)
        reportRejectedHost(task)
        await evidence(`${step}-terminal`, {
          taskId: task.id,
          status: task.status,
          errorCode: task.errorCode,
          modelKey: task.modelKey,
          reused: submitted.reused,
        })
        expect(task.status, `任务 ${task.id} 未成功`).toBe('succeeded')
        expect(task.files).toHaveLength(1)
        for (const file of task.files) {
          const download = await page.request
            .get(`/api/files/${file.id}?workspaceId=${workspace.workspaceId}`)
            .catch(() => null)
          if (!download) throw new Error('媒体下载失败；检查 R2 访问配置')
          expect(download.status()).toBe(200)
          expect((await download.body()).byteLength).toBe(file.size)
          expect(file.size).toBeGreaterThan(0)
          expect(file.mime.startsWith(model.kind === 'video' ? 'video/' : 'image/')).toBe(true)
        }
        const accounting = await verifyMediaAccounting(
          workspace.workspaceId,
          task.id,
          'succeeded',
          model.pricing.mode === 'per_call' ? model.pricing.credits : 0,
        )
        // 只读核对实际服务商与作业：转存来自该服务商的唯一尝试。
        const [attempt] = await query<{
          provider: string
          attempts: number
          jobId: string | null
          candidates: string[] | null
        }>(
          `select provider, jsonb_array_length(provider_attempts)::int as attempts,
            provider_job_id as "jobId",
            (select json_agg(c->>'modelKey' order by o) from jsonb_array_elements(
              coalesce(input->'failover'->'candidates','[]'::jsonb)) with ordinality as x(c,o)) as candidates
            from ai_task where workspace_id=${id} and id=${sqlLiteral(task.id)}`,
        )
        expect(attempt?.provider).toBe(model.provider)
        expect(attempt?.jobId).toBeTruthy()
        if (model.fallbacks?.length) {
          // 长期主备：主模型 fal 直接成功，只有一个尝试；受理时冻结的候选含完整备用链。
          expect(attempt?.attempts).toBe(1)
          expect(attempt?.candidates).toEqual([
            model.key,
            ...model.fallbacks.map((fallback) => fallback.modelKey),
          ])
        } else expect(attempt?.attempts).toBeLessThanOrEqual(1)
        await recordMedia(step, task, submitted.reused, accounting)
      })
    }
  } finally {
    await adminContext.close()
  }
})
