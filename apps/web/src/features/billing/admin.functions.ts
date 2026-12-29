import {
  createBillingEventHandler,
  createCompensationFailureHandler,
  markManualRefund,
  replayWebhook,
  retryRefundNotification,
  reviewRefundRequest,
} from '@saas/billing'
import { refundRequest, webhookEvent } from '@saas/db'
import { requireCapability } from '@saas/platform'
import { AppError, isPublicAppError } from '@saas/shared'
import { withRequestId } from '@saas/shared/log'
import { isNotFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { setResponseStatus } from '@tanstack/react-start/server'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { withBilling } from '../../server/feature-gates.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { withAdminAction, withDelegatedAdminAction } from '../admin/action.server.ts'
import { adminMiddleware } from '../admin/admin.functions.ts'
import { ADMIN_MAX_OFFSET, ADMIN_SORTS } from '../admin/list.ts'
import { rethrowStepUpRequired } from '../admin/step-up/client.ts'
import { enqueueServerAnalytics } from '../analytics/server.ts'
import {
  listAdminPayments,
  listAdminPurchases,
  listAdminRefunds,
  listAdminSubscriptions,
  listAdminWebhooks,
} from './admin-data.ts'
import {
  createAdminPaymentRuntime,
  adminRefundOptions as refundOptions,
  adminPaymentRuntime as runtime,
} from './admin-refunds.server.ts'
import { paymentRuntimeOrNull, readinessOrClosed } from './payment-readiness.server.ts'

// 搜索框 q 支持邮箱、订单号与空间编号（admin-charts-console 任务 1.5）；排序、状态的非法值按未填处理
const page = z.object({
  offset: z.number().int().min(0).max(ADMIN_MAX_OFFSET).default(0),
  q: z.string().trim().max(200).optional(),
  sort: z.enum(ADMIN_SORTS).optional().catch(undefined),
})
// 地址参数里的状态是任意文字：不认识的值按未填处理
const status = <const T extends string>(values: readonly T[]) =>
  z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((value) =>
      (values as readonly string[]).includes(value ?? '') ? (value as T) : undefined,
    )
const request = z.object({ requestId: z.uuid() })
async function safe(action: () => Promise<string>) {
  try {
    return { ok: true as const, status: await action() }
  } catch (error) {
    // 写事务内发现管理员已失效：与守卫一样返回 404，不当作业务失败
    if (isNotFound(error)) throw error
    // 需要重新验证：原样抛出，交给后台调用包装弹出验证（add-admin-step-up 决策 10）
    rethrowStepUpRequired(error)
    if (error instanceof AppError && error.status === 503) setResponseStatus(503)
    return {
      ok: false as const,
      error: isPublicAppError(error) ? error.code : 'BILLING_UNAVAILABLE',
    }
  }
}

export const getAdminBilling = createServerFn({ method: 'GET' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(
    page.extend({ status: status(['succeeded', 'refunded', 'partially_refunded', 'disputed']) }),
  )
  .handler(async ({ context, data }) => {
    // 只读页面：支付未配置时照常列出付款记录，收款模式显示为未配置、渠道全部不可用
    const current = paymentRuntimeOrNull(() => createAdminPaymentRuntime(context.db))
    return {
      ...(await listAdminPayments(context.db, data)),
      mode: current?.mode ?? null,
      readiness: readinessOrClosed(() => createAdminPaymentRuntime(context.db)),
    }
  })

export const getAdminSubscriptions = createServerFn({ method: 'GET' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(
    page.extend({
      status: status(['trialing', 'active', 'past_due', 'canceled', 'expired', 'paused']),
    }),
  )
  .handler(({ context, data }) => listAdminSubscriptions(context.db, data))

// 一次性购买默认只看已付成；地址参数 status=all 看全部
export const getAdminPurchases = createServerFn({ method: 'GET' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(
    page.extend({
      status: status(['all', 'pending', 'paid', 'refunded', 'failed']).transform(
        (value) => value ?? 'paid',
      ),
    }),
  )
  .handler(({ context, data: { status, ...data } }) =>
    listAdminPurchases(context.db, { ...data, ...(status !== 'all' && { status }) }),
  )

export const getAdminWebhooks = createServerFn({ method: 'GET' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(page)
  .handler(async ({ context, data }) => {
    const result = await listAdminWebhooks(context.db, data)
    // 只读列表：支付未配置时照常列出，重放按钮不可用；重放本身仍按 503 拒绝
    const current = paymentRuntimeOrNull(() => createAdminPaymentRuntime(context.db))
    return {
      ...result,
      rows: result.rows.map((row) => ({
        ...row,
        replayAvailable: Boolean(current?.normalizers[row.provider]),
      })),
    }
  })

export const getAdminRefunds = createServerFn({ method: 'GET' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(page.extend({ status: status(['pending', 'approved', 'rejected', 'refunded']) }))
  .handler(async ({ context, data }) => {
    const result = await listAdminRefunds(context.db, data)
    // 只读列表：支付未配置时照常列出，执行退款入口不可用；审核执行仍按 503 拒绝
    const providers =
      paymentRuntimeOrNull(() => createAdminPaymentRuntime(context.db))?.providers ?? {}
    return {
      ...result,
      rows: result.rows.map((row) => ({
        ...row,
        providerAvailable: Boolean(providers[row.provider]),
        manualAvailable: Boolean(
          providers[row.provider] && !providers[row.provider]?.capabilities.refundsViaApi,
        ),
      })),
    }
  })

export const replayAdminWebhook = createServerFn({ method: 'POST' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(z.object({ webhookEventId: z.uuid() }))
  .handler(({ context, data }) =>
    safe(async () => {
      const current = runtime(context.db)
      const queue = requireCapability(getWebRuntime().eventsQueue, 'Events queue')
      // 校验与「已请求重放」审计同事务提交；重放本身在提交后执行（自行管理事务与队列通知），
      // 重放失败记录在回调事件上，可再次重试
      const delivery = await withAdminAction(
        context,
        'billing.webhook_replay',
        async ({ tx, audit }) => {
          const [found] = await tx
            .select({ provider: webhookEvent.provider, status: webhookEvent.status })
            .from(webhookEvent)
            .where(eq(webhookEvent.id, data.webhookEventId))
          if (found?.status !== 'failed')
            throw new AppError('WEBHOOK_NOT_REPLAYABLE', 'Only failed records can be replayed')
          if (!current.normalizers[found.provider])
            throw new AppError('BILLING_PROVIDER_UNAVAILABLE', 'Provider unavailable')
          await audit({
            action: 'billing.webhook_replay_requested',
            targetType: 'webhook_event',
            targetId: data.webhookEventId,
          })
          return found
        },
      )
      const normalize = current.normalizers[delivery.provider]
      if (!normalize) throw new AppError('BILLING_PROVIDER_UNAVAILABLE', 'Provider unavailable')
      const result = await replayWebhook({
        db: context.db,
        webhookEventId: data.webhookEventId,
        providerId: delivery.provider,
        normalize,
        ...createBillingEventHandler({
          db: context.db,
          providers: current.providers,
          subscriptionCreditGraceHours: templateConfig.billing.subscriptionCreditGraceHours,
        }),
        onFailure: createCompensationFailureHandler(context.db),
        notify: async ({ delivery, events }) => {
          await queue.send(withRequestId({ v: 1, deliveryId: delivery.id }))
          // 首次处理失败的付款经重放才真正入账，此时才产生 payment_success。
          for (const event of events)
            if (event.type === 'payment.succeeded' && event.payment.status === 'succeeded')
              await enqueueServerAnalytics(queue, {
                event: 'payment_success',
                provider: event.provider,
                providerPaymentId: event.payment.providerPaymentId,
              })
        },
      })
      return result.status === 'failed'
        ? 'Replay failed; record remains available for retry.'
        : 'notification' in result && result.notification.status === 'failed'
          ? `${result.status}; notification queue failed`
          : result.status
    }),
  )

// 退款审核 / 手动退款 / 重发通知：@saas/billing 在自己的决策事务内写审计，并在提交后才调用支付平台与邮件队列，
// 因此只经 adminAction 的实时角色校验（withDelegatedAdminAction），不包进外层事务
export const reviewAdminRefund = createServerFn({ method: 'POST' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(
    request.extend({
      decision: z.enum(['approve', 'reject']),
      approvedAmount: z.number().int().positive().max(2_147_483_647).optional(),
      reviewNote: z.string().trim().max(2000),
    }),
  )
  .handler(({ context, data }) =>
    safe(async () =>
      withDelegatedAdminAction(
        context,
        { name: 'billing.refund_review', input: { decision: data.decision } },
        async (db) =>
          (
            await reviewRefundRequest(refundOptions(db), {
              requestId: data.requestId,
              ip: context.ip,
              decision: data.decision,
              reviewNote: data.reviewNote,
              ...(data.approvedAmount === undefined ? {} : { approvedAmount: data.approvedAmount }),
              userId: context.admin.id,
            })
          ).status,
      ),
    ),
  )

export const completeAdminRefund = createServerFn({ method: 'POST' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(
    request.extend({
      providerRefundId: z.string().trim().min(1).max(2000),
      proof: z.string().trim().min(1).max(2000),
    }),
  )
  .handler(({ context, data }) =>
    safe(async () =>
      withDelegatedAdminAction(
        context,
        'billing.refund_manual',
        async (db) =>
          (
            await markManualRefund(refundOptions(db), {
              ...data,
              userId: context.admin.id,
              ip: context.ip,
            })
          ).status,
      ),
    ),
  )

export const retryAdminRefundEmail = createServerFn({ method: 'POST' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(request)
  .handler(({ context, data }) =>
    safe(async () =>
      withDelegatedAdminAction(context, 'billing.refund_email_retry', async (db) => {
        const options = refundOptions(db)
        await withAdminAction(context, 'billing.refund_email_retry', async ({ tx, audit }) => {
          const [request] = await tx
            .select()
            // biome-ignore lint/plugin: 实时管理员守卫已通过，按退款申请 ID 获取明确空间再记录重试审计。
            .from(refundRequest)
            .where(eq(refundRequest.id, data.requestId))
          if (!request)
            throw new AppError('NOT_FOUND', 'Refund request unavailable', { status: 404 })
          await audit({
            workspaceId: request.workspaceId,
            action: 'billing.refund_notification_retry_requested',
            targetType: 'refund_request',
            targetId: request.id,
            meta: { status: request.status },
          })
        })
        await retryRefundNotification(options, { ...data, userId: context.admin.id })
        // 状态值交给页面换成文字，不直接显示
        return 'email_queued'
      }),
    ),
  )
