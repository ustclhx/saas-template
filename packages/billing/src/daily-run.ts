// biome-ignore-all lint/plugin: 每日运行记录是系统级数据，不属于任何空间。
import { type BillingDailyJobOutcome, billingDailyRun, type Database } from '@saas/db'
import { newId } from '@saas/shared'
import { and, asc, eq, inArray, isNull, lt, sql } from 'drizzle-orm'

/**
 * 每日计费任务的运行记录（bound-daily-billing-jobs 决策 7）。平台到 15 分钟会直接终止进程，收尾代码跑不到，
 * 所以开始时先写一行并约定到期时间，由每小时的检查发现没收尾的和没有触发的。时间一律用数据库时钟。
 */

/** 应跑时间是 04:00，再留 30 分钟，避免刚触发或稍有延迟时误报 */
const DUE_AFTER = sql`interval '4 hours 30 minutes'`
/** 大于单条订阅几次远端调用的最长时间加续租间隔；平台中断后最快 2 分钟可被接管 */
const leaseUntil = sql`now() + interval '2 minutes'`
/** 每次检查最多补发的告警数；平时每天最多一条 */
const ALERT_BATCH = 20

/** 没跑完的告警；返回是否已成功交给队列，失败时下一次每小时检查再发 */
export type DailyRunAlert = (run: { day: string; unfinished: number }) => Promise<boolean>

export class DailyRunLostError extends Error {
  constructor() {
    super('Daily billing run was taken over by another run')
    this.name = 'DailyRunLostError'
  }
}

type JobOutcomes = Record<string, BillingDailyJobOutcome>
const unfinishedJobs = (expected: readonly string[], jobs: JobOutcomes) =>
  expected.filter((job) => !jobs[job] || jobs[job] === 'incomplete').length

async function alertUnfinished(
  db: Database,
  alert: DailyRunAlert,
  row: { day: string; runId: string; expectedJobs: string[]; jobs: JobOutcomes },
) {
  if (!(await alert({ day: row.day, unfinished: unfinishedJobs(row.expectedJobs, row.jobs) })))
    return
  await db
    .update(billingDailyRun)
    .set({ alertedAt: sql`now()` })
    .where(and(eq(billingDailyRun.day, row.day), eq(billingDailyRun.runId, row.runId)))
}

/** 认领当天；已跑完，或另一轮还在运行（租约有效）时返回 null，调用方直接结束 */
export async function claimDailyRun(db: Database, day: string, expectedJobs: readonly string[]) {
  const started = {
    runId: newId(),
    status: 'running' as const,
    expectedJobs: [...expectedJobs],
    jobs: {},
    startedAt: sql`now()`,
    leaseUntil,
    finishedAt: null,
    alertedAt: null,
  }
  const [claimed] = await db
    .insert(billingDailyRun)
    .values({ day, ...started })
    .onConflictDoUpdate({
      target: billingDailyRun.day,
      set: started,
      setWhere: sql`${billingDailyRun.status} <> 'completed'
        and (${billingDailyRun.status} <> 'running' or ${billingDailyRun.leaseUntil} < now())`,
    })
    .returning({ runId: billingDailyRun.runId })
  if (!claimed) return null
  const { runId } = claimed
  const jobs: JobOutcomes = {}
  // 只有仍由自己运行的那一行才写得进；写不进说明已被接管或被每小时检查记为中断
  const write = async (set: Parameters<ReturnType<Database['update']>['set']>[0]) => {
    const rows = await db
      .update(billingDailyRun)
      .set(set)
      .where(
        and(
          eq(billingDailyRun.day, day),
          eq(billingDailyRun.runId, runId),
          eq(billingDailyRun.status, 'running'),
        ),
      )
      .returning({ day: billingDailyRun.day })
    if (!rows.length) throw new DailyRunLostError()
  }
  return {
    /** 续租；已被接管时抛错，调用方必须停下、不再发请求 */
    renew: () => write({ leaseUntil }),
    /** 记下一项子任务的结果并续租 */
    async record(job: string, outcome: BillingDailyJobOutcome) {
      jobs[job] = outcome
      await write({ jobs: { ...jobs }, leaseUntil })
    },
    /** 收尾：有子任务抛错、到时限停下或没跑到，就记为没跑完并告警 */
    async finish(alert: DailyRunAlert) {
      const complete = unfinishedJobs(expectedJobs, jobs) === 0
      await write({
        status: complete ? 'completed' : 'incomplete',
        leaseUntil: null,
        finishedAt: sql`now()`,
      })
      if (!complete)
        await alertUnfinished(db, alert, { day, runId, expectedJobs: [...expectedJobs], jobs })
    },
  }
}
export type DailyRun = NonNullable<Awaited<ReturnType<typeof claimDailyRun>>>

/**
 * 每小时检查：租约过期仍没收尾的记为中断；最近一个应跑的日子没有记录的记为没有触发；
 * 还没成功进队列的告警补发。部署前的日子记为「未监测」，不告警。
 */
export async function checkDailyRuns(
  db: Database,
  expectedJobs: readonly string[],
  alert: DailyRunAlert,
) {
  await db
    .update(billingDailyRun)
    .set({ status: 'interrupted', leaseUntil: null, finishedAt: sql`now()` })
    .where(and(eq(billingDailyRun.status, 'running'), lt(billingDailyRun.leaseUntil, sql`now()`)))
  // 更早的日子有记录，说明那时已经在监测，缺的这天才算没有触发
  await db.execute(sql`
    insert into ${billingDailyRun} (day, run_id, status, expected_jobs)
    select due.day, ${newId()}::uuid,
      case when exists (select 1 from ${billingDailyRun} r where r.day < due.day)
        then 'missed' else 'unmonitored' end,
      ${JSON.stringify(expectedJobs)}::text::jsonb
    from (select ((now() at time zone 'UTC') - ${DUE_AFTER})::date as day) due
    on conflict (day) do nothing`)
  const pending = await db
    .select()
    .from(billingDailyRun)
    .where(
      and(
        inArray(billingDailyRun.status, ['incomplete', 'interrupted', 'missed']),
        isNull(billingDailyRun.alertedAt),
      ),
    )
    .orderBy(asc(billingDailyRun.day))
    .limit(ALERT_BATCH)
  for (const row of pending) await alertUnfinished(db, alert, row)
}
