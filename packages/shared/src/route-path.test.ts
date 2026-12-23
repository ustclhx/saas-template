import { expect, it } from 'vitest'
import { isTokenAddress, reportedPath } from './route-path.ts'

it.each([
  // 分享路径：语言前缀、大小写、编码与点段写法
  ['/s/sample/T', ''],
  ['/zh-hant/share-card/sample/T.png', ''],
  ['/x%2F..%2Fs/sample/T', ''],
  ['/x/%252e%252e/s/sample/T', ''],
  // 查询参数带令牌
  ['/reset-password', '?token=T'],
  ['/zh/reset-password', '?lang=zh&%74oken=T'],
  ['/app/acme/chat/context', '?token=T'],
  ['/app/acme/billing-return', '?provider=stripe&providerRef=cs_test_1'],
  ['/zh/accept-invitation', '?from=mail&id=1'],
  // 登录、注册的回跳地址里套着的令牌、邀请与分享地址
  ['/login', '?redirect=%2Faccept-invitation%3Fid%3D1'],
  ['/register', '?redirect=%252Freset-password%253Ftoken%253DT'],
  ['/login', '?redirect=%2Fzh%2Fs%2Fsample%2FT'],
])('带令牌的地址：%s%s', (pathname, search) => {
  expect(isTokenAddress(pathname, search)).toBe(true)
})

it.each([
  ['/', '?utm_source=chatgpt'],
  ['/pricing', ''],
  ['/services', '?id=1'],
  ['/login', '?redirect=%2Fapp%2Facme'],
  ['/login', '?redirect=%2Fsettings%2Fprofile'],
  ['/reset-password', ''],
  ['/blog', '?q=token'],
])('普通地址：%s%s', (pathname, search) => {
  expect(isTokenAddress(pathname, search)).toBe(false)
})

it('错误上报的路径：分享与令牌在路径里的接口遮掉，其余原样', () => {
  expect(reportedPath('/zh/s/sample/T')).toBe('/zh/s/:token')
  expect(reportedPath('/api/files/shared/T')).toBe('/api/files/shared/:token')
  expect(reportedPath('/api/auth/reset-password/T')).toBe('/api/auth/reset-password/:token')
  expect(reportedPath('/api/auth/sign-in/email')).toBe('/api/auth/sign-in/email')
  expect(reportedPath('/Blog/My-Post')).toBe('/Blog/My-Post')
})
