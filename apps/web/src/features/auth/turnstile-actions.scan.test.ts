import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { AUTH_TURNSTILE_ACTIONS, TURNSTILE_ACTIONS, type TurnstileAction } from '@saas/auth'
// TypeScript 7 只提供词法扫描器的 JS 接口（unstable），足够按语法拆实参并跳过注释
import { SyntaxKind } from 'typescript/unstable/ast'
import { createScanner } from 'typescript/unstable/ast/scanner'
import { describe, expect, it } from 'vitest'

// update-turnstile-action：服务端按入口核对 siteverify 返回的动作名，前端 useTurnstile 传的动作名
// 必须与该入口服务端期望的一致，否则生产环境里这个入口的每次提交都会被 403 拒绝（测试 key 下看不出来）。
// 静态扫描：
// 1. 每处 useTurnstile 都传了动作名，并能对上一个服务端入口——认证表单按同一组件里调用的 authClient 方法
//    对上 AUTH_TURNSTILE_ACTIONS，其他入口按下方 OTHER_ENTRIES 对上服务端文件里的 `expectedAction`；
// 2. 服务端期望的每个动作名都有前端在用（SERVER_ONLY 中说明的除外）。

const ROOT = join(import.meta.dirname, '../../../../..')
const plugins = readdirSync(join(ROOT, 'plugins')).filter((name) =>
  statSync(join(ROOT, 'plugins', name)).isDirectory(),
)
const UI_DIRS = [
  'apps/web/src',
  ...plugins.flatMap((plugin) => [`plugins/${plugin}/src`, `plugins/${plugin}/routes`]),
]
const SERVER_DIRS = ['apps/web/src', ...plugins.map((plugin) => `plugins/${plugin}/src`)]

/** authClient 方法 → Better Auth 接口路径（长的写在前面，避免 requestPasswordReset 先匹配） */
const AUTH_CLIENT_PATHS: readonly [string, keyof typeof AUTH_TURNSTILE_ACTIONS][] = [
  ['emailOtp.requestPasswordReset(', '/email-otp/request-password-reset'],
  ['emailOtp.sendVerificationOtp(', '/email-otp/send-verification-otp'],
  ['forgetPassword.emailOtp(', '/forget-password/email-otp'],
  ['signUp.email(', '/sign-up/email'],
  ['signIn.email(', '/sign-in/email'],
  ['signIn.emailOtp(', '/sign-in/email-otp'],
  ['signIn.magicLink(', '/sign-in/magic-link'],
  ['requestPasswordReset(', '/request-password-reset'],
  ['sendVerificationEmail(', '/send-verification-email'],
]

/**
 * 不经 Better Auth 的入口：前端文件 + useTurnstile 第二个参数的写法 → 动作名，
 * 以及服务端文件里 `expectedAction:` 的写法。动作名是变量时在这里列出它的全部取值。
 */
const OTHER_ENTRIES: readonly {
  client: string
  clientArg: string
  server: string
  serverArg: string
  actions: readonly TurnstileAction[]
}[] = [
  {
    client: 'apps/web/src/features/growth/forms.tsx',
    clientArg: 'feature',
    server: 'apps/web/src/features/growth/http.ts',
    serverArg: 'feature',
    actions: ['waitlist', 'newsletter'],
  },
  {
    client: 'plugins/studio/src/web/gallery/report-dialog.tsx',
    clientArg: "'studio_report'",
    server: 'plugins/studio/src/web/reports-http.ts',
    serverArg: "'studio_report'",
    actions: ['studio_report'],
  },
]

/** 服务端期望、但没有前端小组件的动作名，及原因 */
const SERVER_ONLY: Partial<Record<TurnstileAction, string>> = {
  'verify-email':
    '/send-verification-email 只在已登录时由页面调用（免 Turnstile）；匿名调用必须带这个动作名的令牌',
}

const HOW_TO_FIX =
  '新增或改动人机验证入口时：1. 在 packages/auth/src/turnstile-actions.ts 的 TURNSTILE_ACTIONS 加动作名；' +
  '2. 前端 useTurnstile(siteKey, <动作名>) 与服务端 requireTurnstile 的 expectedAction 传同一个值' +
  '（认证接口在 protection.ts 的 AUTH_TURNSTILE_ACTIONS 登记路径）；' +
  '3. 非认证入口在本测试的 OTHER_ENTRIES 登记前端文件、服务端文件与动作名。'

