import { expect, it } from 'vitest'
import { errorEvents, hasDiagnosis, hasRequestLog, logEntries } from './check-error-exit.mjs'

const envelope = (requestId: string, value = 'database_error') =>
  [
    { event_id: '1' },
    { type: 'event' },
    { tags: { requestId }, exception: { values: [{ value }] } },
  ]
    .map((item) => JSON.stringify(item))
    .join('\n')
const line = (fields: object) =>
  `▲ [WARNING] ${JSON.stringify({ level: 'warn', ...fields })}\u001b[0m`

it('事件的请求编号与响应不同、错误类型不同或没有请求编号时不算数', () => {
  const found = (id: string | null, body: string) =>
    hasDiagnosis('Sentry', id, { logs: [], events: errorEvents([body]) })
  expect(found('a', envelope('a'))).toBe(true)
  expect(found('a', envelope('b'))).toBe(false)
  expect(found('a', envelope('a', 'other_error'))).toBe(false)
  expect(found(null, envelope('a'))).toBe(false)
})

it('日志先按请求编号与事件名匹配，再核对错误类型', () => {
  const found = (id: string, fields: object) =>
    hasDiagnosis('admin.gate_unavailable', id, { logs: logEntries(line(fields)), events: [] })
  const entry = {
    event: 'admin.gate_unavailable',
    requestId: 'a',
    error: { message: 'database_error' },
  }
  expect(found('a', entry)).toBe(true)
  expect(found('b', entry)).toBe(false)
  // 同一请求里另一处读取的记录不能代替目标
  expect(found('a', { ...entry, event: 'site.announcement_read_failed' })).toBe(false)
  expect(found('a', { ...entry, error: { message: 'other' } })).toBe(false)
})

it('请求日志的编号、路径与状态都要一致', () => {
  const logs = logEntries(
    line({ event: 'http.request', requestId: 'a', path: '/app', status: 500 }),
  )
  expect(hasRequestLog('a', '/app', 500, logs)).toBe(true)
  expect(hasRequestLog('b', '/app', 500, logs)).toBe(false)
  expect(hasRequestLog('a', '/account', 500, logs)).toBe(false)
  expect(hasRequestLog('a', '/app', 200, logs)).toBe(false)
})
