import {
  type AvailableModel,
  attemptsWithJobId,
  createMediaFault,
  createTaskMediaProvider,
  dbModelStore,
  decideCancelBilling,
  estimateCredits,
  type FaultAccessContext,
  freeStartedCancelsRemaining,
  getMediaProviderDefinition,
  initialMediaFaultProof,
  isSyncMediaProvider,
  MEDIA_HOLD_SWEEP_BUFFER_MS,
  MEDIA_TASK_TTL_MS,
  MEDIA_WORKFLOW_START_FAILED,
  type MediaFailoverCandidate,
  type MediaFailoverSnapshot,
  type MediaProviderEnv,
  type MediaWebhook,
  type ModelCandidate,
  mediaAttemptAt,
  mediaAttemptIndex,
  mediaTaskFullCredits,
  mediaTaskOrphanCandidate,
  parseMediaCallbackAttempt,
  readEnabledMediaProviders,
  readMediaFault,
  reclaimOrphanedMediaTask,
  requireAvailableModel,
  resolveModelCandidates,
  settleMediaTask,
  type TaskMediaProvider,
  validateMediaParams,
  verifyMediaCallbackSignature,
} from '@saas/ai'
import {
  type MediaSchema,
  mapFallbackMediaParams,
  parseMediaSchema,
  STANDARD_UNITS_PARAM,
  type StandardMediaParam,
  standardUnits,
} from '@saas/ai/client'
import { type AuthContextSource, requireFreshSession } from '@saas/auth'
import { type AiFaultInjectionEnv, getMediaProviders } from '@saas/config'
import { hold, lockWorkspaceCredits } from '@saas/credits'
import {
  type AiTask,
  aiTask,
  type Database,
  dbSettingStore,
  file,
  member,
  notFound,
  organization,
  scoped,
} from '@saas/db'
import { type Entitlements, getEntitlements, requireEntitlement } from '@saas/entitlements'
import {
  type BackgroundTasks,
  type Capability,
  isWorkflowInstanceMissing,
  type RateLimiter,
  requireCapability,
  type Workflow,
} from '@saas/platform'
import { AppError, MEDIA_DONE_EVENT, newId, toErrorResponse } from '@saas/shared'
import { log, setLogContext } from '@saas/shared/log'
import { getStorageUsage } from '@saas/storage'
import { sessionFaultAccess } from '@web/features/ai/fault-access.ts'
import { templateConfig } from '@web/server/template-config.ts'
import type { ResolvedWorkspace } from '@web/server/workspace-context.ts'
import { and, desc, eq, gt, inArray, isNull, lt, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'

export interface MediaHttpEnv extends MediaProviderEnv, AiFaultInjectionEnv {
  APP_URL?: string | undefined
}
export interface MediaHttpDeps {
  db: Database
  auth: AuthContextSource
  env: MediaHttpEnv
  workflow: Capability<Workflow<{ taskId: string }>>
  /**
   * 请求入口的后台登记（web 运行时 `getAiHttpDeps().waitUntil`）：提交时把建单、预扣与启动工作流
   * 整段登记到后台，请求被取消也能跑完或结算启动失败。经 HTTP 请求提交的入口都要传；对话实例
   * （Durable Object）等不随客户端断开中止的调用方可以不传，漏掉的孤立任务由 jobs 定时回收。
   */
  waitUntil?: BackgroundTasks['waitUntil'] | undefined
  rateLimiter: RateLimiter
  providerFactory?: (env: MediaHttpEnv, task: AiTask) => TaskMediaProvider
  entitlements?: (
    db: Database | Parameters<Parameters<Database['transaction']>[0]>[0],
    workspaceId: string,
  ) => Promise<Entitlements>
}

const workspaceInput = z.object({ workspaceId: z.uuid() })
const submitInput = workspaceInput
  .extend({
    modelKey: z.string().min(1).max(128),
    params: z.record(z.string(), z.unknown()),
  })
  .strict()
const terminal = (task: AiTask) => !['queued', 'running'].includes(task.status)
const invalid = () => new AppError('INVALID_REQUEST', 'Invalid media task request')

/**
 * 已有任务（查询、取消、回调验签）的 Provider：按全部已登记服务商构造，不看启用列表——
 * 停用服务商不能让已提交的在途作业失去查询、回调与取消（D9）。
 */
function taskProvider(deps: MediaHttpDeps | WorkspaceMediaDeps, task: AiTask): TaskMediaProvider {
  return deps.providerFactory
    ? deps.providerFactory(deps.env, task)
    : createTaskMediaProvider(deps.env, task)
}

/** 新任务可用的服务商：运行时设置 ai.mediaProviders，未设置时沿用模板配置。 */
function enabledMediaProviders(db: Database) {
  return readEnabledMediaProviders({ store: dbSettingStore(db) }, getMediaProviders(templateConfig))
}

/** 服务商不可用于提交时返回对应错误：未启用、不支持该类型、未配置凭据或缺少回调密钥。 */
function submissionProviderProblem(
  providerId: string,
  kind: string,
  deps: WorkspaceMediaDeps,
  enabled: readonly string[],
): AppError | null {
  const definition = getMediaProviderDefinition(providerId)
  if (
    !definition ||
    !enabled.includes(providerId) ||
    !definition.supportedKinds.some((supported) => supported === kind)
  )
    return new AppError('MODEL_UNAVAILABLE', 'Media provider is not enabled', { status: 404 })
  // 测试与自托管调用可注入 Provider；生产入口始终按真实密钥 / 绑定检查。
  if (!deps.providerFactory && !definition.isConfigured(deps.env))
    return new AppError('AI_PROVIDER_NOT_CONFIGURED', 'Media provider is not configured', {
      status: 503,
    })
  if (!definition.synchronous && !deps.env.MEDIA_WEBHOOK_SECRET)
    return new AppError('MEDIA_WEBHOOK_NOT_CONFIGURED', 'Media callback is not configured', {
      status: 503,
    })
  return null
}

function requireSubmissionProvider(
  providerId: string,
  kind: string,
  deps: WorkspaceMediaDeps,
  enabled: readonly string[],
) {
  const problem = submissionProviderProblem(providerId, kind, deps, enabled)
  if (problem) throw problem
}

/**
 * 备用候选的请求（provider-compatible-media-params D3）：主参数 → 标准参数 → 备用原生参数 → 备用 schema 校验
 * （补默认值）。取值无法表达或校验不通过时返回涉及的标准参数名（校验失败时为空）。
 */
function fallbackRequest(
  primarySchema: MediaSchema,
  candidate: Pick<ModelCandidate, 'paramsSchema' | 'paramMap'>,
  params: Record<string, unknown>,
  kind: 'image' | 'video',
):
  | { ok: true; schema: MediaSchema; request: ReturnType<typeof validateMediaParams> }
  | { ok: false; params: StandardMediaParam[] } {
  let schema: MediaSchema
  try {
    schema = parseMediaSchema(candidate.paramsSchema)
  } catch (error) {
    if (!(error instanceof AppError)) throw error
    return { ok: false, params: [] }
  }
  const mapped = mapFallbackMediaParams(primarySchema, schema, params, candidate.paramMap, kind)
  if (!mapped.ok) return { ok: false, params: mapped.unsupported }
  try {
    return {
      ok: true,
      schema,
      request: validateMediaParams(candidate.paramsSchema, mapped.params, kind),
    }
  } catch (error) {
    if (!(error instanceof AppError)) throw error
    return { ok: false, params: [] }
  }
}

/**
 * 受理时的候选（add-media-provider-fallback D5）：按 `[主, ...备用]` 过滤出已启用且已配置的服务商；
 * 备用参数按标准参数换算（未标注字段按 paramMap 改名或同名透传）后用其自身 schema 校验，
 * 取值无法表达、校验不通过或计量（标准单位）与主模型不相等时记 `param_unsupported` 跳过。全部不可用时抛出主模型的原错误。
 * 验收故障任务的首个尝试必须是主模型本身。
 */
async function chooseMediaCandidates(
  tx: Database,
  model: AvailableModel & { kind: 'image' | 'video' },
  validated: ReturnType<typeof validateMediaParams>,
  deps: WorkspaceMediaDeps,
  faultTask: boolean,
  enabled: readonly string[],
  fallbackParams: Record<string, unknown> = validated.params,
) {
  const usable: MediaFailoverCandidate[] = []
  const skipped: MediaFailoverSnapshot['skipped'] = []
  const primarySchema = parseMediaSchema(model.paramsSchema)
  // 主模型计量的标准单位：已标注或声明 fixedDuration 时按换算值，否则即 unitsLimit。
  const primaryUnits =
    standardUnits(primarySchema, model.kind, validated.params) ?? validated.unitsLimit
  let primaryProblem: AppError | null = null
  for (const candidate of await resolveModelCandidates({ store: dbModelStore(tx) }, model)) {
    const primary = candidate.key === model.key
    const problem = submissionProviderProblem(candidate.provider, candidate.kind, deps, enabled)
    if (problem) {
      if (primary) {
        if (faultTask) throw problem
        primaryProblem = problem
      }
      skipped.push({
        modelKey: candidate.key,
        provider: candidate.provider,
        failure: { kind: 'unavailable', code: problem.code },
      })
      continue
    }
    // 首版只在异步服务商之间切换：同步服务商（workers-ai）不作为备用。
    if (!primary && getMediaProviderDefinition(candidate.provider)?.synchronous) {
      skipped.push({
        modelKey: candidate.key,
        provider: candidate.provider,
        failure: { kind: 'unavailable', code: 'synchronous_provider' },
      })
      continue
    }
    let request = validated
    if (!primary) {
      const converted = fallbackRequest(primarySchema, candidate, fallbackParams, model.kind)
      if (!converted.ok) {
        // 只记标准参数名，不记取值（取值可能含用户输入）。
        skipped.push({
          modelKey: candidate.key,
          provider: candidate.provider,
          failure: { kind: 'rejected_input', code: 'param_unsupported' },
          ...(converted.params.length > 0 ? { params: converted.params } : {}),
        })
        continue
      }
      request = converted.request
      // 计量按标准单位（张、秒）比较，必须与主模型相等：多生成则用户只按主模型数量结算，
      // 少生成则用户拿不到所选数量，两种都跳过该备用（provider-compatible-media-params D4）。
      const units = standardUnits(converted.schema, model.kind, request.params)
      if (units === undefined || units !== primaryUnits) {
        skipped.push({
          modelKey: candidate.key,
          provider: candidate.provider,
          failure: { kind: 'rejected_input', code: 'param_unsupported' },
          params: [STANDARD_UNITS_PARAM[model.kind]],
        })
        continue
      }
    }
    usable.push({
      modelKey: candidate.key,
      provider: candidate.provider,
      providerModelId: candidate.providerModelId,
      params: request.params,
      fileParams: request.fileParams,
    })
  }
  const initial = usable[0]
  if (!initial)
    throw (
      primaryProblem ?? new AppError('MODEL_UNAVAILABLE', 'Model is not available', { status: 404 })
    )
  return {
    initial,
    failover: usable.length > 1 || skipped.length > 0 ? { candidates: usable, skipped } : undefined,
  }
}

async function response(action: () => Promise<Response>) {
  try {
    const result = await action()
    result.headers.set('cache-control', 'no-store')
    return result
  } catch (error) {
    if (!(error instanceof AppError) || error.status >= 500)
      log.error('ai.media.request_failed', { error })
    const result = toErrorResponse(error)
    return Response.json(result.body, {
      status: result.status,
      headers: { 'cache-control': 'no-store' },
    })
  }
}

async function context(request: Request, workspaceId: string, deps: MediaHttpDeps, write = false) {
  const fresh = await requireFreshSession({
    auth: deps.auth,
    db: deps.db,
    headers: request.headers,
  })
  const workspace = await deps.db.query.organization.findFirst({
    where: eq(organization.id, workspaceId),
  })
  if (!workspace || workspace.deletedAt) throw notFound()
  const [membership] = await scoped(deps.db, workspaceId)
    .select(member, { where: eq(member.userId, fresh.user.id) })
    .limit(1)
  if (!membership) throw notFound()
  if (write && !templateConfig.tenancy.multiTenant && !workspace.isPersonal)
    throw new AppError('WORKSPACE_READ_ONLY', 'Team account is read-only', { status: 403 })
  setLogContext({ workspaceId, userId: fresh.user.id })
  return { ...fresh, workspace, member: membership }
}

const entitlements = (
  deps: Pick<MediaHttpDeps, 'entitlements'>,
  db: Parameters<NonNullable<MediaHttpDeps['entitlements']>>[0],
  workspaceId: string,
) =>
  deps.entitlements
    ? deps.entitlements(db, workspaceId)
    : getEntitlements(db, workspaceId, {
        pastDueGraceDays: templateConfig.billing.pastDueGraceDays,
      })

export function handleMediaSubmit(request: Request, deps: MediaHttpDeps): Promise<Response> {
  return response(async () => {
    const parsed = submitInput.safeParse(await request.json().catch(() => undefined))
    if (!parsed.success) throw invalid()
    const input = parsed.data
    // jobs 不绑定站点 URL；由请求入口冻结可信服务端 origin，供回调签名使用。
    const callbackOrigin = new URL(deps.env.APP_URL ?? request.url).origin
    const resolved = await context(request, input.workspaceId, deps, true)
    const task = await submitWorkspaceMedia(input, resolved, {
      ...deps,
      callbackOrigin,
      faultAccess: sessionFaultAccess(resolved, deps.env),
    })
    return Response.json({ taskId: task.id, status: task.status }, { status: 202 })
  })
}

export type WorkspaceMediaDeps = Omit<MediaHttpDeps, 'auth' | 'rateLimiter'> & {
  rateLimiter?: RateLimiter | undefined
  callbackOrigin: string
  /** API key 入口不提供此授权，即使 key 由平台管理员创建。 */
  faultAccess?: FaultAccessContext
  /** 使用事务内解析出的模型处理调用方的参数，随后仍走媒体 schema 校验。 */
  prepareParams?: (
    model: AvailableModel,
    params: Record<string, unknown>,
  ) => Record<string, unknown>
  validateInputFile?: (file: { mime: string }, field: string) => void
}

/** 幂等键查重的时间范围：agent 工具的重放发生在同一轮的恢复中，远小于此范围 */
const IDEMPOTENCY_WINDOW_MS = 7 * 86_400_000

/** 同一空间内按幂等键（agent 工具的 `idempotencyKey`）找已提交的任务 */
async function findIdempotentTask(
  db: Database | Parameters<Parameters<Database['transaction']>[0]>[0],
  workspaceId: string,
  idempotencyKey: string,
): Promise<AiTask | undefined> {
  const [task] = await scoped(db as Database, workspaceId)
    .select(aiTask, {
      where: and(
        sql`${aiTask.input}->>'idempotencyKey' = ${idempotencyKey}`,
        gt(aiTask.createdAt, new Date(Date.now() - IDEMPOTENCY_WINDOW_MS)),
      ) as SQL,
    })
    .limit(1)
  return task
}

/**
 * 入口已解析空间及成员；计费、配额和任务创建由站内、公开 API 与 agent 工具共用。
 * 带 `idempotencyKey` 时（agent 工具，openspec add-ai-agents 决策 4）：同一空间已有该键的任务就直接
 * 返回它，不再限流、预扣或启动工作流；查重在空间锁内完成，并发重放也只创建一个任务。已有任务
 * 确认为孤立任务（建单满 5 分钟、工作流实例明确不存在）时先按启动失败结算再返回。
 */
export function submitWorkspaceMedia(
  input: {
    modelKey: string
    params: Record<string, unknown>
    idempotencyKey?: string | undefined
    /** 服务端提供的原始用户提示词，与送给模型的参数分开保存。 */
    userPrompt?: string
  },
  resolved: ResolvedWorkspace,
  deps: WorkspaceMediaDeps,
): Promise<AiTask> {
  // 建单、预扣与启动工作流必须作为一个整体跑完：在进入建单事务之前就把同一个 Promise 登记到后台，
  // 请求在两步之间被取消时它仍会启动工作流或结算启动失败；请求本身等待同一个结果，不会提交两次。
  const submission = submitMediaTask(input, resolved, deps)
  // 失败已经交给请求处理，后台登记只为延长执行，不重复报错。
  deps.waitUntil?.(submission.catch(() => undefined))
  return submission
}

/**
 * 幂等重放读到的任务若已确认为孤立任务（建单后工作流没有启动），按启动失败结算后返回，
 * 不让调用方以为还在生成。实例查询失败或仍在宽限期内时无法判断，原样返回。
 */
async function settleIfOrphaned(
  task: AiTask,
  deps: WorkspaceMediaDeps,
  workflow: Workflow<{ taskId: string }>,
): Promise<AiTask> {
  const ref = { workspaceId: task.workspaceId, taskId: task.id }
  // 与定时回收同一套资格（数据库时钟、建单时间下限、截止时间），不在资格内就不查实例
  if (task.status !== 'queued' || !(await mediaTaskOrphanCandidate(deps.db, ref))) return task
  const missing = await isWorkflowInstanceMissing(
    workflow,
    task.workflowInstanceId ?? task.id,
  ).catch(() => false)
  if (!missing) return task
  const settled = await reclaimOrphanedMediaTask(deps.db, ref)
  if (settled) log.info('ai.media.orphan_reclaimed', { taskId: task.id, via: 'idempotent_retry' })
  return settled ?? scoped(deps.db, task.workspaceId).findById(aiTask, task.id)
}

async function submitMediaTask(
  input: Parameters<typeof submitWorkspaceMedia>[0],
  resolved: ResolvedWorkspace,
  deps: WorkspaceMediaDeps,
): Promise<AiTask> {
  const workflow = requireCapability(deps.workflow, 'Media workflow')
  const callbackOrigin = deps.callbackOrigin
  const { idempotencyKey } = input
  if (idempotencyKey) {
    const existing = await findIdempotentTask(deps.db, resolved.workspace.id, idempotencyKey)
    if (existing) return settleIfOrphaned(existing, deps, workflow)
  }
  if (
    deps.rateLimiter &&
    !(await deps.rateLimiter.limit('ai', `ai:${resolved.workspace.id}:${resolved.member.userId}`))
      .success
  )
    throw new AppError('RATE_LIMITED', 'Too many requests, please try again later', {
      status: 429,
    })
  const modelRow = await deps.db.query.aiModel.findFirst({
    where: (model, { eq }) => eq(model.key, input.modelKey),
  })
  if (!modelRow) throw new AppError('MODEL_UNAVAILABLE', 'Model is not available', { status: 404 })
  // 每次受理读一次启用列表（无跨请求缓存），管理员改设置后新任务立即按新列表受理。
  const enabled = await enabledMediaProviders(deps.db)
  // 无备用时在加锁前快速拒绝；有备用时由事务内的候选筛选决定。
  if (!modelRow.fallbacks?.length)
    requireSubmissionProvider(modelRow.provider, modelRow.kind, deps, enabled)
  const submitted = await deps.db.transaction(async (tx) => {
    // 与 billing 回收器统一为 ws → credits → task，防止锁顺序反转。
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`ws:${resolved.workspace.id}`}, 0))`,
    )
    if (idempotencyKey) {
      const existing = await findIdempotentTask(tx, resolved.workspace.id, idempotencyKey)
      if (existing) return { task: existing, created: false }
    }
    await lockWorkspaceCredits(tx, resolved.workspace.id)
    const current = await entitlements(deps, tx, resolved.workspace.id)
    const model = await requireAvailableModel(
      {
        store: dbModelStore(tx as unknown as Database),
        workersAi: Boolean(deps.env.AI),
        faultAccess: deps.faultAccess,
      },
      current,
      modelRow.id,
    )
    if (model.kind === 'text' || !templateConfig.ai[model.kind])
      throw new AppError('MODEL_UNAVAILABLE', 'Model is not available', { status: 404 })
    const mediaModel = { ...model, kind: model.kind }
    if (model.pricing.mode === 'token')
      throw new AppError('MEDIA_PRICING_INVALID', 'Media model pricing is not supported', {
        status: 503,
      })
    const params = deps.prepareParams ? deps.prepareParams(model, input.params) : input.params
    const validated = validateMediaParams(model.paramsSchema, params, model.kind)
    // 备用候选按用户提交并通过主 schema 的参数映射；下面的验收强制值只属于 fal 主尝试，
    // 不能带给备用（其 schema 没有这些字段，会被误判为 rejected_input）。
    const fallbackParams = validated.params
    const acceptanceFault = createMediaFault(model, deps.faultAccess)
    if (acceptanceFault?.mode === 'fal-rate-limited') {
      // 注入的 429 不调用 fal，主尝试无需强制单张 square：保留用户取值（已通过主 schema），
      // 用于验收按标准参数换算的备用参数（provider-compatible-media-params 5.1）。
      // 备用会被真实调用，张数上限 2 以控制成本。
      if (validated.unitsLimit > 2)
        throw new AppError('INVALID_PARAMS', 'Acceptance media allows at most two images')
    } else if (acceptanceFault?.mode.startsWith('fal-')) {
      if (
        (validated.params.image_size !== undefined && validated.params.image_size !== 'square') ||
        (validated.params.num_images !== undefined && validated.params.num_images !== 1)
      )
        throw new AppError('INVALID_PARAMS', 'Acceptance media requires one square image')
      validated.params = { ...validated.params, image_size: 'square', num_images: 1 }
      validated.unitsLimit = 1
    }
    const { initial, failover } = await chooseMediaCandidates(
      tx as unknown as Database,
      mediaModel,
      validated,
      deps,
      Boolean(acceptanceFault),
      enabled,
      fallbackParams,
    )
    const tenant = scoped(tx, resolved.workspace.id)
    const [workspace] = await tx
      .select({ id: organization.id })
      .from(organization)
      .where(and(eq(organization.id, resolved.workspace.id), isNull(organization.deletedAt)))
    if (!workspace) throw notFound()
    requireEntitlement(current, {
      limit: 'maxConcurrentTasks',
      value: (await tenant.count(aiTask, inArray(aiTask.status, ['queued', 'running']))) + 1,
    })
    const storageBytes = Math.floor(current.features.storageGb * 1024 ** 3)
    if ((await getStorageUsage(tx, resolved.workspace.id)) >= storageBytes)
      throw new AppError('STORAGE_QUOTA_EXCEEDED', 'Account storage quota is full', {
        status: 403,
      })
    for (const name of validated.fileParams) {
      const uploaded = await tenant.findById(file, validated.params[name] as string)
      if (uploaded.status !== 'ready' || uploaded.deletedAt)
        throw new AppError('FILE_NOT_READY', 'Input file is not confirmed')
      deps.validateInputFile?.(uploaded, name)
    }
    const taskId = newId()
    const amount = estimateCredits(model.pricing, {
      params: validated.params,
      units: validated.unitsLimit,
    })
    const [created] = await tenant
      .insert(aiTask, {
        id: taskId,
        userId: resolved.member.userId,
        kind: model.kind,
        modelKey: model.key,
        // provider / providerModelId 表示当前尝试；定价快照、unitsLimit 与 input.params 始终取主模型。
        provider: initial.provider,
        pricing: model.pricing,
        providerRequestKey: taskId,
        providerAttempts: [
          {
            provider: initial.provider,
            modelKey: initial.modelKey,
            providerModelId: initial.providerModelId,
            at: new Date().toISOString(),
          },
        ],
        workflowInstanceId: taskId,
        deadlineAt: new Date(Date.now() + (acceptanceFault?.deadlineMs ?? MEDIA_TASK_TTL_MS)),
        input: {
          ...validated,
          ...(input.userPrompt === undefined ? {} : { userPrompt: input.userPrompt }),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          providerModelId: initial.providerModelId,
          ...(failover ? { failover } : {}),
          storageBytes,
          callbackOrigin,
          ...(acceptanceFault
            ? {
                acceptanceFault,
                acceptanceFaultProof: initialMediaFaultProof(acceptanceFault),
              }
            : {}),
        },
      })
      .returning()
    if (!created) throw new Error('Media task insert returned no row')
    if (initial.modelKey !== model.key)
      log.info('ai.media.failover', {
        taskId,
        from: `${model.provider}:${model.key}`,
        to: `${initial.provider}:${initial.modelKey}`,
        kind: failover?.skipped[0]?.failure.kind ?? 'unavailable',
      })
    const reservation = await hold(tx, {
      workspaceId: resolved.workspace.id,
      userId: resolved.member.userId,
      amount,
      refType: 'ai_task',
      refId: taskId,
      expiresAt: new Date(created.deadlineAt.getTime() + MEDIA_HOLD_SWEEP_BUFFER_MS),
    })
    return {
      task: await tenant.updateById(aiTask, taskId, { holdId: reservation.id }),
      created: true,
    }
  })
  const { task } = submitted
  if (!submitted.created) return settleIfOrphaned(task, deps, workflow)
  try {
    await workflow.create({ id: task.id, params: { taskId: task.id } })
  } catch {
    await settleMediaTask(deps.db, {
      workspaceId: task.workspaceId,
      taskId: task.id,
      outcome: 'failed',
      error: MEDIA_WORKFLOW_START_FAILED,
    })
    throw new AppError(
      'MEDIA_WORKFLOW_START_FAILED',
      'Media task could not start; credits were returned',
      { status: 503 },
    )
  }
  return task
}

export function getWorkspaceMediaTask(
  resolved: ResolvedWorkspace,
  taskId: string,
  deps: Pick<MediaHttpDeps, 'db'>,
): Promise<AiTask> {
  return scoped(deps.db, resolved.workspace.id).findById(aiTask, taskId)
}

function publicTask(task: AiTask, userId: string) {
  const output = task.output as { files?: Record<string, unknown>[] } | null
  return {
    id: task.id,
    workspaceId: task.workspaceId,
    userId: task.userId,
    kind: task.kind,
    modelKey: task.modelKey,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    deadlineAt: task.deadlineAt,
    creditsCharged: task.creditsCharged,
    cancelBilling: task.cancelBilling,
    errorCode: task.errorCode,
    errorMessage: task.errorMessage,
    params: task.input.params,
    files: (output?.files ?? []).map((item) => ({
      id: item.id,
      mime: item.mime,
      size: item.size,
      width: item.width ?? null,
      height: item.height ?? null,
      duration: item.duration ?? null,
      downloadUrl: `/api/files/${encodeURIComponent(String(item.id))}?workspaceId=${task.workspaceId}`,
    })),
    canCancel: task.userId === userId && !terminal(task),
  }
}

export function handleMediaList(request: Request, deps: MediaHttpDeps): Promise<Response> {
  return response(async () => {
    const query = Object.fromEntries(new URL(request.url).searchParams)
    const parsed = workspaceInput
      .extend({
        cursor: z.uuid().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30),
      })
      .safeParse(query)
    if (!parsed.success) throw invalid()
    const { user } = await context(request, parsed.data.workspaceId, deps)
    const rows = await scoped(deps.db, parsed.data.workspaceId)
      .select(aiTask, parsed.data.cursor ? { where: lt(aiTask.id, parsed.data.cursor) } : {})
      .orderBy(desc(aiTask.id))
      .limit(parsed.data.limit + 1)
    const more = rows.length > parsed.data.limit
    const page = rows.slice(0, parsed.data.limit)
    return Response.json({
      items: page.map((task) => publicTask(task, user.id)),
      nextCursor: more ? page.at(-1)?.id : null,
    })
  })
}

export function handleMediaDetail(
  request: Request,
  taskId: string,
  deps: MediaHttpDeps,
): Promise<Response> {
  return response(async () => {
    const parsed = workspaceInput.safeParse(Object.fromEntries(new URL(request.url).searchParams))
    if (!parsed.success) throw notFound()
    const resolved = await context(request, parsed.data.workspaceId, deps)
    const task = await getWorkspaceMediaTask(resolved, taskId, deps)
    return Response.json({ task: publicTask(task, resolved.member.userId) })
  })
}

/** 取消失败只记录异常类名与平台/业务错误码，不记录上游正文或参数。 */
function cancelErrorFields(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    errorCode:
      error instanceof AppError
        ? error.code
        : typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            typeof error.code === 'string'
          ? error.code
          : // Workflow 绑定错误形如 "(instance.cannot_terminate) ..."，只取括号内代码
            /\((instance\.[a-z_]+)\)/.exec(message)?.[1],
  }
}

const CANCEL_PENDING_MESSAGE = 'Task canceled; external cancellation needs retry'

/**
 * 服务商是否已开始生成（D2）：没有作业 ID 且未尝试提交视为未开始（异步 Provider 即使 Workflow 已
 * running）；已尝试提交却没有作业 ID（提交在途或结果不确定）与同步 Provider 运行中无法查询，
 * 按已开始处理；查询失败同样按已开始。
 */
async function providerStarted(deps: MediaHttpDeps, task: AiTask): Promise<boolean> {
  if (!task.providerJobId) {
    if (task.output?.submissionAttempted) return true
    // 异步 Provider 尚未尝试提交时服务商从未收到请求；只有运行中的同步 Provider 才算已开始。
    if (task.status !== 'running') return false
    try {
      return isSyncMediaProvider(taskProvider(deps, task))
    } catch (error) {
      log.warn('ai.media.cancel_status_failed', { taskId: task.id, ...cancelErrorFields(error) })
      return true
    }
  }
  try {
    const provider = taskProvider(deps, task)
    if (isSyncMediaProvider(provider)) return true
    return (await provider.getStatus(task.providerJobId)).status !== 'queued'
  } catch (error) {
    log.warn('ai.media.cancel_status_failed', { taskId: task.id, ...cancelErrorFields(error) })
    return true
  }
}

async function cancelTarget(request: Request, taskId: string, deps: MediaHttpDeps, body: unknown) {
  const parsed = workspaceInput.safeParse(body)
  if (!parsed.success) throw invalid()
  const { user } = await context(request, parsed.data.workspaceId, deps, true)
  const task = await scoped(deps.db, parsed.data.workspaceId).findById(aiTask, taskId)
  if (task.userId !== user.id) throw notFound()
  return task
}

/** 只读预览：本次取消是否计费、计费额与剩余免费次数；执行时以服务端重新判断为准。 */
export function handleMediaCancelPreview(
  request: Request,
  taskId: string,
  deps: MediaHttpDeps,
): Promise<Response> {
  return response(async () => {
    const task = await cancelTarget(
      request,
      taskId,
      deps,
      Object.fromEntries(new URL(request.url).searchParams),
    )
    const freeStartedRemaining = await freeStartedCancelsRemaining(deps.db, task.workspaceId)
    if (terminal(task))
      return Response.json({
        taskId,
        cancelable: false,
        started: false,
        charged: false,
        credits: 0,
        freeStartedRemaining,
      })
    const started = await providerStarted(deps, task)
    const charged = decideCancelBilling(started, freeStartedRemaining) === 'charged'
    return Response.json({
      taskId,
      cancelable: true,
      started,
      charged,
      credits: charged ? mediaTaskFullCredits(task) : 0,
      freeStartedRemaining,
    })
  })
}

export function handleMediaCancel(
  request: Request,
  taskId: string,
  deps: MediaHttpDeps,
): Promise<Response> {
  return response(async () => {
    const initial = await cancelTarget(
      request,
      taskId,
      deps,
      await request.json().catch(() => undefined),
    )
    const result = (task: AiTask, pending: boolean) =>
      Response.json(
        {
          taskId,
          status: task.status,
          cancellationPending: pending,
          cancelBilling: task.cancelBilling,
          creditsCharged: task.creditsCharged,
        },
        { status: pending ? 202 : 200 },
      )
    if (terminal(initial) && initial.errorCode !== 'MEDIA_CANCEL_PENDING')
      return result(initial, false)
    let pending = false
    const markPending = (operation: 'provider' | 'workflow', error: unknown) => {
      pending = true
      log.warn('ai.media.cancel_pending', { taskId, operation, ...cancelErrorFields(error) })
    }
    const cancelJob = async (task: AiTask) => {
      if (!task.providerJobId) return
      try {
        const provider = taskProvider(deps, task)
        if (!isSyncMediaProvider(provider)) await provider.cancel?.(task.providerJobId)
      } catch (error) {
        markPending('provider', error)
      }
    }
    let task = initial
    if (!terminal(initial)) {
      // 先按取消前的服务商状态定计费，再尽力通知取消；结算在锁内只发生一次，重复调用不会重复退款或扣费。
      const started = await providerStarted(deps, initial)
      await cancelJob(initial)
      task = await settleMediaTask(deps.db, {
        workspaceId: initial.workspaceId,
        taskId,
        outcome: 'canceled',
        cancelStarted: started,
        error: { code: 'MEDIA_CANCEL_PENDING', message: CANCEL_PENDING_MESSAGE },
      })
      if (task.status !== 'canceled') return result(task, false)
    } else await cancelJob(initial)
    try {
      if (task.workflowInstanceId) {
        const instance = await requireCapability(deps.workflow, 'Media workflow').get(
          task.workflowInstanceId,
        )
        if (['queued', 'running', 'paused', 'waiting'].includes((await instance.status()).status))
          await instance.terminate()
      }
    } catch (error) {
      markPending('workflow', error)
    }
    // 提交可能在取消期间才返回 jobId，不能据旧快照清除恢复标记。
    const latest = await scoped(deps.db, task.workspaceId).findById(aiTask, task.id)
    if (latest.providerJobId && latest.providerJobId !== initial.providerJobId)
      await cancelJob(latest)
    if (latest.output?.submissionAttempted && !latest.providerJobId) pending = true
    const updated = await scoped(deps.db, task.workspaceId).updateById(aiTask, task.id, {
      errorCode: pending ? 'MEDIA_CANCEL_PENDING' : null,
      errorMessage: pending ? CANCEL_PENDING_MESSAGE : null,
    })
    return result(updated, pending)
  })
}

export function handleMediaWebhook(
  request: Request,
  providerId: string,
  deps: MediaHttpDeps,
): Promise<Response> {
  return response(async () => {
    const definition = getMediaProviderDefinition(providerId)
    if (!definition || definition.synchronous) throw notFound()
    const url = new URL(request.url)
    const taskId = url.searchParams.get('task')
    if (!taskId || !z.uuid().safeParse(taskId).success) throw invalid()
    const attempt = parseMediaCallbackAttempt(url.searchParams.get('attempt'))
    if (attempt === null) throw invalid()
    if (!deps.env.MEDIA_WEBHOOK_SECRET)
      throw new AppError('MEDIA_WEBHOOK_NOT_CONFIGURED', 'Media callback is not configured', {
        status: 503,
      })
    // 签名覆盖任务与尝试序号；没有序号的旧地址按序号 0 校验。
    if (
      !(await verifyMediaCallbackSignature(
        deps.env.MEDIA_WEBHOOK_SECRET,
        taskId,
        url.searchParams.get('sig') ?? '',
        attempt,
      ))
    )
      throw new AppError('MEDIA_WEBHOOK_INVALID', 'Invalid media callback signature')
    // 已验任务专属签名后，先定位空间，再让 scoped 执行所有业务写入。
    // biome-ignore lint/plugin: 任务专属 HMAC 已通过，仅按其 taskId 定位租户，后续业务访问全部 scoped。
    const located = await deps.db.query.aiTask.findFirst({ where: eq(aiTask.id, taskId) })
    if (!located) throw notFound()
    // 按序号取该尝试的服务商与模型验签，而不是任务当前的服务商（D4）。
    const record = mediaAttemptAt(located, attempt)
    if (!record || record.provider !== providerId) throw notFound()
    const current = attempt === mediaAttemptIndex(located)
    const attemptTask: AiTask = {
      ...located,
      provider: record.provider,
      input: { ...located.input, providerModelId: record.providerModelId },
    }
    let provider: TaskMediaProvider
    try {
      provider = taskProvider(deps, attemptTask)
    } catch (error) {
      // 旧尝试的服务商可能已撤销凭据；其回调不会改变任务，直接 200 避免服务商重试。
      if (current) throw error
      log.info('ai.media.callback_stale_attempt', { taskId, attempt, verified: false })
      return Response.json({ ok: true })
    }
    if (isSyncMediaProvider(provider)) throw notFound()
    const payload: MediaWebhook = await provider.parseWebhook(request, await request.text())
    if (!current) {
      log.info('ai.media.callback_stale_attempt', { taskId, attempt, verified: true })
      return Response.json({ ok: true })
    }
    // 验收故障只作用于首个尝试；切换后的备用尝试按普通回调处理。
    const fault = attempt === 0 ? readMediaFault(located) : undefined
    // 故障失败/轮询模式只接收验签证据，不能被真实成功回调抢先恢复成功。
    if (fault && fault.mode !== 'fal-callback-early') return Response.json({ ok: true })
    const accepted = await deps.db.transaction(async (tx) => {
      if (fault)
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`ws:${located.workspaceId}`}, 0))`,
        )
      const tenant = scoped(tx, located.workspaceId)
      const [task] = await tenant.select(aiTask, { where: eq(aiTask.id, taskId) }).for('update')
      if (!task) throw notFound()
      // 已结算的任务不再接收结果；晚到回调只记日志，不改变结算。
      if (terminal(task)) {
        log.info('ai.media.callback_after_terminal', { taskId, status: task.status })
        return false
      }
      // 验签后任务可能已切换到下一尝试；锁内复核，旧尝试的结果一律忽略。
      if (mediaAttemptIndex(task) !== attempt) {
        log.info('ai.media.callback_stale_attempt', { taskId, attempt, verified: true })
        return false
      }
      if (task.providerJobId && task.providerJobId !== payload.jobId)
        throw new AppError('MEDIA_WEBHOOK_INVALID', 'Callback does not match the task job')
      // 不确定提交没有作业 ID：任务 HMAC 与服务商签名均已通过，采用回调中的作业 ID（D3）。
      const adopt =
        !task.providerJobId &&
        task.status === 'running' &&
        task.errorCode === 'MEDIA_SUBMISSION_UNCERTAIN'
      await tenant.update(
        aiTask,
        {
          callbackPayload: payload,
          ...(adopt
            ? {
                providerJobId: payload.jobId,
                providerAttempts: attemptsWithJobId(task, payload.jobId),
                errorCode: null,
                errorMessage: null,
              }
            : {}),
          ...(fault && !task.callbackPayload
            ? {
                input: sql`${aiTask.input} || jsonb_build_object('acceptanceFaultProof', coalesce(${aiTask.input}->'acceptanceFaultProof', '{}'::jsonb) || jsonb_build_object('callbackStoredAt', now()))`,
              }
            : {}),
        },
        and(eq(aiTask.id, taskId), isNull(aiTask.callbackPayload)),
      )
      return true
    })
    if (!accepted) return Response.json({ ok: true })
    try {
      if (located.workflowInstanceId)
        await (
          await requireCapability(deps.workflow, 'Media workflow').get(located.workflowInstanceId)
        ).sendEvent({
          type: MEDIA_DONE_EVENT,
          // 带尝试序号：Workflow 忽略旧尝试残留的唤醒事件。
          payload: { taskId, attempt },
        })
    } catch {
      log.warn('ai.media.callback_event_failed', { taskId })
    }
    return Response.json({ ok: true })
  })
}
