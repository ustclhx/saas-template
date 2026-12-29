import { AppError, INTERNAL_ERROR_CODE } from '@saas/shared'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  notFound,
  Outlet,
  redirect,
} from '@tanstack/react-router'
import {
  createRequestHandler,
  RouterServer,
  renderRouterToStream,
} from '@tanstack/react-router/ssr/server'
import { APIError } from 'better-auth/api'
import { Suspense } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ADMIN_UNAVAILABLE } from '../features/admin/unavailable.ts'

vi.mock('./sentry.ts', () => ({ captureServerError: vi.fn() }))

import { startInstance } from '../start.ts'
import { type internalErrors, toThrownError } from './public-error.ts'

const PRIVATE = 'private-fixture-value'
/** 与数据库驱动的查询异常同形：说明文字、参数与 cause 都带内部内容 */
const queryError = () =>
  Object.assign(new Error(`Failed query: select ${PRIVATE}`, { cause: new Error(PRIVATE) }), {
    query: `select ${PRIVATE}`,
    params: [PRIVATE],
  })

const unknownErrors: [string, () => unknown][] = [
  ['未知异常', queryError],
  ['TypeError', () => new TypeError(PRIVATE)],
  ['不公开的 AppError', () => new AppError('PRIVATE_CODE', PRIVATE, { expose: false })],
  ['AggregateError', () => new AggregateError([queryError()], PRIVATE)],
  ['Better Auth 的 5xx', () => new APIError('INTERNAL_SERVER_ERROR', { message: PRIVATE })],
  ['没有错误码的 APIError', () => Object.assign(new Error(PRIVATE), { name: 'APIError' })],
  ['函数内部的 ZodError', () => z.object({ a: z.string() }).safeParse({ a: 1 }).error],
  ['字符串', () => PRIVATE],
  ['普通对象', () => ({ message: PRIVATE })],
]

/** 按注册到 Start 的适配器走一遍：交给浏览器的内容与浏览器还原出的错误；没有适配器接手时返回 undefined */
async function exit(thrown: unknown) {
  const { serializationAdapters = [] } = await startInstance.getOptions()
  const error = toThrownError(thrown)
  const adapter = (serializationAdapters as readonly (typeof internalErrors)[]).find((item) =>
    item.test(error),
  )
  if (!adapter) return undefined
  const sent = adapter.toSerializable(error as Error) as string | null
  return { sent, restored: adapter.fromSerializable(sent) }
}

it.each(unknownErrors)('%s 换成固定的错误码与文字', async (_, create) => {
  const result = await exit(create())
  expect(result?.sent).toBeNull()
  expect(result?.restored).toMatchObject({ code: INTERNAL_ERROR_CODE, message: 'Internal error' })
  expect(result?.restored.cause).toBeUndefined()
})

it('有意公开的错误不经过适配器，仍由框架原样传 message', async () => {
  for (const error of [
    new AppError('RATE_LIMITED', 'Try later', { status: 429, cause: queryError() }),
    new AppError('CACHE_UNAVAILABLE', 'Cache is unavailable', { status: 503 }),
    APIError.from('CONFLICT', { code: 'ACCOUNT_SWITCHED', message: 'Switched' }),
    new Error(ADMIN_UNAVAILABLE),
  ])
    expect(await exit(error)).toBeUndefined()
})

it('跳转、404 与 Response 原样返回', () => {
  for (const value of [redirect({ href: '/login' }), notFound(), new Response('x')])
    expect(toThrownError(value)).toBe(value)
})

it('入参校验错误保留错误码与位置，不回显提交的内容', async () => {
  const schema = z.strictObject({
    slug: z.string(),
    note: z.string().refine(() => false, { error: (issue) => `bad ${String(issue.input)}` }),
  })
  const { error } = schema.safeParse({ slug: 1, note: PRIVATE, [PRIVATE]: 1 })
  // 框架的 execValidator 就是这样包装的
  const result = await exit(new Error(JSON.stringify(error?.issues, undefined, 2)))
  expect(result?.sent).not.toContain(PRIVATE)
  expect(JSON.parse(result?.restored.message ?? '')).toEqual([
    { code: 'invalid_type', path: ['slug'], message: 'INVALID_INPUT' },
    { code: 'custom', path: ['note'], message: 'INVALID_INPUT' },
    { code: 'unrecognized_keys', path: [], message: 'INVALID_INPUT' },
  ])
})

/** 用框架真实的渲染与水合流程输出一页 */
async function html(options: { loader?: () => unknown; beforeLoad?: () => void }) {
  const { serializationAdapters = [] } = await startInstance.getOptions()
  const handler = createRequestHandler({
    request: new Request('http://localhost/'),
    createRouter: () => {
      const root = createRootRoute({
        component: () => (
          <Suspense>
            <Outlet />
          </Suspense>
        ),
        errorComponent: () => <p>failed</p>,
      })
      const index = createRoute({
        getParentRoute: () => root,
        path: '/',
        component: () => <p>page</p>,
        errorComponent: () => <p>failed</p>,
        ...options,
      } as Parameters<typeof createRoute>[0])
      const router = createRouter({
        routeTree: root.addChildren([index as never]),
        history: createMemoryHistory({ initialEntries: ['/'] }),
      })
      // 与 createStartHandler 相同：适配器在创建之后经 update 交给路由器
      router.update({ ...router.options, ...{ serializationAdapters } } as never)
      return router
    },
  })
  const response = await handler(({ request, router, responseHeaders }) =>
    renderRouterToStream({
      request,
      router,
      responseHeaders,
      children: <RouterServer router={router} />,
    }),
  )
  return response.text()
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

it('页面数据读取、进入前检查与延迟数据失败时，HTML 里没有原文', async () => {
  const fail = () => {
    throw queryError()
  }
  const pages = await Promise.all([
    html({ loader: fail }),
    html({ beforeLoad: fail }),
    html({ loader: () => ({ later: Promise.reject(queryError()) }) }),
  ])
  expect(pages[0]).toContain('failed')
  expect(pages[1]).toContain('failed')
  expect(pages[2]).toContain('page')
  for (const page of pages) {
    expect(page).toContain('internal-error')
    expect(page).not.toContain(PRIVATE)
    expect(page).not.toContain('Failed query')
  }
})

it('公开的错误在 HTML 里仍带原来的 message', async () => {
  const page = await html({
    loader: () => {
      throw new AppError('PLAN_GONE', 'Plan is gone', { status: 410 })
    },
  })
  expect(page).toContain('Plan is gone')
})
