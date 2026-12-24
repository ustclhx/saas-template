// 主 Worker 副本的入口：产品代码原样执行，只在绑定外包一层计数（README 见 run.mjs 开头）。

import main from './index.js'
import { drain, record, requests, timed } from './rounds-recorder.js'

export * from './index.js'

let next = 0

/** 数据库连接带上请求编号（application_name），转发层据此把查询归到请求 */
const tagged = (binding, request) =>
  new Proxy(binding, {
    get(target, key) {
      const value = Reflect.get(target, key)
      if (key !== 'connectionString')
        return typeof value === 'function' ? value.bind(target) : value
      const url = new URL(value)
      url.searchParams.set('application_name', `request-${request}`)
      return url.href
    },
  })

const counted = (binding, name, request) =>
  new Proxy(binding, {
    get(target, key) {
      const value = Reflect.get(target, key)
      if (typeof value !== 'function') return value
      return (...args) => {
        const label =
          name === 'CACHE' ? `${String(key)} ${String(args[0])}` : `${name}.${String(key)}`
        return timed(request, name === 'CACHE' ? 'kv' : 'binding', label, () =>
          value.apply(target, args),
        )
      }
    },
  })

function countedEnv(env, request) {
  const wrapped = new Map()
  return new Proxy(env, {
    get(target, key) {
      const value = Reflect.get(target, key)
      if (typeof value !== 'object' || value === null || key === 'CF_VERSION_METADATA') return value
      if (!wrapped.has(key))
        wrapped.set(
          key,
          String(key).startsWith('HYPERDRIVE')
            ? tagged(value, request)
            : counted(value, key, request),
        )
      return wrapped.get(key)
    },
  })
}

/** 交出记录；带 clear 时另清空会话以外的缓存，模拟长时间没人访问 */
async function report(url, env) {
  if (url.searchParams.has('clear')) {
    const { keys } = await env.CACHE.list()
    for (const { name } of keys) if (name.includes(':')) await env.CACHE.delete(name)
  }
  return Response.json(drain())
}

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname === '/__rounds') return report(url, env)
    const id = ++next
    const event = { request: id, kind: 'request', name: `${request.method} ${url.pathname}` }
    event.start = Date.now()
    return requests.run(id, async () => {
      const response = await main.fetch(request, countedEnv(env, id), ctx)
      event.headers = Date.now()
      event.status = response.status
      const finish = () => record({ ...event, end: Date.now() })
      if (!response.body || response.status === 101) {
        finish()
        return response
      }
      const body = response.body.pipeThrough(new TransformStream({ flush: finish }))
      return new Response(body, response)
    })
  },
}
