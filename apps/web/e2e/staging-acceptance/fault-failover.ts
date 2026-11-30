import { isDeepStrictEqual } from 'node:util'
import type { Page } from '@playwright/test'
import { chooseOption } from '../select.ts'
import { passStepUpIfPrompted } from './accounts.ts'
import { type FaultModelDefinition, faultScenarioId } from './fault-definitions.ts'
import { readFaultModel } from './fault-models.ts'
import type { FaultWorkspace } from './fault-readiness.ts'
import {
  checkCharge,
  checkReconciliation,
  ensureFaultChat,
  holdSql,
  ledgerSql,
  mediaSnapshot,
  must,
  observe,
  type Resource,
  reconciliationSql,
  resource,
  type Snapshot,
  submitOrReuseFaultTask,
} from './fault-support.ts'
import { evidence, expect, local, query, readEvidence, sqlLiteral } from './support.ts'

/*
 * 服务商切换验收（add-media-provider-fallback D11）。每个场景只读证明：终态、provider_attempts（服务商、
 * 失败分类）、按主模型定价快照的结算或全退、同快照对账，并在终态后观察 60 秒不再变化。
 * 证据只含 ID、服务商、失败分类与积分，不含提示词、URL 或签名。
 */

// 切换验收任务的期限为 45 分钟（mediaFaultPolicy），等待终态留到 40 分钟。
const FAILOVER_TERMINAL_TIMEOUT_MS = 40 * 60_000

function expectation(model: FaultModelDefinition) {
  const failover = model.failover
  if (!failover) throw new Error(`Scenario ${faultScenarioId(model)} is not a failover scenario`)
  return failover
}

export async function runMediaFailoverScenario(
  page: Page,
  workspace: FaultWorkspace,
  model: FaultModelDefinition,
) {
  const expected = expectation(model)
  let providerSetting: ProviderToggleEvidence | undefined
  const { taskId, reused, find } = await submitOrReuseFaultTask(
    page,
    workspace,
    model,
    FAILOVER_TERMINAL_TIMEOUT_MS,
    expected.removeProvider
      ? async (submit) => {
          const toggled = await withMediaProviderRemoved(
            page,
            expected.removeProvider ?? '',
            submit,
          )
          providerSetting = toggled.evidence
          return toggled.value
        }
      : undefined,
  )
  const unique = await find()
  must(unique.length === 1 && unique[0]?.id === taskId, '提交后存在重复或不匹配任务')
  const read = () => mediaSnapshot(workspace, taskId)
  const snapshot = await read()
  const row = resource(snapshot, model)
  const success = expected.outcome === 'succeeded'
  must(row.status === expected.outcome, `任务 ${taskId} 终态不匹配`)
  const attempts = row.attempts ?? []
  const skipped = row.skipped ?? []
  const [first, second] = attempts
  // 没有剩余候选时 runner 直接按原错误失败、不在尝试上记分类；以任务错误码佐证（CF step 序列化后可能变为通用码）。
  const primaryFailed =
    first?.failureKind === expected.primaryFailure ||
    (!success &&
      first?.failureKind == null &&
      ['FAL_RATE_LIMITED', 'MEDIA_GENERATION_FAILED'].includes(row.errorCode ?? ''))
  must(
    first?.provider === 'fal' && first.modelKey === model.key && primaryFailed,
    `任务 ${taskId} 首个尝试不是 fal ${expected.primaryFailure}`,
  )
  const proof = row.proof
  if (model.mode === 'fal-rate-limited')
    // 注入的 429 发生在调用 fal 之前：主尝试没有作业 ID，也没有真实 request ID。
    must(
      proof?.realProviderCalled === false && !first.jobId && !proof.realRequestId,
      `任务 ${taskId} 限流注入不应调用 fal`,
    )
  else
    must(
      proof?.realProviderCalled === true &&
        !!first.jobId &&
        first.jobId === proof.realRequestId &&
        /^[A-Za-z0-9_-]{1,160}$/.test(first.jobId),
      `任务 ${taskId} 缺少 fal 真实作业 ID`,
    )
  if (success) {
    must(attempts.length === 2 && skipped.length === 0, `任务 ${taskId} 尝试记录数不匹配`)
    must(
      second?.provider === expected.fallbackProvider &&
        second.modelKey === expected.fallbackKey &&
        !second.failureKind &&
        !!second.jobId &&
        second.jobId === row.providerJobId &&
        second.jobId !== first.jobId &&
        row.provider === expected.fallbackProvider,
      `任务 ${taskId} 未由备用 ${expected.fallbackKey} 完成`,
    )
    // 产出只来自备用尝试：已落库的回调（若有）必须属于备用作业；fal 旧尝试的回调只返回 200 不落库。
    must(
      row.callbackJobId == null || row.callbackJobId === second.jobId,
      `任务 ${taskId} 回调不属于备用尝试`,
    )
  } else {
    // 备用在受理时被跳过（服务商不可用，或标准参数无法表达）：只有主尝试，跳过原因与预期一致。
    const reason = expected.skipped ?? { failureKind: 'unavailable' }
    must(attempts.length === 1, `任务 ${taskId} 不应产生备用尝试`)
    must(
      skipped.some(
        (item) =>
          item.modelKey === expected.fallbackKey &&
          item.failureKind === reason.failureKind &&
          (reason.code === undefined || item.failureCode === reason.code) &&
          (reason.params === undefined || isDeepStrictEqual(item.params, reason.params)),
      ),
      `任务 ${taskId} 未记录备用 ${reason.code ?? reason.failureKind}`,
    )
  }
  const candidateParams = expected.candidateParams
    ? await frozenCandidateParams(workspace, taskId, expected.fallbackKey, expected.candidateParams)
    : undefined
  const price = model.pricing.mode === 'per_call' ? model.pricing.credits : 0
  must(row.held === price, '媒体原预扣不匹配主模型定价')
  checkCharge(row, success ? price : 0)
  must(
    row.fileIds?.length === (success ? 1 : 0) &&
      row.visibleFileIds?.length === (success ? 1 : 0) &&
      row.outputCount === (success ? 1 : 0),
    '媒体产出或文件数不匹配',
  )
  must(row.notificationIds?.length === 1, '媒体终态通知不唯一')
  expect(row.outputFileIds, '任务输出必须引用本任务可用文件').toEqual(row.visibleFileIds)
  const reconciliation = checkReconciliation(snapshot)
  const observation = await observe(read, snapshot, model)
  const result = {
    resourceId: taskId,
    reused,
    version: workspace.version,
    mode: model.mode,
    scenario: faultScenarioId(model),
    ...row,
    releasedCredits: row.held - row.captured,
    ...(providerSetting ? { providerSetting } : {}),
    ...(candidateParams ? { candidateParams } : {}),
    // fal 旧尝试的晚到回调只记日志、返回 200，不进入数据库；这里只能记录观察结论，不能声称已观测到到达。
    lateCallback:
      model.mode === 'fal-failover-job-failed'
        ? { observed: false, note: 'stale-attempt-callbacks-are-not-persisted' }
        : undefined,
    reconciliation,
    observation,
  }
  await evidence(`fault-${faultScenarioId(model)}`, result)
  return result
}

