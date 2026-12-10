import type { BadgeColor } from '@saas/ui'
import { m } from '../../paraglide-admin/messages.js'

/**
 * 后台的人话徽标（admin-charts-console 任务 6.2）：付款类型、订阅与退款等状态、计费方式、积分来源、
 * 操作记录的动作与目标类型，统一在这里换成当前后台语言的文字并配徽标色调，页面不直接显示程序值。
 * 文案在 messages-admin/{en,zh}/admin-labels.json。认不出的值显示「未知」（动作显示「其他操作」），
 * 原值只放进 `code`，页面放在悬停提示里给排查用。
 */

export interface AdminLabel {
  readonly text: string
  readonly color: BadgeColor
  /** 认不出的原值（只给悬停提示用）；认得出时为空 */
  readonly code?: string
}

/** 不传时用当前后台语言；导出表格等服务端处理显式传本次请求的后台语言 */
export interface LabelOptions {
  readonly locale?: 'en' | 'zh'
}
type Message = (inputs?: Record<string, never>, options?: LabelOptions) => string
type Table = Readonly<Record<string, readonly [Message, BadgeColor]>>

function lookup(
  table: Table,
  value: string | null | undefined,
  options: LabelOptions = {},
  unknown: Message = m.admin_label_unknown,
): AdminLabel {
  const entry = value && Object.hasOwn(table, value) ? table[value] : undefined
  if (entry) return { text: entry[0]({}, options), color: entry[1] }
  return { text: unknown({}, options), color: 'gray', code: value ?? '' }
}

const PAYMENT_KIND: Table = {
  one_time: [m.admin_label_kind_one_time, 'blue'],
  initial: [m.admin_label_kind_initial, 'violet'],
  renewal: [m.admin_label_kind_renewal, 'teal'],
  adjustment: [m.admin_label_kind_adjustment, 'gray'],
}
export const paymentKindLabel = (value: string, options?: LabelOptions) =>
  lookup(PAYMENT_KIND, value, options)

const PAYMENT_STATUS: Table = {
  succeeded: [m.admin_label_payment_succeeded, 'green'],
  refunded: [m.admin_label_payment_refunded, 'gray'],
  partially_refunded: [m.admin_label_payment_partially_refunded, 'amber'],
  disputed: [m.admin_label_payment_disputed, 'red'],
}
export const paymentStatusLabel = (value: string, options?: LabelOptions) =>
  lookup(PAYMENT_STATUS, value, options)

const PURCHASE_STATUS: Table = {
  pending: [m.admin_label_purchase_pending, 'amber'],
  paid: [m.admin_label_purchase_paid, 'green'],
  refunded: [m.admin_label_purchase_refunded, 'gray'],
  failed: [m.admin_label_purchase_failed, 'red'],
}
export const purchaseStatusLabel = (value: string, options?: LabelOptions) =>
  lookup(PURCHASE_STATUS, value, options)

const SUBSCRIPTION_STATUS: Table = {
  trialing: [m.admin_label_subscription_trialing, 'blue'],
  active: [m.admin_label_subscription_active, 'green'],
  past_due: [m.admin_label_subscription_past_due, 'amber'],
  canceled: [m.admin_label_subscription_canceled, 'gray'],
  expired: [m.admin_label_subscription_expired, 'gray'],
  paused: [m.admin_label_subscription_paused, 'gray'],
}
export const subscriptionStatusLabel = (value: string, options?: LabelOptions) =>
  lookup(SUBSCRIPTION_STATUS, value, options)

const REFUND_STATUS: Table = {
  pending: [m.admin_refund_status_pending, 'amber'],
  approved: [m.admin_refund_status_approved, 'blue'],
  rejected: [m.admin_refund_status_rejected, 'gray'],
  refunded: [m.admin_refunded, 'green'],
}
export const refundStatusLabel = (value: string, options?: LabelOptions) =>
  lookup(REFUND_STATUS, value, options)

const WEBHOOK_STATUS: Table = {
  received: [m.admin_label_webhook_received, 'blue'],
  processed: [m.admin_label_webhook_processed, 'green'],
  failed: [m.admin_label_webhook_failed, 'red'],
  ignored: [m.admin_label_webhook_ignored, 'gray'],
}
export const webhookStatusLabel = (value: string, options?: LabelOptions) =>
  lookup(WEBHOOK_STATUS, value, options)

