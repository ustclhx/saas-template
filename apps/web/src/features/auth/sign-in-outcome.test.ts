import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Node, parseSync, Visitor } from 'oxc-parser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { finishSignIn } from './sign-in-outcome.ts'

// 「没有会话却当成登录成功」的守卫（add-two-factor-sign-in）：
// 1. finishSignIn 只在返回里确实有会话时跳转；
// 2. 静态扫描：每处会返回会话的认证调用，都在同一个提交处理函数里把结果交给 finishSignIn。

const ROOT = join(import.meta.dirname, '../../../../..')
const HOW_TO_FIX =
  '登录类接口返回成功不等于已登录（账号开了两步验证时没有会话）。' +
  '请在同一个处理函数里用 finishSignIn(data, onPending) 处理返回值，不要自己跳转。'

/**
 * 成功时可能建立会话的客户端方法，以及直接请求接口的写法。按「对象.方法」的调用写法识别，
 * 把方法赋给变量、用方括号取方法名的写法认不出来。
 */
const SIGN_IN_METHODS =
  /\b(?:signIn\??\.(?:email|emailOtp|username|phoneNumber)|signUp\??\.email|twoFactor\??\.verify\w+)$/
/** 个人资料与安全页开启两步验证时已经登录 */
const SIGNED_IN_CLIENT = /^accountAuthClient\(/
const SIGN_IN_ENDPOINTS =
  /['"`][^'"`]*\/(?:sign-in\/(?:email|email-otp|username|phone-number)|sign-up\/email|two-factor\/verify-[\w-]+)['"`]/

function unhandledSignIns(file: string, source: string): string[] {
  const { program, errors } = parseSync(file, source)
  if (errors.length > 0) throw new Error(`${file} 解析失败：${errors[0]?.message}`)
  const signIns: Node[] = []
  const finishes: Node[] = []
  const functions: Node[] = []
  const collect = (node: Node) => void functions.push(node)
  new Visitor({
    CallExpression: (node) => {
      const callee = source.slice(node.callee.start, node.callee.end).replace(/\s+/g, '')
      if (SIGN_IN_METHODS.test(callee) && !SIGNED_IN_CLIENT.test(callee)) signIns.push(node)
      if (callee === 'finishSignIn') finishes.push(node)
    },
    FunctionDeclaration: collect,
    FunctionExpression: collect,
    ArrowFunctionExpression: collect,
  }).visit(program)
  const inside = (node: Node, outer: Node) => outer.start <= node.start && node.end <= outer.end
  return signIns
    .filter((call) => {
      // 最外层是组件本身；往里一层是提交处理函数，只在组件别处调用 finishSignIn 不算处理了这次登录
      const enclosing = functions.filter((fn) => inside(call, fn)).sort((a, b) => a.start - b.start)
      const handler = enclosing[1] ?? enclosing[0]
      return !handler || !finishes.some((finish) => inside(finish, handler))
    })
    .map((call) => `${file}：${source.slice(call.start, call.end).split('(')[0]}`)
}

const sources = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', 'apps/web/src', 'plugins'],
  { cwd: ROOT, encoding: 'utf8' },
)
  .split('\n')
  .filter((file) => /\.tsx?$/.test(file) && !/\.(?:test|node)\.tsx?$/.test(file))
  .filter((file) => !/\/(?:test|tests|e2e|node|paraglide[\w-]*)\//.test(file))
  .flatMap((file) => {
    try {
      return [{ file, source: readFileSync(join(ROOT, file), 'utf8') }]
    } catch {
      return [] // 已删除但还在索引里
    }
  })

describe('认证流程的去处保留语言与目标', () => {
  const LANGUAGE_FREE = /^\/(?:app|account)(?:[/?]|$)/
  /** 魔法链接的失败去处会写进邮件，只能带语言 */
  const inMagicLink = (source: string, index: number) =>
    source.startsWith('signIn.magicLink(', source.lastIndexOf('signIn.', index))
  /** 验证、重置邮件的回跳没带上邀请，失败去处写死，或成功去处、找回密码的去处写死成按地址区分语言的页面（/app、/account 的语言看 Cookie，可以写死） */
  const lostDestinations = (file: string, source: string) =>
    [...source.matchAll(/\b(errorCallbackURL|callbackURL|redirectTo):\s*([^,\n]+)/g)]
      .filter(({ 1: field = '', 2: value = '', index }) =>
        field === 'errorCallbackURL'
          ? value !== (inMagicLink(source, index) ? 'loginHref(getLocale())' : 'signInErrorURL()')
          : (/^['"`]/.test(value) && !LANGUAGE_FREE.test(value.slice(1, -1))) ||
            /^loginHref\(getLocale\(\), '\/(?:verify-email|reset-password)/.test(
              source.slice(index + field.length + 2),
            ),
      )
      .map(([text]) => `${file}：${text}`)

  it('没有写死的失败去处，公开页面的去处带语言', () => {
    expect(
      sources.flatMap(({ file, source }) => lostDestinations(file, source)),
      '第三方登录的失败去处用 signInErrorURL()，魔法链接用 loginHref(getLocale())；验证、重置邮件的回跳用 mailReturnURL(路径)，其他公开页面用 loginHref(getLocale(), 路径)（features/auth/login-href.ts，signInErrorURL、mailReturnURL 在 session-end.ts）',
    ).toEqual([])
    const bad =
      "errorCallbackURL: '/login',\ncallbackURL: '/verify-email',\ncallbackURL: '/account',\nredirectTo: '/reset-password',\nredirectTo: loginHref(getLocale(), '/reset-password'),\nredirectTo: mailReturnURL('/reset-password'),"
    expect(lostDestinations('x', bad)).toHaveLength(4)
    const call = (method: string, url: string) =>
      lostDestinations('x', `signIn.${method}({\n  errorCallbackURL: ${url},\n})`)
    expect(call('magicLink', 'loginHref(getLocale())')).toEqual([])
    expect(call('magicLink', 'signInErrorURL()')).toHaveLength(1)
    expect(call('social', 'signInErrorURL()')).toEqual([])
    expect(call('social', 'loginHref(getLocale())')).toHaveLength(1)
  })
})

