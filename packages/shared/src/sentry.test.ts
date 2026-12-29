import { expect, it } from 'vitest'
import { sentryBeforeSend, setLogContext, withLogContext } from './log.ts'

it('分享页、分享卡片与令牌在路径里的接口出错时，上报的请求地址不含令牌，普通地址照旧', () => {
  const reported = (url: string) =>
    (sentryBeforeSend({ request: { url } }).request as { url?: string }).url
  expect(reported('https://app.test/zh-hant/s/sample/SECRET?a=1')).toBe(
    'https://app.test/zh-hant/s/:token',
  )
  expect(reported('https://app.test/share-card/sample/SECRET.png?v=1')).toBe(
    'https://app.test/share-card/:token',
  )
  expect(reported('https://app.test/S%2Fsample%2FSECRET')).toBe('https://app.test/:token')
  // 令牌在路径里的接口：文件分享、Better Auth 重置密码邮件链接
  expect(reported('https://app.test/api/files/shared/SECRET?download=1')).toBe(
    'https://app.test/api/files/shared/:token',
  )
  expect(reported('https://app.test/api/auth/reset-password/SECRET?callbackURL=%2F')).toBe(
    'https://app.test/api/auth/reset-password/:token',
  )
  expect(reported('https://app.test/api/chat?token=secret')).toBe('https://app.test/api/chat')
})

it.each(['Referer', 'referer'])('上报的来源页地址（%s）与请求地址同样处理，其他头照旧', (name) => {
  const headers = (referer: unknown) =>
    sentryBeforeSend({
      request: { url: 'https://app.test/', headers: { [name]: referer, accept: '*/*' } },
    }).request.headers
  expect(headers('https://app.test/login?redirect=%2Freset-password%3Ftoken%3DSECRET#x')).toEqual({
    [name]: 'https://app.test/login',
    accept: '*/*',
  })
  expect(headers('https://app.test/zh/s/sample/SECRET')).toEqual({
    [name]: 'https://app.test/zh/s/:token',
    accept: '*/*',
  })
  expect(headers('//app.test/s/sample/SECRET?a=1')).toEqual({
    [name]: 'https://app.test/s/:token',
    accept: '*/*',
  })
  expect(headers(['https://app.test/s/sample/SECRET'])).toEqual({ accept: '*/*' })
})

it('Sentry 事件脱敏且保留请求身份标签与源码堆栈', () => {
  const event = {
    tags: {},
    request: {
      url: 'https://app.test/api/chat?token=secret',
      method: 'POST',
      headers: { authorization: 'Bearer secret' },
      data: 'private conversation',
      cookies: 'session-secret',
    },
    user: { id: 'user-1', email: 'private@example.test', ip_address: '1.2.3.4' },
    breadcrumbs: [{ message: 'private conversation' }],
    exception: { values: [{ stacktrace: { frames: [{ filename: 'server.ts', lineno: 42 }] } }] },
  }
  const result = withLogContext({ requestId: 'request-1' }, () => {
    setLogContext({ workspaceId: 'workspace-1', userId: 'user-1' })
    return sentryBeforeSend(event)
  })
  expect(result.tags).toEqual({
    requestId: 'request-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
  })
  expect(result.user).toEqual({ id: 'user-1' })
  expect(result.exception).toEqual(event.exception)
  expect(JSON.stringify(result)).not.toMatch(
    /Bearer secret|private|session-secret|token=|1\.2\.3\.4/,
  )
  expect(event.request.data).toBe('private conversation')
})
