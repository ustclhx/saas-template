import { readFileSync } from 'node:fs'
import { parseSync } from 'oxc-parser'
import { describe, expect, it } from 'vitest'

// 结账、订阅管理、退款申请、后台退款审核、付款回跳确认这些写请求还挂着时，脚本分块失效不能触发自动刷新
// （features/routing/chunk-reload.ts）。这里按语法树找出这些服务端写函数的每一个实际调用点，要求它在
// holdReloadDuring(() => …) 里，或在交给「把参数原样交给 holdReloadDuring 的本地包装函数」（如后台退款页的 act）的函数里。
// 只看包装函数名会被绕过：例如后台退款审批直接调用 review(...)、不经 act（#643 第 3 轮审查的反例）。
// 认作包装的名字在文件里被内层同名覆盖时直接报错（不做作用域分析）。
// 已知局限：带默认值的同名参数（如 function go(act = …)）仍可绕过同名覆盖检查。
// 只认 function 声明的包装函数，且入参须原样直接交给 holdReloadDuring；经变量转存、用箭头函数常量
// 定义的包装、或跨文件的包装都不认（会被报成未受保护，需要时改写成上面的形式），不会因此漏报。

/** 服务端写函数（直接调用，或经 useStepUpCall 包装后调用） */
const WRITE_FUNCTIONS = [
  'checkoutCustomer',
  'manageCustomerSubscription',
  'requestCustomerRefund',
  'confirmCustomerCheckout',
  'reviewAdminRefund',
  'completeAdminRefund',
  'retryAdminRefundEmail',
]
const FILES = [
  '../../routes/app/$slug/billing.tsx',
  '../billing/refund-section.tsx',
  '../../routes/app/$slug/billing-return.tsx',
  '../../routes/admin/billing/refunds.tsx',
]

type Node = { type: string; start: number; [key: string]: unknown }
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'

/** 深度优先遍历，回调拿到节点和祖先链（近的在后） */
function walk(node: Node, visit: (node: Node, ancestors: Node[]) => void, ancestors: Node[] = []) {
  visit(node, ancestors)
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) walk(child, visit, [...ancestors, node])
  }
}

const calleeName = (node: Node) => {
  const callee = node.callee as Node | undefined
  return node.type === 'CallExpression' && callee?.type === 'Identifier'
    ? (callee.name as string)
    : null
}
const isFunction = (node: Node) =>
  node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression'

/** 未受保护的写请求调用：返回「行号 调用名」 */
function unprotectedWriteCalls(source: string) {
  const parsed = parseSync('page.tsx', source)
  // 解析出错时语法树不完整，可能漏掉调用：直接报错
  if (parsed.errors.length) throw new Error(`解析失败：${parsed.errors[0]?.message}`)
  const program = parsed.program as unknown as Node
  const lineOf = (offset: number) => source.slice(0, offset).split('\n').length
  const writes = new Set(WRITE_FUNCTIONS)
  // const review = useStepUpCall(reviewAdminRefund, …) → review 也是写函数
  walk(program, (node) => {
    const init = node.init as Node | undefined
    const id = node.id as Node | undefined
    if (node.type !== 'VariableDeclarator' || id?.type !== 'Identifier' || !init) return
    const target = (init.arguments as Node[] | undefined)?.[0]
    if (calleeName(init) === 'useStepUpCall' && target?.type === 'Identifier')
      if (writes.has(target.name as string)) writes.add(id.name as string)
  })
  // 本地包装函数：某个入参只被原样交给 holdReloadDuring（async function act(action) { … holdReloadDuring(action) … }）。
  // 记下是第几个入参：只有交到这个位置的回调才算受保护；同一入参在函数体里还有别的用法（如直接 action()）就不算。
  const wrappers = new Map<string, Set<number>>([['holdReloadDuring', new Set([0])]])
  walk(program, (node) => {
    const id = node.id as Node | undefined
    if (node.type !== 'FunctionDeclaration' || id?.type !== 'Identifier') return
    const forwarded = new Set<number>()
    ;(node.params as Node[]).forEach((param, index) => {
      if (param.type !== 'Identifier') return
      let passed = 0
      let other = 0
      walk(node.body as Node, (inner, ancestors) => {
        if (inner.type !== 'Identifier' || inner.name !== param.name) return
        const parent = ancestors[ancestors.length - 1]
        if (
          parent &&
          calleeName(parent) === 'holdReloadDuring' &&
          (parent.arguments as Node[]).includes(inner)
        )
          passed++
        else other++
      })
      if (passed > 0 && other === 0) forwarded.add(index)
    })
    if (forwarded.size) wrappers.set(id.name as string, forwarded)
  })
  const bad: string[] = []
  // 守卫按名字认包装函数，不做作用域分析：认作包装的名字（含 holdReloadDuring）在文件里只能有那一处声明，
  // 内层再用 const / let / var / 参数 / 函数声明同名覆盖就直接报错
  const declared = new Map<string, number[]>()
  const declare = (id: Node | undefined) => {
    if (id?.type !== 'Identifier' || !wrappers.has(id.name as string)) return
    declared.set(id.name as string, [...(declared.get(id.name as string) ?? []), id.start])
  }
  walk(program, (node) => {
    if (node.type === 'FunctionDeclaration' || node.type === 'VariableDeclarator')
      declare(node.id as Node)
    if (node.type === 'FunctionDeclaration' || isFunction(node))
      for (const param of node.params as Node[]) declare(param)
  })
  for (const [name, starts] of declared)
    if (starts.length > (name === 'holdReloadDuring' ? 0 : 1))
      for (const start of starts.slice(name === 'holdReloadDuring' ? 0 : 1))
        bad.push(`${lineOf(start)} 包装函数不要同名覆盖：${name}`)
  walk(program, (node, ancestors) => {
    const name = calleeName(node)
    if (!name || !writes.has(name)) return
    // 某一层外围函数，正是交到 holdReloadDuring 或包装函数「被转交的那个入参位置」上的回调
    const chain = [...ancestors, node]
    const guarded = chain.some((at, index) => {
      const parent = chain[index - 1]
      if (!isFunction(at) || parent === undefined) return false
      const positions = wrappers.get(calleeName(parent) ?? '')
      return positions?.has((parent.arguments as Node[]).indexOf(at)) ?? false
    })
    if (!guarded) bad.push(`${lineOf(node.start)} ${name}`)
  })
  return bad
}

