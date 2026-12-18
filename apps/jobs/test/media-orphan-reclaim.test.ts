import { env } from 'cloudflare:workers'
import {
  MEDIA_HOLD_SWEEP_BUFFER_MS,
  MEDIA_ORPHAN_GRACE_MS,
  MEDIA_TASK_TTL_MS,
  type MediaOrphanCursor,
  type MediaProvider,
  runMediaOrphanReclaim,
  type SyncMediaProvider,
} from '@saas/ai'
import { getCreditBalance, grant, hold } from '@saas/credits'
import { aiTask, createDb, member, organization, scoped, user } from '@saas/db'
import { isWorkflowInstanceMissing, type WorkflowStep } from '@saas/platform'
import { AppError } from '@saas/shared'
import { afterAll, expect, it, vi } from 'vitest'
import {
  type MediaRunnerDeps,
  runMediaTask,
  submitMediaOnce,
} from '../../../plugins/media/src/jobs/media-runner.ts'
import {
  MEDIA_ORPHAN_CURSOR_KEY,
  mediaOrphanReclaim,
} from '../../../plugins/media/src/jobs/orphan-reclaim.ts'

const db = createDb(env.HYPERDRIVE)
const sql = db.$client
const id = () => crypto.randomUUID()
const workspaces: string[] = []

/** 建单与预扣已提交、工作流没有启动的排队任务；ageMs 为建单距今时长 */
async function orphan(
  options: { ageMs?: number; task?: Partial<typeof aiTask.$inferInsert> } = {},
) {
  const workspaceId = id()
  const taskId = id()
  workspaces.push(workspaceId)
  await db.insert(user).values({
    id: workspaceId,
    name: 'Media orphan',
    email: `${workspaceId}@media-orphan.example.test`,
  })
  await db.insert(organization).values({ id: workspaceId, name: 'Media orphan', slug: workspaceId })
  await db
    .insert(member)
    .values({ id: id(), userId: workspaceId, organizationId: workspaceId, role: 'owner' })
  await grant(db, { workspaceId, source: 'admin', sourceRef: id(), amount: 100 })
  const createdAt = new Date(Date.now() - (options.ageMs ?? MEDIA_ORPHAN_GRACE_MS + 60_000))
  const deadlineAt = new Date(createdAt.getTime() + MEDIA_TASK_TTL_MS)
  const reservation = await hold(db, {
    workspaceId,
    userId: workspaceId,
    amount: 8,
    refType: 'ai_task',
    refId: taskId,
    expiresAt: new Date(deadlineAt.getTime() + MEDIA_HOLD_SWEEP_BUFFER_MS),
  })
  await db.insert(aiTask).values({
    id: taskId,
    workspaceId,
    userId: workspaceId,
    kind: 'video',
    modelKey: 'orphan-video',
    pricing: { mode: 'per_call', credits: 8 },
    input: {
      params: {},
      providerModelId: 'fake/video',
      unitsLimit: 1,
      fileParams: [],
      storageBytes: 1000,
    },
    provider: 'fake',
    providerRequestKey: taskId,
    workflowInstanceId: taskId,
    holdId: reservation.id,
    deadlineAt,
    createdAt,
    ...options.task,
  })
  return { workspaceId, taskId, holdId: reservation.id }
}

async function state(f: Awaited<ReturnType<typeof orphan>>) {
  const task = await scoped(db, f.workspaceId).findById(aiTask, f.taskId)
  const [reservation] = await sql<{ status: string }[]>`
    select status from credit_hold where id=${f.holdId}`
  const notices = await sql<{ type: string; body: string | null }[]>`
    select type, body from notification where workspace_id=${f.workspaceId}`
  return { task, hold: reservation, notices, balance: await getCreditBalance(db, f.workspaceId) }
}

/** 只回收本文件造的任务：测试文件并行运行、共用一个库 */
function reclaim(
  isMissing: (instanceId: string) => Promise<boolean>,
  cap?: number,
  after?: MediaOrphanCursor | null,
) {
  return runMediaOrphanReclaim(db, isMissing, undefined, {
    workspaceIds: workspaces,
    ...(cap === undefined ? {} : { cap }),
    ...(after === undefined ? {} : { after }),
  })
}

