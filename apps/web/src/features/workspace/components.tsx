import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Card,
  CardContent,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  useAppForm,
} from '@saas/ui'
import { type ReactNode, useEffect, useState } from 'react'
import { z } from 'zod'
import { m } from '../../paraglide/messages.js'
import { FormAlert } from '../auth/auth-layout.tsx'
import { actionResult, activateWorkspace, workspaceAction } from './client.ts'
import { invitationStatusLabel, workspaceRoleLabel } from './labels.ts'
import type { getWorkspacePage } from './workspace.functions.ts'

export type WorkspacePage = Awaited<ReturnType<typeof getWorkspacePage>>
export function HydratedControls({ children }: { children: ReactNode }) {
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => setHydrated(true), [])
  return (
    <fieldset disabled={!hydrated} className="grid min-w-0 gap-4">
      {children}
    </fieldset>
  )
}

export function WorkspaceSwitcher({ page }: { page: WorkspacePage }) {
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const spaces = page.spaces.map((space) => ({
    ...space,
    label: space.isPersonal ? m.workspace_switch_personal({ name: space.name }) : space.name,
  }))
  const currentSpace = spaces.find((space) => space.id === page.workspace.id)
  if (!page.multiTenant) return null
  return (
    <HydratedControls>
      <Label htmlFor="workspace-switcher">{m.workspace_switch_label()}</Label>
      <Select
        value={currentSpace?.id ?? ''}
        disabled={pending}
        onValueChange={async (value) => {
          const space = spaces.find((s) => s.id === value)
          if (!space) return
          setPending(true)
          setError(null)
          try {
            await activateWorkspace(space)
          } catch (e) {
            setError(e instanceof Error ? e.message : m.app_shell_switch_failed())
            setPending(false)
          }
        }}
      >
        <SelectTrigger
          id="workspace-switcher"
          className="w-full"
          placeholder={m.workspace_switch_label()}
          valueLabel={currentSpace?.label}
        />
        <SelectContent>
          {spaces.map((space, index) => (
            <SelectItem key={space.id} index={index} value={space.id}>
              {space.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <FormAlert message={error} />
      <CreateTeam />
    </HydratedControls>
  )
}

function CreateTeam() {
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const form = useAppForm({
    defaultValues: { name: '', slug: '' },
    validators: {
      onSubmit: z.object({
        name: z.string().trim().min(1).max(100),
        slug: z
          .string()
          .min(3)
          .max(64)
          .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
      }),
    },
    onSubmit: async ({ value }) => {
      setError(null)
      try {
        const team = await workspaceAction(
          'create',
          value,
          z.object({ id: z.string(), slug: z.string() }),
        )
        await activateWorkspace(team)
      } catch (e) {
        setError(e instanceof Error ? e.message : m.workspace_create_failed())
      }
    },
  })
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(!open)}>
        {m.workspace_create_team()}
      </Button>
      {open ? (
        <form.AppForm>
          <form.Form aria-label={m.workspace_create_team()}>
            <FormAlert message={error} />
            <form.AppField name="name">
              {(field) => <field.TextField label={m.workspace_create_name()} />}
            </form.AppField>
            <form.AppField name="slug">
              {(field) => (
                <field.TextField
                  label={m.workspace_create_url()}
                  description={m.workspace_create_url_hint()}
                />
              )}
            </form.AppField>
            <form.SubmitButton pendingLabel={m.workspace_create_pending()}>
              {m.workspace_create_submit()}
            </form.SubmitButton>
          </form.Form>
        </form.AppForm>
      ) : null}
    </>
  )
}

// 角色名在渲染时取文案，避免模块加载时固定成默认语言
const memberRoles = () =>
  ['member', 'admin'].map((value) => ({ value, label: workspaceRoleLabel(value) }))

type ConfirmationTarget = {
  action: 'remove' | 'transfer'
  item: WorkspacePage['members'][number]
}

export function WorkspaceSettings({ page }: { page: WorkspacePage }) {
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('member')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [confirmTarget, setConfirmTarget] = useState<ConfirmationTarget | null>(null)
  const roleOptions = memberRoles()
  const invitationRole = roleOptions.find((option) => option.value === role)
  const confirmCopy =
    confirmTarget?.action === 'transfer'
      ? {
          title: m.workspace_transfer_confirm_title(),
          description: m.workspace_transfer_confirm_description({ name: confirmTarget.item.name }),
          action: m.workspace_transfer_action(),
          variant: 'default' as const,
        }
      : {
          title: m.workspace_remove_confirm_title(),
          description: m.workspace_remove_confirm_description({
            name: confirmTarget?.item.name ?? '',
          }),
          action: m.workspace_remove_action(),
          variant: 'destructive' as const,
        }
  const seatsFull = page.maxSeats !== null && page.memberCount >= page.maxSeats
  async function run(action: string, body: object) {
    setPending(true)
    setError(null)
    try {
      await workspaceAction(action, { organizationId: page.workspace.id, ...body }, actionResult)
      window.location.reload()
    } catch (e) {
      setError(e instanceof Error ? e.message : m.workspace_update_failed())
      setPending(false)
    }
  }
  async function confirmAction() {
    if (!confirmTarget || pending) return
    const { action, item } = confirmTarget
    if (action === 'remove') await run('remove-member', { memberIdOrEmail: item.id })
    else await run('transfer-owner', { memberId: item.id })
    setConfirmOpen(false)
  }
  return (
    <Card>
      {/* 页面标题 h1 由侧边栏布局的顶部条或顶部布局的页面标题给出，卡片不再重复 */}
      <CardContent className="grid gap-6">
        <p>
          {m.workspace_seats({
            used: page.memberCount,
            limit: page.maxSeats ?? m.workspace_seats_unlimited(),
          })}
        </p>
        {seatsFull ? (
          <p role="status">
            {page.memberCount > (page.maxSeats ?? 0)
              ? m.workspace_seats_exceeded()
              : m.workspace_seats_full()}
          </p>
        ) : null}
        {page.readOnly ? <p role="status">{m.app_readonly()}</p> : null}
        <FormAlert message={error} />
        <HydratedControls>
          <fieldset disabled={pending} className="grid gap-6">
            {page.canManage ? (
              <form
                aria-label={m.workspace_invite_form()}
                onSubmit={(event) => {
                  event.preventDefault()
                  void run('invite-member', { email, role })
                }}
                className="grid gap-3"
              >
                <Label htmlFor="invite-email">{m.workspace_invite_email()}</Label>
                <Input
                  id="invite-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
                <Label htmlFor="invite-role">{m.workspace_invite_role()}</Label>
                <Select
                  value={invitationRole?.value ?? ''}
                  disabled={pending}
                  onValueChange={setRole}
                >
                  <SelectTrigger
                    id="invite-role"
                    className="w-full"
                    placeholder={m.workspace_invite_role()}
                    valueLabel={invitationRole?.label}
                  />
                  <SelectContent>
                    {roleOptions.map((option, index) => (
                      <SelectItem key={option.value} index={index} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button type="submit" disabled={seatsFull}>
                  {m.workspace_invite_submit()}
                </Button>
              </form>
            ) : null}
            <h2 className="font-semibold">{m.workspace_members()}</h2>
            <ul className="grid gap-4">
              {page.members.map((member) => {
                const selectedRole = roleOptions.find((option) => option.value === member.role)
                return (
                  <li key={member.id} className="flex flex-wrap items-center gap-3">
                    <span>
                      {member.name} ({member.email}) · {workspaceRoleLabel(member.role)}
                    </span>
                    {page.canManage && member.role !== 'owner' ? (
                      <>
                        <Label htmlFor={`role-${member.id}`}>
                          {m.workspace_member_role({ name: member.name })}
                        </Label>
                        <Select
                          value={selectedRole?.value ?? ''}
                          disabled={pending}
                          onValueChange={(value) =>
                            void run('update-member-role', { memberId: member.id, role: value })
                          }
                        >
                          <SelectTrigger
                            id={`role-${member.id}`}
                            className="w-full"
                            placeholder={m.workspace_member_role({ name: member.name })}
                            valueLabel={selectedRole?.label}
                          />
                          <SelectContent>
                            {roleOptions.map((option, index) => (
                              <SelectItem key={option.value} index={index} value={option.value}>
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Button
                          variant="outline"
                          onClick={() => {
                            setConfirmTarget({ action: 'remove', item: member })
                            setConfirmOpen(true)
                          }}
                        >
                          {m.workspace_remove_action()}
                        </Button>
                        {page.role === 'owner' ? (
                          <Button
                            variant="outline"
                            onClick={() => {
                              setConfirmTarget({ action: 'transfer', item: member })
                              setConfirmOpen(true)
                            }}
                          >
                            {m.workspace_transfer_action()}
                          </Button>
                        ) : null}
                      </>
                    ) : null}
                  </li>
                )
              })}
            </ul>
            {!page.workspace.isPersonal && page.invitations.length ? (
              <>
                <h2 className="font-semibold">{m.workspace_invitations()}</h2>
                <ul className="grid gap-3">
                  {page.invitations.map((i) => (
                    <li key={i.id}>
                      {i.email} · {i.role ? `${workspaceRoleLabel(i.role)} · ` : null}
                      {invitationStatusLabel(i.status)} ·{' '}
                      {m.workspace_invitation_expires({
                        date: new Date(i.expiresAt).toISOString().slice(0, 10),
                      })}{' '}
                      {page.canManage && i.status === 'pending' ? (
                        <Button
                          variant="outline"
                          onClick={() => void run('cancel-invitation', { invitationId: i.id })}
                        >
                          {m.workspace_invitation_revoke()}
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </fieldset>
        </HydratedControls>
      </CardContent>
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!pending) setConfirmOpen(open)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmCopy.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirmCopy.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>{m.common_cancel()}</AlertDialogCancel>
            <AlertDialogAction
              variant={confirmCopy.variant}
              loading={pending}
              onClick={(event) => {
                event.preventDefault()
                void confirmAction()
              }}
            >
              {confirmCopy.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  )
}
