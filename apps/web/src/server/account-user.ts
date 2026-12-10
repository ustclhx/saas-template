import { ACCOUNT_SWITCHED, assertAccountUser } from '@saas/auth'
import { AppError } from '@saas/shared'
import { setResponseStatus } from '@tanstack/react-start/server'

/**
 * server function 核对页面加载时的用户（@saas/auth/account-user）：与当前会话一致返回 false；
 * 不一致时把响应设为 409 并返回 true，调用方返回带 ACCOUNT_SWITCHED 的结果，前端显示翻译后的提示。
 */
export function accountSwitched(sessionUserId: string, accountUserId: string): boolean {
  try {
    assertAccountUser(sessionUserId, accountUserId)
    return false
  } catch (error) {
    if (!(error instanceof AppError && error.code === ACCOUNT_SWITCHED)) throw error
    setResponseStatus(409)
    return true
  }
}