/** 收款模式（测试 / 正式） */
const PAYMENT_MODE: Table = {
  test: [m.admin_label_payment_mode_test, 'amber'],
  live: [m.admin_label_payment_mode_live, 'green'],
}
export const paymentModeLabel = (value: string, options?: LabelOptions) =>
  lookup(PAYMENT_MODE, value, options)

/** 模型的计费方式 */
const PRICING_MODE: Table = {
  per_call: [m.admin_label_pricing_per_call, 'blue'],
  token: [m.admin_label_pricing_token, 'violet'],
  per_unit: [m.admin_label_pricing_per_unit, 'teal'],
}
export const pricingModeLabel = (value: string, options?: LabelOptions) =>
  lookup(PRICING_MODE, value, options)

/** 模型类型（文本 / 图片 / 视频） */
const MODEL_KIND: Table = {
  text: [m.admin_label_model_text, 'blue'],
  image: [m.admin_label_model_image, 'violet'],
  video: [m.admin_label_model_video, 'teal'],
}
export const modelKindLabel = (value: string, options?: LabelOptions) =>
  lookup(MODEL_KIND, value, options)

/** 套餐类型（订阅 / 积分包） */
const PLAN_TYPE: Table = {
  subscription: [m.admin_label_plan_subscription, 'violet'],
  credit_pack: [m.admin_label_plan_credit_pack, 'blue'],
}
export const planTypeLabel = (value: string, options?: LabelOptions) =>
  lookup(PLAN_TYPE, value, options)

/**
 * 支付平台的回调事件名（Stripe 小写点分、PayPal 大写点分）按含义归类；原事件名放在详情里。
 * 认不出的显示「其他事件」，原名进悬停提示。
 */
const WEBHOOK_EVENT: Table = {
  'checkout.session.completed': [m.admin_label_event_checkout_completed, 'green'],
  'checkout.session.async_payment_succeeded': [
    m.admin_label_event_async_payment_succeeded,
    'green',
  ],
  'CHECKOUT.ORDER.APPROVED': [m.admin_label_event_order_approved, 'blue'],
  'PAYMENT.CAPTURE.COMPLETED': [m.admin_label_event_capture_completed, 'green'],
  'invoice.paid': [m.admin_label_event_renewal_paid, 'green'],
  'PAYMENT.SALE.COMPLETED': [m.admin_label_event_renewal_paid, 'green'],
  'invoice.payment_failed': [m.admin_label_event_renewal_failed, 'red'],
  'BILLING.SUBSCRIPTION.PAYMENT.FAILED': [m.admin_label_event_renewal_failed, 'red'],
  'customer.subscription.created': [m.admin_label_event_subscription_started, 'violet'],
  'BILLING.SUBSCRIPTION.ACTIVATED': [m.admin_label_event_subscription_started, 'violet'],
  'customer.subscription.updated': [m.admin_label_event_subscription_updated, 'gray'],
  'BILLING.SUBSCRIPTION.UPDATED': [m.admin_label_event_subscription_updated, 'gray'],
  'customer.subscription.deleted': [m.admin_label_event_subscription_canceled, 'gray'],
  'BILLING.SUBSCRIPTION.CANCELLED': [m.admin_label_event_subscription_canceled, 'gray'],
  'BILLING.SUBSCRIPTION.EXPIRED': [m.admin_label_event_subscription_expired, 'gray'],
  'BILLING.SUBSCRIPTION.SUSPENDED': [m.admin_label_event_subscription_suspended, 'amber'],
  'charge.refunded': [m.admin_label_event_refunded, 'amber'],
  'PAYMENT.CAPTURE.REFUNDED': [m.admin_label_event_refunded, 'amber'],
  'PAYMENT.SALE.REFUNDED': [m.admin_label_event_refunded, 'amber'],
  'charge.dispute.created': [m.admin_label_event_dispute_created, 'red'],
  'CUSTOMER.DISPUTE.CREATED': [m.admin_label_event_dispute_created, 'red'],
  'customer.created': [m.admin_label_event_customer_created, 'gray'],
}
export const webhookEventLabel = (value: string, options?: LabelOptions) =>
  lookup(WEBHOOK_EVENT, value, options, m.admin_label_event_other)