/**
 * 受理时冻结的备用候选参数（provider-compatible-media-params 5.1）：只投影预期的原生字段，
 * 不读取提示词等其余参数；证明主模型取值已按标准参数换算为备用写法。
 */
async function frozenCandidateParams(
  workspace: FaultWorkspace,
  taskId: string,
  fallbackKey: string,
  expected: Record<string, string | number | boolean>,
) {
  const fields = Object.keys(expected)
  const projection = fields
    .map((field) => `${sqlLiteral(field)},c->'params'->${sqlLiteral(field)}`)
    .join(',')
  const rows = await query<{
    params: Record<string, unknown>
  }>(`select json_build_object(${projection}) as params
    from ai_task t, jsonb_array_elements(coalesce(t.input->'failover'->'candidates','[]'::jsonb)) c
    where t.workspace_id=${sqlLiteral(workspace.workspaceId)} and t.id=${sqlLiteral(taskId)}
    and c->>'modelKey'=${sqlLiteral(fallbackKey)}`)
  must(rows.length === 1, `任务 ${taskId} 冻结的候选中缺少备用 ${fallbackKey}`)
  must(
    isDeepStrictEqual(rows[0]?.params, expected),
    `任务 ${taskId} 备用 ${fallbackKey} 的候选参数未按标准参数换算`,
  )
  return { modelKey: fallbackKey, params: expected }
}

export async function runTextFailoverScenario(
  page: Page,
  workspace: FaultWorkspace,
  model: FaultModelDefinition,
) {
  const expected = expectation(model)
  const { cid, reused, read } = await ensureFaultChat(page, workspace, model, 'completed')
  const snapshot = await read()
  const row = resource(snapshot, model)
  must(
    snapshot.messageCount === 2 && snapshot.userCount === 1 && row.status === 'completed',
    '文本消息数或 completed 终态不匹配',
  )
  must(
    row.proof?.phase === 'before-stream' &&
      row.proof.realProviderCalled === false &&
      row.proof.upstreamCalls === 0,
    '主模型应在首个输出前被注入失败且未调用上游',
  )
  must(row.hasOutput === true && (row.charCount ?? 0) > 0, '备用模型未产出回复')
  must(
    isDeepStrictEqual(row.servedModelKeys, [expected.fallbackKey]),
    `消息 ${row.id} 未记录实际模型 ${expected.fallbackKey}`,
  )
  // 按主模型（消息定价快照，resource 已核对）计费：按次计费有输出即收一次。
  must(model.pricing.mode === 'per_call', 'Unsupported failover text pricing')
  const charge = model.pricing.mode === 'per_call' ? model.pricing.credits : 0
  must(row.held === charge, '文本按次预扣不匹配主模型')
  checkCharge(row, charge)
  const reconciliation = checkReconciliation(snapshot)
  const observation = await observe(read, snapshot, model)
  const result = {
    resourceId: row.id,
    conversationId: cid,
    reused,
    version: workspace.version,
    mode: model.mode,
    scenario: faultScenarioId(model),
    ...row,
    releasedCredits: row.held - row.captured,
    reconciliation,
    observation,
  }
  await evidence(`fault-${faultScenarioId(model)}`, result)
  return result
}

