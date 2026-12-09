import { m } from '../../paraglide-admin/messages.js'

/** 模型类型与计费方式的后台文字：列表、筛选与编辑页共用，不显示原始值 */
export function modelKindLabel(kind: string): string {
  if (kind === 'text') return m.admin_text()
  if (kind === 'image') return m.admin_image()
  if (kind === 'video') return m.admin_video()
  return kind
}

export function pricingModeLabel(mode: unknown): string {
  if (mode === 'per_call') return m.admin_per_call()
  if (mode === 'token') return m.admin_per_token()
  if (mode === 'per_unit') return m.admin_per_unit()
  return String(mode)
}
