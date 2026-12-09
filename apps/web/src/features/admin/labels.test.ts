import { describe, expect, it } from 'vitest'
import { m } from '../../paraglide-admin/messages.js'
import {
  auditActionLabel,
  auditActionOptions,
  creditBatchStatusLabel,
  creditSourceLabel,
  ledgerTypeLabel,
  paymentKindLabel,
  paymentStatusLabel,
  pricingModeLabel,
  purchaseStatusLabel,
  refundStatusLabel,
  subscriptionStatusLabel,
  userRoleLabel,
  webhookStatusLabel,
} from './labels.ts'

// 数据库里每个枚举值都要有人话；新增枚举值时这里会提醒补文案（值列表与 packages/db 的 schema 一致）
const ENUMS = [
  [paymentKindLabel, ['one_time', 'initial', 'renewal', 'adjustment']],
  [paymentStatusLabel, ['succeeded', 'refunded', 'partially_refunded', 'disputed']],
  [purchaseStatusLabel, ['pending', 'paid', 'refunded', 'failed']],
  [subscriptionStatusLabel, ['trialing', 'active', 'past_due', 'canceled', 'expired', 'paused']],
  [refundStatusLabel, ['pending', 'approved', 'rejected', 'refunded']],
  [webhookStatusLabel, ['received', 'processed', 'failed', 'ignored']],
  [pricingModeLabel, ['per_call', 'token', 'per_unit']],
  [creditSourceLabel, ['subscription', 'purchase', 'signup', 'daily', 'admin', 'refund', 'promo']],
  [creditBatchStatusLabel, ['active', 'expired', 'revoked']],
  [
    ledgerTypeLabel,
    ['grant', 'consume', 'expire', 'refund', 'revoke', 'adjust', 'debt', 'debt_repay'],
  ],
] as const

describe('后台人话徽标', () => {
  it('每个枚举值都有文字，不回显原值', () => {
    for (const [label, values] of ENUMS)
      for (const value of values) {
        const result = label(value)
        expect(result.code, value).toBeUndefined()
        expect(result.text).not.toBe(value)
        expect(result.text).not.toBe(m.admin_label_unknown())
      }
  })

  it('认不出的值显示「未知」，原值只进 code', () => {
    expect(paymentKindLabel('mystery')).toEqual({
      text: m.admin_label_unknown(),
      color: 'gray',
      code: 'mystery',
    })
  })

  it('可以指定语言（导出表格按请求的后台语言）', () => {
    expect(paymentKindLabel('one_time', { locale: 'zh' }).text).toBe(
      m.admin_label_kind_one_time({}, { locale: 'zh' }),
    )
    expect(paymentKindLabel('one_time', { locale: 'en' }).text).toBe(
      m.admin_label_kind_one_time({}, { locale: 'en' }),
    )
  })

  it('操作记录动作：固定名、带变量的动作按形状归类，其余为「其他操作」', () => {
    expect(auditActionLabel('admin.mcp.call').text).toBe(m.admin_label_action_admin_mcp_call())
    expect(auditActionLabel('operations.sent.telegram').text).toBe(
      m.admin_label_action_operations_sent(),
    )
    expect(auditActionLabel('billing.refund_email.approved.queued').text).toBe(
      m.admin_label_action_billing_refund_email_queued(),
    )
    expect(auditActionLabel('project.custom')).toMatchObject({
      text: m.admin_label_action_other(),
      code: 'project.custom',
    })
    const options = auditActionOptions()
    expect(options.find((option) => option.value === 'admin.export')?.label).toBe(
      m.admin_label_action_admin_export(),
    )
  })

  it('用户角色取最高的一个，空值是普通用户', () => {
    expect(userRoleLabel('user,admin').text).toBe(m.admin_label_user_admin())
    expect(userRoleLabel(null).text).toBe(m.admin_label_user_user())
  })
})
