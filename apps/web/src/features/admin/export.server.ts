import { isPublicAppError } from '@saas/shared'
import { z } from 'zod'
import { m } from '../../paraglide-admin/messages.js'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { listAdminPayments, listAdminPurchases } from '../billing/admin-data.ts'
import { adminMoney } from '../billing/admin-display.ts'
import { AdminAccessRevokedError, type AdminActionContext, runAdminAction } from './action.ts'
import { type AdminLocale, resolveAdminLocale } from './admin-locale.ts'
import { isAdminNotFound, requireAdmin } from './guard.ts'
import {
  paymentKindLabel,
  paymentStatusLabel,
  providerName,
  purchaseStatusLabel,
} from './labels.ts'
import {
  ADMIN_EXPORT_LIMIT,
  ADMIN_SORTS,
  EXPORT_TRUNCATED_HEADER,
  TEST_ACCOUNT_FILTERS,
} from './list.ts'
import { formatExportDateTime } from './time.ts'
import { listAdminUsers } from './users.ts'

/**
 * 后台导出表格（admin-charts-console 决策 8）：按列表当前的搜索、状态与排序导出，最多
 * ADMIN_EXPORT_LIMIT 行，超出时响应头 `X-Export-Truncated` 写明上限，由页面提示。
 * UTF-8 带 BOM（表格软件按 UTF-8 打开中文）；可能被当成公式的单元格前加 '（见 csvCell）。
 * 每次导出写一条操作记录 `admin.export`，只记筛选条件与行数，不记内容。
 */

const filters = z.object({
  q: z.string().trim().max(200).optional().catch(undefined),
  sort: z.enum(ADMIN_SORTS).optional().catch(undefined),
  status: z.string().trim().max(40).optional().catch(undefined),
  test: z.enum(TEST_ACCOUNT_FILTERS).optional().catch(undefined),
})
type Filters = z.infer<typeof filters>

/**
 * 可能被表格软件当成公式的开头：= + - @ 及其全角形式，制表符、回车与换行（OWASP CSV 注入指南），
 * 前面可带空白或其他控制字符（部分软件打开时会去掉它们再判断）。
 */
const FORMULA_START = /^[\s\p{Cc}]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/u

