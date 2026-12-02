import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 本地 e2e 的 dev 服务器输出日志。主套件的日志同时是开发邮件日志，fixtures.ts 的 emailLink / emailCode /
 * stepUpCode 从这里读取验证链接和验证码；继承主配置 webServer 的 pvuv、触屏配置写同一个文件。
 *
 * 默认放在本 checkout 的 `apps/web/test-results/` 下（已忽略）：此前所有 worktree 共用 `/tmp` 下同一路径，
 * webServer 用 `>` 截断写入，并行运行的 e2e 会读到别的 worktree 的验证码和链接，失败现场也会被覆盖
 * （调查报告 ~/.claude/codex-specs/saas-template/investigate/e2e-register-load-report.md §6.1 第 4 条）。
 * Playwright 在启动 webServer 之前清空输出目录，所以日志对应本次运行，并保留到下一次运行。
 * 显式设置 E2E_AUTH_LOG 时一律使用设置的值。
 */
export function serverLogPath(name = 'e2e-auth') {
  return (
    process.env.E2E_AUTH_LOG ??
    fileURLToPath(new URL(`../test-results/${name}.log`, import.meta.url))
  )
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** webServer 命令：先建日志目录，再把 dev 服务器的 stdout / stderr 截断写入日志。 */
export function logTo(command: string, log: string) {
  return `mkdir -p ${quote(dirname(log))} && ${command} > ${quote(log)} 2>&1`
}
