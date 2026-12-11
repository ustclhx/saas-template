import { billingDailyRun, createDb } from '@saas/db'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkDailyRuns, claimDailyRun, DailyRunLostError } from './daily-run.ts'

const testEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } })
  .process.env
/**
 * 检查按整张表判断，和别的测试共用真表会互相影响：单连接上建同名临时表遮蔽它，断开时自动删除。
 * app 账号没有建临时表的权限，用 migrator 连接。
 */
const db = createDb(testEnv.MIGRATION_DATABASE_URL ?? '', { max: 1 })
const JOBS = ['refund_contact_cleanup', 'credit_reconciliation', 'subscription_reconciliation']
const alert = vi.fn(async (_: { day: string; unfinished: number }) => true)

beforeAll(() =>
  db.$client.unsafe(
    'create temp table billing_daily_run (like public.billing_daily_run including all)',
  ),
)
beforeEach(async () => {
  alert.mockReset().mockResolvedValue(true)
  await db.delete(billingDailyRun)
})
afterAll(() => db.$client.end())

const rows = () => db.select().from(billingDailyRun).orderBy(billingDailyRun.day)
const row = async (day: string) => (await rows()).find((each) => each.day === day)
/** 最近一个应跑的日子，口径与检查相同（04:00 再加 30 分钟） */
const dueDay = async (offset = 0) => {
  const [due] = await db.$client<{ day: string }[]>`
    select to_char((now() at time zone 'UTC') - interval '4 hours 30 minutes'
      - make_interval(days => ${offset}), 'YYYY-MM-DD') as day`
  if (!due) throw new Error('No day')
  return due.day
}
const claim = async (day: string) => {
  const run = await claimDailyRun(db, day, JOBS)
  if (!run) throw new Error('Expected to claim the day')
  return run
}
/** 平台中断：进程没了，租约过期 */
const expireLease = (day: string) =>
  db
    .update(billingDailyRun)
    .set({ leaseUntil: new Date(Date.now() - 60_000) })
    .where(eq(billingDailyRun.day, day))

describe('daily billing run record', () => {
  it('records a complete run without alerting, even when single items failed or a cap was reached', async () => {
    const run = await claim('2026-01-02')
    expect(await row('2026-01-02')).toMatchObject({ status: 'running', expectedJobs: JOBS })
    await run.record('refund_contact_cleanup', 'stopped')
    await run.record('credit_reconciliation', 'completed')
    await run.renew()
    await run.record('subscription_reconciliation', 'failed')
    await run.finish(alert)
    expect(await row('2026-01-02')).toMatchObject({
      status: 'completed',
      jobs: {
        refund_contact_cleanup: 'stopped',
        credit_reconciliation: 'completed',
        subscription_reconciliation: 'failed',
      },
      finishedAt: expect.any(Date),
      leaseUntil: null,
      alertedAt: null,
    })
    expect(alert).not.toHaveBeenCalled()
    // 当天已跑完：再次触发直接结束
    expect(await claimDailyRun(db, '2026-01-02', JOBS)).toBeNull()
  })

  it('alerts once when jobs were cut short or never ran', async () => {
    const run = await claim(await dueDay())
    await run.record('refund_contact_cleanup', 'completed')
    await run.record('credit_reconciliation', 'incomplete')
    await run.finish(alert)
    expect(alert.mock.calls).toEqual([[{ day: await dueDay(), unfinished: 2 }]])
    expect(await row(await dueDay())).toMatchObject({
      status: 'incomplete',
      alertedAt: expect.any(Date),
    })
    await checkDailyRuns(db, JOBS, alert)
    expect(alert).toHaveBeenCalledTimes(1)
  })

  it('lets only one of two triggers on the same day run', async () => {
    const claims = await Promise.all([1, 2].map(() => claimDailyRun(db, '2026-01-02', JOBS)))
    expect(claims.filter(Boolean)).toHaveLength(1)
  })

  it('allows a takeover only after the lease expired, and stops the run that was replaced', async () => {
    const first = await claim('2026-01-02')
    await first.record('refund_contact_cleanup', 'completed')
    expect(await claimDailyRun(db, '2026-01-02', JOBS)).toBeNull()
    await expireLease('2026-01-02')
    const second = await claim('2026-01-02')
    expect((await row('2026-01-02'))?.jobs).toEqual({})
    await expect(first.renew()).rejects.toThrow(DailyRunLostError)
    await expect(first.record('credit_reconciliation', 'completed')).rejects.toThrow(
      DailyRunLostError,
    )
    await expect(first.finish(alert)).rejects.toThrow(DailyRunLostError)
    expect(alert).not.toHaveBeenCalled()
    await second.renew()
    expect(await row('2026-01-02')).toMatchObject({ status: 'running', jobs: {} })
  })
})

describe('hourly check', () => {
  it('reports a run the platform killed, and that run can no longer write', async () => {
    const run = await claim(await dueDay())
    await run.record('refund_contact_cleanup', 'completed')
    await checkDailyRuns(db, JOBS, alert)
    expect(alert).not.toHaveBeenCalled()
    await expireLease(await dueDay())
    await checkDailyRuns(db, JOBS, alert)
    await checkDailyRuns(db, JOBS, alert)
    expect(alert.mock.calls).toEqual([[{ day: await dueDay(), unfinished: 2 }]])
    expect(await row(await dueDay())).toMatchObject({ status: 'interrupted' })
    await expect(run.renew()).rejects.toThrow(DailyRunLostError)
  })

  it('reports a day that never started', async () => {
    const before = await claim(await dueDay(1))
    for (const job of JOBS) await before.record(job, 'completed')
    await before.finish(alert)
    await checkDailyRuns(db, JOBS, alert)
    await checkDailyRuns(db, JOBS, alert)
    expect(alert.mock.calls).toEqual([[{ day: await dueDay(), unfinished: 3 }]])
    expect(await row(await dueDay())).toMatchObject({ status: 'missed', expectedJobs: JOBS })
    // 迟到的触发仍能补跑
    expect(await claimDailyRun(db, await dueDay(), JOBS)).not.toBeNull()
  })

  it('does not report the days before the first deployment', async () => {
    await checkDailyRuns(db, JOBS, alert)
    expect(await rows()).toMatchObject([{ day: await dueDay(), status: 'unmonitored' }])
    // 当天的每日任务先写了记录，也不能把前一天当成漏跑
    await db.delete(billingDailyRun)
    const [tomorrow] = await db.$client<{ day: string }[]>`
      select to_char((${await dueDay()}::date + 1), 'YYYY-MM-DD') as day`
    await claim(tomorrow?.day as string)
    await checkDailyRuns(db, JOBS, alert)
    expect(alert).not.toHaveBeenCalled()
  })

  it('keeps trying every hour until the alert is queued', async () => {
    const run = await claim(await dueDay())
    alert.mockResolvedValue(false)
    await run.finish(alert)
    await checkDailyRuns(db, JOBS, alert)
    expect((await row(await dueDay()))?.alertedAt).toBeNull()
    alert.mockResolvedValue(true)
    await checkDailyRuns(db, JOBS, alert)
    await checkDailyRuns(db, JOBS, alert)
    expect(alert).toHaveBeenCalledTimes(3)
  })
})
