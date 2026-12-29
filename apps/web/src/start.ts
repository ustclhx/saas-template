import { AppError } from '@saas/shared'
import { createCsrfMiddleware, createMiddleware, createStart } from '@tanstack/react-start'
import { serverErrors } from './server/public-error.ts'

const sentryErrors = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  try {
    return await next()
  } catch (error) {
    const { captureServerError } = await import('./server/sentry.ts')
    captureServerError(error)
    const { toThrownError } = await import('./server/public-error.ts')
    throw toThrownError(error)
  }
})

/**
 * 函数抛错时框架默认仍回 HTTP 200，错误放在响应体里；限流计数等依赖不可用时的 503 在这里写回状态码，错误本身照常往外抛。
 * 只影响直接调用函数的请求：页面渲染时的状态由渲染结果决定。
 */
const keepUnavailable = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  try {
    return await next()
  } catch (error) {
    if (error instanceof AppError && error.status === 503) {
      const { setResponseStatus } = await import('@tanstack/react-start/server')
      setResponseStatus(503)
    }
    throw error
  }
})

const sentryRequests = createMiddleware().server(async ({ next }) => {
  try {
    return await next()
  } catch (error) {
    const { captureServerError } = await import('./server/sentry.ts')
    captureServerError(error)
    throw error
  }
})

// 放在请求中间件最后，紧贴框架的函数处理（server/server-fn-guard.ts）
const serverFnGuard = createMiddleware().server(async ({ next, handlerType }) => {
  if (handlerType !== 'serverFn') return next()
  const { guardServerFnCall } = await import('./server/server-fn-guard.ts')
  return guardServerFnCall(next)
})

export const startInstance = createStart(() => ({
  // 未知错误交给浏览器前统一换成固定错误（server/public-error.ts）
  serializationAdapters: [serverErrors],
  // 提供自定义 Start 配置后框架不再补默认 CSRF，保留原有 server function 同源保护。
  requestMiddleware: [
    createCsrfMiddleware({ filter: (context) => context.handlerType === 'serverFn' }),
    sentryRequests,
    serverFnGuard,
  ],
  functionMiddleware: [sentryErrors, keepUnavailable],
  serverFns: {
    // 全站来源策略只带域名（security-headers.ts）；服务端函数按来源页判断语言（features/i18n/preference.ts 的
    // languageUrl），浏览器端的调用都经过这里，单独要求完整的同源来源
    fetch: (input, init) =>
      fetch(input, { ...init, referrerPolicy: 'strict-origin-when-cross-origin' }),
  },
}))
