import { expect, it } from 'vitest'
import { log, sentryBeforeSend } from './log.ts'
import { redact } from './redact.ts'
import { isDatabaseError, safeErrorSummary } from './safe-error.ts'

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
