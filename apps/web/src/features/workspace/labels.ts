import { m } from '../../paraglide/messages.js'

const roles: Record<string, () => string> = {
  owner: m.workspace_role_owner,
  admin: m.workspace_role_admin,
  member: m.workspace_role_member,
}
const invitationStatuses: Record<string, () => string> = {
  pending: m.workspace_invitation_pending,
  accepted: m.workspace_invitation_accepted,
  rejected: m.workspace_invitation_rejected,
  canceled: m.workspace_invitation_canceled,
}

/** 成员角色的界面名称；未收录的取值原样显示 */
export const workspaceRoleLabel = (role: string) => roles[role]?.() ?? role
/** 邀请状态的界面名称；未收录的取值原样显示 */
export const invitationStatusLabel = (status: string) => invitationStatuses[status]?.() ?? status
