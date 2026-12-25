// 放进主 Worker 的副本里，先于产品代码加载：记录每个请求对外的调用。只在本机统计时使用。
import { AsyncLocalStorage } from 'node:async_hooks'

export const requests = new AsyncLocalStorage()
let events = []
export const record = (event) => events.push(event)
export const drain = () => {
  const all = events
  events = []
  return all
}

const responses = new Map()
/** 登记一个请求，返回「正文已发完」时要调用的函数 */
export function responding(request) {
  const { promise, resolve } = Promise.withResolvers()
  responses.set(request, promise)
  return () => {
    responses.delete(request)
    resolve()
  }
}
/** 交给后台的工作等所属请求的正文发完再开始（background.mjs 改写的调用处用它） */
globalThis.__afterResponse = async (start) => {
  await responses.get(requests.getStore())
  return start()
}

/** 记录一次异步调用的起止；`request` 为发起它的请求编号 */
export function timed(request, kind, name, call) {
  const start = Date.now()
  const done = () => record({ request, kind, name, start, end: Date.now() })
  const result = call()
  if (typeof result?.then !== 'function') return result
  return result.then(
    (value) => {
      done()
      return value
    },
    (error) => {
      done()
      throw error
    },
  )
}

const original = globalThis.fetch
// 本机的假模型照常访问；人机验证固定答通过；其余一律拦下并记录，不连外部服务
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  return timed(requests.getStore(), 'external', url.host + url.pathname, async () => {
    if (url.hostname === '127.0.0.1') return original(input, init)
    if (url.pathname.endsWith('/siteverify'))
      return Response.json({ success: true, hostname: 'localhost' })
    return new Response('blocked', { status: 599 })
  })
}
