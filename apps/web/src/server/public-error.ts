// 服务端错误交给浏览器的统一出口：start.ts 把 serverErrors 注册为 Start 的序列化适配器。
// 服务端函数的响应、页面水合数据里的路由错误、延迟数据的失败都用同一组序列化插件，不必在各函数、各页面分别处理。
// 有意公开的错误带错误码、说明与公开详情，浏览器收到同样字段的 Error；其余未知错误统一换成固定的错误码与文字。
import { isPublicAppError } from '@saas/shared'
import { createSerializationAdapter, isNotFound, isRedirect } from '@tanstack/react-router'
import { isAdminUnavailable } from '../features/admin/unavailable.ts'

// 与 shared 的同名常量由类型保证一致；直接引用会把整个错误模块带进首页脚本
const INTERNAL_ERROR_CODE: typeof import('@saas/shared').INTERNAL_ERROR_CODE = 'INTERNAL_ERROR'
/** 入参没有通过校验；只交错误码，不带校验说明与提交的内容 */
export const INVALID_INPUT_CODE = 'INVALID_INPUT'

// 类型声明而不是接口：序列化适配器要求可索引的结构
type SentError = { code: string; message: string; details?: string }

/** Better Auth 的业务错误：4xx 且带稳定错误码；按结构判断，不把认证库带进浏览器包 */
function authBusinessError(error: Error): SentError | null {
  const { statusCode, body } = error as {
    statusCode?: unknown
    body?: { code?: unknown } | null
  }
  return error.name === 'APIError' &&
    typeof statusCode === 'number' &&
    statusCode >= 400 &&
    statusCode < 500 &&
    typeof body?.code === 'string'
    ? { code: body.code, message: error.message }
    : null
}

/** 框架的 execValidator 把 schema 的 issues 写成 JSON 放进普通 Error 的 message */
function isInputError(error: Error): boolean {
  if (error.name !== 'Error' || !error.message.startsWith('[')) return false
  try {
    const issues: unknown = JSON.parse(error.message)
    return (
      Array.isArray(issues) &&
      issues.length > 0 &&
      issues.every((issue) => typeof issue?.code === 'string' && Array.isArray(issue.path))
    )
  } catch {
    return false
  }
}

function sentError(error: Error): SentError {
  if (isPublicAppError(error))
    return {
      code: error.code,
      message: error.message,
      ...(error.publicDetails && { details: JSON.stringify(error.publicDetails) }),
    }
  // 后台暂时不可用是固定标记，页面按 message 识别（features/admin/unavailable.ts）
  if (isAdminUnavailable(error)) return { code: error.message, message: error.message }
  const code = isInputError(error) ? INVALID_INPUT_CODE : INTERNAL_ERROR_CODE
  return authBusinessError(error) ?? { code, message: code }
}

/** 判断与转换只在服务端生效，浏览器构建里去掉，只留还原 */
export const serverErrors = createSerializationAdapter({
  key: 'server-error',
  test: (value: unknown): value is Error => import.meta.env.SSR && value instanceof Error,
  toSerializable: (error): SentError =>
    import.meta.env.SSR ? sentError(error) : { code: '', message: '' },
  fromSerializable: ({ code, message, details }): Error =>
    Object.assign(new Error(message), {
      code,
      ...(details && { details: JSON.parse(details) as Record<string, unknown> }),
    }),
})

/** 收到的是否为未公开的错误：它的 message 不是给用户看的，界面改用通用提示 */
export function isInternalError(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : null
  return code === INTERNAL_ERROR_CODE || code === INVALID_INPUT_CODE
}

/** 抛出的不是 Error（字符串、普通对象）时按未知错误处理；跳转、404 与 Response 原样返回 */
export function toThrownError(error: unknown): unknown {
  if (error instanceof Error || error instanceof Response || isNotFound(error) || isRedirect(error))
    return error
  return new Error('Non-error value thrown', { cause: error })
}