/** 只认指定任务的回收：实例「不存在」 */
const onlyMissing = (taskId: string) => async (instanceId: string) => instanceId === taskId

/** 媒体执行器的夹具：同步或异步服务商，步骤直接执行；beforeClaim 在执行器取得执行权之前运行 */
function executor(kind: 'sync' | 'async', beforeClaim?: () => Promise<void>) {
  const run = vi.fn<SyncMediaProvider['run']>(async (_input) => ({
    outputs: [{ body: new Uint8Array([1]), mime: 'image/png' }],
  }))
  const submit = vi.fn<MediaProvider['submit']>(async () => ({ jobId: 'orphan-job' }))
  const provider =
    kind === 'sync'
      ? ({ id: 'fake', capabilities: { synchronous: true, idempotentSubmit: false }, run } as const)
      : ({
          id: 'fake',
          capabilities: { idempotentSubmit: false },
          submit,
          getStatus: vi.fn(),
          parseWebhook: vi.fn(),
        } satisfies MediaProvider)
  const persist = vi.fn<MediaRunnerDeps['persist']>(async () => [
    { id: crypto.randomUUID(), mime: 'image/png', size: 1 },
  ])
  const deps: MediaRunnerDeps = {
    db,
    provider: () => provider,
    // 执行器在取得执行权之前读取启用列表（同步与异步路径都是），借它确定性地插入回收
    enabledProviders: async () => {
      await beforeClaim?.()
      return ['fake']
    },
    params: async () => ({}),
    callbackOrigin: 'https://app.example.test',
    callbackSecret: 'media-orphan-secret',
    persist,
  }
  const step = {
    do: vi.fn(
      async (_name: string, configOrCallback: unknown, maybeCallback?: () => Promise<unknown>) =>
        ((maybeCallback ?? configOrCallback) as () => Promise<unknown>)(),
    ),
    waitForEvent: vi.fn(async () => {
      throw new Error('Event timeout')
    }),
    sleep: vi.fn(),
  } as unknown as WorkflowStep
  return { run, submit, persist, deps, step }
}

/** 积分流水：释放与实扣各发生了几次 */
async function ledger(f: Awaited<ReturnType<typeof orphan>>) {
  const holds = await sql<{ status: string; captured_amount: number }[]>`
    select status, captured_amount from credit_hold where workspace_id=${f.workspaceId}`
  const consumed = await sql<{ delta: number }[]>`
    select delta from credit_ledger where workspace_id=${f.workspaceId} and type='consume'`
  return { holds, consumed }
}

const untouched = {
  task: { status: 'queued', errorCode: null },
  hold: { status: 'held' },
  notices: [],
  balance: { available: 92, held: 8 },
}

afterAll(async () => {
  const migrator = createDb(env.HYPERDRIVE_MIGRATOR).$client
  for (const ws of workspaces) {
    await sql`delete from notification where workspace_id=${ws}`
    await sql`delete from ai_task where workspace_id=${ws}`
    await migrator`delete from audit_log where workspace_id=${ws}`
    await sql`delete from credit_hold_allocation where hold_id in (select id from credit_hold where workspace_id=${ws})`
    await sql`delete from credit_ledger where workspace_id=${ws}`
    await sql`delete from credit_hold where workspace_id=${ws}`
    await sql`delete from credit_grant where workspace_id=${ws}`
    await sql`delete from credit_debt where workspace_id=${ws}`
    await sql`delete from member where organization_id=${ws}`
    await sql`delete from organization where id=${ws}`
    await sql`delete from "user" where id=${ws}`
  }
})

it('工作流明确不存在：判启动失败、全额释放预扣并通知，重复运行不重复结算', async () => {
  const f = await orphan()
  // 两个目标的适配器对不存在的实例都报 WORKFLOW_NOT_FOUND（Cloudflare 的映射见 platform 测试）
  const workflow = {
    get: vi.fn(async () => {
      throw new AppError('WORKFLOW_NOT_FOUND', 'Workflow instance not found', { status: 404 })
    }),
  }
  const first = await reclaim((instanceId) => isWorkflowInstanceMissing(workflow, instanceId))
  expect(first.reclaimed).toBe(1)
  expect(await state(f)).toMatchObject({
    task: { status: 'failed', errorCode: 'MEDIA_WORKFLOW_START_FAILED', creditsCharged: 0 },
    hold: { status: 'released' },
    notices: [{ type: 'ai_task.failed', body: 'Media task could not start' }],
    balance: { available: 100, held: 0 },
  })
  expect((await reclaim(async () => true)).reclaimed).toBe(0)
  expect((await state(f)).notices).toHaveLength(1)
})

