import { createMiddleware } from '@tanstack/react-start'

/** 公开读取的请求头：浏览器调用声明了 publicRead 的 server function 时带上（见 publicRead）。 */
export const PUBLIC_READ_HEADER = 'x-saas-public-read'

/**
 * 公开读取的声明：营销与分享页在浏览器里调用、结果与登录状态无关的 server function 挂上它。
 * 浏览器发请求时带 PUBLIC_READ_HEADER，语言中间件（features/i18n/request.server.ts）见到它且函数 ID 命中服务端登记时才不查实时会话取账号语言，
 * 语言取同源公开来源页地址的语言，没有可用的同源来源页才按语言 Cookie 或默认语言：语言识别不会为这些读取连接、唤醒数据库；函数自身是否读库由函数决定
 * （docs/runbooks/production-neon.md §4）。请求头由浏览器给出、可被伪造，服务端另按函数 ID 确认目标登记在
 * public-read-functions.ts（挂它的函数须同时登记，测试检查两边一致）；未登记的函数带了请求头也照常处理账号语言。
 * 它不参与任何鉴权；需要登录的函数不得挂它，鉴权仍由各函数自己读会话。
 */
export const publicRead = createMiddleware({ type: 'function' }).client(({ next }) =>
  next({ headers: { [PUBLIC_READ_HEADER]: '1' } }),
)
