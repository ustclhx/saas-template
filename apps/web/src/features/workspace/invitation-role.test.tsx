import { renderToString } from 'react-dom/server'
import { expect, it } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { WorkspaceSettings } from './components.tsx'

const render = (role: string | null) =>
  renderToString(
    <WorkspaceSettings
      page={
        {
          role: 'owner',
          readOnly: false,
          canManage: true,
          maxSeats: null,
          memberCount: 1,
          members: [],
          workspace: { id: 'w', name: 'Team One', slug: 'team-one', isPersonal: false },
          user: { id: 'u' },
          invitations: [
            { id: 'i', email: 'a@x.test', role, status: 'pending', expiresAt: new Date(0) },
          ],
        } as unknown as Parameters<typeof WorkspaceSettings>[0]['page']
      }
    />,
  ).replace(/<!-- -->/g, '')

it('邀请没有角色时不显示角色，不冒充「成员」（接受时服务端会拒绝空角色）', () => {
  expect(render('admin')).toContain(
    `a@x.test · ${m.workspace_role_admin()} · ${m.workspace_invitation_pending()}`,
  )
  expect(render(null)).toContain(`a@x.test · ${m.workspace_invitation_pending()}`)
})