it('实例存在、查询失败或超时都不改动任务，也不重新提交', async () => {
  const present = await orphan()
  const result = await reclaim(async (instanceId) =>
    instanceId === present.taskId ? false : Promise.reject(new Error('fixture')),
  )
  expect(result.reclaimed).toBe(0)
  expect(await state(present)).toMatchObject(untouched)

  const failing = await orphan()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const lookup = (error: Error) => ({
    get: vi.fn(async () => {
      throw error
    }),
  })
  const denied = await reclaim((instanceId) =>
    isWorkflowInstanceMissing(lookup(new Error('Authentication error')), instanceId),
  )
  expect(denied).toMatchObject({ reclaimed: 0 })
  expect(denied.unchecked).toBeGreaterThanOrEqual(1)
  const hanging = await reclaim((instanceId) =>
    isWorkflowInstanceMissing({ get: () => new Promise(() => {}) }, instanceId, 10),
  )
  expect(hanging).toMatchObject({ reclaimed: 0 })
  expect(await state(failing)).toMatchObject(untouched)
  vi.restoreAllMocks()
})

it('查询之后状态已变（工作流已推进或已结算）：加锁复核后不动', async () => {
  const f = await orphan()
  const result = await reclaim(async (instanceId) => {
    if (instanceId !== f.taskId) return false
    // 查询返回之前工作流推进了任务
    await scoped(db, f.workspaceId).updateById(aiTask, f.taskId, {
      status: 'running',
      startedAt: new Date(),
    })
    return true
  })
  expect(result.reclaimed).toBe(0)
  expect(await state(f)).toMatchObject({
    task: { status: 'running' },
    hold: { status: 'held' },
    notices: [],
  })
})

it('宽限期内、已有提交痕迹或已过截止时间的任务不核对', async () => {
  const fresh = await orphan({ ageMs: 60_000 })
  const submitted = await orphan({ task: { output: { submissionAttempted: true } } })
  const withJob = await orphan({ task: { providerJobId: 'job' } })
  const expired = await orphan({ ageMs: MEDIA_TASK_TTL_MS + 60_000 })
  const asked: string[] = []
  await reclaim(async (instanceId) => {
    asked.push(instanceId)
    return false
  })
  for (const f of [fresh, submitted, withJob, expired]) expect(asked).not.toContain(f.taskId)
  expect(await state(fresh)).toMatchObject(untouched)
})

it('每轮上限生效：按建单时间从早到晚处理，超出的留到下一轮', async () => {
  // 本用例的三条比前面用例留下的候选建单都早，按建单时间排在最前
  const older = await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 30 * 60_000 })
  const middle = await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 20 * 60_000 })
  const newer = await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 10 * 60_000 })
  const mine = new Set([older.taskId, middle.taskId, newer.taskId])
  const missing = async (instanceId: string) => mine.has(instanceId)
  const first = await reclaim(missing, 2)
  expect(first.guard.capReached).toBe(true)
  expect((await state(older)).task.status).toBe('failed')
  expect((await state(middle)).task.status).toBe('failed')
  expect((await state(newer)).task.status).toBe('queued')
  await reclaim(missing, 2)
  expect((await state(newer)).task.status).toBe('failed')
})

it('定时任务在没有装配媒体工作流时不查库也不处理', async () => {
  const business = vi.fn()
  const result = await mediaOrphanReclaim.run({
    db: { business, public: business } as never,
    cache: { get: vi.fn(), put: vi.fn(), delete: vi.fn() } as never,
  })
  expect(business).not.toHaveBeenCalled()
  expect(result.guard).toMatchObject({ processed: 0, capReached: false })
})