function files(dir: string): string[] {
  const absolute = join(ROOT, dir)
  try {
    statSync(absolute)
  } catch {
    return []
  }
  return readdirSync(absolute, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) => !file.split(sep).includes('paraglide') && !file.endsWith('.gen.ts'))
    .map((file) => relative(ROOT, join(absolute, file)).split(sep).join('/'))
}

/**
 * 用 TypeScript 自带的词法扫描器读出调用的实参（跳过注释与空白），每个实参为其词法单元，
 * 按顶层逗号拆分。`open` 是调用的 `(` 在源码中的位置。实参只是普通表达式，从 `(` 开始扫描不受文件里 JSX 的影响。
 */
function callArgs(source: string, open: number): string[][] {
  const scanner = createScanner(true, 0, source, open)
  if (scanner.scan() !== SyntaxKind.OpenParenToken) throw new Error('调用位置不是左括号')
  const args: string[][] = [[]]
  let depth = 0
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    if (OPEN.has(kind)) depth++
    if (CLOSE.has(kind)) {
      if (depth === 0) return args.filter((arg) => arg.length > 0)
      depth--
    }
    if (kind === SyntaxKind.CommaToken && depth === 0) args.push([])
    else args.at(-1)?.push(scanner.getTokenText())
  }
  throw new Error('调用缺少右括号')
}
const OPEN = new Set([
  SyntaxKind.OpenParenToken,
  SyntaxKind.OpenBracketToken,
  SyntaxKind.OpenBraceToken,
])
const CLOSE = new Set([
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBracketToken,
  SyntaxKind.CloseBraceToken,
])

/** 源码中某个函数的全部调用位置（返回各自 `(` 的下标），跳过注释里提到的同名调用 */
function callSites(source: string, pattern: RegExp): number[] {
  return [...source.matchAll(pattern)]
    .filter((match) => {
      const line = source.slice(source.lastIndexOf('\n', match.index) + 1, match.index).trim()
      return !line.startsWith('//') && !line.startsWith('*') && !line.startsWith('/*')
    })
    .map((match) => match.index + match[0].length - 1)
}

interface ClientCall {
  file: string
  arg: string | undefined
  /** 本次调用到同文件下一处 useTurnstile 之间的源码（即同一个表单组件） */
  segment: string
}

