// 运营通知发到 Telegram、Discord 和通用 Webhook 的正文文字。整个文件算界面文字：
// 改动要过 Neon 复审（scripts/ci/check-ui-copy-review.mjs 的 copyFiles 包含本文件）。
import type { OperationsEvent } from './operations.ts'

const labels: Record<OperationsEvent['event'], string> = {
  'payment.succeeded': 'New payment',
  'refund.requested': 'New refund request',
  'webhook.failed': 'Webhook processing failed',
  // 每日计费检查的几种都按「发生了什么、有什么影响、要做什么」三句写，给不懂技术的运营看
  'reconciliation.failed': [
    'A daily billing check found a problem in a workspace',
    "Either its credit balance does not match its credit history, or its subscription could not be checked with Stripe or PayPal. Nothing was changed, and the customer's access stays the same.",
    'What to do: open Audit log in the admin panel and search for this workspace to see which check failed. If the same workspace is reported again tomorrow, ask your developer to look into it.',
  ].join('\n'),
  'billing.daily_incomplete': [
    'Daily billing checks did not finish',
    'Some checks of refund contacts, credit balances or subscriptions have not run for this day, so problems in them may be noticed late and PayPal cancellations due now may be delayed. Customers keep their access.',
    'What to do: nothing if this happens once, the next daily run picks up where this one stopped. If you get this message two days in a row, ask your developer to check the background jobs.',
  ].join('\n'),
  'reconciliation.subscription_missing': [
    "A customer's subscription could not be found at Stripe or PayPal",
    'The customer still has full access here, but may no longer be paying.',
    'What to do: open this workspace in the admin panel, then look for the customer in Stripe or PayPal. If the subscription is really gone, ask your developer to end it here. You will get this message every day until it is resolved.',
  ].join('\n'),
  'reconciliation.provider_mismatch': [
    'Many subscriptions could not be found at the payment provider',
    'This usually means the site is using the wrong payment key or account, so new payments may be going to the wrong place. Customers keep their access and no subscription was changed.',
    'What to do: ask your developer to check right away that the payment keys belong to the account your customers pay. The provider is shown in the reference below.',
  ].join('\n'),
  'reconciliation.test_subscriptions_missing': [
    'The number of test subscriptions that no longer exist at Stripe or PayPal has changed',
    'These belong to test or admin accounts. No customers are affected.',
    'What to do: nothing. You will only hear about this again if the number changes.',
  ].join('\n'),
  'reconciliation.cancel_unconfirmed': [
    'A PayPal subscription is still open after we asked PayPal to cancel it',
    'We do not know whether PayPal received the request, and will not send it again automatically. As long as it stays open, the customer could be charged again.',
    'What to do: find this customer in PayPal and cancel the subscription there if it is still open. You will get this message every day until it is cancelled.',
  ].join('\n'),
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