for (const kind of ['sync', 'async'] as const) {
  it(`${kind}：回收判不存在并结算后工作流才启动，执行器取不到执行权、不调用服务商，只退款一次`, async () => {
    const f = await orphan()
    let reclaimed = 0
    const h = executor(kind, async () => {
      // 执行器已过入口自检、尚未取得执行权时，回收确认实例不存在并结算
      reclaimed += (await reclaim(onlyMissing(f.taskId))).reclaimed
    })
    const outcome = await runMediaTask(f.taskId, h.step, h.deps)
    expect(reclaimed).toBe(1)
    expect(outcome).toMatchObject({ status: 'failed' })
    expect(h.run).not.toHaveBeenCalled()
    expect(h.submit).not.toHaveBeenCalled()
    expect(h.persist).not.toHaveBeenCalled()
    expect(await state(f)).toMatchObject({
      task: { status: 'failed', errorCode: 'MEDIA_WORKFLOW_START_FAILED' },
      hold: { status: 'released' },
      notices: [{ type: 'ai_task.failed' }],
      balance: { available: 100, held: 0 },
    })
    expect(await ledger(f)).toEqual({
      holds: [{ status: 'released', captured_amount: 0 }],
      consumed: [],
    })
  })

  it(`${kind}：工作流先取得执行权，回收随后复核不动，不退款`, async () => {
    const f = await orphan()
    const h = executor(kind)
    const result = await reclaim(async (instanceId) => {
      if (instanceId !== f.taskId) return false
      // 查得「不存在」与加锁复核之间，工作流启动并调用了服务商
      if (kind === 'sync') await runMediaTask(f.taskId, h.step, h.deps)
      else await submitMediaOnce(await scoped(db, f.workspaceId).findById(aiTask, f.taskId), h.deps)
      return true
    })
    expect(result.reclaimed).toBe(0)
    expect(kind === 'sync' ? h.run : h.submit).toHaveBeenCalledTimes(1)
    const after = await state(f)
    expect(after.notices.filter((notice) => notice.type === 'ai_task.failed')).toEqual([])
    if (kind === 'sync')
      expect(after).toMatchObject({ task: { status: 'succeeded' }, hold: { status: 'captured' } })
    else expect(after).toMatchObject({ task: { status: 'running' }, hold: { status: 'held' } })
  })
}

it('同步执行器在任务已终态时取不到执行权', async () => {
  const f = await orphan()
  await reclaim(onlyMissing(f.taskId))
  const h = executor('sync')
  await runMediaTask(f.taskId, h.step, h.deps)
  expect(h.run).not.toHaveBeenCalled()
})

it('轮转：一直存在或查询失败的候选不会挡住后面的候选', async () => {
  const stuck = [
    await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 50 * 60_000 }),
    await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 49 * 60_000 }),
  ]
  const target = await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 48 * 60_000 })
  const stuckIds = new Set(stuck.map((f) => f.taskId))
  const lookup = async (instanceId: string) => {
    if (stuckIds.has(instanceId)) throw new Error('fixture lookup unavailable')
    return instanceId === target.taskId
  }
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  // 上限 2：第一轮只轮到最早的两条（查询失败），进度停在第二条之后
  const first = await reclaim(lookup, 2)
  expect(first.unchecked).toBe(2)
  expect((await state(target)).task.status).toBe('queued')
  const second = await reclaim(lookup, 2, first.next)
  expect(second.reclaimed).toBe(1)
  expect((await state(target)).task.status).toBe('failed')
  vi.restoreAllMocks()
})

it('定时任务从缓存读写轮转进度', async () => {
  const values = new Map<string, string>()
  const cache = {
    get: vi.fn(async (key: string) => {
      const value = values.get(key)
      return value ? JSON.parse(value) : null
    }),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value)
    }),
    delete: vi.fn(),
  }
  // 只有一条已推进的任务：查询结果为存在，不改动任何数据（不收窄空间也安全）
  await mediaOrphanReclaim.run({
    db: { business: () => db, public: () => db },
    cache: cache as never,
    workflows: { AI_MEDIA_WORKFLOW: { get: vi.fn(async () => ({}) as never) } },
  })
  expect(cache.get).toHaveBeenCalledWith(MEDIA_ORPHAN_CURSOR_KEY, 'json')
  const saved = values.get(MEDIA_ORPHAN_CURSOR_KEY)
  if (saved)
    expect(JSON.parse(saved)).toMatchObject({
      createdAt: expect.any(String),
      id: expect.any(String),
    })
})