/** 单元格转义：可能被当成公式的内容前加 '，含逗号、引号或换行时整格加引号 */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (FORMULA_START.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

const csvLine = (cells: readonly unknown[]) => `${cells.map(csvCell).join(',')}\r\n`

type Table = { header: string[]; rows: unknown[][]; truncated: boolean }
/** 表头按本次请求的后台语言生成，显式传入，不依赖运行时的全局语言 */
type Locale = { locale: AdminLocale }

const purchaseStatuses = ['pending', 'paid', 'refunded', 'failed'] as const
const paymentStatuses = ['succeeded', 'refunded', 'partially_refunded', 'disputed'] as const
const oneOf = <T extends string>(values: readonly T[], value: string | undefined) =>
  (values as readonly string[]).includes(value ?? '') ? (value as T) : undefined

const tables = {
  async orders(db, filter: Filters, t: Locale): Promise<Table> {
    const { rows, hasMore } = await listAdminPayments(db, {
      offset: 0,
      limit: ADMIN_EXPORT_LIMIT,
      q: filter.q,
      sort: filter.sort,
      status: oneOf(paymentStatuses, filter.status),
    })
    return {
      header: [
        m.admin_id({}, t),
        m.admin_email({}, t),
        m.admin_workspace({}, t),
        m.admin_provider({}, t),
        m.admin_kind({}, t),
        m.admin_status({}, t),
        m.admin_amount({}, t),
        m.admin_refunded({}, t),
        m.admin_paid_at({}, t),
      ],
      rows: rows.map((row) => [
        row.id,
        row.payerEmail,
        row.workspaceId,
        providerName(row.provider),
        paymentKindLabel(row.kind, t).text,
        paymentStatusLabel(row.status, t).text,
        adminMoney(row.amount, row.currency),
        adminMoney(row.refundedAmount, row.currency),
        formatExportDateTime(row.paidAt),
      ]),
      truncated: hasMore,
    }
  },
  async purchases(db, filter: Filters, t: Locale): Promise<Table> {
    // 与列表页一致：默认只导出已付成，status=all 导出全部
    const status =
      filter.status === 'all' ? undefined : (oneOf(purchaseStatuses, filter.status) ?? 'paid')
    const { rows, hasMore } = await listAdminPurchases(db, {
      offset: 0,
      limit: ADMIN_EXPORT_LIMIT,
      q: filter.q,
      sort: filter.sort,
      status,
    })
    return {
      header: [
        m.admin_id({}, t),
        m.admin_email({}, t),
        m.admin_workspace({}, t),
        m.admin_provider({}, t),
        m.admin_status({}, t),
        m.admin_amount({}, t),
        m.admin_paid_at({}, t),
      ],
      rows: rows.map((row) => [
        row.id,
        row.payerEmail,
        row.workspaceId,
        providerName(row.provider),
        purchaseStatusLabel(row.status, t).text,
        adminMoney(row.amount, row.currency),
        formatExportDateTime(row.paidAt),
      ]),
      truncated: hasMore,
    }
  },
  async users(db, filter: Filters, t: Locale): Promise<Table> {
    const { rows, hasMore } = await listAdminUsers(db, {
      offset: 0,
      limit: ADMIN_EXPORT_LIMIT,
      q: filter.q,
      sort: filter.sort,
      test: filter.test,
    })
    return {
      header: [m.admin_id({}, t), m.admin_email({}, t), m.admin_name({}, t), m.admin_joined({}, t)],
      rows: rows.map((row) => [row.id, row.email, row.name, formatExportDateTime(row.createdAt)]),
      truncated: hasMore,
    }
  },
} satisfies Record<
  string,
  (db: ReturnType<typeof getWebRuntime>['db'], filter: Filters, t: Locale) => Promise<Table>
>

export type TableName = keyof typeof tables
const notFound = () => Response.json({ code: 'NOT_FOUND', message: 'Not Found' }, { status: 404 })

const BOM = String.fromCharCode(0xfeff)

/**
 * 生成导出：读取、写操作记录、流式输出。调用方已完成管理员守卫；
 * 写操作记录时包装会在事务内再次确认管理员仍有效。
 */
export async function buildAdminExport(
  context: AdminActionContext,
  name: TableName,
  params: URLSearchParams,
  locale: AdminLocale,
): Promise<Response> {
  const filter = filters.parse(Object.fromEntries(params))
  const table = await tables[name](context.db, filter, { locale })
  await runAdminAction(context, 'admin.export', ({ audit }) =>
    audit({
      action: 'admin.export',
      targetType: 'export',
      targetId: name,
      meta: { filter, rows: table.rows.length, truncated: table.truncated },
    }),
  )
  const encoder = new TextEncoder()
  const lines = [csvLine(table.header), ...table.rows.map(csvLine)]
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(BOM))
      // 分块写出，避免一次拼出整份大字符串
      for (let index = 0; index < lines.length; index += 500)
        controller.enqueue(encoder.encode(lines.slice(index, index + 500).join('')))
      controller.close()
    },
  })
  const day = new Date().toISOString().slice(0, 10)
  return new Response(body, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${name}-${day}.csv"`,
      'cache-control': 'private, no-store',
      ...(table.truncated && { [EXPORT_TRUNCATED_HEADER]: String(ADMIN_EXPORT_LIMIT) }),
    },
  })
}

export async function handleAdminExport(request: Request, file: string): Promise<Response> {
  const name = /^(orders|purchases|users)\.csv$/.exec(file)?.[1] as TableName | undefined
  if (!name) return notFound()
  const runtime = getWebRuntime()
  const { db, auth } = runtime
  try {
    const fresh = await requireAdmin({ db, auth, headers: request.headers })
    if (name !== 'users' && !templateConfig.billing.enabled) return notFound()
    return await buildAdminExport(
      {
        db,
        admin: { id: fresh.user.id },
        ip: runtime.requestMeta.clientIp,
        session: { id: fresh.session.id, userId: fresh.user.id },
      },
      name,
      new URL(request.url).searchParams,
      resolveAdminLocale(request.headers),
    )
  } catch (error) {
    if (isAdminNotFound(error) || error instanceof AdminAccessRevokedError) return notFound()
    if (isPublicAppError(error) && error.status < 500)
      return Response.json({ code: error.code, message: error.message }, { status: error.status })
    throw error
  }
}
