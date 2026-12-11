import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { parseSync } from 'oxc-parser'
import { describe, expect, it } from 'vitest'

// 会话失效或封禁时，会话中间件以「转登录页的跳转」拒绝 server function。按钮里直接调用、又用 catch 显示
// 「失败，请重试」的写入会把跳转吃掉，页面既不跳登录也不说原因。静态扫描每一处调用「经会话中间件的 POST
// server function」的地方：包着它的 catch 必须把错误交给 sessionEndMessage（features/auth/session-end.ts），
// 且 try 块里不能是未 await 的 void/裸调用（这种调用逃出 try/catch）。
// 自己不接错误、只把写入交给别人调用的（如通知数据的 markRead）登记在 FORWARDS，引入它的文件逐个按同一规则查。
// 后台（features/admin）有自己的登录与提示，插件不在范围内。

const SRC = join(import.meta.dirname, '../..')
const SESSION_MIDDLEWARE = /\bwith(?:Session|RealSession|\w*Workspace|Entitlement)\b/

/**
 * 转手的写入：`<文件>#<不接错误的函数名>` → 谁来接错误。接收方按同一规则检查，不是写一句说明就放过。
 * `importers`：引入该文件的所有文件里对这个名字的调用；否则写接收方文件与它调用时用的名字。
 */
const FORWARDS: Record<string, 'importers' | { file: string; name: string }> = {
  'features/notifications/store.tsx#markRead': 'importers',
  'features/ai/subject-chat.tsx#start': { file: 'features/ai/chat-session.ts', name: 'start' },
  'features/ai/chat-session.ts#saveFeedback': 'importers',
  'features/ai/chat-thread.tsx#onChange': { file: 'features/ai/chat-extras.tsx', name: 'onChange' },
}

/** 没有按规则处理的调用 `<文件>#<写入>` 与原因；只许减少 */
const EXEMPT: Record<string, string> = {
  'features/ai/chat-session.ts#getFollowUps': '回复后自动取推荐追问，不是使用者的操作，失败不提示',
  'features/ai/chat-session.ts#renameConversation': '首轮回复后自动起标题，不是使用者的操作',
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory())
      return ['paraglide', 'paraglide-admin', 'admin'].includes(name) ? [] : files(path)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

const sources = new Map(files(SRC).map((path) => [relative(SRC, path), readFileSync(path, 'utf8')]))

type Node = { type: string; start: number; end: number; [key: string]: unknown }
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'

function parse(file: string, source: string): Node[] {
  const result = parseSync(file, source)
  if (result.errors.length > 0) throw new Error(`${file} 解析失败`)
  return result.program.body as unknown as Node[]
}

function walk(
  node: Node,
  visit: (node: Node, parents: readonly Node[]) => void,
  parents: Node[] = [],
) {
  visit(node, parents)
  for (const value of Object.values(node))
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) walk(child, visit, [...parents, node])
}

function unwrap(node: Node): Node {
  let current = node
  while (
    ['TSAsExpression', 'TSNonNullExpression', 'ParenthesizedExpression'].includes(current.type)
  )
    current = current.expression as Node
  return current
}

/** 调用的名字：`save()`、`store.save()`、`this.#save()`、`(save as T)()` 都是 save */
function calledName(node: Node): string | undefined {
  if (node.type !== 'CallExpression') return undefined
  const callee = unwrap(node.callee as Node)
  const id = callee.type === 'MemberExpression' ? (callee.property as Node) : callee
  return id.type === 'Identifier' || id.type === 'PrivateIdentifier' ? String(id.name) : undefined
}

/** 命名空间成员调用：`ns.save()` → { object: 'ns', property: 'save' } */
function calledMember(node: Node): { object: string; property: string } | undefined {
  if (node.type !== 'CallExpression') return undefined
  const callee = unwrap(node.callee as Node)
  if (callee.type !== 'MemberExpression' || callee.computed) return undefined
  const obj = unwrap(callee.object as Node)
  const prop = callee.property as Node
  if (obj.type === 'Identifier' && prop.type === 'Identifier')
    return { object: String(obj.name), property: String(prop.name) }
  return undefined
}

