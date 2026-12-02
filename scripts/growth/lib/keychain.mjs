import { createHash } from 'node:crypto'
import { runCommand } from './exec.mjs'

/**
 * add-growth-autoprovision 决策 3、11：macOS 登录钥匙串封装。
 * - 读取只按条目名（service）匹配；同名条目多于一个时报 duplicate，提示删除重复项。
 * - 每个条目可以用环境变量覆盖，环境变量优先。
 * - 写入经 `security -i` 的标准输入传递命令，密钥不出现在任何进程参数里；写入后读回比对哈希。
 * - 读到的值都登记到 redact 层。
 */

/** 命令写入的条目统一使用这个 account；主人手工存入的条目 account 不限。 */
export const KEYCHAIN_ACCOUNT = 'growth'

export class KeychainError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'KeychainError'
    this.code = code
  }
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

/** `security dump-keychain` 不带 -d 时只列属性，不解密、不弹授权框。 */
function countServices(dump, service) {
  const needle = `"svce"<blob>=${JSON.stringify(service)}`
  return dump.split('\n').filter((line) => line.trim() === needle).length
}

function accountOf(attributes) {
  return /"acct"<blob>="([^"]*)"/.exec(attributes)?.[1]
}

/** security -i 的命令行按空白与双引号分词；拒绝无法安全引用的值，而不是尝试转义。 */
function quote(value) {
  if (/["\\\n\r]/.test(value))
    throw new KeychainError('unquotable', '值含引号、反斜杠或换行，不能经 security -i 写入')
  return `"${value}"`
}

/**
 * @param {object} options
 * @param {(cmd: string, args: string[], opts?: { input?: string }) => Promise<{ code: number, stdout: string, stderr: string }>} [options.run]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {{ add(value: string): string }} [options.redact]
 * @param {string} [options.platform]
 */
export function createKeychain({
  run = runCommand,
  env = process.env,
  redact,
  platform = process.platform,
} = {}) {
  let dumpPromise
  const available = platform === 'darwin'

  async function count(service) {
    dumpPromise ??= run('security', ['dump-keychain']).then((result) =>
      result.code === 0 ? result.stdout : null,
    )
    const dump = await dumpPromise
    // 无法列出时不阻止读取，只失去重复检测
    return dump === null ? undefined : countServices(dump, service)
  }

  function remember(value) {
    redact?.add(value)
    return value
  }

  /**
   * 读取条目。缺失时返回 { ok: false, reason: 'missing' }；同名多条返回 reason 'duplicate'。
   * @returns {Promise<{ ok: true, value: string, source: 'env' | 'keychain' } | { ok: false, reason: string, message: string }>}
   */
  async function read(service, { envVar } = {}) {
    const fromEnv = envVar ? env[envVar] : undefined
    if (fromEnv) return { ok: true, value: remember(fromEnv), source: 'env' }
    const hint = envVar ? `，或设置环境变量 ${envVar}` : ''
    if (!available)
      return {
        ok: false,
        reason: 'missing',
        message: `钥匙串只在 macOS 上可用：请设置条目 ${service}${hint}`,
      }
    const copies = await count(service)
    if (copies !== undefined && copies > 1)
      return {
        ok: false,
        reason: 'duplicate',
        message: `钥匙串中有 ${copies} 个名为 ${service} 的条目，请删除多余的一条`,
      }
    const result = await run('security', ['find-generic-password', '-s', service, '-w'])
    if (result.code !== 0)
      return {
        ok: false,
        reason: 'missing',
        message: `钥匙串中没有条目 ${service}${hint}`,
      }
    const value = result.stdout.replace(/\n$/, '')
    if (!value) return { ok: false, reason: 'missing', message: `钥匙串条目 ${service} 为空` }
    return { ok: true, value: remember(value), source: 'keychain' }
  }

  /** 写入（或更新）account 为 growth 的条目，并读回核对。失败抛 KeychainError。 */
  async function write(service, value) {
    remember(value)
    if (!available) throw new KeychainError('unavailable', '钥匙串只在 macOS 上可用，无法写入')
    const copies = await count(service)
    if (copies !== undefined && copies > 1)
      throw new KeychainError(
        'duplicate',
        `钥匙串中有 ${copies} 个名为 ${service} 的条目，请先删除多余的一条`,
      )
    if (copies === 1) {
      const existing = await run('security', ['find-generic-password', '-s', service])
      const account = accountOf(existing.stdout)
      if (existing.code === 0 && account !== KEYCHAIN_ACCOUNT)
        throw new KeychainError(
          'foreign',
          `钥匙串条目 ${service} 不是本命令写入的（account 不是 ${KEYCHAIN_ACCOUNT}），请先删除或改名`,
        )
    }
    const command = `add-generic-password -U -a ${KEYCHAIN_ACCOUNT} -s ${quote(service)} -w ${quote(value)}\n`
    const result = await run('security', ['-i'], { input: command })
    if (result.code !== 0) throw new KeychainError('write-failed', `写入钥匙串条目 ${service} 失败`)
    dumpPromise = undefined
    const back = await run('security', [
      'find-generic-password',
      '-a',
      KEYCHAIN_ACCOUNT,
      '-s',
      service,
      '-w',
    ])
    if (back.code !== 0 || sha256(back.stdout.replace(/\n$/, '')) !== sha256(value))
      throw new KeychainError('verify-failed', `钥匙串条目 ${service} 写入后读回不一致`)
  }

  return { read, write }
}
