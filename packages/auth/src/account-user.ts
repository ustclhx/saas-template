/**
 * 旧标签页换号保护：帐户页等「写当前用户自己」的请求带上页面加载时的用户 id，服务端核对与当前会话用户一致。
 * 另一个标签页换成别的账号登录后，旧标签页的会话 Cookie 已是新账号的，不核对就会把旧页面上的修改写进新账号。
 * 本文件不依赖任何模块，浏览器代码经 `@saas/auth/account-user` 引入。
 * - Better Auth 接口：请求头 ACCOUNT_USER_HEADER，由 account-user-guard.ts 核对；
 * - 应用的 server function：入参 accountUserId，由 apps/web 的 assertAccountUser 核对。
 * 不一致时返回 409，错误码 ACCOUNT_SWITCHED，前端提示刷新页面。
 */
export const ACCOUNT_USER_HEADER = 'x-saas-account-user'
export const ACCOUNT_SWITCHED = 'ACCOUNT_SWITCHED'