const AGENT_PROMPT =
  'Reply with one short sentence saying the acceptance check is ready. Do not call any tools.'

type AgentTurn = Resource & { steps: number }

async function agentSnapshot(workspace: FaultWorkspace, conversationId: string) {
  const [snapshot] = await query<Snapshot & { resources: AgentTurn[] }>(`select
    ${reconciliationSql(workspace.workspaceId)},
    coalesce((select json_agg(r order by r.id) from (select t.id,t.status,t.model_key as "modelKey",
      t.pricing,t.credits_charged as credits,t.steps,t.error_code as "errorCode",${holdSql},
      t.usage_checkpoint->'servedModelKeys' as "servedModelKeys",
      ${ledgerSql(workspace.workspaceId, 'agent_turn', 't.id')}
      from ai_agent_turn t left join credit_hold h on h.id=t.hold_id and h.workspace_id=t.workspace_id
      where t.workspace_id=${sqlLiteral(workspace.workspaceId)} and t.user_id=${sqlLiteral(workspace.userId)}
      and t.conversation_id=${sqlLiteral(conversationId)}) r),'[]'::json) as resources`)
  must(snapshot, 'agent 轮次快照缺失')
  return snapshot
}

/**
 * agent：主模型指向未配置凭据的服务商（真实配置，无故障注入），每一步在首个输出前切到备用。
 * 对话 ID 在发送前写入证据，同一 run 重跑复用；已有轮次只接受终态，不重发。
 */
export async function runAgentFailoverScenario(
  page: Page,
  workspace: FaultWorkspace,
  model: FaultModelDefinition,
) {
  const expected = expectation(model)
  const startName = `fault-${faultScenarioId(model)}-conversation`
  let conversationId = (await readEvidence<{ conversationId: string }>(startName))?.conversationId
  if (!conversationId) {
    const row = await readFaultModel(model)
    must(row?.enabled, 'agent 主模型未准备')
    await page.goto(`/app/${workspace.slug}/agents`)
    const dialog = page.getByRole('dialog', { name: 'New agent conversation' })
    await expect(async () => {
      if (!(await dialog.isVisible()))
        await page.getByRole('button', { name: 'New conversation', exact: true }).first().click()
      await expect(dialog).toBeVisible({ timeout: 500 })
    }).toPass({ timeout: 30_000 })
    await chooseOption(dialog.getByRole('combobox', { name: 'Model', exact: true }), {
      value: row.id,
    })
    await dialog.getByRole('button', { name: 'Start conversation' }).click()
    await expect(page).toHaveURL(/\/agents\/[0-9a-f-]{36}$/)
    conversationId = new URL(page.url()).pathname.split('/').at(-1) ?? ''
    await evidence(startName, { conversationId, modelKey: model.key })
  }
  const cid = conversationId
  const read = () => agentSnapshot(workspace, cid)
  const existing = await read()
  must(existing.resources.length <= 1, `agent 对话 ${cid} 存在多个轮次`)
  const reused = existing.resources.length === 1
  if (reused)
    must(
      existing.resources[0]?.status === 'completed',
      `已有 agent 轮次 ${existing.resources[0]?.id} 非预期终态`,
    )
  else {
    // 轮次在预扣时创建；没有轮次说明此前未发送成功，发送一次不会重复收费。
    await page.goto(`/app/${workspace.slug}/agents/${cid}`)
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill(AGENT_PROMPT)
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect
      .poll(async () => (await read()).resources[0]?.status, {
        timeout: 180_000,
        intervals: [1_000, 2_000, 5_000],
      })
      .toMatch(/^(completed|stopped|failed|expired)$/)
  }
  const snapshot = await read()
  must(snapshot.resources.length === 1, 'agent 轮次缺失或重复')
  const row = snapshot.resources[0] as AgentTurn
  must(row.status === 'completed' && row.modelKey === model.key, `agent 轮次 ${row.id} 未完成`)
  must(
    isDeepStrictEqual(row.servedModelKeys, [expected.fallbackKey]),
    `agent 轮次 ${row.id} 未由备用 ${expected.fallbackKey} 完成（主服务商可能已配置凭据）`,
  )
  expect(row.pricing, 'agent 定价快照应为主模型').toEqual(model.pricing)
  must(row.debited === 0 && row.debt === 0, '不允许额外补扣或欠费')
  must(row.credits > 0, 'agent 轮次未按主模型结算')
  checkCharge(row, row.credits)
  const reconciliation = checkReconciliation(snapshot)
  const observation = await observe(read, snapshot, model, (next) => {
    must(next.resources.length === 1 && next.resources[0]?.id === row.id, 'agent 轮次在终态后变化')
    return next.resources[0] as AgentTurn
  })
  const result = {
    resourceId: row.id,
    conversationId: cid,
    reused,
    version: workspace.version,
    mode: model.mode,
    scenario: faultScenarioId(model),
    ...row,
    releasedCredits: row.held - row.captured,
    reconciliation,
    observation,
  }
  await evidence(`fault-${faultScenarioId(model)}`, result)
  return result
}

