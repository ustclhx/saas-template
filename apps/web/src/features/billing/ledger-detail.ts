/**
 * 积分流水与批次给用户看的「说明」：只认登记过的来源与用途，其余（未知、空值、与对象内建属性同名的值）一律为 null，
 * 页面显示「—」。接口只返回这里的已知值，不返回内部引用编号与批次编号。
 * 发放来源对应 credit_grant.source，用途对应 credit_hold.ref_type（packages/db/src/schema/credits.ts）。
 */
export const CREDIT_SOURCES = [
  'subscription',
  'purchase',
  'signup',
  'daily',
  'admin',
  'refund',
  'promo',
] as const
export const CREDIT_USES = ['ai_message', 'ai_task', 'agent_turn'] as const

export type CreditSource = (typeof CREDIT_SOURCES)[number]
export type LedgerDetail = CreditSource | (typeof CREDIT_USES)[number]

const sources = new Set<string>(CREDIT_SOURCES)
const details = new Set<string>([...CREDIT_SOURCES, ...CREDIT_USES])

export function creditSource(value: string | null | undefined): CreditSource | null {
  return value && sources.has(value) ? (value as CreditSource) : null
}

export function ledgerDetail(value: string | null | undefined): LedgerDetail | null {
  return value && details.has(value) ? (value as LedgerDetail) : null
}

/** 取显示文案：只查对象自身登记的键；未知、空值、内建属性名（如 constructor）都返回「—」 */
export function usageLabel(
  labels: Readonly<Record<string, () => string>>,
  value: string | null | undefined,
): string {
  return value && Object.hasOwn(labels, value) ? (labels[value]?.() ?? '—') : '—'
}
