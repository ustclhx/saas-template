import { env } from 'cloudflare:workers'
import {
  MEDIA_HOLD_SWEEP_BUFFER_MS,
  MEDIA_ORPHAN_CLAIM_LEASE_MS,
  MEDIA_ORPHAN_GRACE_MS,
  MEDIA_ORPHAN_RECLAIM_CAP,
  MEDIA_TASK_TTL_MS,
  type MediaProvider,
  reclaimOrphanedMediaTask,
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
import { mediaOrphanReclaim } from '../../../plugins/media/src/jobs/orphan-reclaim.ts'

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
  workspaceIds: readonly string[] = workspaces,
) {
  return runMediaOrphanReclaim(db, isMissing, undefined, {
    workspaceIds,
    ...(cap === undefined ? {} : { cap }),
  })
}

/** 把领取时间往前推过租约，模拟下一轮定时任务在租约过后才运行 */
async function expireLeases(taskIds: readonly string[]) {
  await sql`update ai_task
    set orphan_checked_at = orphan_checked_at - make_interval(secs => ${MEDIA_ORPHAN_CLAIM_LEASE_MS / 1000 + 1})
    where id in ${sql([...taskIds])} and orphan_checked_at is not null`
}

/** 服务商调用的闸门：entered 在服务商被调用时兑现，release 之后调用才返回 */
function gate() {
  let entered!: () => void
  let release!: () => void
  const called = new Promise<void>((resolve) => {
    entered = resolve
  })
  const opened = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    called,
    release,
    block: async () => {
      entered()
      await opened
    },
  }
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
  expect(denied.failed).toBeGreaterThanOrEqual(1)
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

it('轮转：一直存在的候选不会挡住后面的候选', async () => {
  const stuck = [
    await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 50 * 60_000 }),
    await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 49 * 60_000 }),
  ]
  const target = await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 48 * 60_000 })
  const scope = [...stuck, target].map((f) => f.workspaceId)
  const lookup = async (instanceId: string) => instanceId === target.taskId
  // 上限 2：第一轮只轮到最早的两条（实例存在），它们记下核对时间后排到后面
  const first = await reclaim(lookup, 2, scope)
  expect(first).toMatchObject({ reclaimed: 0, failed: 0 })
  expect((await state(target)).task.status).toBe('queued')
  await expireLeases(stuck.map((f) => f.taskId))
  const second = await reclaim(lookup, 2, scope)
  expect(second.reclaimed).toBe(1)
  expect((await state(target)).task.status).toBe('failed')
})

it('租约：前一轮卡在实例查询时，后一轮领不到同一任务', async () => {
  const f = await orphan()
  const scope = [f.workspaceId]
  const lookup = gate()
  const first = reclaim(
    async () => {
      await lookup.block()
      return false
    },
    undefined,
    scope,
  )
  await lookup.called
  // 第一轮的领取早已提交、行锁已释放，只有租约挡住第二轮
  const askedSecond: string[] = []
  const second = await reclaim(
    async (instanceId) => {
      askedSecond.push(instanceId)
      return false
    },
    undefined,
    scope,
  )
  expect(askedSecond).toEqual([])
  expect(second.guard.processed).toBe(0)
  lookup.release()
  expect((await first).guard.processed).toBe(1)
})