const CREDIT_SOURCE: Table = {
  subscription: [m.admin_label_credit_source_subscription, 'violet'],
  purchase: [m.admin_label_credit_source_purchase, 'blue'],
  signup: [m.admin_label_credit_source_signup, 'teal'],
  daily: [m.admin_label_credit_source_daily, 'teal'],
  admin: [m.admin_label_credit_source_admin, 'amber'],
  refund: [m.admin_label_credit_source_refund, 'gray'],
  promo: [m.admin_label_credit_source_promo, 'pink'],
}
export const creditSourceLabel = (value: string, options?: LabelOptions) =>
  lookup(CREDIT_SOURCE, value, options)

const CREDIT_BATCH_STATUS: Table = {
  active: [m.admin_label_credit_batch_active, 'green'],
  expired: [m.admin_label_credit_batch_expired, 'gray'],
  revoked: [m.admin_label_credit_batch_revoked, 'red'],
}
export const creditBatchStatusLabel = (value: string, options?: LabelOptions) =>
  lookup(CREDIT_BATCH_STATUS, value, options)

const LEDGER_TYPE: Table = {
  grant: [m.admin_label_ledger_grant, 'green'],
  consume: [m.admin_label_ledger_consume, 'blue'],
  expire: [m.admin_label_ledger_expire, 'gray'],
  refund: [m.admin_label_ledger_refund, 'teal'],
  revoke: [m.admin_label_ledger_revoke, 'red'],
  adjust: [m.admin_label_ledger_adjust, 'amber'],
  debt: [m.admin_label_ledger_debt, 'red'],
  debt_repay: [m.admin_label_ledger_debt_repay, 'gray'],
}
export const ledgerTypeLabel = (value: string, options?: LabelOptions) =>
  lookup(LEDGER_TYPE, value, options)

const MEMBER_ROLE: Table = {
  owner: [m.admin_label_member_owner, 'violet'],
  admin: [m.admin_label_member_admin, 'blue'],
  member: [m.admin_label_member_member, 'gray'],
}
export const memberRoleLabel = (value: string, options?: LabelOptions) =>
  lookup(MEMBER_ROLE, value, options)

/** 用户的平台角色：可能是逗号分隔的多个角色，取最高的一个；空值是普通用户 */
const USER_ROLE: Table = {
  admin: [m.admin_label_user_admin, 'violet'],
  user: [m.admin_label_user_user, 'gray'],
}
export function userRoleLabel(value: string | null | undefined) {
  const roles = (value ?? '').split(',').map((role) => role.trim())
  return lookup(USER_ROLE, roles.includes('admin') ? 'admin' : roles.find(Boolean) || 'user')
}

/** 支付平台与登录方式：品牌名照写，只有邮箱密码要翻译 */
const BRANDS: Readonly<Record<string, string>> = {
  stripe: 'Stripe',
  paypal: 'PayPal',
  google: 'Google',
  github: 'GitHub',
}
export const providerName = (value: string) =>
  Object.hasOwn(BRANDS, value) ? (BRANDS[value] as string) : value
export const loginMethodName = (value: string) =>
  value === 'credential' ? m.admin_label_login_credential() : providerName(value)

const AUDIT_TARGET: Table = {
  admin_api_token: [m.admin_label_target_admin_api_token, 'gray'],
  admin_pending_action: [m.admin_label_target_admin_pending_action, 'gray'],
  ai_message_feedback: [m.admin_label_target_ai_message_feedback, 'gray'],
  ai_model: [m.admin_label_target_ai_model, 'gray'],
  billing_compensation: [m.admin_label_target_billing_compensation, 'gray'],
  credit_adjustment: [m.admin_label_target_credit_adjustment, 'gray'],
  export: [m.admin_label_target_export, 'gray'],
  observability: [m.admin_label_target_observability, 'gray'],
  operations_event: [m.admin_label_target_operations_event, 'gray'],
  payment: [m.admin_label_target_payment, 'gray'],
  plan: [m.admin_label_target_plan, 'gray'],
  refund_request: [m.admin_label_target_refund_request, 'gray'],
  setting: [m.admin_label_target_setting, 'gray'],
  studio_work: [m.admin_label_target_studio_work, 'gray'],
  subscription: [m.admin_label_target_subscription, 'gray'],
  user: [m.admin_label_target_user, 'gray'],
  waitlist: [m.admin_label_target_waitlist, 'gray'],
  webhook_event: [m.admin_label_target_webhook_event, 'gray'],
  organization: [m.admin_label_target_organization, 'gray'],
  member: [m.admin_label_target_member, 'gray'],
  invitation: [m.admin_label_target_invitation, 'gray'],
}
export const auditTargetLabel = (value: string, options?: LabelOptions) =>
  lookup(AUDIT_TARGET, value, options)

