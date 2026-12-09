// 后台鉴权读不出（数据库或认证存储暂时连不上）时的标记：鉴权保持闭合，不渲染后台内容，
// 站点兜底错误页按它改说「服务暂时不可用」（可重试），SSR 入口据此返回 503（server/render.ts）。本文件只有常量与判断，不引用文案和服务端模块，
// 站点错误页引用它不增加首页包体（check-admin-copy、check-home-bundle）。

/** 后台路由 beforeLoad 抛出的错误消息 */
export const ADMIN_UNAVAILABLE = 'ADMIN_UNAVAILABLE'

export function isAdminUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message === ADMIN_UNAVAILABLE
}