const MEDIA_PROVIDERS_KEY = 'ai.mediaProviders'
type ProviderList = string[] | null
type ProviderToggleEvidence = {
  provider: string
  original: ProviderList
  during: ProviderList
  restored: ProviderList
  auditIds: string[]
}

async function readProviderSetting(): Promise<ProviderList> {
  const rows = await query<{ value: ProviderList }>(
    `select value from setting where key=${sqlLiteral(MEDIA_PROVIDERS_KEY)}`,
  )
  return rows[0]?.value ?? null
}

async function providerAudits() {
  return (
    await query<{ id: string }>(`select id from audit_log where action='setting.updated'
      and target_type='setting' and target_id=${sqlLiteral(MEDIA_PROVIDERS_KEY)} order by id`)
  ).map((row) => row.id)
}

/** 经后台设置页「媒体服务商」保存启用列表（null 为沿用模板默认），与 MCP settings.set 同一写入路径并留审计。 */
async function saveProviderSetting(page: Page, value: ProviderList) {
  await page.goto('/admin/settings')
  const form = page.getByRole('form', { name: 'Media providers', exact: true })
  await expect(form).toBeVisible()
  const save = form.getByRole('button', { name: 'Save media providers', exact: true })
  await expect(save).toBeEnabled({ timeout: 20_000 })
  const useDefault = form.locator('[id="media-providers-default"]')
  await useDefault.setChecked(value === null)
  if (value !== null)
    for (const box of await form.locator('[id^="media-provider-"]').all()) {
      const id = (await box.getAttribute('id'))?.replace(/^media-provider-/, '') ?? ''
      await box.setChecked(value.includes(id))
    }
  await save.click()
  const status = form.getByRole('status')
  await passStepUpIfPrompted(page, status)
  await expect(status).toHaveText(/Saved/, { timeout: 20_000 })
  await expect.poll(readProviderSetting, { timeout: 20_000 }).toEqual(value)
}

/**
 * 「备用全部不可用」：只在提交请求期间把服务商移出 ai.mediaProviders，finally 恢复原值并核对审计。
 * 设置在受理时读取；跨 PoP 的缓存失效最长约 60 秒，staging 保存后等待生效再提交。
 */
async function withMediaProviderRemoved<R>(page: Page, provider: string, submit: () => Promise<R>) {
  const original = await readProviderSetting()
  const before = new Set(await providerAudits())
  // 原值为 null（沿用模板默认）时无法只读判断是否含该服务商；协调者在 staging 设为显式列表。
  must(
    original === null || original.includes(provider),
    `ai.mediaProviders 未启用 ${provider}，无法验证受理时被停用`,
  )
  const during = (original ?? ['fal', 'workers-ai', 'replicate', 'kie']).filter(
    (id) => id !== provider,
  )
  let value: R | undefined
  let restored: ProviderList = original
  let failure: unknown
  try {
    await saveProviderSetting(page, during)
    if (!local) await page.waitForTimeout(65_000)
    value = await submit()
  } catch (error) {
    failure = error
  }
  // 无论提交成败都恢复原值（前面已捕获全部异常）；恢复失败必须显著报告，原值只含服务商 ID。
  try {
    await saveProviderSetting(page, original)
    restored = await readProviderSetting()
  } catch (error) {
    throw new AggregateError(
      [failure, error].filter(Boolean),
      `ai.mediaProviders 未能恢复为 ${JSON.stringify(original)}，请在后台设置页手动恢复`,
    )
  }
  if (failure) throw failure
  const auditIds = (await providerAudits()).filter((id) => !before.has(id))
  must(auditIds.length >= 2, 'ai.mediaProviders 的停用与恢复缺少审计记录')
  return {
    value: value as R,
    evidence: { provider, original, during, restored, auditIds },
  }
}
