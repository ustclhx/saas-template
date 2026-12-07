import { describe, expect, it } from 'vitest'
import { m } from '../../paraglide/messages.js'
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
    expect(adminRefundErrorMessage('REFUND_ALREADY_SETTLED')).toBe(
      m.admin_refund_error_already_decided(),
    )
  })

  it('成功提示与状态用文字，不显示状态值；重发邮件单独说明', () => {
    expect(adminRefundDoneMessage('approved')).toBe(
      m.admin_refund_action_done({ status: m.admin_refund_status_approved() }),
    )
    expect(adminRefundDoneMessage('refunded')).toBe(
      m.admin_refund_action_done({ status: m.admin_refunded() }),
    )
    expect(adminRefundDoneMessage('email_queued')).toBe(m.admin_refund_email_queued())
    for (const status of ['pending', 'approved', 'rejected', 'refunded', 'weird'])
      expect(adminRefundStatusLabel(status)).not.toBe(status)
  })
})
