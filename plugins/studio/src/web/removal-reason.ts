/**
 * 下架原因：后台存稳定的原因码，读取时按当前语言翻译；其他来源（如 MCP）写入的自由文本原样显示。
 * 只含原因码，不含文案：作者侧（ui/work-state.ts）用站点文案，后台审核页（admin-removal-reason.ts）用后台文案。
 */
export const STUDIO_REMOVAL_REASONS = [
  'copyright',
  'sexual',
  'violence',
  'hate',
  'spam',
  'other',
] as const
export type StudioRemovalReason = (typeof STUDIO_REMOVAL_REASONS)[number]
export type StudioRemovalReasonLabels = Readonly<Record<StudioRemovalReason, () => string>>

export const isStudioRemovalReason = (value: string): value is StudioRemovalReason =>
  (STUDIO_REMOVAL_REASONS as readonly string[]).includes(value)

/** 原因码 → 文字；不是原因码时原样返回 */
export function removalReasonLabel(reason: string, labels: StudioRemovalReasonLabels): string {
  return isStudioRemovalReason(reason) ? labels[reason]() : reason
}
