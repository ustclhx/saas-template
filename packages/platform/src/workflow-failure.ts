import {
  AppError,
  isDatabaseError,
  isPublicAppError,
  safeErrorMessage,
  withoutDatabaseDetails,
} from '@saas/shared'

/**
 * 步骤失败时交给引擎保存的说明：原因链里有数据库异常的只留错误类型与错误码，有意公开的业务错误仍用自己的说明。
 * 是否可重试、业务码由调用方按原异常判断，不受这里影响。
 */
export function storedMessage(error: Error): string {
  return isPublicAppError(error) || !isDatabaseError(error)
    ? error.message
    : safeErrorMessage(error)
}

/** 可重试的步骤失败交给引擎的异常：不需要改写时原样返回 */
export function storedError(error: unknown): unknown {
  return isPublicAppError(error) && isDatabaseError(error)
    ? new AppError(error.code, error.message, { status: error.status })
    : withoutDatabaseDetails(error)
}
