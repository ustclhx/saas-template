import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { AUTH_TURNSTILE_ACTIONS, TURNSTILE_ACTIONS, type TurnstileAction } from '@saas/auth'
// TypeScript 7 的 JS 接口只有 unstable 子路径；用 oxc-parser 的稳定接口按 TS/TSX 语法解析，
// 调用与属性都从语法树读取：注释、模板插值、JSX 都不会被误读。
import { type Node, parseSync, Visitor } from 'oxc-parser'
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

/** authClient 方法（被调用成员的末尾路径）→ Better Auth 接口路径 */
const AUTH_CLIENT_PATHS: readonly [string, keyof typeof AUTH_TURNSTILE_ACTIONS][] = [
  ['emailOtp.requestPasswordReset', '/email-otp/request-password-reset'],
  ['emailOtp.sendVerificationOtp', '/email-otp/send-verification-otp'],
  ['forgetPassword.emailOtp', '/forget-password/email-otp'],
  ['signUp.email', '/sign-up/email'],
  ['signIn.email', '/sign-in/email'],
  ['signIn.emailOtp', '/sign-in/email-otp'],
  ['signIn.magicLink', '/sign-in/magic-link'],
  ['requestPasswordReset', '/request-password-reset'],
  ['sendVerificationEmail', '/send-verification-email'],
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

type Call = Extract<Node, { type: 'CallExpression' }>

interface Parsed {
  source: string
  /** 全部调用，按源码位置排序 */
  calls: Call[]
  comments: readonly { start: number; end: number }[]
}

/** 按文件扩展名解析为 TS 或 TSX；语法错误直接失败，避免漏扫 */
function parse(source: string, file = 'inline.ts'): Parsed {
  const result = parseSync(file, source)
  if (result.errors.length > 0)
    throw new Error(`${file} 解析失败：${result.errors.map((error) => error.message).join('; ')}`)
  const calls: Call[] = []
  new Visitor({ CallExpression: (node) => void calls.push(node) }).visit(result.program)
  calls.sort((a, b) => a.start - b.start)
  return { source, calls, comments: result.comments }
}

/** 被调用者的点号路径，如 `authClient().signIn.email`；不是标识符、调用或成员访问时为空 */
function calleePath(node: Node): string | undefined {
  if (node.type === 'Identifier') return node.name
  if (node.type === 'CallExpression') {
    const callee = calleePath(node.callee)
    return callee === undefined ? undefined : `${callee}()`
  }
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    const object = calleePath(node.object)
    return object === undefined ? undefined : `${object}.${node.property.name}`
  }
  return undefined
}

const callsTo = (parsed: Parsed, names: readonly string[]) =>
  parsed.calls.filter((call) => names.includes(calleePath(call.callee) ?? ''))

/** 节点的源码写法：去掉其中的注释，空白合并为一个空格 */
function text(parsed: Parsed, node: { start: number; end: number }): string {
  let out = ''
  let at = node.start
  for (const comment of parsed.comments) {
    if (comment.end <= node.start || comment.start >= node.end) continue
    out += `${parsed.source.slice(at, comment.start)} `
    at = comment.end
  }
  return `${out}${parsed.source.slice(at, node.end)}`.replace(/\s+/g, ' ').trim()
}

interface ClientCall {
  file: string
  arg: string | undefined
  /** 本次调用到同文件下一处 useTurnstile 之间（即同一个表单组件）调用到的成员路径 */
  callees: string[]
}

function clientCalls(): ClientCall[] {
  const calls: ClientCall[] = []
  for (const file of [...new Set(UI_DIRS.flatMap(files))]) {
    if (file === 'apps/web/src/features/auth/turnstile.tsx') continue
    const parsed = parse(readFileSync(join(ROOT, file), 'utf8'), file)
    const sites = callsTo(parsed, ['useTurnstile'])
    sites.forEach((site, i) => {
      const end = sites[i + 1]?.start ?? parsed.source.length
      const action = site.arguments[1]
      calls.push({
        file,
        arg: action === undefined ? undefined : text(parsed, action),
        callees: parsed.calls
          .filter((call) => call.start >= site.start && call.start < end)
          .flatMap((call) => calleePath(call.callee) ?? []),
      })
    })
  }
  return calls
}

/**
 * 一段源码里每处 requireTurnstile / checkTurnstile 调用第 4 个实参中 `expectedAction` 的完整写法
 * （注释不计）；没有该项或 options 不是对象字面量时记为 `(缺失)`。
 */
function expectedActionsIn(source: string, file?: string): string[] {
  const parsed = parse(source, file)
  return callsTo(parsed, ['requireTurnstile', 'checkTurnstile']).map((call) => {
    const options = call.arguments[3]
    if (options?.type !== 'ObjectExpression') return '(缺失)'
    const property = options.properties.find(
      (entry) =>
        entry.type === 'Property' &&
        !entry.computed &&
        entry.key.type === 'Identifier' &&
        entry.key.name === 'expectedAction',
    )
    if (property?.type !== 'Property') return '(缺失)'
    // 简写 `{ expectedAction }` 等同于 `expectedAction: expectedAction`
    return text(parsed, property.value)
  })
}

const serverExpectedActions = (file: string) =>
  expectedActionsIn(readFileSync(join(ROOT, file), 'utf8'), file)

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
    AUTH_CLIENT_PATHS.filter(([method]) =>
      call.callees.some((callee) => callee === method || callee.endsWith(`.${method}`)),
    ).map(([, path]) => path),
  )
  // requestPasswordReset 也会匹配到 emailOtp.requestPasswordReset，去掉被包含的短匹配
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

  it('行首块注释结束后，同一行的真实调用要统计', () => {
    expect(
      expectedActionsIn(
        "/* 先校验 */ await requireTurnstile(a, b, c, { expectedAction: 'login' })",
      ),
    ).toEqual(["'login'"])
  })

  it('多行块注释里没有星号前缀的示例调用不算', () => {
    expect(
      expectedActionsIn(`/*
  示例：
  requireTurnstile(secret, token, ip, { expectedAction: 'example' })
*/
export const x = 1`),
    ).toEqual([])
  })

  it('实参里的模板插值含括号与逗号时，仍读对后面的实参', () => {
    expect(
      expectedActionsIn(
        "await requireTurnstile(a, `${token(1, 2)})`, c, { expectedAction: 'signup' })",
      ),
    ).toEqual(["'signup'"])
  })

  it('服务端调用 requireTurnstile / checkTurnstile 的文件都已登记', () => {
    const servers = new Set(OTHER_ENTRIES.map((entry) => entry.server))
    for (const file of [...new Set(SERVER_DIRS.flatMap(files))]) {
      const parsed = parse(readFileSync(join(ROOT, file), 'utf8'), file)
      if (callsTo(parsed, ['requireTurnstile', 'checkTurnstile']).length === 0) continue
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
