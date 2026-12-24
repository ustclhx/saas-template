import { runInNewContext } from 'node:vm'
import { isTokenAddress } from '@saas/shared/route-path'
import { expect, it, vi } from 'vitest'

// 项目登记的参数名要同时进应用代码的判断与页面里的守门代码
vi.mock('../../../../../packages/shared/src/token-params.project.ts', () => ({
  projectTokenParams: ['claimCode'],
}))

import { cloudflareGuardScript } from './head.ts'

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
