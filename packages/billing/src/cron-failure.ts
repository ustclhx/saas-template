import { auditLog, type Database } from '@saas/db'
import type { BulkJobOutcome } from '@saas/shared/bulk-job'
import { billingErrorMessage } from './errors.ts'

export interface CronFailure {
  job: string
  workspaceId: string
  targetId: string
  error: string
}
export interface CronOptions {
  /** Called after a durable audit entry; callback failures propagate to the scheduler. */
  alert?: (failure: CronFailure) => void | Promise<void>
  /** 仅供测试缩小每轮上限；生产使用下方常量 */
  cap?: number
}
export interface CronResult {
  processed: number
  failures: CronFailure[]
  /** 到时限停下，还有条目没处理；每日运行据此记为没跑完 */
  incomplete?: boolean
  /** 到时限停下时没处理的条数 */
  remaining?: number
  /** 删除 / 销毁 / 外部写任务的防护结果（add-ops-safeguards），由 jobs 记录日志并告警 */
  guard?: BulkJobOutcome
}

/** 一条失败：计入本轮结果、写审计，再告警；另有专门告警的失败不传 alert */
export async function recordFailure(
  db: Database,
  result: CronResult,
  options: Pick<CronOptions, 'alert'>,
  job: string,
  workspaceId: string,
  targetId: string,
  error: unknown,
) {
  const failure = { job, workspaceId, targetId, error: billingErrorMessage(error) }
  result.failures.push(failure)
  await db.insert(auditLog).values({
    workspaceId,
    action: `billing.cron.${job}.failed`,
    targetId,
    meta: { error: failure.error },
  })
  await options.alert?.(failure)
}
