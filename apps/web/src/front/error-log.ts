import { log } from '@saas/shared/log'

/** 堆栈开头重复了正文，正文可能有多行甚至形似代码位置：跳过它，只取紧跟其后的位置行；对不上正文时不写 */
function codeLocations({ message, stack = '' }: Error): string {
  const start = stack.indexOf(message)
  if (start < 0) return ''
  const lines = stack
    .slice(start + message.length)
    .split('\n')
    .slice(1)
  const end = lines.findIndex((line) => !/^\s+at /.test(line))
  return lines.slice(0, end < 0 ? undefined : end).join('\n')
}

/**
 * 记录异常但不写它的正文与 cause：里面可能嵌着令牌、查询串或回调地址，按字段名的脱敏管不到。
 * 只留错误类型名与堆栈里的代码位置。
 */
export function logFailure(event: string, error: unknown): void {
  if (error instanceof Error) {
    const errorType = /^\w{1,64}$/.test(error.name) ? error.name : 'Error'
    log.error(event, { errorType, stack: codeLocations(error) })
  } else {
    log.error(event, { errorType: typeof error })
  }
}
