import { createIsomorphicFn } from '@tanstack/react-start'
import { adminRequestNow } from './request-time.server.ts'

/**
 * 服务端：本次后台请求固定下来的参照时刻（请求存储里只取一次）；浏览器端没有请求存储，返回 undefined，
 * 由 time.ts 用随后台布局数据传来的同一时刻。
 */
export const serverReferenceNow = createIsomorphicFn()
  .server((): number | undefined => adminRequestNow())
  .client((): number | undefined => undefined)