/** 操作记录的动作；色调：管理员改动为蓝、自动流程为灰、失败与封禁为红、钱和积分为琥珀 */
const AUDIT_ACTION: Table = {
  'admin.api_token.create': [m.admin_label_action_admin_api_token_create, 'amber'],
  'admin.api_token.revoke': [m.admin_label_action_admin_api_token_revoke, 'blue'],
  'admin.mcp.call': [m.admin_label_action_admin_mcp_call, 'gray'],
  'admin.confirmation.requested': [m.admin_label_action_admin_confirmation_requested, 'gray'],
  'admin.confirmation.confirmed': [m.admin_label_action_admin_confirmation_confirmed, 'blue'],
  'admin.confirmation.rejected': [m.admin_label_action_admin_confirmation_rejected, 'gray'],
  'admin.confirmation.failed': [m.admin_label_action_admin_confirmation_failed, 'red'],
  'admin.export': [m.admin_label_action_admin_export, 'blue'],
  'admin.plan.models.update': [m.admin_label_action_admin_plan_models_update, 'amber'],
  'admin.step_up.verified': [m.admin_label_action_admin_step_up_verified, 'gray'],
  'admin.step_up.locked': [m.admin_label_action_admin_step_up_locked, 'red'],
  'admin.user.bootstrap': [m.admin_label_action_admin_user_bootstrap, 'blue'],
  'ai.feedback.delete': [m.admin_label_action_ai_feedback_delete, 'blue'],
  'ai.feedback.view_conversation': [m.admin_label_action_ai_feedback_view_conversation, 'gray'],
  'ai.model_created': [m.admin_label_action_ai_model_created, 'blue'],
  'ai.model_updated': [m.admin_label_action_ai_model_updated, 'blue'],
  'ai.model_enabled': [m.admin_label_action_ai_model_enabled, 'blue'],
  'ai.model_disabled': [m.admin_label_action_ai_model_disabled, 'blue'],
  'ai.model_copied': [m.admin_label_action_ai_model_copied, 'blue'],
  'billing.association_failed': [m.admin_label_action_billing_association_failed, 'red'],
  'billing.payment_disputed': [m.admin_label_action_billing_payment_disputed, 'red'],
  'billing.payment_refunded': [m.admin_label_action_billing_payment_refunded, 'amber'],
  'billing.refund_approved': [m.admin_label_action_billing_refund_approved, 'amber'],
  'billing.refund_api_acknowledged': [m.admin_label_action_billing_refund_api_acknowledged, 'gray'],
  'billing.refund_manual_confirmed': [
    m.admin_label_action_billing_refund_manual_confirmed,
    'amber',
  ],
  'billing.refund_email.failed': [m.admin_label_action_billing_refund_email_failed, 'red'],
  'billing.refund_notification_retry_requested': [
    m.admin_label_action_billing_refund_notification_retry_requested,
    'blue',
  ],
  'billing.subscription_changed': [m.admin_label_action_billing_subscription_changed, 'gray'],
  'billing.subscription_compensated': [
    m.admin_label_action_billing_subscription_compensated,
    'gray',
  ],
  'billing.subscription_compensation_failed': [
    m.admin_label_action_billing_subscription_compensation_failed,
    'red',
  ],
  'billing.subscription_compensation_required': [
    m.admin_label_action_billing_subscription_compensation_required,
    'amber',
  ],
  'billing.webhook_replay_requested': [
    m.admin_label_action_billing_webhook_replay_requested,
    'blue',
  ],
  'billing.webhook_postprocessed': [m.admin_label_action_billing_webhook_postprocessed, 'gray'],
  'credits.adjust': [m.admin_label_action_credits_adjust, 'amber'],
  'credits.adjust_replayed': [m.admin_label_action_credits_adjust_replayed, 'gray'],
  'observability.sentry-test': [m.admin_label_action_observability_sentry_test, 'gray'],
  'setting.updated': [m.admin_label_action_setting_updated, 'blue'],
  'user.banned': [m.admin_label_action_user_banned, 'red'],
  'user.unbanned': [m.admin_label_action_user_unbanned, 'blue'],
  'user.test_account.set': [m.admin_label_action_user_test_account_set, 'gray'],
  'user.impersonation.started': [m.admin_label_action_user_impersonation_started, 'amber'],
  'user.impersonation.ended': [m.admin_label_action_user_impersonation_ended, 'gray'],
  'user.create': [m.admin_label_action_user_create, 'gray'],
  'user.update': [m.admin_label_action_user_update, 'gray'],
  'user.profile_updated': [m.admin_label_action_user_profile_updated, 'gray'],
  'account.deleted': [m.admin_label_action_account_deleted, 'red'],
  'waitlist.invited': [m.admin_label_action_waitlist_invited, 'blue'],
  'workspace.deleted': [m.admin_label_action_workspace_deleted, 'red'],
  'workspace.restored': [m.admin_label_action_workspace_restored, 'blue'],
  'workspace.cleanup.completed': [m.admin_label_action_workspace_cleanup_completed, 'gray'],
  'workspace.cleanup.failed': [m.admin_label_action_workspace_cleanup_failed, 'red'],
  'workspace.share-cards.cleanup.completed': [
    m.admin_label_action_workspace_share_cards_cleanup_completed,
    'gray',
  ],
  'workspace.member_added': [m.admin_label_action_workspace_member_added, 'gray'],
  'workspace.member_invited': [m.admin_label_action_workspace_member_invited, 'gray'],
  'workspace.member_removed': [m.admin_label_action_workspace_member_removed, 'gray'],
  'workspace.member_role_changed': [m.admin_label_action_workspace_member_role_changed, 'gray'],
  'workspace.invitation_canceled': [m.admin_label_action_workspace_invitation_canceled, 'gray'],
  'studio.work.approve': [m.admin_label_action_studio_work_approve, 'blue'],
  'studio.work.remove': [m.admin_label_action_studio_work_remove, 'red'],
  'studio.work.restore': [m.admin_label_action_studio_work_restore, 'blue'],
  'studio.work.feature': [m.admin_label_action_studio_work_feature, 'blue'],
  'studio.work.unfeature': [m.admin_label_action_studio_work_unfeature, 'blue'],
}

