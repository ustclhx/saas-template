import { readFileSync } from 'node:fs'
import { parseSync } from 'oxc-parser'
import { describe, expect, it } from 'vitest'

// 结账、订阅管理、退款申请、后台退款审核、付款回跳确认这些写请求还挂着时，脚本分块失效不能触发自动刷新
// （features/routing/chunk-reload.ts）。这里按语法树找出这些服务端写函数的每一个实际调用点，要求它在
// holdReloadDuring(() => …) 里，或在交给「把参数原样交给 holdReloadDuring 的本地包装函数」（如后台退款页的 act）的函数里。
// 只看包装函数名会被绕过：例如后台退款审批直接调用 review(...)、不经 act（#643 第 3 轮审查的反例）。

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
  // 本地包装函数：参数原样交给 holdReloadDuring（async function act(action) { … holdReloadDuring(action) … }）
  const wrappers = new Set(['holdReloadDuring'])
  walk(program, (node) => {
    const id = node.id as Node | undefined
    if (node.type !== 'FunctionDeclaration' || id?.type !== 'Identifier') return
    const params = new Set(
      (node.params as Node[]).flatMap((p) => (p.type === 'Identifier' ? [p.name as string] : [])),
    )
    walk(node.body as Node, (inner) => {
      if (
        calleeName(inner) === 'holdReloadDuring' &&
        (inner.arguments as Node[]).some(
          (arg) => arg.type === 'Identifier' && params.has(arg.name as string),
        )
      )
        wrappers.add(id.name as string)
    })
  })
  const bad: string[] = []
  walk(program, (node, ancestors) => {
    const name = calleeName(node)
    if (!name || !writes.has(name)) return
    // 某一层外围函数是作为参数交给 holdReloadDuring 或包装函数的
    const chain = [...ancestors, node]
    const guarded = chain.some((at, index) => {
      const parent = chain[index - 1]
      return (
        isFunction(at) &&
        parent !== undefined &&
        wrappers.has(calleeName(parent) ?? '') &&
        (parent.arguments as Node[]).includes(at)
      )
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
          '或交给参数原样转给 holdReloadDuring 的本地函数（见 routes/admin/billing/refunds.tsx 的 act）',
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
