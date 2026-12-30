import { signInCallbackURL } from './sign-in-destination.ts'

/** 接口返回成功但还没有登录：`two-factor` 还要完成第二步，`no-session` 没有建立会话（如注册后须先验证邮箱） */
export type PendingSignIn = 'two-factor' | 'no-session'

/**
 * 登录、注册接口返回成功后的唯一出口：确实建立了会话才整页跳转（让服务端以新的会话 Cookie 渲染应用区），
 * 否则交给 `onPending`，调用方必须处理。账号开启两步验证时密码登录返回的是 `twoFactorRedirect` 而不是会话，
 * 客户端类型里看不出来，所以按返回内容判断。每处登录调用都经过这里，由 sign-in-outcome.test.ts 检查。
 * 单独成文件：sign-in-destination.ts 会进首页脚本，这里只有登录、注册页用到。
 */
export function finishSignIn(data: object, onPending: (pending: PendingSignIn) => void): void {
  if ('twoFactorRedirect' in data && data.twoFactorRedirect) onPending('two-factor')
  else if (!('token' in data) || !data.token) onPending('no-session')
  else window.location.assign(signInCallbackURL())
}
