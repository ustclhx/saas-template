import { getLogContext } from '@saas/shared/log'
import type { WebRuntime } from '../server/runtime.ts'
import { captureNodeError, type NodeWebObserver } from './observer-context.ts'

// 资源由 HTTP 入口创建，经 Nitro 时只有原始 Request 会原样传到 SSR，运行资源挂在它上面显式交接。
const key = Symbol.for('saas.web.runtime')
type RuntimeRequest = Request & { [key]?: WebRuntime }

export function attachWebRuntime(request: Request, runtime: WebRuntime) {
  ;(request as RuntimeRequest)[key] = runtime
}

export function requestWebRuntime(request: Request): WebRuntime {
  const runtime = (request as RuntimeRequest)[key]
  if (!runtime) throw new Error('Missing Node request runtime')
  const observer = runtime.observability as
    | Pick<NodeWebObserver, 'enabled' | 'captureError'>
    | undefined
  if (!observer) return runtime
  // 复制属性描述符保留惰性 getter 和 own/enumerable，文件 handler 的依赖展开才能保留 db/auth。
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(runtime),
      observability: {
        enumerable: true,
        value: {
          enabled: observer.enabled,
          captureError: (error: unknown) => captureNodeError(observer, error, getLogContext()),
        },
      },
    },
  ) as WebRuntime
}
