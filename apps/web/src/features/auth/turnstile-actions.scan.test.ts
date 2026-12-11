import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, sep } from 'node:path'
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

/** authClient 上的方法（接收对象之后的路径）→ Better Auth 接口路径 */
const AUTH_CLIENT_PATHS: readonly [string, keyof typeof AUTH_TURNSTILE_ACTIONS][] = [
  ['emailOtp.requestPasswordReset', '/email-otp/request-password-reset'],
  ['emailOtp.sendVerificationOtp', '/email-otp/send-verification-otp'],
  ['forgetPassword.emailOtp', '/forget-password/email-otp'],
  ['signUp.email', '/sign-up/email'],
  ['signIn.email', '/sign-in/email'],
  ['signIn.emailOtp', '/sign-in/email-otp'],
  ['signIn.magicLink', '/sign-in/magic-link'],
  ['twoFactor.verifyTotp', '/two-factor/verify-totp'],
  ['twoFactor.verifyBackupCode', '/two-factor/verify-backup-code'],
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
  /** 相对仓库根目录的文件路径，用来解析相对导入 */
  file: string
  source: string
  program: Extract<Node, { type: 'Program' }>
  /** 全部调用，按源码位置排序 */
  calls: Call[]
  /** 全部函数（声明、表达式、箭头函数）的源码范围 */
  functions: Range[]
  /** 以大写字母开头命名的函数（React 组件约定）的源码范围 */
  components: Range[]
  /** 非导入的局部绑定（参数、变量）及其所在函数范围，用来判断导入名是否被覆盖 */
  bindings: { name: string; scope: Range }[]
  comments: readonly Range[]
}
interface Range {
  start: number
  end: number
}

/** 解构写法里绑定的全部名字 */
function patternNames(node: Node | null | undefined): string[] {
  if (!node) return []
  switch (node.type) {
    case 'Identifier':
      return [node.name]
    case 'ObjectPattern':
      return node.properties.flatMap((entry) =>
        patternNames(entry.type === 'RestElement' ? entry.argument : entry.value),
      )
    case 'ArrayPattern':
      return node.elements.flatMap((element) => patternNames(element))
    case 'AssignmentPattern':
      return patternNames(node.left)
    case 'RestElement':
      return patternNames(node.argument)
    case 'TSParameterProperty':
      return patternNames(node.parameter)
    default:
      return []
  }
}
const isComponentName = (name: string | undefined) => name !== undefined && /^[A-Z]/.test(name)

