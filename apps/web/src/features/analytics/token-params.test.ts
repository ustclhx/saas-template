import { runInNewContext } from 'node:vm'
import { analyticsUrl, captureFirstTouch } from '@saas/shared/analytics'
import { isTokenAddress, tokenQueryPattern } from '@saas/shared/route-path'
import { expect, it, vi } from 'vitest'

// 项目登记的参数名要同时进应用代码的判断与页面里的守门代码
vi.mock('../../../../../packages/shared/src/token-params.project.ts', () => ({
  projectTokenParams: ['claimCode'],
}))

import { cloudflareGuardScript } from './head.ts'
import { PVUV_KEPT_QUERY_PARAMS, rewritePvuvUrl } from './pvuv-rewrite.ts'

/** 守门代码是否拦下信标：拦下时写入的 token 读不到 */
function blocked(pathname: string, search: string) {
  const window: Record<string, unknown> = {
    location: { pathname, search },
    addEventListener: () => {},
  }
  window.window = window
  runInNewContext(cloudflareGuardScript(), window)
  window.__cfBeacon = { token: 'x' }
  return window.__cfBeacon === undefined
}

it.each([
  ['/claim', '?claimCode=T', true],
  ['/zh/claim', '?from=mail&claim%43ode=T', true],
  ['/login', '?redirect=%2Fclaim%3FclaimCode%3DT', true],
  ['/reset-password', '?token=T', true],
  ['/claim', '?code=1', false],
  ['/pricing', '', false],
])('项目登记的参数名：%s%s → %s', (pathname, search, expected) => {
  expect(isTokenAddress(pathname, search)).toBe(expected)
  expect(blocked(pathname, search)).toBe(expected)
})

// 逐个通道真的跑一遍：会留下值的参数都不许登记成令牌参数，新增保留参数而没进名单时这里会失败
const ORIGIN = 'https://app.example'
const channels: Record<string, (url: URL) => string> = {
  Plausible: analyticsUrl,
  首触归因: (url) => JSON.stringify(captureFirstTouch({ url })),
  pvuv: (url) =>
    rewritePvuvUrl(url.href, { origin: ORIGIN, keptQueryParams: PVUV_KEPT_QUERY_PARAMS }) ?? '',
}
const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']
const OTHERS = ['ref', 'source', 'gclid', 'fbclid', 'msclkid', 'utm_id', 'claimCode', '__pvhp']

it.each(Object.entries(channels))('%s 保留值的参数都不能登记成令牌参数', (_name, send) => {
  const kept = [...UTM, ...OTHERS].filter((name) =>
    send(new URL(`${ORIGIN}/claim?${name}=secretvalue`)).includes('secretvalue'),
  )
  expect(kept).toEqual(UTM)
  for (const name of kept) expect(() => tokenQueryPattern([name]), name).toThrow(name)
})

it('pvuv 的蜜罐参数同样不能登记', () => {
  expect(channels.pvuv?.(new URL(`${ORIGIN}/claim?__pvhp=1`))).toContain('__pvhp=1')
  expect(() => tokenQueryPattern(['__pvhp'])).toThrow('__pvhp')
})