it('实例查询持续出错的最早一批不占满每轮上限：保留本轮核对时间，后面中断的任务照常回收，租约过后再重查', async () => {
  const failing = [
    await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 47 * 60_000 }),
    await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 46 * 60_000 }),
  ]
  const early = await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 45 * 60_000 })
  const late = await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 44 * 60_000 })
  const failingIds = failing.map((f) => f.taskId)
  const scope = [...failing, early, late].map((f) => f.workspaceId)
  let lookupDown = true
  const asked: string[][] = []
  const round = async (cap: number) => {
    const mine: string[] = []
    asked.push(mine)
    return reclaim(
      async (instanceId) => {
        mine.push(instanceId)
        if (lookupDown && failingIds.includes(instanceId))
          throw new Error('fixture lookup unavailable')
        return true
      },
      cap,
      scope,
    )
  }
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  // 第一轮（上限 2）：最早的两条都查询出错，计 failed，保留本轮核对时间
  expect(await round(2)).toMatchObject({ reclaimed: 0, failed: 2 })
  const rows = await sql<{ checked: string | null }[]>`
    select orphan_checked_at::text as checked from ai_task where id in ${sql(failingIds)}`
  expect(rows.every((row) => row.checked !== null)).toBe(true)
  for (const f of failing) expect(await state(f)).toMatchObject(untouched)
  // 第二轮在租约内：出错那批领不到，后面真正中断的任务被领取并回收
  expect(await round(2)).toMatchObject({ reclaimed: 2, failed: 0 })
  expect([...(asked[1] ?? [])].sort()).toEqual([early.taskId, late.taskId].sort())
  // 租约过后：出错那批按核对时间排在队尾，后建的候选仍先轮到
  const fresh = await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + 43 * 60_000 })
  scope.push(fresh.workspaceId)
  await expireLeases(failingIds)
  expect(await round(1)).toMatchObject({ reclaimed: 1, failed: 0 })
  expect(asked[2]).toEqual([fresh.taskId])
  // 再下一轮重查出错那批：查询恢复后确认不存在并结算
  lookupDown = false
  expect(await round(2)).toMatchObject({ reclaimed: 2, failed: 0 })
  expect([...(asked[3] ?? [])].sort()).toEqual([...failingIds].sort())
  vi.restoreAllMocks()
  for (const f of failing) expect((await state(f)).task.status).toBe('failed')
})

it('两轮并发时原子领取，批次不相交', async () => {
  const tasks = []
  for (let i = 0; i < 4; i++)
    tasks.push(await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + (30 + i) * 60_000 }))
  const scope = tasks.map((f) => f.workspaceId)
  const asked: string[][] = [[], []]
  // 实例都存在、查询稍慢：两轮的领取与核对在时间上重叠
  const lookup = (round: number) => async (instanceId: string) => {
    asked[round]?.push(instanceId)
    await new Promise((resolve) => setTimeout(resolve, 50))
    return false
  }
  const [first, second] = await Promise.all([
    reclaim(lookup(0), 2, scope),
    reclaim(lookup(1), 2, scope),
  ])
  expect(first.guard.processed + second.guard.processed).toBe(4)
  const [a = [], b = []] = asked
  expect(a.filter((taskId) => b.includes(taskId))).toEqual([])
  expect(new Set([...a, ...b])).toEqual(new Set(tasks.map((f) => f.taskId)))
})

it('第 1 条结算出错：其余照常结算，出错那条保留本轮核对时间，租约过后再重查', async () => {
  const tasks = []
  for (let i = 0; i < 3; i++)
    tasks.push(await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + (40 - i) * 60_000 }))
  const [broken, ...rest] = tasks
  if (!broken) throw new Error('fixture')
  const scope = tasks.map((f) => f.workspaceId)
  const mine = new Set(tasks.map((f) => f.taskId))
  const settled: string[] = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const result = await runMediaOrphanReclaim(db, async (id) => mine.has(id), undefined, {
    workspaceIds: scope,
    settle: async (database, ref) => {
      settled.push(ref.taskId)
      if (ref.taskId === broken.taskId) throw new Error('fixture settle failed')
      return reclaimOrphanedMediaTask(database, ref)
    },
  })
  vi.restoreAllMocks()
  // 按领取顺序，出错的是第 1 条；其余两条照常处理
  expect(settled[0]).toBe(broken.taskId)
  expect(result).toMatchObject({ reclaimed: 2, failed: 1 })
  for (const f of rest) expect((await state(f)).task.status).toBe('failed')
  expect(await state(broken)).toMatchObject(untouched)
  const [row] = await sql<{ checked: string | null }[]>`
    select orphan_checked_at::text as checked from ai_task where id=${broken.taskId}`
  expect(row?.checked).not.toBeNull()
  // 租约内不再领取
  expect((await reclaim(async (id) => id === broken.taskId, 1, scope)).guard.processed).toBe(0)
  // 租约过后重查并结算
  await expireLeases([broken.taskId])
  const next = await reclaim(async (id) => id === broken.taskId, 1, scope)
  expect(next.reclaimed).toBe(1)
  expect((await state(broken)).task.status).toBe('failed')
})

