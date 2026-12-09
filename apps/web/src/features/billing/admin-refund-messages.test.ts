import { describe, expect, it } from 'vitest'
import { m } from '../../paraglide-admin/messages.js'
import {
  adminRefundDoneMessage,
  adminRefundErrorMessage,
  adminRefundStatusLabel,
} from './admin-refund-messages.ts'

// 退款服务可能返回的错误码（packages/billing/src/refunds.ts 与后台包装的兜底码）
const CODES = [
  'REFUND_ALREADY_APPROVED',
  'REFUND_DECISION_IMMUTABLE',
  'REFUND_ALREADY_SETTLED',
  'REFUND_NOT_APPROVED',
  'REFUND_NOT_REVIEWED',
  'MANUAL_REFUND_NOT_ALLOWED',
  'PAYMENT_NOT_REFUNDABLE',
  'INVALID_REFUND_AMOUNT',
  'INVALID_REFUND_INPUT',
  'REFUND_CONTACT_UNAVAILABLE',
  'BILLING_UNAVAILABLE',
  'SOMETHING_NEW',
]

describe('后台退款页结果提示', () => {
  it('错误提示不出现内部错误码；未知码与支付平台不可用说明可能已保存', () => {
    for (const code of CODES) expect(adminRefundErrorMessage(code)).not.toContain(code)
    expect(adminRefundErrorMessage('BILLING_UNAVAILABLE')).toBe(m.admin_refund_error_unavailable())
    expect(adminRefundErrorMessage('SOMETHING_NEW')).toBe(m.admin_refund_error_unavailable())
  })

  it('每个已知错误码对应自己的说明', () => {
    const expected: Record<string, string> = {
      REFUND_ALREADY_APPROVED: m.admin_refund_error_already_approved(),
      REFUND_DECISION_IMMUTABLE: m.admin_refund_error_already_decided(),
      REFUND_ALREADY_SETTLED: m.admin_refund_error_already_decided(),
      REFUND_NOT_APPROVED: m.admin_refund_error_not_approved(),
      REFUND_NOT_REVIEWED: m.admin_refund_error_not_reviewed(),
      MANUAL_REFUND_NOT_ALLOWED: m.admin_refund_error_manual_not_allowed(),
      PAYMENT_NOT_REFUNDABLE: m.admin_refund_error_not_refundable(),
      INVALID_REFUND_AMOUNT: m.admin_refund_error_invalid_input(),
      INVALID_REFUND_INPUT: m.admin_refund_error_invalid_input(),
      REFUND_CONTACT_UNAVAILABLE: m.admin_refund_error_contact_cleared(),
      BILLING_UNAVAILABLE: m.admin_refund_error_unavailable(),
      SOMETHING_NEW: m.admin_refund_error_unavailable(),
    }
    for (const [code, text] of Object.entries(expected))
      expect(adminRefundErrorMessage(code), code).toBe(text)
  })

  it('成功提示与状态用文字，不显示状态值；重发邮件单独说明', () => {
    expect(adminRefundDoneMessage('approved')).toBe(
      m.admin_refund_action_done({ status: m.admin_refund_status_approved() }),
    )
    expect(adminRefundDoneMessage('refunded')).toBe(
      m.admin_refund_action_done({ status: m.admin_refunded() }),
    )
    expect(adminRefundDoneMessage('email_queued')).toBe(m.admin_refund_email_queued())
    expect(
      Object.fromEntries(
        ['pending', 'approved', 'rejected', 'refunded', 'weird'].map((status) => [
          status,
          adminRefundStatusLabel(status),
        ]),
      ),
    ).toEqual({
      pending: m.admin_refund_status_pending(),
      approved: m.admin_refund_status_approved(),
      rejected: m.admin_refund_status_rejected(),
      refunded: m.admin_refunded(),
      weird: m.admin_refund_status_unknown(),
    })
  })
})
