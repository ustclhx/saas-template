import { type AnyColumn, inArray, sql } from 'drizzle-orm'

/**
 * 仅供测试的空间范围（cron.ts 的 runCreditExpiration、runAnnualGrants、runSubscriptionReconciliation、
 * runCreditReconciliation、clearResolvedRefundContacts，以及 compensation.ts 的 runPendingCompensations；
 * 与 runHoldSweep 的同名选项一致）。并行运行的测试文件共用一个库，不限范围时会处理别的用例的行，
 * 或让本用例的行被更早到期的遗留行挤出本轮上限。生产调用（jobs 的 cron）不传，此时候选查询与
 * 未加此选项前逐字相同；区间外探测、时钟检查、上限与报告仍按全库计算。传入时只会少选：只给
 * 候选查询多加一个空间条件，空数组什么也不选。测试中的调用必须传入（scripts/check-cleanup-scope.mjs 检查）。
 * 测试传入的数组须为本用例的空间 id（非空）；传 undefined 等于不限范围、按全库处理，所以测试调用里
 * 不要让 workspaceIds 取自可能为 undefined 的变量。
 */
export interface CronScope {
  workspaceIds?: readonly string[]
}
/** drizzle 的 and() / where() 忽略 undefined：不传 workspaceIds 时返回 undefined，候选查询文本与参数不变 */
export function workspaceScope(column: AnyColumn, workspaceIds?: readonly string[]) {
  if (!workspaceIds) return undefined
  return workspaceIds.length ? inArray(column, [...workspaceIds]) : sql`false`
}
