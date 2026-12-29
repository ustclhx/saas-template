import { expect, it } from 'vitest'
import { log, sentryBeforeSend } from './log.ts'
import { redact, redactConsoleErrors } from './redact.ts'
import { isDatabaseError, safeErrorSummary, withoutDatabaseDetails } from './safe-error.ts'

// 合成数据：形状同 Drizzle 的 DrizzleQueryError（message 拼入 SQL 参数，驱动异常在 cause）
const ADDRESS = 'leak-probe@example.test'
const OTP = '482913'
function drizzleError(code?: string) {
  const cause = Object.assign(new Error(`invalid input "${ADDRESS}"`), code ? { code } : {})
  return Object.assign(
    new Error(
      `Failed query: insert into "verification" values ($1, $2)\nparams: sign-in-otp-${ADDRESS},${OTP}:0`,
    ),
    {
      query: 'insert into "verification" values ($1, $2)',
      params: [`sign-in-otp-${ADDRESS}`, `${OTP}:0`],
      cause,
    },
  )
}

it('数据库查询异常只摘出固定错误类型与 SQLSTATE', () => {
  expect(safeErrorSummary(drizzleError('23514'))).toEqual({
    errorType: 'database_error',
    dbCode: '23514',
  })
  expect(safeErrorSummary(drizzleError())).toEqual({ errorType: 'database_error' })
  expect(safeErrorSummary(new Error(ADDRESS))).toEqual({ errorType: 'error' })
  expect(isDatabaseError(new Error('plain'))).toBe(false)
})

it('日志里的数据库查询异常不带参数、消息与 cause，普通异常照旧', () => {
  const lines: string[] = []
  const original = console.error
  console.error = (line: string) => lines.push(line)
  try {
    log.error('test.db_failed', { error: drizzleError('23514') })
    log.error('test.plain_failed', { error: new Error('plain message') })
  } finally {
    console.error = original
  }
  expect(lines.join('\n')).not.toMatch(new RegExp(`${ADDRESS}|${OTP}|params`))
  expect(JSON.parse(lines[0] ?? '{}').error.message).toBe('database_error 23514')
  expect(JSON.parse(lines[1] ?? '{}').error.message).toBe('plain message')
  expect(redact({ error: drizzleError() })).toMatchObject({ error: { message: 'database_error' } })
})

it('Sentry 事件里数据库查询异常的各层消息换成固定类别', () => {
  const error = drizzleError('23514')
  const event = {
    exception: {
      values: [
        { type: 'PostgresError', value: error.cause.message },
        {
          type: 'DrizzleQueryError',
          value: error.message,
          stacktrace: { frames: [{ filename: 'auth.ts' }] },
        },
      ],
    },
  }
  const result = sentryBeforeSend(event, { originalException: error })
  expect(JSON.stringify(result)).not.toMatch(new RegExp(`${ADDRESS}|${OTP}|params`))
  expect(result.exception.values.map((v) => v.value)).toEqual([
    'database_error 23514',
    'database_error 23514',
  ])
  expect(result.exception.values[1]?.stacktrace).toEqual({ frames: [{ filename: 'auth.ts' }] })
  const plain = { exception: { values: [{ type: 'TypeError', value: 'plain message' }] } }
  expect(sentryBeforeSend(plain, { originalException: new Error('plain message') })).toEqual(
    expect.objectContaining({ exception: plain.exception }),
  )
})

it('AggregateError.errors 与多层 cause 里的数据库异常同样识别，循环引用不卡死', () => {
  const aggregate = new AggregateError([new Error('other'), drizzleError('25006')], 'jobs failed')
  expect(safeErrorSummary(aggregate)).toEqual({ errorType: 'database_error', dbCode: '25006' })
  const wrapped = new Error('outer', { cause: new Error('middle', { cause: aggregate }) })
  expect(isDatabaseError(wrapped)).toBe(true)
  const loop: Error & { cause?: unknown } = new Error('loop')
  loop.cause = new AggregateError([loop])
  expect(isDatabaseError(loop)).toBe(false)
  expect(redact({ error: aggregate })).toEqual({
    error: { name: 'AggregateError', message: 'database_error 25006', stack: expect.any(String) },
  })
  expect(redact({ error: new AggregateError([new Error('x')], 'plain') })).toMatchObject({
    error: { message: 'plain' },
  })
})

it('查满上限仍有没看过的关联异常时按需脱敏处理，小的普通异常不受影响', () => {
  const siblings = Array.from({ length: 32 }, (_, i) => new Error(`sibling ${i}`))
  const wide = new AggregateError(
    [new Error('first', { cause: drizzleError('25006') }), ...siblings],
    'jobs failed',
  )
  expect(isDatabaseError(wide)).toBe(true)
  expect(safeErrorSummary(wide)).toEqual({ errorType: 'unchecked_error' })
  expect(redact({ error: wide })).toMatchObject({ error: { message: 'unchecked_error' } })
  const plainWide = new AggregateError(siblings, 'many plain')
  expect(isDatabaseError(plainWide)).toBe(true)
  const small = new AggregateError(siblings.slice(0, 5), 'few plain')
  expect(isDatabaseError(small)).toBe(false)
  expect(redact({ error: small })).toMatchObject({ error: { message: 'few plain' } })
})

it('直接写到控制台的异常同样脱敏，其余参数原样', () => {
  const calls: unknown[][] = []
  const write = (...args: unknown[]) => calls.push(args)
  const target = { log: write, info: write, warn: write, error: write, debug: write }
  const restore = redactConsoleErrors(target)
  target.error('Server Fn Error!', new Error('wrapped', { cause: drizzleError('23514') }), { a: 1 })
  target.warn(new AggregateError([drizzleError()], 'several failed'))
  restore()
  expect(calls[0]).toEqual([
    'Server Fn Error!',
    expect.objectContaining({ message: 'database_error 23514' }),
    { a: 1 },
  ])
  expect(JSON.stringify(calls)).not.toMatch(new RegExp(`${ADDRESS}|${OTP}|params`))
  expect(target.error).toBe(write)
})

it('重复安装只包装一次；普通异常保留错误码等标量字段', () => {
  const calls: unknown[][] = []
  const write = (...args: unknown[]) => calls.push(args)
  const target = { log: write, info: write, warn: write, error: write, debug: write }
  const restore = redactConsoleErrors(target)
  const wrapped = target.error
  expect(redactConsoleErrors(target)).toBe(restore)
  expect(target.error).toBe(wrapped)
  target.error(
    Object.assign(new Error('connect failed'), {
      code: 'ECONNREFUSED',
      errno: -61,
      syscall: 'connect',
      address: ADDRESS,
    }),
  )
  restore()
  expect(target.error).toBe(write)
  expect(calls[0]?.[0]).toMatchObject({
    message: 'connect failed',
    code: 'ECONNREFUSED',
    errno: -61,
    syscall: 'connect',
  })
  expect(JSON.stringify(calls)).not.toContain(ADDRESS)
})

it('交给平台保存的数据库异常只留类型、错误码与调用栈，其余异常原样', () => {
  const safe = withoutDatabaseDetails(
    new AggregateError([drizzleError('23514')], 'cron failed'),
  ) as Error
  expect(safe).toMatchObject({ name: 'AggregateError', message: 'database_error 23514' })
  expect(safe.cause).toBeUndefined()
  expect(safe.stack).toMatch(/\n\s+at /)
  expect(`${safe.stack}${JSON.stringify(safe)}`).not.toMatch(new RegExp(`${ADDRESS}|${OTP}|params`))
  const plain = new Error('plain')
  expect(withoutDatabaseDetails(plain)).toBe(plain)
})
