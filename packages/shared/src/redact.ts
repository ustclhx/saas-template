/**
 * 统一脱敏过滤器（design 决策 3，specs/observability「敏感信息脱敏」）：按字段名移除密钥、密码、
 * 令牌、Cookie 与 AI 对话内容。结构化日志在输出前经过这里；接入 Sentry 后 `beforeSend` 复用同一函数。
 *
 * 字段名比较时忽略大小写与 `-` / `_`，因此 `Authorization`、`set-cookie`、`api_key` 都能匹配。
 */
import { isDatabaseError, safeErrorMessage, stackFrames } from './safe-error.ts'

export const REDACTED = '[REDACTED]'

/** 整个字段视为敏感的名称（归一化后精确匹配） */
const SENSITIVE_KEYS = new Set([
  'authorization',
  'discordwebhookurl',
  'operations.discordwebhookurl',
  'telegrambottoken',
  'operations.telegrambottoken',
  // 通用 webhook 地址的路径或查询串可能内嵌接收端令牌，按密钥处理。
  'operations.webhookurl',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'password',
  'passwd',
  'token',
  'secret',
  'apikey',
  'xapikey',
  'otp',
  'cardnumber',
  'cvc',
  'cvv',
  // AI 对话内容：UI 消息的 parts、模型消息列表、提示词与消息正文
  'parts',
  'messages',
  'prompt',
  'system',
  'content',
])
/** 以这些词结尾的字段也视为敏感，如 accessToken、clientSecret、newPassword、stripeApiKey */
const SENSITIVE_SUFFIX = /(token|secret|password|apikey)$/

const MAX_DEPTH = 8

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, '')
  return SENSITIVE_KEYS.has(normalized) || SENSITIVE_SUFFIX.test(normalized)
}

/**
 * 返回脱敏后的副本（不修改入参）：敏感字段的值替换为 `[REDACTED]`；`Headers` / `Map` 转为普通对象后同样处理；
 * `Error` 只保留 name / message / stack 与 cause，数据库查询异常（message 与 cause 里带 SQL 参数）只留错误类型、
 * SQLSTATE 错误码与调用栈；`Request` 只保留方法、不含查询串的地址与脱敏后的头部。
 */
export function redact(value: unknown): unknown {
  return walk(value, 0, new WeakSet())
}

function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? value.toString() : value
  }
  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_DEPTH) return '[Truncated]'
  seen.add(value)
  try {
    if (value instanceof Date) return value.toISOString()
    if (isRequestLike(value)) {
      return {
        method: value.method,
        url: value.url.split(/[?#]/)[0],
        headers: walk(value.headers, depth + 1, seen),
      }
    }
    // Headers / Map：按键值对处理（Headers 的键已是小写）
    if (isEntriesLike(value)) return walkEntries(value.entries(), depth, seen)
    if (value instanceof Error) {
      if (isDatabaseError(value))
        return {
          name: value.name,
          message: safeErrorMessage(value),
          stack: stackFrames(value.stack),
        }
      const error: Record<string, unknown> = {
        name: value.name,
        message: value.message,
        stack: value.stack,
      }
      if (value.cause !== undefined) error.cause = value.cause
      return walkEntries(Object.entries(error), depth, seen)
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1, seen))
    return walkEntries(Object.entries(value), depth, seen)
  } finally {
    seen.delete(value)
  }
}

// 按结构判断而不用 instanceof：本包不依赖 DOM / Workers 的全局类型，所有运行时都能用
function isRequestLike(value: object): value is { method: string; url: string; headers: object } {
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.method === 'string' &&
    typeof candidate.url === 'string' &&
    typeof candidate.headers === 'object' &&
    candidate.headers !== null
  )
}

function isEntriesLike(value: object): value is { entries(): Iterable<[string, unknown]> } {
  const candidate = value as Record<string, unknown>
  return typeof candidate.entries === 'function' && typeof candidate.get === 'function'
}

function walkEntries(
  entries: Iterable<[string, unknown]>,
  depth: number,
  seen: WeakSet<object>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, item] of entries) {
    result[key] = isSensitiveKey(key) ? REDACTED : walk(item, depth + 1, seen)
  }
  return result
}

/**
 * 文本里的数据库连接信息一律遮挡（规则与本机只读查库脚本的输出遮挡一致）：
 * postgres:// / postgresql:// 连接串、password= 与 PGPASSWORD=、「用户名:口令@主机」、驱动报错里的服务器地址、host= / hostaddr= 的值。
 * 用于命令行脚本的标准输出与错误输出。
 */