/** 按文件扩展名解析为 TS 或 TSX；语法错误直接失败，避免漏扫 */
function parse(source: string, file = 'inline.tsx'): Parsed {
  const result = parseSync(file, source)
  if (result.errors.length > 0)
    throw new Error(`${file} 解析失败：${result.errors.map((error) => error.message).join('; ')}`)
  const calls: Call[] = []
  const functions: Range[] = []
  const components: Range[] = []
  const params: { name: string; scope: Range }[] = []
  const variables: { name: string; at: number }[] = []
  const fn = (node: Range & { params: readonly unknown[] }) => {
    functions.push(node)
    for (const param of node.params)
      for (const name of patternNames(param as Node)) params.push({ name, scope: node })
  }
  new Visitor({
    CallExpression: (node) => void calls.push(node),
    FunctionDeclaration: (node) => {
      fn(node)
      if (isComponentName(node.id?.name)) components.push(node)
    },
    FunctionExpression: fn,
    ArrowFunctionExpression: fn,
    // catch (e) 的绑定只在 catch 块内有效
    CatchClause: (node) => {
      for (const name of patternNames(node.param)) params.push({ name, scope: node.body })
    },
    VariableDeclarator: (node) => {
      for (const name of patternNames(node.id)) variables.push({ name, at: node.start })
      const init = node.init
      if (
        node.id.type === 'Identifier' &&
        isComponentName(node.id.name) &&
        (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression')
      )
        components.push(init)
    },
  }).visit(result.program)
  calls.sort((a, b) => a.start - b.start)
  const parsed = {
    file,
    source,
    program: result.program,
    calls,
    functions,
    components,
    bindings: params,
    comments: result.comments,
  }
  // 变量的作用范围取声明所在的最内层函数（不区分块作用域：宁可多判为被覆盖，也不误认接收对象）
  for (const variable of variables)
    params.push({ name: variable.name, scope: enclosingFunction(parsed, variable.at) })
  return parsed
}

/**
 * 被调用者的点号路径，如 `authClient().signIn.email`。可选链、括号、非空断言与普通访问写法相同，
 * 字符串成员键 `a['b']` 等同于 `a.b`；其他计算成员无法静态确认，返回空。
 */
function calleePath(node: Node): string | undefined {
  if (
    node.type === 'ParenthesizedExpression' ||
    node.type === 'ChainExpression' ||
    node.type === 'TSNonNullExpression'
  )
    return calleePath(node.expression)
  if (node.type === 'Identifier') return node.name
  if (node.type === 'CallExpression') {
    const callee = calleePath(node.callee)
    return callee === undefined ? undefined : `${callee}()`
  }
  if (node.type === 'MemberExpression') {
    const property =
      !node.computed && node.property.type === 'Identifier'
        ? node.property.name
        : node.computed &&
            node.property.type === 'Literal' &&
            typeof node.property.value === 'string'
          ? node.property.value
          : undefined
    const object = property === undefined ? undefined : calleePath(node.object)
    return object === undefined ? undefined : `${object}.${property}`
  }
  return undefined
}

/**
 * 本文件里指向某个导出函数的写法：同名、具名导入的别名、命名空间导入的 `ns.name`。
 * 给出 `from` 时只认从匹配模块导入的写法（不含同名）。只看导入语句，不做符号解析；
 * 先赋给变量再调用等写法见合并请求说明的已知边界。
 */
function localNames(parsed: Parsed, name: string, from?: (source: string) => boolean): Set<string> {
  const names = new Set(from ? [] : [name])
  for (const statement of parsed.program.body) {
    if (statement.type !== 'ImportDeclaration') continue
    if (from && !from(statement.source.value)) continue
    for (const specifier of statement.specifiers) {
      if (specifier.type === 'ImportNamespaceSpecifier')
        names.add(`${specifier.local.name}.${name}`)
      else if (
        specifier.type === 'ImportSpecifier' &&
        specifier.imported.type === 'Identifier' &&
        specifier.imported.name === name
      )
        names.add(specifier.local.name)
    }
  }
  return names
}

/** 调用某个导出函数的全部位置：导入写法，或任意对象上的同名方法（如 `auth.requireTurnstile`） */
function callsTo(parsed: Parsed, names: readonly string[]) {
  const locals = names.map((name) => localNames(parsed, name))
  return parsed.calls.filter((call) => {
    const path = calleePath(call.callee)
    if (path === undefined) return false
    return names.some((name, i) => locals[i]?.has(path) || path.endsWith(`.${name}`))
  })
}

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

const SPREAD_ARGS = '(实参展开：无法确认各实参位置，请逐个写出实参)'

/** 第 index 个实参的写法；它之前或它本身是展开时无法确认位置 */
function argument(parsed: Parsed, call: Call, index: number): string | undefined {
  if (call.arguments.slice(0, index + 1).some((arg) => arg.type === 'SpreadElement'))
    return SPREAD_ARGS
  const arg = call.arguments[index]
  return arg === undefined ? undefined : text(parsed, arg)
}

interface ClientCall {
  file: string
  arg: string | undefined
  /**
   * useTurnstile 所在函数（即表单组件）里在 authClient 上调用的方法，如 `signIn.email`；
   * 其中嵌套声明的组件是独立范围，不算在内
   */
  authMethods: string[]
}

/** 包含某个位置的最内层函数范围；不在函数里时为整个文件 */
function enclosingFunction(parsed: Parsed, at: number) {
  return parsed.functions
    .filter((fn) => fn.start <= at && at < fn.end)
    .reduce((inner, fn) => (fn.end - fn.start < inner.end - inner.start ? fn : inner), {
      start: 0,
      end: parsed.source.length,
    })
}

/** 认证客户端只认从 auth-client 模块导入的 authClient（含别名、命名空间） */
const AUTH_CLIENT_FILE = 'apps/web/src/features/auth/auth-client.ts'

/** 相对导入解析后的真实路径恰好是项目的 auth-client 模块（别的目录里同名文件不算） */
const importsAuthClient = (file: string) => (source: string) => {
  if (!source.startsWith('.')) return false
  const target = posix.normalize(posix.join(posix.dirname(file), source))
  return (target.endsWith('.ts') ? target : `${target}.ts`) === AUTH_CLIENT_FILE
}

/**
 * 在 authClient 上调用的方法路径，去掉接收对象部分。接收对象的根名字在调用处被参数或局部变量
 * 覆盖时不算（那已经不是导入的 authClient）。
 */
function authMethod(parsed: Parsed, call: Call, clients: Set<string>): string | undefined {
  const path = calleePath(call.callee) ?? ''
  const root = path.split(/[.(]/)[0]
  const shadowed = parsed.bindings.some(
    (binding) =>
      binding.name === root && binding.scope.start <= call.start && call.start < binding.scope.end,
  )
  if (shadowed) return undefined
  for (const client of clients)
    for (const receiver of [`${client}().`, `${client}.`])
      if (path.startsWith(receiver)) return path.slice(receiver.length)
  return undefined
}

function clientCallsIn(source: string, file: string): ClientCall[] {
  const parsed = parse(source, file)
  const clients = localNames(parsed, 'authClient', importsAuthClient(parsed.file))
  const inside = (range: Range, outer: Range) =>
    range.start >= outer.start && range.end <= outer.end
  return callsTo(parsed, ['useTurnstile']).map((site) => {
    const scope = enclosingFunction(parsed, site.start)
    const nested = parsed.components.filter(
      (component) => component.start > scope.start && inside(component, scope),
    )
    return {
      file,
      arg: site.arguments[1] === undefined ? undefined : argument(parsed, site, 1),
      authMethods: parsed.calls
        .filter(
          (call) => inside(call, scope) && !nested.some((component) => inside(call, component)),
        )
        .flatMap((call) => authMethod(parsed, call, clients) ?? []),
    }
  })
}

function clientCalls(): ClientCall[] {
  return [...new Set(UI_DIRS.flatMap(files))]
    .filter((file) => file !== 'apps/web/src/features/auth/turnstile.tsx')
    .flatMap((file) => clientCallsIn(readFileSync(join(ROOT, file), 'utf8'), file))
}

/**
 * 一段源码里每处 requireTurnstile / checkTurnstile 调用第 4 个实参中 `expectedAction` 的实际写法
 * （注释不计）。按属性顺序求值，后写的同名属性覆盖先写的；对象或实参里有展开时无法静态确认，
 * 返回说明怎么改的占位；没有该项或 options 不是对象字面量时记为 `(缺失)`。
 */
function expectedActionsIn(source: string, file?: string): string[] {
  const parsed = parse(source, file)
  return callsTo(parsed, ['requireTurnstile', 'checkTurnstile']).map((call) => {
    if (argument(parsed, call, 3) === SPREAD_ARGS) return SPREAD_ARGS
    const options = call.arguments[3]
    if (options?.type !== 'ObjectExpression') return '(缺失)'
    let value: string | undefined
    for (const entry of options.properties) {
      if (entry.type === 'SpreadElement')
        return '(对象展开：无法确认 expectedAction，请在 options 里直接写出)'
      const key =
        !entry.computed && entry.key.type === 'Identifier'
          ? entry.key.name
          : entry.key.type === 'Literal' && typeof entry.key.value === 'string'
            ? entry.key.value
            : entry.computed
              ? undefined
              : null
      if (key === undefined) return '(计算属性：无法确认 expectedAction，请在 options 里直接写出)'
      // 简写 `{ expectedAction }` 的值是同名标识符，写法为 `expectedAction`
      if (key === 'expectedAction') value = text(parsed, entry.value)
    }
    return value ?? '(缺失)'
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
    AUTH_CLIENT_PATHS.filter(([method]) => call.authMethods.includes(method)).map(
      ([, path]) => path,
    ),
  )
  const [path] = paths
  // 一个组件可以调用多个接口，但它们必须期望同一个动作名（如登录第二步的验证器与备用码）
  const actions = new Set([...paths].map((item) => AUTH_TURNSTILE_ACTIONS[item]))
  if (path === undefined || actions.size > 1)
    return {
      error:
        `${call.file} 的 useTurnstile(${call.arg}) 所在组件应调用受保护的 authClient 方法，且都对应同一个动作名，` +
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
    expect(calls.length).toBeGreaterThanOrEqual(8)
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

  it('命名空间、可选链与具名别名的调用都要统计', () => {
    expect(
      expectedActionsIn(`import * as auth from '@saas/auth'
import { requireTurnstile as guard } from '@saas/auth'
await auth.requireTurnstile(a, b, c, { expectedAction: 'one' })
await auth?.requireTurnstile(a, b, c, { expectedAction: 'two' })
await guard(a, b, c, { expectedAction: 'three' })`),
    ).toEqual(["'one'", "'two'", "'three'"])
  })

  it('字符串成员键、括号包裹与可选调用的写法也要统计', () => {
    expect(
      expectedActionsIn(`await auth?.['requireTurnstile']?.(a, b, c, { expectedAction: 'four' })
await (auth?.requireTurnstile)(a, b, c, { expectedAction: 'five' })`),
    ).toEqual(["'four'", "'five'"])
  })

  it('同名属性按实际顺序取最后一个；展开与无法确认的计算属性明确报错', () => {
    const call = (options: string) =>
      expectedActionsIn(`await requireTurnstile(secret, token, ip, ${options})`)
    expect(call("{ expectedAction: 'sign-in', expectedAction: 'sign-up' }")).toEqual(["'sign-up'"])
    expect(call("{ expectedAction: 'sign-in', ['expectedAction']: 'sign-up' }")).toEqual([
      "'sign-up'",
    ])
    expect(call("{ expectedAction: 'sign-in', ...{ expectedAction: 'sign-up' } }")[0]).toMatch(
      /^\(对象展开/,
    )
    expect(call("{ [key]: 'sign-up', expectedAction: 'sign-in' }")[0]).toMatch(/^\(计算属性/)
    expect(
      expectedActionsIn("await requireTurnstile(...args, { expectedAction: 'sign-in' })")[0],
    ).toMatch(/^\(实参展开/)
  })

  it('认证方法只认 authClient 上的调用，且只在 useTurnstile 所在的组件函数里找', () => {
    const resolveIn = (source: string) =>
      clientCallsIn(
        `import { authClient } from '../../features/auth/auth-client.ts'\n${source}`,
        'apps/web/src/routes/(auth)/inline.tsx',
      ).map(resolve)
    // 别的对象上的同名方法不算认证调用
    expect(
      resolveIn(`function Form() {
  const turnstile = useTurnstile(siteKey, 'sign-in')
  return () => telemetry.signIn.email({})
}`)[0],
    ).toHaveProperty('error')
    // 组件范围外（同文件的兄弟函数）的认证调用不算这个组件的
    expect(
      resolveIn(`function Form() {
  const turnstile = useTurnstile(siteKey, 'sign-in')
  return null
}
function Other() {
  return authClient().signIn.email({})
}`)[0],
    ).toHaveProperty('error')
    expect(
      resolveIn(`function Form() {
  const turnstile = useTurnstile(siteKey, 'sign-in')
  return () => authClient().signIn.email({})
}`)[0],
    ).toEqual({ actions: ['sign-in'] })
  })

  it('接收对象必须是从 auth-client 导入、且未被局部覆盖的 authClient', () => {
    const form = (head: string, signature = '') =>
      clientCallsIn(
        `${head}
function Form(${signature}) {
  const turnstile = useTurnstile(siteKey, 'sign-in')
  return () => authClient().signIn.email({})
}`,
        'apps/web/src/routes/(auth)/inline.tsx',
      ).map(resolve)[0]
    expect(form("import { authClient } from '../../features/auth/auth-client.ts'")).toEqual({
      actions: ['sign-in'],
    })
    // 组件参数覆盖了导入名：调用的已不是导入的 authClient
    expect(
      form(
        "import { authClient } from '../../features/auth/auth-client.ts'",
        '{ authClient }: Props',
      ),
    ).toHaveProperty('error')
    // 从别的模块导入的同名对象不算
    expect(form("import { authClient } from './telemetry.ts'")).toHaveProperty('error')
  })

  it('只认解析后真实路径为项目 auth-client 模块的导入', () => {
    const form = (head: string) =>
      clientCallsIn(
        `${head}
function Form() {
  const turnstile = useTurnstile(siteKey, 'sign-in')
  return () => authClient().signIn.email({})
}`,
        'apps/web/src/routes/(auth)/inline.tsx',
      ).map(resolve)[0]
    expect(form("import { authClient } from '../../features/auth/auth-client.ts'")).toEqual({
      actions: ['sign-in'],
    })
    // 别的目录里同名的 auth-client 模块不算
    expect(form("import { authClient } from './fake/auth-client.ts'")).toHaveProperty('error')
  })

  it('catch 子句绑定的同名变量遮蔽 authClient 时不算认证调用', () => {
    // catch 子句绑定了同名变量：catch 块里调用的已不是导入的 authClient
    expect(
      clientCallsIn(
        `import { authClient } from '../../features/auth/auth-client.ts'
function Form() {
  const turnstile = useTurnstile(siteKey, 'sign-in')
  return async () => {
    try {
      await load()
    } catch (authClient) {
      await authClient.signIn.email({})
    }
  }
}`,
        'apps/web/src/routes/(auth)/inline.tsx',
      ).map(resolve)[0],
    ).toHaveProperty('error')
  })

  it('嵌套声明的组件是独立范围，外层组件不认它里面的认证调用', () => {
    const resolveIn = (child: string) =>
      clientCallsIn(
        `import { authClient } from '../../features/auth/auth-client.ts'
function Form() {
  const turnstile = useTurnstile(siteKey, 'sign-in')
  ${child}
  return null
}`,
        'apps/web/src/routes/(auth)/inline.tsx',
      ).map(resolve)[0]
    expect(resolveIn('function Child() { return authClient().signIn.email({}) }')).toHaveProperty(
      'error',
    )
    expect(resolveIn('const Child = () => authClient().signIn.email({})')).toHaveProperty('error')
    // 小写命名的提交回调仍属于本组件
    expect(resolveIn('const submit = () => authClient().signIn.email({})')).toEqual({
      actions: ['sign-in'],
    })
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