/** `(await import('./foo.ts')).save()` 直接按需调用 */
function calledDynamicImport(
  file: string,
  node: Node,
): { target: string; property: string } | undefined {
  if (node.type !== 'CallExpression') return undefined
  const callee = unwrap(node.callee as Node)
  if (callee.type !== 'MemberExpression' || callee.computed) return undefined
  const prop = callee.property as Node
  if (prop.type !== 'Identifier') return undefined
  const target = dynamicImportTarget(file, callee.object as Node)
  return target ? { target, property: String(prop.name) } : undefined
}

function resolveRelative(file: string, spec: string): string | undefined {
  if (spec.startsWith('.')) return join(dirname(file), spec)
  if (spec.startsWith('@web/')) return spec.slice('@web/'.length)
  return undefined
}

function dynamicImportTarget(file: string, expr: Node): string | undefined {
  const inner = unwrap(expr)
  const target = inner.type === 'AwaitExpression' ? unwrap(inner.argument as Node) : inner
  if (target.type !== 'ImportExpression') return undefined
  const source = target.source as Node | undefined
  if (source?.type !== 'Literal' || typeof source.value !== 'string') return undefined
  return resolveRelative(file, source.value)
}

const callsSessionEnd = (node: Node) => {
  let found = false
  walk(node, (item) => {
    if (calledName(item) === 'sessionEndMessage') found = true
  })
  return found
}

const isFunction = (node: Node) =>
  ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(node.type)

/** 本文件里 `name` 这个函数的第 `index` 个参数名（`const act = async (run) => …`） */
function paramName(body: readonly Node[], name: string, index: number): string | undefined {
  let found: string | undefined
  for (const statement of body)
    walk(statement, (node) => {
      const fn = node.type === 'VariableDeclarator' ? node.init : node
      if (!isNode(fn) || !isFunction(fn) || (node.id as Node | null)?.name !== name) return
      const param = (fn.params as Node[])[index]
      if (param?.type === 'Identifier') found = String(param.name)
    })
  return found
}

type Outcome = {
  handled: 'yes' | 'swallowed' | 'uncaught'
  owner?: string
  next?: string
  /** Promise 在本函数内就被丢弃（未 await、未挂 .catch、未返回），不会传播给外层调用方 */
  dropped?: boolean
}

const PROMISE_COMBINATORS = new Set(['all', 'race', 'any'])

/**
 * 表达式是否确实会传递目标 Promise 的拒绝：
 * 接受目标本身、三元/逻辑分支、单参数 `.then(fn)`、`.finally(fn)`、以及 `Promise.all/race/any([...])`；
 * 拒绝 `Boolean(p)`、`Promise.allSettled([p])`、双参数 `.then(ok, err)` 等不传递原拒绝的写法。
 */
function propagatesPromise(node: Node, match: (expr: Node) => boolean): boolean {
  const expr = unwrap(node)
  if (match(expr)) return true
  if (expr.type === 'ConditionalExpression')
    return (
      (isNode(expr.consequent) && propagatesPromise(expr.consequent, match)) ||
      (isNode(expr.alternate) && propagatesPromise(expr.alternate, match))
    )
  if (expr.type === 'LogicalExpression')
    return (
      (isNode(expr.left) && propagatesPromise(expr.left, match)) ||
      (isNode(expr.right) && propagatesPromise(expr.right, match))
    )
  if (expr.type === 'CallExpression') {
    const callee = unwrap(expr.callee as Node)
    const args = (expr.arguments as Node[]) ?? []
    if (callee.type === 'Identifier' && callee.name === 'holdReloadDuring') {
      const fn = args[0] ? unwrap(args[0]) : undefined
      if (fn && isFunction(fn) && fn.expression === true && isNode(fn.body))
        return propagatesPromise(fn.body, match)
    }
    if (callee.type === 'MemberExpression' && !callee.computed) {
      const obj = unwrap(callee.object as Node)
      const prop = callee.property as Node
      if (obj.type === 'Identifier' && obj.name === 'Promise' && prop.type === 'Identifier') {
        if (!PROMISE_COMBINATORS.has(String(prop.name))) return false
        const first = args[0] ? unwrap(args[0]) : undefined
        if (!first) return false
        if (first.type === 'ArrayExpression')
          return ((first.elements as (Node | null)[]) ?? []).some(
            (item) => isNode(item) && propagatesPromise(item, match),
          )
        return propagatesPromise(first, match)
      }
      if (prop.type === 'Identifier') {
        if (prop.name === 'finally') return propagatesPromise(obj, match)
        if (prop.name === 'then' && args.length <= 1) return propagatesPromise(obj, match)
      }
    }
  }
  return false
}

