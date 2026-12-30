import type { Locale } from '../../paraglide/runtime.js'
import { optionalUuid } from '../routing/search.ts'
import { invitationHref } from './login-href.ts'
import { invitationDestination } from './sign-in-destination.ts'

/** 错误码的写法：Better Auth 与第三方登录回来的都是单词加下划线或连字符 */
const ERROR_CODE = /^[\w-]{1,64}$/

/**
 * 认证页面切换语言时要带到另一种语言的参数，其余一律不带：
 * - 邀请页自己的编号，以及登录、注册、找回密码几页带着的邀请（换成新语言的邀请地址）；
 * - `error`：不带的话，验证失败的结果页会变成验证成功。只带错误码，写法不对的换成 UNKNOWN。
 * 重置密码的 `token` 有意不带：带上会让令牌再随一次页面请求进入访问日志。切换后按链接失效处理，可以重新申请，或后退回到原页。
 */
export function languageQuery(search: string, locale: Locale): string {
  const from = new URLSearchParams(search)
  const to = new URLSearchParams()
  const id = optionalUuid(from.get('id'))
  if (id) to.set('id', id)
  const invitation = invitationDestination(from.get('redirect'))
  if (invitation) to.set('redirect', invitationHref(locale, invitation.split('=')[1] ?? ''))
  const error = from.get('error')
  if (error) to.set('error', ERROR_CODE.test(error) ? error : 'UNKNOWN')
  const query = to.toString()
  return query && `?${query}`
}
