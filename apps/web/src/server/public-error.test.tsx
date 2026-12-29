import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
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
import { createServerFn } from '@tanstack/react-start'
import { APIError } from 'better-auth/api'
import { Suspense } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { ADMIN_UNAVAILABLE } from '../features/admin/unavailable.ts'

vi.mock('./sentry.ts', () => ({ captureServerError: vi.fn() }))

import { startInstance } from '../start.ts'
import {
  INVALID_INPUT_CODE,
  isInternalError,
  type serverErrors,
  toThrownError,
} from './public-error.ts'

const PRIVATE = 'fixture-value'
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
]

/** 按注册到 Start 的适配器走一遍；没有适配器接手时返回 undefined */
async function exit(error: unknown) {
  const { serializationAdapters = [] } = await startInstance.getOptions()
  const adapter = (serializationAdapters as readonly (typeof serverErrors)[]).find((item) =>
    item.test(error),
  )
  if (!adapter) return undefined
  const sent = adapter.toSerializable(error as Error) as Parameters<
    typeof adapter.fromSerializable
  >[0]
  return { sent: JSON.stringify(sent), restored: adapter.fromSerializable(sent) }
}

it.each(unknownErrors)('%s 换成固定的错误码与文字', async (_, create) => {
  const result = await exit(create())
  expect(JSON.parse(result?.sent ?? '')).toEqual({
    code: INTERNAL_ERROR_CODE,
    message: INTERNAL_ERROR_CODE,
  })
  expect(isInternalError(result?.restored)).toBe(true)
})

it('有意公开的错误带错误码、说明与公开详情', async () => {
  const cases: [Error, object][] = [
    [
      new AppError('RATE_LIMITED', 'Try later', {
        status: 429,
        cause: queryError(),
        details: { inner: PRIVATE },
        publicDetails: { retryAfter: 60 },
      }),
      { code: 'RATE_LIMITED', message: 'Try later', details: { retryAfter: 60 } },
    ],
    [
      new AppError('CACHE_UNAVAILABLE', 'Cache is unavailable', { status: 503 }),
      { code: 'CACHE_UNAVAILABLE', message: 'Cache is unavailable' },
    ],
    [
      APIError.from('CONFLICT', { code: 'ACCOUNT_SWITCHED', message: 'Switched' }),
      { code: 'ACCOUNT_SWITCHED', message: 'Switched' },
    ],
    [new Error(ADMIN_UNAVAILABLE), { message: ADMIN_UNAVAILABLE }],
  ]
  for (const [error, expected] of cases) {
    const result = await exit(error)
    expect(result?.restored).toMatchObject(expected)
    expect(result?.sent).not.toContain(PRIVATE)
    expect(isInternalError(result?.restored)).toBe(false)
  }
})

// 框架按 pnpm 布局取 react-start 实际使用的同一份模块
const sibling = (dir: string, name: string) => realpathSync(join(dirname(realpathSync(dir)), name))
const core = sibling('node_modules/@tanstack/react-start', 'start-client-core')
const load = (dir: string, file: string) => import(pathToFileURL(join(dir, file)).href)

/** 经全局函数中间件执行一个抛出 `thrown` 的函数，再按框架的序列化往返一次，返回浏览器收到的内容 */
async function call(thrown: unknown) {
  const [{ runWithStartContext }, { getDefaultSerovalPlugins }, seroval] = await Promise.all([
    load(sibling(core, 'start-storage-context'), 'dist/esm/index.js'),
    load(core, 'dist/esm/getDefaultSerovalPlugins.js'),
    load(sibling(core, '../seroval'), 'dist/index.js'),
  ])
  const startOptions = await startInstance.getOptions()
  const run = async () => {
    throw thrown
  }
  const fn = (
    createServerFn().handler as unknown as (
      extracted: () => void,
      run: () => Promise<never>,
    ) => {
      __executeServer(options: object): Promise<{ error?: unknown }>
    }
  )(() => {}, run)
  const context = {
    request: new Request('http://localhost/_serverFn'),
    contextAfterGlobalMiddlewares: {},
    startOptions,
  }
  return runWithStartContext(context, async () => {
    const plugins = getDefaultSerovalPlugins()
    const { error } = await fn.__executeServer({ data: undefined, context: {} })
    const sent = JSON.stringify(await seroval.toCrossJSONAsync({ error }, { plugins }))
    const { error: received } = seroval.fromCrossJSON(JSON.parse(sent), {
      plugins,
      refs: new Map(),
    })
    return { sent, received }
  })
}

it('函数抛出未知错误或不是 Error 的值时返回固定错误，公开的业务错误带错误码与详情', async () => {
  for (const thrown of [queryError(), PRIVATE, { code: 'X', message: PRIVATE }]) {
    const unknown = await call(thrown)
    expect(unknown.sent).not.toContain(PRIVATE)
    expect(isInternalError(unknown.received)).toBe(true)
  }
  const known = await call(
    new AppError('INSUFFICIENT_CREDITS', 'fixture business message', {
      status: 402,
      publicDetails: { availableCredits: 1 },
    }),
  )
  expect(known.received).toBeInstanceOf(Error)
  expect(known.received).toMatchObject({
    code: 'INSUFFICIENT_CREDITS',
    message: 'fixture business message',
    details: { availableCredits: 1 },
  })
})

it('跳转、404 与 Response 不换成固定错误', async () => {
  for (const value of [redirect({ href: '/login' }), notFound(), new Response('x')]) {
    expect(toThrownError(value)).toBe(value)
    expect(await exit(value)).toBeUndefined()
  }
})

it('入参校验错误只交固定的错误码', async () => {
  const schema = z.strictObject({
    slug: z.string(),
    note: z.string().refine(() => false, { error: (issue) => `bad ${String(issue.input)}` }),
  })
  const { error } = schema.safeParse({ slug: 1, note: PRIVATE, [PRIVATE]: 1 })
  // 框架的 execValidator 就是这样包装的
  const result = await exit(new Error(JSON.stringify(error?.issues, undefined, 2)))
  expect(result?.sent).not.toContain(PRIVATE)
  expect(result?.restored).toMatchObject({ code: INVALID_INPUT_CODE, message: INVALID_INPUT_CODE })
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

it('页面数据读取、进入前检查与延迟数据失败时返回固定错误', async () => {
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
    expect(page).toContain(INTERNAL_ERROR_CODE)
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
