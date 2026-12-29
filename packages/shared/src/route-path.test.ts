import { expect, it } from 'vitest'
import {
  isTokenAddress,
  PVUV_KEPT_QUERY_PARAMS,
  PVUV_SHARE_PATHS,
  reportedPath,
  tokenQueryPattern,
  UTM_PARAMS,
} from './route-path.ts'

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
  ['/app/acme/billing-return', '?provider=paypal&token=T&PayerID=P'],
  ['/app/acme/billing-return', '?provider=paypal&subscription_id=I-1&ba_token=BA-1&token=T'],
  ['/app/acme/billing-return', '?provider=paypal&subscription_id=I-1'],
  ['/app/acme/billing-return', '?provider=paypal&ba_token=BA-1'],
  ['/zh/accept-invitation', '?from=mail&id=1'],
  // 登录、注册的回跳地址里套着的令牌、邀请与分享地址
  ['/login', '?redirect=%2Faccept-invitation%3Fid%3D1'],
  ['/register', '?redirect=%252Freset-password%253Ftoken%253DT'],
  ['/login', '?redirect=%2Fzh%2Fs%2Fsample%2FT'],
  ['/zh/login', '?redirect=%2Fapp%2Facme%2Fchat%2Fcontext%3Ftoken%3DT'],
  ['/login', '?redirect=%2Fapp%2Facme%2Fbilling-return%3Fprovider%3Dpaypal%26token%3DT'],
  ['/login', '?redirect=%2Fapp%2Facme%2Fbilling-return%3Fprovider%3Dstripe%26providerRef%3Dcs_1'],
])('带令牌的地址：%s%s', (pathname, search) => {
  expect(isTokenAddress(pathname, search)).toBe(true)
})

it.each([
  ['/', '?utm_source=chatgpt'],
  ['/pricing', ''],
  ['/services', '?id=1'],
  ['/login', '?redirect=%2Fapp%2Facme'],
  ['/login', '?redirect=%2Fsettings%2Fprofile'],
  ['/app/acme/billing-return', '?provider=paypal&canceled=true'],
  ['/admin/billing/subscriptions', '?subscription=1&provider_subscription_id=I-1'],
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

it('没有登记项目参数时只有模板自带的规则', () => {
  expect(tokenQueryPattern([])).toBe(
    `[?&](?:token|providerRef|subscription_id|ba_token)=|/accept-invitation/?\\?(?:[^#]*&)?id=|=(?:https?://[^/?&#]*)?(?:/[a-z]{2,3}(?:-[a-z0-9]{2,8})?)?(?:${PVUV_SHARE_PATHS.join('|')})/`,
  )
})

it('项目登记的参数名与模板的一起生效，名字相近的不算', () => {
  const pattern = new RegExp(tokenQueryPattern(['claimCode', 'invite-key', '_t', 'token']), 'i')
  for (const address of [
    '/claim?claimCode=T',
    '/claim?from=mail&CLAIMCODE=T',
    '/join?invite-key=T',
    '/x?_t=T',
    '/login?redirect=/claim?claimCode=T',
    '/reset-password?token=T',
    '/app/acme/billing-return?provider=stripe&providerRef=T',
    '/login?redirect=/s/sample/T',
  ])
    expect(pattern.test(address), address).toBe(true)
  for (const address of [
    '/claim?code=1',
    '/claim?myclaimCode=1',
    '/claim?claimCodes=1',
    '/claimCode',
  ])
    expect(pattern.test(address), address).toBe(false)
})

it.each(['', ' ', 'a b', 'a|b', '.*', 'a=', '?a', 'a(', 'a\\', '1a', '-a', 'é', 'a\n'])(
  '不合格式的参数名直接报错：%j',
  (name) => {
    expect(() => tokenQueryPattern(['claimCode', name])).toThrow('token-params.project.ts')
  },
)

it.each(
  [
    ...new Set([...UTM_PARAMS, ...PVUV_KEPT_QUERY_PARAMS.map((rule) => rule.replace(/=.*/, ''))]),
  ].flatMap((name) => [name, name.toUpperCase()]),
)('与统计保留的参数重名直接报错，不区分大小写：%s', (name) => {
  expect(() => tokenQueryPattern(['claimCode', name])).toThrow(name)
})

it('只是名字相近的不算重名', () => {
  expect(() => tokenQueryPattern(['utm_id_token', 'my_utm_source', 'pvhp'])).not.toThrow()
})
