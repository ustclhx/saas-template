import { spawn } from 'node:child_process'

/**
 * 可注入的子进程执行器：参数以数组传递（不经过 shell），标准输入可选。
 * 调用方保证 args 中不含密钥（决策 3）；需要传密钥时只能经 input。
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runCommand(command, args, { input, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    // 不需要标准输入时不开管道；需要时子进程可能在读完之前退出（例如参数错误），
    // 此时写入会触发 EPIPE。管道错误不能变成未处理的异常；退出码非 0 时照常返回，
    // 退出码为 0 但输入没写完时按失败返回。
    const child = spawn(command, args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let stdinFailed = false
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: 127, stdout, stderr: error.code ?? 'spawn failed' })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      // 子进程以 0 退出但输入没写完（只读了一部分就退出）：按失败返回，调用方不会把没收到完整输入当成功
      if (code === 0 && stdinFailed)
        resolve({ code: 1, stdout, stderr: `${stderr}标准输入未完整写入` })
      else resolve({ code: code ?? 1, stdout, stderr })
    })
    if (child.stdin) {
      child.stdin.on('error', () => {
        stdinFailed = true
      })
      child.stdin.end(input)
    }
  })
}
