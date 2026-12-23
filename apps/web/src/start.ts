import { createCsrfMiddleware, createMiddleware, createStart } from '@tanstack/react-start'

const sentryErrors = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  try {
    return await next()
  } catch (error) {
    const { captureServerError } = await import('./server/sentry.ts')
    captureServerError(error)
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
  // 提供自定义 Start 配置后框架不再补默认 CSRF，保留原有 server function 同源保护。
  requestMiddleware: [
    createCsrfMiddleware({ filter: (context) => context.handlerType === 'serverFn' }),
    sentryRequests,
    serverFnGuard,
  ],
  functionMiddleware: [sentryErrors],
  serverFns: {
    // 带令牌的页面把来源收紧到只剩域名（features/analytics/head.ts）；同源的服务端函数仍要完整来源，
    // 才能按来源页判断语言（features/i18n/preference.ts 的 languageUrl）
    fetch: (input, init) =>
      fetch(input, { ...init, referrerPolicy: 'strict-origin-when-cross-origin' }),
  },
}))