export function redactConnectionText(text: string): string {
  // 与本机只读查库脚本的 redact 一致：一律不区分大小写，参数名的等号两边可有空格；
  // 「用户名:口令@主机」不限口令长度（必须带 @ 和主机，12:30、时间戳、URL 端口不会被误遮）
  // 连接串只在空白或双引号处结束：单引号是合法的口令字符，在它处截断会露出口令后半段和主机
  return (
    text
      // 先于网址规则：引号里的口令可能含 postgres:// 字样，网址规则先跑会吃掉闭合引号、露出口令前半段。
      // 关键字格式里引号包住的值（password='ab\'cd ef'，可含转义引号和空格）整段遮住；未加引号的值到空白、& 或双引号为止
      .replace(/(password\s*=\s*)'(?:[^'\\]|\\.)*'/gi, `$1${REDACTED}`)
      .replace(/postgres(?:ql)?:\/\/[^\s"]*/gi, REDACTED)
      .replace(/(password\s*=\s*)[^\s&"'][^\s&"]*/gi, `$1${REDACTED}`)
      .replace(/(pgpassword\s*=\s*)\S*/gi, `$1${REDACTED}`)
      .replace(/[A-Za-z0-9_.-]+:[^@\s/]+@[A-Za-z0-9.-]+/g, REDACTED)
      .replace(
        /connection to server at "[^"]*" \([^)]*\), port \d+ failed: /gi,
        'connection failed: ',
      )
      .replace(/(host(?:addr)?\s*=\s*)\S*/gi, `$1${REDACTED}`)
  )
}

type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug'
// 不依赖运行环境的 console 类型（部分包的编译配置不含 DOM / Node 类型）
type ConsoleLike = Record<ConsoleMethod, (...args: unknown[]) => void>

/** 普通异常里可以照常输出的标量字段；数据库异常的错误码已在 message 里 */
const CONSOLE_FIELDS = ['code', 'status', 'statusCode', 'errno', 'syscall'] as const
const installed = new WeakMap<ConsoleLike, () => void>()

function consoleError(error: Error): unknown {
  const safe = redact(error) as Record<string, unknown>
  if (isDatabaseError(error)) return safe
  const source = error as unknown as Record<string, unknown>
  for (const field of CONSOLE_FIELDS)
    if (typeof source[field] === 'string' || typeof source[field] === 'number')
      safe[field] = source[field]
  return safe
}

/**
 * 直接写到控制台的异常（框架与第三方库的 console.error(error)）与结构化日志同样脱敏：Error 参数先过 `redact`，
 * 其余参数原样。服务端入口加载时调用；同一个控制台重复调用只装一次，返回同一个还原函数。
 */
export function redactConsoleErrors(
  target: ConsoleLike = (globalThis as unknown as { console: ConsoleLike }).console,
): () => void {
  const existing = installed.get(target)
  if (existing) return existing
  const methods: ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug']
  const originals = methods.map((method) => [method, target[method]] as const)
  for (const [method, original] of originals)
    target[method] = (...args: unknown[]) =>
      original.apply(
        target,
        args.map((arg) => (arg instanceof Error ? consoleError(arg) : arg)),
      )
  const restore = () => {
    for (const [method, original] of originals) target[method] = original
    installed.delete(target)
  }
  installed.set(target, restore)
  return restore
}

/** 把控制台输出都过一遍 redactConnectionText（命令行脚本入口调用一次）；返回还原函数 */
export function redactConsoleOutput(
  target: ConsoleLike = (globalThis as unknown as { console: ConsoleLike }).console,
): () => void {
  const methods: ConsoleMethod[] = ['log', 'info', 'warn', 'error', 'debug']
  const originals = methods.map((method) => [method, target[method]] as const)
  const text = (value: unknown) => {
    if (typeof value === 'string') return value
    if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
    try {
      return JSON.stringify(value) ?? String(value)
    } catch {
      return String(value)
    }
  }
  for (const [method, original] of originals)
    target[method] = (...args: unknown[]) =>
      original.apply(
        target,
        args.map((arg) => redactConnectionText(text(arg))),
      )
  return () => {
    for (const [method, original] of originals) target[method] = original
  }
}
