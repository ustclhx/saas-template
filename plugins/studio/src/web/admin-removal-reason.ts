import { m } from '@web/paraglide-admin/messages.js'
import { removalReasonLabel, type StudioRemovalReasonLabels } from './removal-reason.ts'

const labels: StudioRemovalReasonLabels = {
  copyright: m.studio_removal_reason_copyright,
  sexual: m.studio_removal_reason_sexual,
  violence: m.studio_removal_reason_violence,
  hate: m.studio_removal_reason_hate,
  spam: m.studio_removal_reason_spam,
  other: m.studio_removal_reason_other,
}

/** 后台审核页：原因码 → 后台语言的文字；不是原因码时原样返回 */
export const adminRemovalReasonLabel = (reason: string) => removalReasonLabel(reason, labels)
