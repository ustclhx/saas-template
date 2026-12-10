import {
  cn,
  DropdownContent,
  DropdownLabel,
  DropdownMenu,
  DropdownSeparator,
  DropdownTrigger,
  MenuItem,
} from '@saas/ui'
import { LogOut, User } from '@saas/ui/icons'
import { Link } from '@tanstack/react-router'
import { type ReactElement, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { signOut as signOutClient } from '../auth/auth-client.ts'
import type { WorkspacePage } from '../workspace/components.tsx'

/** 名称首字（头像占位） */
export function initial(name: string) {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?'
}

export interface AccountTriggerProps {
  /** 触发按钮的无障碍名称（含用户名） */
  readonly label: string
  readonly displayName: string
  readonly initial: string
}

/**
 * 应用区的个人菜单（个人资料与安全 + 退出登录），各布局共用；布局只决定触发按钮的样子与弹出方向。
 * 每种布局都必须渲染它，否则该布局下用户无法退出登录（layouts.test.tsx 守护）。
 */
export function AccountMenu({
  user,
  side,
  align,
  renderTrigger,
  errorClassName,
}: {
  user: WorkspacePage['user']
  side: 'top' | 'bottom'
  align: 'start' | 'end'
  renderTrigger: (props: AccountTriggerProps) => ReactElement
  /** 退出失败提示的位置（布局按自己的排版决定，如顶部布局另起一行） */
  errorClassName?: string
}) {
  const [error, setError] = useState('')
  const displayName = user.name || user.email
  async function signOut() {
    setError('')
    try {
      const result = await signOutClient()
      if (result.error) throw new Error(result.error.message)
      window.location.assign('/login')
    } catch {
      setError(m.app_shell_sign_out_failed())
    }
  }
  return (
    <>
      <DropdownMenu>
        <DropdownTrigger
          render={renderTrigger({
            label: m.app_shell_account_menu({ name: displayName }),
            displayName,
            initial: initial(displayName),
          })}
        />
        <DropdownContent side={side} align={align}>
          <DropdownLabel>{user.email}</DropdownLabel>
          <MenuItem
            index={0}
            icon={User}
            label={m.app_shell_account_settings()}
            render={<Link to="/account" />}
          />
          <DropdownSeparator />
          <MenuItem
            index={1}
            icon={LogOut}
            label={m.app_shell_sign_out()}
            onSelect={() => void signOut()}
          />
        </DropdownContent>
      </DropdownMenu>
      {error ? (
        <p role="alert" className={cn('text-caption text-destructive', errorClassName)}>
          {error}
        </p>
      ) : null}
    </>
  )
}
