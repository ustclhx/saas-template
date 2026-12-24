import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 写进主 Worker 与前置 Worker 的版本，发布后按它核对两者来自同一个提交 */
export function resolveAppVersion(): string {
  if (process.env.APP_VERSION) return process.env.APP_VERSION
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
  }
  try {
    return (
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || pkg.version
    )
  } catch {
    // 源码归档或无 git 的构建环境仍可构建，包版本作为最后回退。
    return pkg.version
  }
}