/** 同一函数作用域内（不跨嵌套函数）变量 `name` 是否真正被 await 或 return 并传递其拒绝 */
function varUsageInScope(scope: Node, name: string): { awaited: boolean; returned: boolean } {
  const isVar = (expr: Node) => expr.type === 'Identifier' && expr.name === name
  const result = { awaited: false, returned: false }
  const visit = (node: Node) => {
    if (isFunction(node) && node !== scope) return
    if (node.type === 'AwaitExpression' && isNode(node.argument)) {
      if (propagatesPromise(node.argument, isVar)) result.awaited = true
    } else if (node.type === 'ReturnStatement' && isNode(node.argument)) {
      if (propagatesPromise(node.argument, isVar)) result.returned = true
    }
    for (const value of Object.values(node))
      for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) visit(child)
  }
  visit(scope)
  return result
}

/**
 * 一次调用的错误归谁：包着它的 catch 或 `.catch()` 是否交给 sessionEndMessage；都没有时，`owner` 是所在函数的名字。
 * 写成 `act(() => save())` 时由 act 调用那个参数，`next` 为参数名，改查它。
 * try 块里必须确实 await（含把 Promise 赋给变量后再 await 该变量）或挂 `.catch()` 才算被接住；
 * `void save()`、裸调用 `save()`、`return save()`（未 await）或 `const p = save(); void p`（赋值后丢弃）都逃出 try/catch。
 */
function resolveCall(body: readonly Node[], node: Node, parents: readonly Node[]): Outcome {
  const isCall = (expr: Node) => expr === node
  let inner = node
  let crossed = false
  let awaited = false
  let returned = false
  let discarded = false
  let assignedVar: string | undefined
  for (const parent of [...parents].reverse()) {
    if (
      parent.type === 'AwaitExpression' &&
      !discarded &&
      isNode(parent.argument) &&
      propagatesPromise(parent.argument, isCall)
    )
      awaited = true
    if (parent.type === 'UnaryExpression' && parent.operator === 'void') discarded = true
    if (!awaited && parent.type === 'ExpressionStatement') discarded = true
    if (
      !awaited &&
      parent.type === 'ReturnStatement' &&
      isNode(parent.argument) &&
      propagatesPromise(parent.argument, isCall)
    )
      returned = true
    if (!awaited && !discarded) {
      if (
        parent.type === 'VariableDeclarator' &&
        parent.init === inner &&
        isNode(parent.id) &&
        parent.id.type === 'Identifier' &&
        propagatesPromise(inner, isCall)
      )
        assignedVar = String(parent.id.name)
      else if (
        parent.type === 'AssignmentExpression' &&
        parent.right === inner &&
        isNode(parent.left) &&
        parent.left.type === 'Identifier' &&
        propagatesPromise(inner, isCall)
      )
        assignedVar = String(parent.left.name)
    }
    if (
      !discarded &&
      parent.type === 'TryStatement' &&
      parent.block === inner &&
      isNode(parent.handler)
    ) {
      const caughtByTry =
        awaited || (assignedVar !== undefined && varUsageInScope(inner, assignedVar).awaited)
      if (caughtByTry) return { handled: callsSessionEnd(parent.handler) ? 'yes' : 'swallowed' }
    }
    if (
      !discarded &&
      !awaited &&
      inner.type === 'MemberExpression' &&
      parent.callee === inner &&
      calledName(parent) === 'catch'
    )
      return { handled: callsSessionEnd(parent) ? 'yes' : 'swallowed' }
    // 跨出内层函数时确认 Promise 确实传出该函数，否则标为 dropped，不能靠外层 await 兜底
    if (isFunction(inner)) {
      const usage = assignedVar ? varUsageInScope(inner, assignedVar) : null
      const exprPropagates =
        inner.expression === true && isNode(inner.body) && propagatesPromise(inner.body, isCall)
      const propagates =
        !discarded &&
        (awaited || returned || exprPropagates || Boolean(usage?.awaited || usage?.returned))
      if (!propagates) discarded = true
    }
    if (isFunction(inner) && !discarded && parent.type === 'CallExpression') {
      const callee = parent.callee as Node
      const next =
        callee.type === 'Identifier'
          ? paramName(body, String(callee.name), (parent.arguments as Node[]).indexOf(inner))
          : undefined
      if (next) return { handled: 'uncaught', next }
    }
    // 函数的名字：`const save = () => …`（含 useCallback 包着的）、`function save`、`save() {}`、`onClick={() => …}`
    const id = (
      parent.type === 'FunctionDeclaration' || parent.type === 'VariableDeclarator'
        ? parent.id
        : (parent.key ?? (parent.type === 'JSXAttribute' ? parent.name : undefined))
    ) as Node | undefined
    // `const result = await hold(() => save())`：错误经 await 回到外面，result 不是函数名
    crossed = isFunction(inner) || (crossed && parent.type !== 'AwaitExpression')
    if (id && typeof id.name === 'string' && (isFunction(parent) || crossed)) {
      let dropped = discarded
      if (isFunction(parent)) {
        const usage = assignedVar ? varUsageInScope(parent, assignedVar) : null
        const exprPropagates =
          parent.expression === true &&
          isNode(parent.body) &&
          propagatesPromise(parent.body, isCall)
        const propagates =
          !discarded &&
          (awaited || returned || exprPropagates || Boolean(usage?.awaited || usage?.returned))
        dropped = !propagates
      }
      return { handled: 'uncaught', owner: id.name, dropped }
    }
    inner = parent
  }
  return { handled: 'uncaught', dropped: discarded }
}

