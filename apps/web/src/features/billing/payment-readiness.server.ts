import type { createPaymentRuntime } from '@saas/billing'
import { AppError } from '@saas/shared'
import { LOCAL_DEMO } from '../../server/local-demo.ts'
import { templateConfig } from '../../server/template-config.ts'

type PaymentRuntime = ReturnType<typeof createPaymentRuntime>
type Readiness = PaymentRuntime['readiness']

/**
 * 只读页面用的支付运行时：支付未配置（生产收款关闭时不设 PAYMENT_MODE）或配置无效时返回 null，
 * 页面照常显示并关闭购买、退款执行与回调重放入口；结账、回调、退款提交与执行仍按 503 拒绝。
 */
export function paymentRuntimeOrNull(create: () => PaymentRuntime): PaymentRuntime | null {
  try {
    return create()
  } catch (error) {
    if (!(error instanceof AppError) || error.status !== 503) throw error
    return null
  }
}

/** 读页面用的支付渠道状态：未配置、配置无效或本地演示时，所有渠道按不可用返回 */
export function readinessOrClosed(create: () => PaymentRuntime): Readiness {
  return (
    (LOCAL_DEMO ? null : paymentRuntimeOrNull(create))?.readiness ??
    templateConfig.billing.providers.map((id) => ({ id, available: false }))
  )
}
