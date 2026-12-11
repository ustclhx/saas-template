// 运营通知发到 Telegram、Discord 和通用 Webhook 的正文文字。整个文件算界面文字：
// 改动要过 Neon 复审（scripts/ci/check-ui-copy-review.mjs 的 copyFiles 包含本文件）。
import type { OperationsEvent } from './operations.ts'

const labels: Record<OperationsEvent['event'], string> = {
  'payment.succeeded': 'New payment',
  'refund.requested': 'New refund request',
  'webhook.failed': 'Webhook processing failed',
  // 每日计费检查的几种都按「发生了什么、有什么影响、要做什么」三句写，给不懂技术的运营看
  'reconciliation.failed': [
    'A daily billing check failed for a workspace',
    'Either its credit balance did not match its credit history, or its subscription could not be checked or updated with Stripe or PayPal. Credit mismatches are not fixed automatically, and this message alone cannot tell whether the customer is affected.',
    'What to do: open Activity log in the admin panel, paste the Workspace below into the Workspace ID filter, and open Details to see what failed. If the same workspace is reported again tomorrow, ask your developer to look into it.',
  ].join('\n'),
  'billing.daily_incomplete': [
    'Daily billing checks did not finish',
    'Some daily billing tasks did not finish (cleaning up old refund contact emails, checking credit balances, or syncing subscriptions). Billing problems may be noticed late, and PayPal subscriptions that should end now may stay open longer.',
    'What to do: the next daily run will try again. Ask your developer to check the daily billing tasks today if payment settings were changed recently or Count below is 2 or more, and in any case if you get this message two days in a row. Count is how many tasks did not finish.',
  ].join('\n'),
  'reconciliation.subscription_missing': [
    "A customer's subscription could not be found at Stripe or PayPal",
    'Their subscription status here was not changed, so they may still have access without paying.',
    "What to do: open Orders & refunds > Subscriptions in the admin panel, search for the subscription ID in Reference below (the code between the two colons), and open Details to get the customer's email and Provider subscription ID, then check with Stripe or PayPal. If the subscription is really gone, ask your developer to end it here. You will get this message every day until it is resolved.",
  ].join('\n'),
  'reconciliation.provider_mismatch': [
    'Many subscriptions could not be found at the payment provider',
    'This usually means the site is connected to the wrong payment account or keys, so new payments could fail or go to the wrong account. The subscriptions that could not be found were not changed here.',
    'What to do: ask your developer right away to check that the payment keys match the account you use to collect payments. Reference below shows whether this is Stripe or PayPal, and Count shows how many subscriptions could not be found.',
  ].join('\n'),
  'reconciliation.test_subscriptions_missing': [
    'The number of test subscriptions missing at Stripe or PayPal has changed',
    'This only counts test and admin accounts, so no real customers are affected. Count below is the current total (0 means none are left).',
    'What to do: nothing. You will only get this message again if the total changes.',
  ].join('\n'),
  'reconciliation.cancel_unconfirmed': [
    'A PayPal subscription is still open after a cancellation request',
    'Our earlier cancellation request was not confirmed, and the system will not send it again automatically. While it stays open, the customer could be charged again.',
    "What to do: open Orders & refunds > Subscriptions in the admin panel, search for the subscription ID in Reference below (the code between the two colons), and open Details to get the customer's email and Provider subscription ID, then check PayPal and cancel it there if it is still open. You will get this message every day until it is cancelled.",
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

/** 同类问题超过每轮明细上限时的汇总条：没有空间编号，只有总数 */
const summaryLabels: Partial<Record<OperationsEvent['event'], string>> = {
  'reconciliation.failed': [
    'Many daily billing checks failed',
    'Credit balances did not match, or subscriptions could not be checked or updated with Stripe or PayPal. Count below is the total. Credit mismatches are not fixed automatically, and this message alone cannot tell which customers are affected.',
    'What to do: ask your developer to look into it. The failed checks are listed under Activity log in the admin panel.',
  ].join('\n'),
  'reconciliation.subscription_missing': [
    'Many customer subscriptions could not be found at Stripe or PayPal',
    'Count below is the total. Their status here was not changed, so these customers may still have access without paying.',
    'What to do: ask your developer for the full list (only the first 10 get their own message), check each with Stripe or PayPal, and ask your developer to end any that are really gone. You will get this message every day until 10 or fewer are left.',
  ].join('\n'),
  'reconciliation.cancel_unconfirmed': [
    'Many PayPal subscriptions are still open after cancellation requests',
    'Count below is the total. The system will not send the cancellation requests again automatically. While they stay open, customers could be charged again.',
    'What to do: ask your developer for the full list, because only the first 10 get their own message, then cancel them in PayPal. You will get this message every day until 10 or fewer are left.',
  ].join('\n'),
}

/** 渠道正文：事件标题加各项字段，只含来源编号、空间 ID、金额和计数，不含用户数据。 */
export function operationsText(event: OperationsEvent) {
  const summary = event.workspaceId ? undefined : summaryLabels[event.event]
  return [
    summary ?? labels[event.event],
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