const isCalled = (body: readonly Node[], name: string) => {
  let called = false
  for (const statement of body)
    walk(statement, (node) => {
      if (calledName(node) === name) called = true
    })
  return called
}

interface TargetMatch {
  readonly kind: 'name' | 'member' | 'dynamic'
  readonly file: string
  readonly name: string
  /** 匹配的本地名或命名空间名 */
  readonly local: string
  /** 写入导出名（member / dynamic 时用于定位导出） */
  readonly property?: string
  /** 目标模块（dynamic 时用于定位模块） */
  readonly targetFile?: string
  readonly forward?: string
}

/** 收集文件内对目标模块的静态按需/命名空间导入与动态 `import()` */
function collectFileTargets(
  file: string,
  source: string,
  writeSet: ReadonlySet<string>,
): { matches: TargetMatch[]; importedFiles: Set<string> } {
  const body = parse(file, source)
  const matches: TargetMatch[] = []
  const importedFiles = new Set<string>()

  for (const statement of body) {
    if (statement.type !== 'ImportDeclaration') continue
    const spec = (statement.source as Node | undefined)?.value
    if (typeof spec !== 'string') continue
    const target = resolveRelative(file, spec)
    if (!target) continue
    importedFiles.add(target)
    for (const item of (statement.specifiers as Node[]) ?? []) {
      if (item.type === 'ImportSpecifier') {
        const imported = item.imported as Node
        const local = item.local as Node
        if (imported.type === 'Identifier' && writeSet.has(`${target}#${imported.name}`))
          matches.push({
            kind: 'name',
            file,
            name: String(imported.name),
            local: String(local.name),
          })
      } else if (item.type === 'ImportNamespaceSpecifier') {
        const local = item.local as Node
        for (const write of writeSet) {
          const [wFile, wName = ''] = write.split('#')
          if (wFile === target)
            matches.push({
              kind: 'member',
              file,
              name: wName,
              local: String(local.name),
              property: wName,
            })
        }
      }
    }
  }

  // 动态按需导入：`const { save } = await import('./x')`、`const mod = await import('./x')`、`(await import('./x')).save()`
  for (const statement of body) {
    walk(statement, (node) => {
      if (node.type === 'VariableDeclarator' && isNode(node.init)) {
        const target = dynamicImportTarget(file, node.init)
        if (!target) return
        importedFiles.add(target)
        const id = node.id as Node
        if (id.type === 'Identifier') {
          for (const write of writeSet) {
            const [wFile, wName = ''] = write.split('#')
            if (wFile === target)
              matches.push({
                kind: 'member',
                file,
                name: wName,
                local: String(id.name),
                property: wName,
              })
          }
        } else if (id.type === 'ObjectPattern') {
          for (const prop of (id.properties as Node[]) ?? []) {
            if (prop.type !== 'Property') continue
            const key = prop.key as Node
            const value = prop.value as Node
            if (
              key.type === 'Identifier' &&
              value.type === 'Identifier' &&
              writeSet.has(`${target}#${key.name}`)
            )
              matches.push({
                kind: 'name',
                file,
                name: String(key.name),
                local: String(value.name),
              })
          }
        }
      } else {
        const direct = calledDynamicImport(file, node)
        if (direct && writeSet.has(`${direct.target}#${direct.property}`)) {
          importedFiles.add(direct.target)
          matches.push({
            kind: 'dynamic',
            file,
            name: direct.property,
            local: direct.property,
            property: direct.property,
            targetFile: direct.target,
          })
        }
      }
    })
  }

  return { matches, importedFiles }
}