/** 动作名里带变量的几类（渠道、状态、任务名）按形状归类 */
const AUDIT_ACTION_PATTERNS: readonly (readonly [RegExp, Message, BadgeColor])[] = [
  [
    /^billing\.refund_email\.[a-z_]+\.queued$/,
    m.admin_label_action_billing_refund_email_queued,
    'gray',
  ],
  [/^billing\.cron\.[\w-]+\.failed$/, m.admin_label_action_billing_cron_failed, 'red'],
  [/^operations\.sent\.[\w-]+$/, m.admin_label_action_operations_sent, 'gray'],
  [/^operations\.rejected\.[\w-]+$/, m.admin_label_action_operations_rejected, 'red'],
  [/^operations\.released\.[\w-]+$/, m.admin_label_action_operations_released, 'amber'],
  [/^operations\.uncertain\.[\w-]+$/, m.admin_label_action_operations_uncertain, 'amber'],
]

/**
 * 操作记录的动作：认得出的显示人话。`code` 总是原动作名（悬停可见）：「动作」筛选按完整动作名精确匹配，
 * 带变量的动作（渠道、任务名）和项目自定义动作只能照原名筛，管理员从这里看到要填的值。
 */
export function auditActionLabel(value: string): AdminLabel {
  if (Object.hasOwn(AUDIT_ACTION, value)) return { ...lookup(AUDIT_ACTION, value), code: value }
  const pattern = AUDIT_ACTION_PATTERNS.find(([re]) => re.test(value))
  if (pattern) return { text: pattern[1](), color: pattern[2], code: value }
  return lookup({}, value, {}, m.admin_label_action_other)
}
