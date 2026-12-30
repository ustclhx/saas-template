import { useHydrated } from '@tanstack/react-router'
import { useMemo } from 'react'
import { type AuthUiOptions, type LastLoginMethod, parseLastLoginMethod } from './options.ts'
import { invitationDestination } from './sign-in-destination.ts'

/**
 * 登录页里因访客而异的两项：上次使用的登录方式与地址里的 `?error=`。
 * 动态页的 HTML 里就有；预渲染页对所有访客相同，等水合完成再读，否则首次渲染与静态 HTML 对不上。
 * 表单也在水合后才可用（auth-layout.tsx），之后取值不再变化，访客开始输入后不会切换登录方式。
 */
export function useVisitorHints(
  { lastMethod }: Pick<AuthUiOptions, 'lastMethod'>,
  error: string | undefined,
): { lastMethod: LastLoginMethod | null; error: string | undefined } {
  const hydrated = useHydrated()
  const prerendered = lastMethod === undefined
  const fromCookie = useMemo(
    () => (prerendered && hydrated ? parseLastLoginMethod(document.cookie) : null),
    [prerendered, hydrated],
  )
  return {
    lastMethod: lastMethod ?? fromCookie,
    error: prerendered && !hydrated ? undefined : error,
  }
}

/**
 * 登录、注册、忘记密码几页互相跳转的链接要带的参数：地址里有合格的空间邀请时把它带到另一页，否则不带。
 * 其他登录后去处不带：新账号打不开别人空间里的页面，注册后照常去默认页。
 * 预渲染页同样等水合完成再读。
 */
export function useInvitationSearch(
  { lastMethod }: Pick<AuthUiOptions, 'lastMethod'>,
  redirect: string | undefined,
): { redirect?: string } {
  const hydrated = useHydrated()
  if (lastMethod === undefined && !hydrated) return {}
  return invitationSearch(redirect)
}

/** 每次都由服务端渲染的认证页（验证邮箱结果页、重置密码页）直接用这个 */
export function invitationSearch(redirect: string | undefined): { redirect?: string } {
  const invitation = invitationDestination(redirect)
  return invitation ? { redirect: invitation } : {}
}
