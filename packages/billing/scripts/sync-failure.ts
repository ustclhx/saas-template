import { CatalogArchiveIncompleteError, CatalogTermsChangedError } from '../src/catalog.ts'
import { CatalogMappingConflictError, CatalogSyncStepError } from '../src/provider.ts'

/** 只含固定文本的错误，可以原样打印 */
export class LiveSyncError extends Error {}

/**
 * 两条价格同步命令（测试模式 billing:sync、正式 billing:sync-stripe-live）共用的收尾输出：
 * 本脚本的固定文本原样打印；目录候选冲突与某一步请求失败打印按字段校验过的提示；
 * 套餐条款变化打印本地目录的问题；其他驱动与支付平台错误只打印固定文本，原始异常与 cause 都不打印。
 */
export function failureLines(error: unknown, fallback = 'Live Stripe sync failed'): string[] {
  if (error instanceof LiveSyncError) return [error.message]
  if (error instanceof CatalogMappingConflictError) return error.instructions()
  if (error instanceof CatalogSyncStepError) return error.instructions()
  // 本地已切换、部分旧价没能归档：消息只含固定文本和数量，提示重跑
  if (error instanceof CatalogArchiveIncompleteError) return [error.message]
  if (error instanceof CatalogTermsChangedError) return error.message.split('\n')
  return [fallback]
}

/**
 * 读取可选的本地环境文件（测试模式 billing:sync 用）：不存在就跳过；存在但读不了（是目录、没权限、格式不对）
 * 时抛出只含固定文本的错误，走命令的安全出口。已在进程环境里的变量不被文件覆盖。
 */
export function loadOptionalEnvFile(path: string | URL): void {
  try {
    process.loadEnvFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new LiveSyncError(
      'Could not read .env.local; make it a readable KEY=value file or remove it',
    )
  }
}
