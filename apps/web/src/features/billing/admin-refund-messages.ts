import { m } from '../../paraglide-admin/messages.js'

// 后台退款页给管理员看的结果提示：服务端返回的是状态值和错误码，这里换成人话，页面上不出现内部码。

/** 退款申请状态的显示文字；未知值显示通用的「未知」，不回显原值 */
export function adminRefundStatusLabel(status: string): string {
  switch (status) {
    case 'pending':
      return m.admin_refund_status_pending()
    case 'approved':
      return m.admin_refund_status_approved()
    case 'rejected':
      return m.admin_refund_status_rejected()
    case 'refunded':
      return m.admin_refunded()
    default:
      return m.admin_refund_status_unknown()
  }
}

/** 操作成功后的提示：审核、手动退款返回申请状态；重发邮件返回 email_queued */
export function adminRefundDoneMessage(status: string): string {
  if (status === 'email_queued') return m.admin_refund_email_queued()
  return m.admin_refund_action_done({ status: adminRefundStatusLabel(status) })
}

/** 操作失败的提示：按错误码说明原因；其余（含支付平台不可用）说可能已保存、看刷新后的状态 */
export function adminRefundErrorMessage(code: string): string {
  switch (code) {
    case 'REFUND_ALREADY_APPROVED':
      return m.admin_refund_error_already_approved()
    case 'REFUND_DECISION_IMMUTABLE':
    case 'REFUND_ALREADY_SETTLED':
      return m.admin_refund_error_already_decided()
    case 'REFUND_NOT_APPROVED':
      return m.admin_refund_error_not_approved()
    case 'REFUND_NOT_REVIEWED':
      return m.admin_refund_error_not_reviewed()
    case 'MANUAL_REFUND_NOT_ALLOWED':
      return m.admin_refund_error_manual_not_allowed()
    case 'PAYMENT_NOT_REFUNDABLE':
      return m.admin_refund_error_not_refundable()
    case 'INVALID_REFUND_AMOUNT':
    case 'INVALID_REFUND_INPUT':
      return m.admin_refund_error_invalid_input()
    case 'REFUND_CONTACT_UNAVAILABLE':
      return m.admin_refund_error_contact_cleared()
    default:
      return m.admin_refund_error_unavailable()
  }
}
