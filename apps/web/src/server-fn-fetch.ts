import { isTokenAddress, sharePath } from '@saas/shared/route-path'

/**
 * 浏览器调用服务端函数的请求。全站来源策略只带域名（security-headers.ts），这里单独带上同源的来源页地址：服务端按来源页的路径
 * 判断语言与是否后台页（features/i18n/preference.ts 的 languageUrl）。来源页地址带令牌（重置密码、邀请、分享页等）时
 * 只给路径，分享页路径里的令牌也去掉：来源地址可能进访问日志。
 */
export const serverFnFetch: typeof fetch = (input, init) => {
  const { pathname, search } = window.location
  return fetch(input, {
    ...init,
    referrerPolicy: 'strict-origin-when-cross-origin',
    ...(isTokenAddress(pathname, search) && { referrer: sharePath(pathname) ?? pathname }),
  })
}
