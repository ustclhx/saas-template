// 运营通知发到 Telegram、Discord 和通用 Webhook 的正文文字。整个文件算界面文字：
// 改动要过 Neon 复审（scripts/ci/check-ui-copy-review.mjs 的 copyFiles 包含本文件）。
import type { OperationsEvent } from './operations.ts'

const labels: Record<OperationsEvent['event'], string> = {
  'payment.succeeded': 'New payment',
  'refund.requested': 'New refund request',
  'webhook.failed': 'Webhook processing failed',
  'reconciliation.failed': 'Reconciliation failed',
  'queue.dead_letter': 'Events queue dead letter',
  'ops.bulk_job.guard_tripped': 'Bulk job guard tripped; nothing unsafe was deleted or sent',
  // 救援开关开启期间每次救援验证都通知：确认是本人操作，并提醒问题解决后删除 ADMIN_STEP_UP_RESCUE
  'admin.step_up.rescue':
    'Admin re-verified via rescue email code (ADMIN_STEP_UP_RESCUE is on); confirm it was expected and remove the switch when done',
  // 每日心跳不是告警：收到说明渠道通，长时间收不到说明渠道或定时任务出了问题
  'ops.heartbeat': 'Daily alert channel heartbeat (not an alert)',
  // 来源编号是「read|write:UTC 日期」：只有操作类型，不带键名（会话缓存的键就是令牌）
  'cache.failing': 'Cache operations failing repeatedly (KV / Valkey)',
}

/** 渠道正文：事件标题加各项字段，只含来源编号、空间 ID、金额和计数，不含用户数据。 */
export function operationsText(event: OperationsEvent) {
  return [
    labels[event.event],
    `Reference: ${event.sourceId}`,
    ...(event.workspaceId ? [`Workspace: ${event.workspaceId}`] : []),
    ...(event.amount !== undefined
      ? [`Amount: ${event.amount} ${event.currency ?? ''} (minor units)`]
      : []),
    ...(event.count !== undefined ? [`Count: ${event.count}`] : []),
    ...(event.windowMinutes !== undefined ? [`Within: ${event.windowMinutes} min`] : []),
    ...(event.delivered24h !== undefined ? [`Delivered (24h): ${event.delivered24h}`] : []),
    ...(event.failed24h !== undefined ? [`Failed (24h): ${event.failed24h}`] : []),
    ...(event.deadLetters !== undefined ? [`Dead letters: ${event.deadLetters}`] : []),
    ...(event.lastDeliveredAt !== undefined
      ? [`Last delivered: ${event.lastDeliveredAt ?? 'never'}`]
      : []),
  ].join('\n')
}