describe('写请求挂起期间不被自动刷新打断', () => {
  it('结账、订阅管理、退款申请、后台退款审核、付款回跳确认的每个写请求调用都在 holdReloadDuring 里', () => {
    for (const path of FILES) {
      const source = readFileSync(new URL(path, import.meta.url), 'utf8')
      const calls = source.match(new RegExp(`\\b(?:${WRITE_FUNCTIONS.join('|')})\\b`, 'g')) ?? []
      expect(calls.length, `${path} 没找到写请求，检查名单是否过期`).toBeGreaterThan(0)
      expect(
        unprotectedWriteCalls(source),
        `${path} 有写请求没包在 holdReloadDuring 里：改成 await holdReloadDuring(() => 写函数(...))，` +
          '或交给参数原样转给 holdReloadDuring 的本地函数（见 routes/admin/billing/refunds.tsx 的 act）；' +
          '包装函数不要同名覆盖（内层再声明同名变量、参数或函数）',
      ).toEqual([])
    }
  })

  it('反例：后台退款审批直接调用 review(...) 绕过 act，会被拦下', () => {
    const source = readFileSync(
      new URL('../../routes/admin/billing/refunds.tsx', import.meta.url),
      'utf8',
    )
    expect(unprotectedWriteCalls(source)).toEqual([])
    // 审批时直接调用 review(...)，不经 act
    const bypass = source.replace(
      'function decide(decision',
      "function approveDirectly() {\n    return review({ data: { requestId: '', decision: 'approve', reviewNote: '' } })\n  }\n  function decide(decision",
    )
    expect(bypass).not.toBe(source)
    expect(unprotectedWriteCalls(bypass)).toEqual([expect.stringMatching(/ review$/)])
  })

  it('反例：包装函数把另一个回调交给 holdReloadDuring、自己直接执行结账回调，会被拦下', () => {
    const page = (wrapper: string) =>
      `${wrapper}\nasync function go() {\n  await act(() => checkoutCustomer({}), () => Promise.resolve())\n}`
    // 第二个入参被转交，第一个（结账）直接执行
    expect(
      unprotectedWriteCalls(
        page(
          'async function act(action, other) { await holdReloadDuring(other); return action() }',
        ),
      ),
    ).toEqual(['3 checkoutCustomer'])
    // 同一个入参既转交又直接执行
    expect(
      unprotectedWriteCalls(
        page('async function act(action) { await action(); return holdReloadDuring(action) }'),
      ),
    ).toEqual(['3 checkoutCustomer'])
    // 正常写法：结账回调就是被转交的那个入参
    expect(
      unprotectedWriteCalls(
        page(
          'async function act(action, other) { await other(); return holdReloadDuring(action) }',
        ),
      ),
    ).toEqual([])
  })

  it('反例：内层用同名箭头常量覆盖包装函数并直接执行回调，会被拦下', () => {
    const source = [
      'async function act(action) { return holdReloadDuring(action) }',
      'async function go() {',
      '  const act = (fn) => fn()',
      '  await act(() => checkoutCustomer({}))',
      '}',
    ].join('\n')
    expect(unprotectedWriteCalls(source)).toEqual(['3 包装函数不要同名覆盖：act'])
    // 参数、内层函数声明同名，或覆盖 holdReloadDuring 本身，同样报错
    expect(
      unprotectedWriteCalls(
        'async function act(action) { return holdReloadDuring(action) }\nfunction go(act) {}',
      ),
    ).toEqual(['2 包装函数不要同名覆盖：act'])
    expect(
      unprotectedWriteCalls(
        'const holdReloadDuring = (fn) => fn()\nawait holdReloadDuring(() => checkoutCustomer({}))',
      ),
    ).toEqual(['1 包装函数不要同名覆盖：holdReloadDuring'])
  })

  it('反例：直接 await 写函数、或包在只看名字像的别的函数里，都会被拦下', () => {
    const page = (body: string) =>
      `async function act(action) { return holdReloadDuring(action) }\nfunction other(fn) { return fn() }\nasync function go() {\n${body}\n}`
    expect(
      unprotectedWriteCalls(page('await holdReloadDuring(() => checkoutCustomer({}))')),
    ).toEqual([])
    expect(unprotectedWriteCalls(page('await act(() => requestCustomerRefund({}))'))).toEqual([])
    expect(unprotectedWriteCalls(page('await checkoutCustomer({})'))).toEqual([
      '4 checkoutCustomer',
    ])
    expect(unprotectedWriteCalls(page('await other(() => requestCustomerRefund({}))'))).toEqual([
      '4 requestCustomerRefund',
    ])
  })
})
