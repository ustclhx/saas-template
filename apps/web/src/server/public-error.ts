// 错误交给浏览器的统一出口：start.ts 把 internalErrors 注册为 Start 的序列化适配器，服务端函数与页面数据共用。
// 有意公开的错误按框架原格式传 message；其余 Error 换成固定的错误码与文字。Error 以外的抛出值不经过这里。
import { AppError } from '@saas/shared'
import { createSerializationAdapter } from '@tanstack/react-router'
import { isAdminUnavailable } from '../features/admin/unavailable.ts'

// 与 shared 的同名常量由类型保证一致；直接引用会把整个错误模块带进首页脚本
const INTERNAL_ERROR_CODE: typeof import('@saas/shared').INTERNAL_ERROR_CODE = 'INTERNAL_ERROR'
const INTERNAL_ERROR_MESSAGE = 'Internal error'
const INVALID_INPUT_CODE = 'INVALID_INPUT'

/** Better Auth 的业务错误：4xx 且带稳定错误码；按结构判断，不把认证库带进浏览器包 */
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

/** 按原格式交给浏览器的错误：公开的 AppError、Better Auth 的业务错误、后台暂时不可用的固定标记 */
function isPublicError(error: Error): boolean {
  if (error instanceof AppError) return error.expose
  return isAdminUnavailable(error) || isAuthBusinessError(error)
}

/** 入参校验错误（框架把 issues 写成 JSON 放进 message）：每一项只留错误码与字段位置 */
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

/** 判断只在服务端生效，浏览器构建里去掉，只留还原 */
export const internalErrors = createSerializationAdapter({
  key: 'internal-error',
  test: (value: unknown): value is Error =>
    import.meta.env.SSR && value instanceof Error && !isPublicError(value),
  toSerializable: (error): string | null => (import.meta.env.SSR ? inputIssues(error) : null),
  fromSerializable: (issues): Error =>
    Object.assign(new Error(issues ?? INTERNAL_ERROR_MESSAGE), {
      code: issues === null ? INTERNAL_ERROR_CODE : INVALID_INPUT_CODE,
    }),
})

/** 浏览器端收到的是否为固定错误：它的 message 不是给用户看的，界面改用通用提示 */
export function isInternalError(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : null
  return code === INTERNAL_ERROR_CODE || code === INVALID_INPUT_CODE
}
