import { log } from '@saas/shared/log'

/**
 * 记录异常但只写事件名与错误类型：正文、cause 与堆栈里都可能嵌着令牌、查询串或回调地址，按字段名的脱敏管不到。
 * 停在哪一步由事件名说明，每一步用独立的事件名。
 */
export function logFailure(event: string, error: unknown): void {
  const errorType =
    error instanceof Error ? (/^\w{1,64}$/.test(error.name) ? error.name : 'Error') : typeof error
  log.error(event, { errorType })
}