it('候选超过每轮 50 条上限时，多轮能轮到全部，进度记在任务行上', async () => {
  const tasks = []
  for (let i = 0; i < MEDIA_ORPHAN_RECLAIM_CAP + 5; i++)
    tasks.push(await orphan({ ageMs: MEDIA_ORPHAN_GRACE_MS + (60 + i) * 60_000 }))
  const scope = tasks.map((f) => f.workspaceId)
  const rounds: string[][] = []
  for (let round = 0; round < 2; round++) {
    const asked: string[] = []
    // 实例都存在：只核对、不改动，候选一直留在池里
    const result = await reclaim(
      async (instanceId) => {
        asked.push(instanceId)
        return false
      },
      undefined,
      scope,
    )
    expect(result.guard.processed).toBe(MEDIA_ORPHAN_RECLAIM_CAP)
    rounds.push(asked)
    // 下一轮在租约过后才开始（定时任务两轮相隔至少 10 分钟）
    await expireLeases(tasks.map((f) => f.taskId))
  }
  const [first = [], second = []] = rounds
  expect(new Set(first).size).toBe(MEDIA_ORPHAN_RECLAIM_CAP)
  // 第一轮没轮到的 5 条从未核对，第二轮最先核对
  const missed = tasks.map((f) => f.taskId).filter((taskId) => !first.includes(taskId))
  expect(missed).toHaveLength(5)
  expect(second.slice(0, 5).sort()).toEqual([...missed].sort())
  expect(new Set([...first, ...second]).size).toBe(tasks.length)
  const checked = await sql<{ checked: boolean }[]>`
    select orphan_checked_at is not null as checked from ai_task
    where id in ${sql(tasks.map((f) => f.taskId))}`
  expect(checked.every((row) => row.checked)).toBe(true)
  for (const f of tasks.slice(0, 3)) expect(await state(f)).toMatchObject(untouched)
}, 60_000)

for (const crossed of [true, false]) {
  it(`加锁复核以实时时钟为准：等锁期间${crossed ? '越过' : '未越过'}截止时间${crossed ? '不结算' : '照常结算'}`, async () => {
    const f = await orphan()
    // 截止时间按数据库时钟设在几秒后（越过）或远在之后（未越过）
    await sql`update ai_task set deadline_at = now() + ${crossed ? '3 seconds' : '1 hour'}::interval
      where id=${f.taskId}`
    let startedBeforeDeadline = false
    let holder: Promise<unknown> | undefined
    const result = await reclaim(async (instanceId) => {
      if (instanceId !== f.taskId) return false
      // 查得「不存在」之后、回收开事务之前，另一个事务（如执行器）拿住任务行锁，回收只能等锁
      await new Promise<void>((locked) => {
        holder = sql.begin(async (tx) => {
          const [row] = await tx<{ before: boolean }[]>`
            select clock_timestamp() < deadline_at as before from ai_task
            where id=${f.taskId} for update`
          startedBeforeDeadline = Boolean(row?.before)
          locked()
          // 等回收的事务开始、排到行锁后面；越过的情况再等到截止时间之后才放锁
          await new Promise((resolve) => setTimeout(resolve, 300))
          if (crossed)
            for (;;) {
              const [check] = await tx<{ passed: boolean }[]>`
                select clock_timestamp() > deadline_at + interval '200 milliseconds' as passed
                from ai_task where id=${f.taskId}`
              if (check?.passed) break
              await new Promise((resolve) => setTimeout(resolve, 100))
            }
        })
      })
      return true
    })
    await holder
    // 回收的事务在截止前就已开始：事务时间 now() 仍早于截止，只有实时时钟能看出已到期
    expect(startedBeforeDeadline).toBe(true)
    if (crossed) {
      expect(result.reclaimed).toBe(0)
      expect(await state(f)).toMatchObject(untouched)
    } else {
      expect(result.reclaimed).toBe(1)
      expect(await state(f)).toMatchObject({
        task: { status: 'failed', errorCode: 'MEDIA_WORKFLOW_START_FAILED' },
        hold: { status: 'released' },
      })
    }
  }, 30_000)
}