describe('登录结果只经 finishSignIn 判断', () => {
  it('每处登录调用都处理了「还没有会话」', () => {
    const candidates = sources.filter(({ source }) => /signIn|signUp|twoFactor/.test(source))
    expect(candidates.length).toBeGreaterThanOrEqual(3)
    expect(
      candidates.flatMap(({ file, source }) => unhandledSignIns(file, source)),
      HOW_TO_FIX,
    ).toEqual([])
  })

  it('页面不绕过客户端直接请求登录接口', () => {
    expect(
      sources.filter(({ source }) => SIGN_IN_ENDPOINTS.test(source)).map(({ file }) => file),
      HOW_TO_FIX,
    ).toEqual([])
  })

  it('认得出没有处理返回值的写法', () => {
    const form = (body: string) =>
      unhandledSignIns(
        'inline.tsx',
        `function Form() { const f = { onSubmit: async () => { ${body} } }; finishSignIn(x, y) }`,
      )
    expect(
      form('const data = await run(() => authClient().signIn.email({})); if (data) go()'),
    ).toHaveLength(1)
    expect(
      form('const data = await run(() => authClient().signIn.email({})); finishSignIn(data, p)'),
    ).toEqual([])
    expect(form('await authClient().twoFactor.verifyTotp({ code })')).toHaveLength(1)
    expect(form('const c = authClient(); await c.twoFactor.verifyTotp({ code })')).toHaveLength(1)
    expect(
      form('const { twoFactor } = authClient(); await twoFactor.verifyBackupCode({ code })'),
    ).toHaveLength(1)
    // 帐户页开启两步验证本来就已登录
    expect(form('await accountAuthClient(id).twoFactor.verifyTotp({ code })')).toEqual([])
  })
})

describe('finishSignIn', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['普通登录', { redirect: false, token: 'session', user: {} }, '/app', []],
    ['需要第二步', { twoFactorRedirect: true, twoFactorMethods: ['totp'] }, null, ['two-factor']],
    ['注册后须先验证邮箱', { token: null, user: {} }, null, ['no-session']],
    ['未知返回', {}, null, ['no-session']],
  ])('%s', (_name, data, destination, pending) => {
    const assign = vi.fn()
    vi.stubGlobal('window', { location: { search: '', assign } })
    const onPending = vi.fn()
    finishSignIn(data, onPending)
    expect(assign.mock.calls.flat()).toEqual(destination === null ? [] : [destination])
    expect(onPending.mock.calls.flat()).toEqual(pending)
  })
})
