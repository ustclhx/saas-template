// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react'
import { hydrateRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LAST_LOGIN_METHOD_COOKIE, type LastLoginMethod } from './options.ts'
import { useInvitationSearch, useVisitorHints } from './visitor-hints.ts'

const seen: string[] = []
function Hints({ lastMethod }: { lastMethod?: LastLoginMethod | null }) {
  const hints = useVisitorHints(
    lastMethod === undefined ? {} : { lastMethod },
    new URLSearchParams(window.location.search).get('error') ?? undefined,
  )
  const text = `${hints.lastMethod ?? 'none'} ${hints.error ?? 'none'}`
  seen.push(text)
  return <p>{text}</p>
}

const remember = (method: string) => {
  // biome-ignore lint/suspicious/noDocumentCookie: 与 Better Auth 写入的 Cookie 相同，happy-dom 没有 cookieStore
  document.cookie = `${LAST_LOGIN_METHOD_COOKIE}=${method}; path=/`
}
let root: Root | undefined
beforeEach(() => {
  seen.length = 0
  remember('email-otp')
  window.history.replaceState(null, '', '/login?error=ACCESS_DENIED')
})
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  cleanup()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

it('预渲染页：静态 HTML 不含因访客而异的内容，水合后读出，没有水合报错，之后不再变化', async () => {
  const errors = vi.spyOn(console, 'error')
  const html = renderToString(<Hints />)
  expect(html).toBe('<p>none none</p>')
  document.body.innerHTML = `<div id="app">${html}</div>`
  const container = document.getElementById('app') as HTMLElement
  const recovered = vi.fn()
  await act(async () => {
    root = hydrateRoot(container, <Hints />, { onRecoverableError: recovered })
  })
  expect(container.textContent).toBe('email-otp ACCESS_DENIED')
  expect([errors.mock.calls, recovered.mock.calls]).toEqual([[], []])
  // 登录成功等操作会改 Cookie；页面已经标出的方式不跟着变
  remember('google')
  await act(async () => root?.render(<Hints />))
  expect(container.textContent).toBe('email-otp ACCESS_DENIED')
})

it('站内进入预渲染的登录页：第一次渲染就是最终内容', () => {
  render(<Hints />)
  expect(screen.getByText('email-otp ACCESS_DENIED')).toBeTruthy()
  expect(new Set(seen)).toEqual(new Set(['email-otp ACCESS_DENIED']))
})

it('动态页：用服务端读到的方式，HTML 里就有，不看浏览器的 Cookie', () => {
  expect(renderToString(<Hints lastMethod="google" />)).toBe('<p>google ACCESS_DENIED</p>')
  render(<Hints lastMethod={null} />)
  expect(screen.getByText('none ACCESS_DENIED')).toBeTruthy()
})

it('邀请参数与其他两项一样：预渲染页的 HTML 不含，水合后读出；动态页的 HTML 里就有', async () => {
  const page = '/accept-invitation?id=01900000-0000-7000-8000-000000000001'
  function Carried(props: { lastMethod?: LastLoginMethod | null }) {
    return <p>{useInvitationSearch(props, page).redirect ?? 'none'}</p>
  }
  expect(renderToString(<Carried lastMethod={null} />)).toBe(`<p>${page}</p>`)
  const errors = vi.spyOn(console, 'error')
  const html = renderToString(<Carried />)
  expect(html).toBe('<p>none</p>')
  document.body.innerHTML = `<div id="app">${html}</div>`
  const container = document.getElementById('app') as HTMLElement
  await act(async () => {
    root = hydrateRoot(container, <Carried />)
  })
  expect([container.textContent, errors.mock.calls]).toEqual([page, []])
})