/** 分析文件里对某个写入的调用，自己不接错误的本地函数（`submit` 调 `save`）继续往外查 */
function callsIn(source: string, match: TargetMatch): Outcome[] {
  const body = parse(match.file, source)
  const outcomes: Outcome[] = []
  const seen = new Set<string>()
  const pending: string[] = []

  const pushOutcome = (outcome: Outcome) => {
    const next = outcome.next ?? outcome.owner
    if (outcome.handled === 'uncaught' && !outcome.dropped && next && isCalled(body, next))
      pending.push(next)
    else outcomes.push(outcome)
  }

  for (const statement of body)
    walk(statement, (node, parents) => {
      if (match.kind === 'name' && calledName(node) === match.local)
        pushOutcome(resolveCall(body, node, parents))
      else if (match.kind === 'member') {
        const member = calledMember(node)
        if (member && member.object === match.local && member.property === match.property)
          pushOutcome(resolveCall(body, node, parents))
      } else if (match.kind === 'dynamic') {
        const direct = calledDynamicImport(match.file, node)
        if (direct && direct.target === match.targetFile && direct.property === match.property)
          pushOutcome(resolveCall(body, node, parents))
      }
    })

  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (seen.has(current)) continue
    seen.add(current)
    for (const statement of body)
      walk(statement, (node, parents) => {
        if (calledName(node) !== current) return
        pushOutcome(resolveCall(body, node, parents))
      })
  }
  return outcomes
}

/** 经会话中间件的 POST server function：`<文件>#<导出名>` */
const writes = new Set<string>()
for (const [file, source] of sources) {
  if (!source.includes('createServerFn')) continue
  for (const statement of parse(file, source)) {
    if (statement.type !== 'ExportNamedDeclaration') continue
    const decl = statement.declaration as Node | null
    if (decl?.type !== 'VariableDeclaration') continue
    for (const item of (decl.declarations as Node[]) ?? []) {
      const text = source.slice(item.start, item.end)
      const id = item.id as Node
      if (
        id.type === 'Identifier' &&
        text.includes("method: 'POST'") &&
        SESSION_MIDDLEWARE.test(text)
      )
        writes.add(`${file}#${id.name}`)
    }
  }
}

/** 要查的 `<文件>` 与写入：直接引入的（按需、命名空间、动态导入），加上经 FORWARDS 转手来的 */
const targets: TargetMatch[] = []
const fileImports = new Map<string, Set<string>>()
for (const [file, source] of sources) {
  const { matches, importedFiles } = collectFileTargets(file, source, writes)
  fileImports.set(file, importedFiles)
  targets.push(...matches)
}
for (const [forward, to] of Object.entries(FORWARDS)) {
  const [from = '', name = ''] = forward.split('#')
  if (to !== 'importers')
    targets.push({ kind: 'name', file: to.file, name: to.name, local: to.name, forward })
  else
    for (const [file, imported] of fileImports)
      if (imported.has(from)) targets.push({ kind: 'name', file, name, local: name, forward })
}

