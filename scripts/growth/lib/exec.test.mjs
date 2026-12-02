import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runCommand } from './exec.mjs'

describe('runCommand', () => {
  it('子进程不读标准输入就退出时，写入失败不变成未处理的异常', async () => {
    const input = 'x'.repeat(4 * 1024 * 1024)
    for (let i = 0; i < 5; i += 1) {
      const result = await runCommand(process.execPath, ['-e', 'process.exit(3)'], { input })
      assert.equal(result.code, 3)
    }
  })

  it('子进程只读一部分输入就以 0 退出时按失败返回', async () => {
    const input = 'x'.repeat(4 * 1024 * 1024)
    const result = await runCommand(
      process.execPath,
      ['-e', 'process.stdin.once("data", () => process.exit(0))'],
      { input },
    )
    assert.equal(result.code, 1)
    assert.match(result.stderr, /标准输入未完整写入/)
  })

  it('不传 input 时不开标准输入管道', async () => {
    const result = await runCommand(process.execPath, [
      '-e',
      'process.stdout.write(String(process.stdin.isTTY ?? "none"))',
    ])
    assert.equal(result.code, 0)
  })

  it('传入的 input 能被读到', async () => {
    const result = await runCommand(
      process.execPath,
      ['-e', 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(s))'],
      { input: 'hello' },
    )
    assert.deepEqual([result.code, result.stdout], [0, 'hello'])
  })

  it('命令不存在时返回 127', async () => {
    const result = await runCommand('definitely-not-a-command-xyz', [])
    assert.equal(result.code, 127)
  })
})