for (const kind of ['sync', 'async'] as const) {
  it(`${kind}：服务商被调用的那一刻任务已取得执行权（生成中），回收不再认它`, async () => {
    const f = await orphan()
    const h = executor(kind)
    const provider = gate()
    h.run.mockImplementationOnce(async () => {
      await provider.block()
      return { outputs: [{ body: new Uint8Array([1]), mime: 'image/png' }] }
    })
    h.submit.mockImplementationOnce(async () => {
      await provider.block()
      return { jobId: 'orphan-job' }
    })
    const running =
      kind === 'sync'
        ? runMediaTask(f.taskId, h.step, h.deps)
        : submitMediaOnce(await scoped(db, f.workspaceId).findById(aiTask, f.taskId), h.deps)
    await provider.called
    // 服务商调用尚未返回：任务必须已是 running 并记下开始时间
    expect((await state(f)).task).toMatchObject({ status: 'running', startedAt: expect.any(Date) })
    expect((await reclaim(onlyMissing(f.taskId))).reclaimed).toBe(0)
    provider.release()
    await running
    expect((await state(f)).notices.filter((notice) => notice.type === 'ai_task.failed')).toEqual(
      [],
    )
  })
}

it('越界告警只计未到截止时间的旧记录：已过截止的归预扣回收，不计入', async () => {
  const outOfRange = async () =>
    (await reclaim(async () => false)).guard.tripped.find(
      ({ reason }) => reason === 'rows-out-of-range',
    )?.count ?? 0
  const base = await outOfRange()
  // 建单早于时间下限：已过截止的一条不计
  const longAgo = Date.now() - new Date('2023-06-01T00:00:00Z').getTime()
  await orphan({ ageMs: longAgo })
  expect(await outOfRange()).toBe(base)
  // 同样早于下限但尚未到截止：计入
  await orphan({ ageMs: longAgo, task: { deadlineAt: new Date(Date.now() + 3_600_000) } })
  expect(await outOfRange()).toBe(base + 1)
})

it('越界告警与候选同一口径：有提交痕迹的旧任务不计，无提交痕迹、未到截止的计入', async () => {
  const outOfRange = async () =>
    (await reclaim(async () => false)).guard.tripped.find(
      ({ reason }) => reason === 'rows-out-of-range',
    )?.count ?? 0
  const base = await outOfRange()
  const longAgo = Date.now() - new Date('2023-06-01T00:00:00Z').getTime()
  const deadlineAt = new Date(Date.now() + 3_600_000)
  // 已拿到服务商任务号、或已尝试提交的旧任务不是孤立候选，也不计入越界
  await orphan({ ageMs: longAgo, task: { deadlineAt, providerJobId: 'old-job' } })
  await orphan({ ageMs: longAgo, task: { deadlineAt, output: { submissionAttempted: true } } })
  expect(await outOfRange()).toBe(base)
  await orphan({ ageMs: longAgo, task: { deadlineAt } })
  expect(await outOfRange()).toBe(base + 1)
})
