import { createMiddleware } from '@tanstack/react-start'

/** 公开读取的请求头：浏览器调用声明了 publicRead 的 server function 时带上（见 publicRead）。 */
export const PUBLIC_READ_HEADER = 'x-saas-public-read'

/**
 * 公开读取的声明：营销与分享页在浏览器里调用、结果与登录状态无关的 server function 挂上它。
 * 浏览器发请求时带 PUBLIC_READ_HEADER，语言中间件（features/i18n/request.server.ts）见到它就不查实时会话取账号语言，
 * 按语言 Cookie 或默认语言继续：带会话的访客在公开页上触发的读取不会因此连接、唤醒数据库
 * （docs/runbooks/production-neon.md §4）。请求头由浏览器给出、可被伪造，它只决定这次响应的文字语言，
 * 不参与任何鉴权；需要登录的函数不得挂它，鉴权仍由各函数自己读会话。
 */
export const publicRead = createMiddleware({ type: 'function' }).client(({ next }) =>
  next({ headers: { [PUBLIC_READ_HEADER]: '1' } }),
)