function clientCalls(): ClientCall[] {
  const calls: ClientCall[] = []
  for (const file of [...new Set(UI_DIRS.flatMap(files))]) {
    if (file === 'apps/web/src/features/auth/turnstile.tsx') continue
    const source = readFileSync(join(ROOT, file), 'utf8')
    const opens = callSites(source, /\buseTurnstile\(/g)
    opens.forEach((open, i) => {
      calls.push({
        file,
        arg: callArgs(source, open)[1]?.join(' '),
        segment: source.slice(open, opens[i + 1] ?? source.length),
      })
    })
  }
  return calls
}

/**
 * 一段源码里每处 requireTurnstile / checkTurnstile 调用第 4 个实参中 `expectedAction` 的完整写法
 * （词法单元以空格连接，注释不计）；没有该项或 options 不是对象字面量时记为 `(缺失)`。
 */
function expectedActionsIn(source: string): string[] {
  return callSites(source, /\b(?:requireTurnstile|checkTurnstile)\(/g).map((open) => {
    const options = callArgs(source, open)[3] ?? []
    if (options[0] !== '{' || options.at(-1) !== '}') return '(缺失)'
    const properties = callArgs(`(${options.slice(1, -1).join(' ')})`, 0)
    const property = properties.find((tokens) => tokens[0] === 'expectedAction')
    if (property === undefined) return '(缺失)'
    // 简写 `{ expectedAction }` 等同于 `expectedAction: expectedAction`
    return property.length === 1 ? 'expectedAction' : property.slice(2).join(' ')
  })
}

const serverExpectedActions = (file: string) =>
  expectedActionsIn(readFileSync(join(ROOT, file), 'utf8'))

const literal = (arg: string) => /^'([\w-]+)'$/.exec(arg)?.[1]

/** 一处前端调用对应的动作名；对不上时返回说明怎么改的错误 */
function resolve(call: ClientCall): { actions: readonly string[] } | { error: string } {
  if (call.arg === undefined)
    return { error: `${call.file} 的 useTurnstile 没有传动作名。${HOW_TO_FIX}` }
  const other = OTHER_ENTRIES.find((entry) => entry.client === call.file)
  if (other)
    return call.arg === other.clientArg
      ? { actions: other.actions }
      : { error: `${call.file} 的动作名写法与 OTHER_ENTRIES 登记的不同。${HOW_TO_FIX}` }
  const paths = new Set(
    AUTH_CLIENT_PATHS.filter(([method]) => call.segment.includes(method)).map(([, path]) => path),
  )
  // requestPasswordReset( 也会匹配到 emailOtp.requestPasswordReset(，去掉被包含的短匹配
  if (paths.has('/email-otp/request-password-reset')) paths.delete('/request-password-reset')
  const [path, ...rest] = paths
  if (path === undefined || rest.length > 0)
    return {
      error:
        `${call.file} 的 useTurnstile(${call.arg}) 所在组件应恰好调用一个受保护的 authClient 方法，` +
        `否则无法确认它对应的服务端入口。${HOW_TO_FIX}`,
    }
  const expected = AUTH_TURNSTILE_ACTIONS[path]
  return literal(call.arg) === expected
    ? { actions: [expected] }
    : { error: `${call.file} 调用 ${path}，useTurnstile 应传 '${expected}'。${HOW_TO_FIX}` }
}

describe('Turnstile 动作名前后端一致', () => {
  const calls = clientCalls()

  it('扫描到全部前端入口', () => {
    expect(calls.length).toBeGreaterThanOrEqual(7)
  })

  it.each(calls.map((call) => [`${call.file} ${call.arg ?? '(未传动作名)'}`, call] as const))(
    '%s 与服务端期望一致',
    (_name, call) => {
      const result = resolve(call)
      if ('error' in result) expect.fail(result.error)
    },
  )

  it('非认证入口的服务端用同一个动作名（按实际调用的完整实参比对）', () => {
    for (const entry of OTHER_ENTRIES) {
      const values = serverExpectedActions(entry.server)
      expect(
        values,
        `${entry.server} 每处 requireTurnstile / checkTurnstile 的 options 都应原样写 ` +
          `expectedAction: ${entry.serverArg}（不要写表达式或改名）。${HOW_TO_FIX}`,
      ).toEqual(values.length > 0 ? values.map(() => entry.serverArg) : [entry.serverArg])
    }
  })

  it('读取 expectedAction 时跳过注释，表达式按完整实参比对', () => {
    const call = (options: string) =>
      expectedActionsIn(`await requireTurnstile(secret, token, ip, ${options})`)
    expect(
      call(`{
        source: 'growth',
        // 与前端 useTurnstile 的动作名一致
        expectedAction: /* 表单名即动作名 */ feature,
      }`),
    ).toEqual(['feature'])
    expect(
      call("{ source: 'growth', expectedAction: feature === 'newsletter' ? 'waitlist' : feature }"),
    ).toEqual(["feature === 'newsletter' ? 'waitlist' : feature"])
    expect(call("{ source: 'growth' }")).toEqual(['(缺失)'])
    expect(call('options')).toEqual(['(缺失)'])
    expect(call('{ expectedAction }')).toEqual(['expectedAction'])
    expect(expectedActionsIn('// 不要直接 requireTurnstile(a, b, c, {})')).toEqual([])
  })

  it('服务端调用 requireTurnstile / checkTurnstile 的文件都已登记', () => {
    const servers = new Set(OTHER_ENTRIES.map((entry) => entry.server))
    for (const file of [...new Set(SERVER_DIRS.flatMap(files))]) {
      const source = readFileSync(join(ROOT, file), 'utf8')
      if (!/\b(requireTurnstile|checkTurnstile)\(/.test(source)) continue
      expect(
        servers.has(file),
        `${file} 校验了 Turnstile 但没有登记到 OTHER_ENTRIES。${HOW_TO_FIX}`,
      ).toBe(true)
    }
  })

  it('服务端期望的每个动作名都有前端入口在用', () => {
    const expected = new Set<string>([
      ...Object.values(AUTH_TURNSTILE_ACTIONS),
      ...OTHER_ENTRIES.flatMap((entry) => entry.actions),
    ])
    expect([...expected].sort()).toEqual([...TURNSTILE_ACTIONS].sort())
    const clientActions = new Set(
      calls.flatMap((call) => {
        const result = resolve(call)
        return 'actions' in result ? result.actions : []
      }),
    )
    const missing = [...expected].filter(
      (action) => !clientActions.has(action) && !(action in SERVER_ONLY),
    )
    expect(
      missing,
      `这些动作名没有前端 useTurnstile 在用，也未在 SERVER_ONLY 说明原因。${HOW_TO_FIX}`,
    ).toEqual([])
  })
})
