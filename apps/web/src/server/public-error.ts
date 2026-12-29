// 服务端错误交给浏览器的统一出口：start.ts 把 internalErrors 注册为 Start 的序列化适配器。
// 服务端函数的响应、页面水合数据里的路由错误、延迟数据的失败都用同一组序列化插件，适配器排在框架自带的
// ShallowErrorPlugin（照抄 message）之前，因此不必在各函数、各页面分别处理。
// 有意公开的错误不经过适配器，仍由框架按原格式传 message；其余未知错误统一换成固定的错误码与文字。
import { AppError, INTERNAL_ERROR_CODE } from '@saas/shared'
import { createSerializationAdapter, isNotFound, isRedirect } from '@tanstack/react-router'
import { isAdminUnavailable } from '../features/admin/unavailable.ts'

const INTERNAL_ERROR_MESSAGE = 'Internal error'
const INVALID_INPUT_CODE = 'INVALID_INPUT'

/** Better Auth 的业务错误（4xx，带稳定错误码）；按结构判断，不把认证库带进浏览器包 */
function isAuthBusinessError(error: Error): boolean {
  const { statusCode, body } = error as { statusCode?: unknown; body?: { code?: unknown } | null }
  return (
    error.name === 'APIError' &&
    typeof statusCode === 'number' &&
    statusCode >= 400 &&
    statusCode < 500 &&
    typeof body?.code === 'string'
  )
}

/** 可以原样交给浏览器的错误：公开的 AppError、Better Auth 的业务错误、后台鉴权暂时读不出的固定标记 */
export function isPublicError(error: unknown): boolean {
  if (error instanceof AppError) return error.expose
  return isAdminUnavailable(error) || (error instanceof Error && isAuthBusinessError(error))
}

/**
 * 入参校验失败：框架把 schema 的 issues 写成 JSON 放进普通 Error 的 message（start-client-core 的 execValidator）。
 * 只留每一项的错误码与字段位置；说明文字、多余字段名等可能回显提交内容的部分去掉。函数内部自己抛出的 ZodError 不算。
 */
function inputIssues(error: Error): string | null {
  if (error.name !== 'Error' || !error.message.startsWith('[')) return null
  let issues: unknown
  try {
    issues = JSON.parse(error.message)
  } catch {
    return null
  }
  if (!Array.isArray(issues) || issues.length === 0) return null
  const safe: { code: string; path: unknown[]; message: string }[] = []
  for (const issue of issues as ({ code?: unknown; path?: unknown } | null)[]) {
    if (typeof issue?.code !== 'string' || !Array.isArray(issue.path)) return null
    safe.push({ code: issue.code, path: issue.path, message: INVALID_INPUT_CODE })
  }
  return JSON.stringify(safe, undefined, 2)
}

/** 只在服务端生效：浏览器构建里判断部分整段去掉，只留还原 */
export const internalErrors = createSerializationAdapter({
  key: 'internal-error',
  test: (value: unknown): value is Error =>
    import.meta.env.SSR && value instanceof Error && !isPublicError(value),
  toSerializable: (error): string | null => (import.meta.env.SSR ? inputIssues(error) : null),
  // 带 code 的就是经过这里的错误，message 不是给人看的；公开的错误到浏览器后没有 code，只有 message
  fromSerializable: (issues): Error =>
    Object.assign(new Error(issues ?? INTERNAL_ERROR_MESSAGE), {
      code: issues === null ? INTERNAL_ERROR_CODE : INVALID_INPUT_CODE,
    }),
})

/** 抛出的不是 Error（字符串、普通对象）时适配器认不出来，先包成 Error；跳转、404 与 Response 原样返回 */
export function toThrownError(error: unknown): unknown {
  if (error instanceof Error || error instanceof Response || isNotFound(error) || isRedirect(error))
    return error
  return new Error('Non-error value thrown', { cause: error })
}