type CallRecord = Outcome & {
  readonly forward?: string | undefined
  readonly key: string
  readonly via: string
}

/** 仅允许未丢弃的 uncaught 调用经 FORWARDS 转交给接收方；本函数内已丢弃的 Promise 禁止豁免 */
const isForwarded = (call: CallRecord, forwards: Readonly<Record<string, unknown>>) =>
  call.handled === 'uncaught' && !call.dropped && call.via in forwards

const findUnhandled = (
  records: readonly CallRecord[],
  forwards: Readonly<Record<string, unknown>> = FORWARDS,
) => records.filter((call) => call.handled !== 'yes' && !isForwarded(call, forwards))

const calls: CallRecord[] = targets.flatMap((target) =>
  callsIn(sources.get(target.file) ?? '', target).map((outcome) => ({
    ...outcome,
    forward: target.forward,
    key: `${target.file}#${target.name}`,
    via: `${target.file}#${outcome.owner}`,
  })),
)
const unhandled = findUnhandled(calls)

describe('写入按钮处理会话失效与封禁', () => {
  it('扫到直接调用的，也扫到转手的：删号、计费、铃铛、通知区、回复评分、开始对话', () => {
    expect([...writes]).toEqual(
      expect.arrayContaining([
        'features/deletion/deletion.functions.ts#removeAccount',
        'features/billing/signup.functions.ts#claimSignupBonus',
        'features/billing/refund.functions.ts#requestCustomerRefund',
        'features/billing/customer.functions.ts#checkoutCustomer',
        'features/notifications/notifications.functions.ts#readNotifications',
      ]),
    )
    expect(calls.filter((call) => call.handled === 'yes').map((call) => call.key)).toEqual(
      expect.arrayContaining([
        'features/deletion/deletion-section.tsx#removeAccount',
        'features/billing/signup-section.tsx#claimSignupBonus',
        'features/billing/refund-section.tsx#requestCustomerRefund',
        'routes/app/$slug/billing.tsx#checkoutCustomer',
        'routes/app/$slug/billing-return.tsx#confirmCustomerCheckout',
        'features/notifications/center.tsx#markRead',
        'features/notifications/bell.tsx#markRead',
        'features/ai/chat-extras.tsx#onChange',
        'features/ai/chat-session.ts#start',
        'features/ai/chat-page.tsx#createConversation',
        'features/ai/conversation-list.tsx#createConversation',
      ]),
    )
  })

  it('每处写入的 catch 都把错误交给 sessionEndMessage', () => {
    expect(
      [
        ...new Set(
          unhandled
            .filter((call) => !(call.key in EXEMPT))
            .map((call) => `${call.key}（${call.handled}，在 ${call.owner ?? 'catch'}）`),
        ),
      ],
      'catch 里先调用 sessionEndMessage(error, pageLocale)：会话失效时转登录页并在登录后回到本页，封禁时返回封禁提示；' +
        '返回 null 才显示自己的失败提示（features/auth/session-end.ts）。函数自己不接错误、交给别的文件调用的，登记到 FORWARDS',
    ).toEqual([])
  })

  it('FORWARDS 与 EXEMPT 没有过期的登记，转手的写入都找得到接收方', () => {
    const uncaught = new Set(
      calls.filter((c) => c.handled === 'uncaught' && !c.dropped).map((c) => c.via),
    )
    expect(
      Object.keys(FORWARDS).filter((key) => !uncaught.has(key)),
      '从 FORWARDS 里删掉',
    ).toEqual([])
    expect(
      Object.keys(FORWARDS).filter((key) => !calls.some((call) => call.forward === key)),
      '接收方没有调用这个名字，改正 FORWARDS',
    ).toEqual([])
    expect(
      Object.keys(EXEMPT).filter((key) => !unhandled.some((call) => call.key === key)),
      '从 EXEMPT 里删掉',
    ).toEqual([])
  })

  it('防漏检：识别别名导入、命名空间导入、动态导入与 try 内未 await 的 void/裸调用', () => {
    const syntheticWrites = new Set(['features/x/x.functions.ts#saveItem'])
    const scanSnippet = (code: string) => {
      const { matches } = collectFileTargets('features/x/view.tsx', code, syntheticWrites)
      return matches.flatMap((m) => callsIn(code, m).map((o) => o.handled))
    }

    // 正常 await + sessionEndMessage 通过
    expect(
      scanSnippet(
        `import { saveItem as runSave } from './x.functions.ts'
         async function go() { try { await runSave() } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['yes'])

    // 命名空间导入吞掉错误
    expect(
      scanSnippet(
        `import * as api from './x.functions.ts'
         async function go() { try { await api.saveItem() } catch { setErr('x') } }`,
      ),
    ).toEqual(['swallowed'])

    // 动态按需导入吞掉错误
    expect(
      scanSnippet(
        `async function go() {
           try { const { saveItem } = await import('./x.functions.ts'); await saveItem() }
           catch { setErr('x') }
         }`,
      ),
    ).toEqual(['swallowed'])

    // 动态命名空间导入与直接调用
    expect(
      scanSnippet(
        `async function go() {
           try { const mod = await import('./x.functions.ts'); await mod.saveItem() }
           catch { setErr('x') }
         }`,
      ),
    ).toEqual(['swallowed'])
    expect(
      scanSnippet(
        `async function go() {
           try { await (await import('./x.functions.ts')).saveItem() }
           catch { setErr('x') }
         }`,
      ),
    ).toEqual(['swallowed'])

    // try 内未 await 的 void 调用、裸调用与「赋给变量后丢弃」逃出 try/catch，不算已处理
    expect(
      scanSnippet(
        `import { saveItem } from './x.functions.ts'
         async function go() { try { void saveItem() } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['uncaught'])
    expect(
      scanSnippet(
        `import { saveItem } from './x.functions.ts'
         async function go() { try { saveItem() } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['uncaught'])
    expect(
      scanSnippet(
        `import { saveItem } from './x.functions.ts'
         async function go() { try { const p = saveItem(); void p } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['uncaught'])
    expect(
      scanSnippet(
        `import { saveItem } from './x.functions.ts'
         async function go() { try { const p = saveItem(); await p } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['yes'])
    expect(
      scanSnippet(
        `import { saveItem } from './x.functions.ts'
         async function go() { try { const p = saveItem(); await Promise.all([p]) } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['yes'])
    // await 无关表达式（如 Boolean(p)、Promise.allSettled([p])）不会传递原 Promise 拒绝，必须判为未接住
    expect(
      scanSnippet(
        `import { saveItem } from './x.functions.ts'
         async function go() { try { const p = saveItem(); await Boolean(p) } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['uncaught'])
    expect(
      scanSnippet(
        `import { saveItem } from './x.functions.ts'
         async function go() { try { const p = saveItem(); await Promise.allSettled([p]) } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['uncaught'])
    expect(
      scanSnippet(
        `import { saveItem } from './x.functions.ts'
         async function go() { try { await Boolean(saveItem()) } catch (e) { sessionEndMessage(e, l) } }`,
      ),
    ).toEqual(['uncaught'])

    // 转发函数（登记在 FORWARDS）内部把写入 Promise 存进变量后丢弃，不能被 FORWARDS 豁免
    const forwardCode = `import { saveItem } from './x.functions.ts'
      export const markRead = async () => { const p = saveItem(); void p }`
    const { matches: forwardMatches } = collectFileTargets(
      'features/x/store.tsx',
      forwardCode,
      syntheticWrites,
    )
    const forwardRecords: CallRecord[] = forwardMatches.flatMap((m) =>
      callsIn(forwardCode, m).map((o) => ({
        ...o,
        key: `${m.file}#${m.name}`,
        via: `${m.file}#${o.owner}`,
      })),
    )
    const syntheticForwards = { 'features/x/store.tsx#markRead': 'importers' as const }
    expect(findUnhandled(forwardRecords, syntheticForwards)).toEqual([
      expect.objectContaining({
        key: 'features/x/store.tsx#saveItem',
        via: 'features/x/store.tsx#markRead',
        handled: 'uncaught',
        dropped: true,
      }),
    ])
  })
})
