import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'

// 用语法树找出计费包里对 Stripe 客户端的真实调用（注释、字符串不算），供受限密钥权限表核对。
// Stripe 客户端：类型标注为 Stripe 的参数或变量、createStripeClient(...) / new Stripe(...) 的结果，以及它们的别名。
// 每个调用按所在的具名函数与文件归类：网站运行（runtime）、价格同步脚本（sync）。

const billing = fileURLToPath(new URL('..', import.meta.url))

/** 只在价格同步（billing:sync / billing:sync-stripe-live）里执行的函数 */
export const SYNC_FUNCTIONS = new Set([
  'matchingPrices',
  'findCreatedPrice',
  'readStripeStatementPrefix',
  'accountStatementPrefix',
  'syncStripePlan',
  'archiveStripePrice',
])

function sources(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      if (name !== 'fixtures' && name !== 'node_modules' && name !== 'test')
        out.push(...sources(path))
    } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(path)
  }
  return out
}

const isNode = (value) =>
  typeof value === 'object' && value !== null && typeof value.type === 'string'
function walk(node, visit, ancestors = []) {
  visit(node, ancestors)
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) walk(child, visit, [...ancestors, node])
  }
}
const typeIsStripe = (annotation) =>
  annotation?.typeAnnotation?.type === 'TSTypeReference' &&
  annotation.typeAnnotation.typeName?.type === 'Identifier' &&
  annotation.typeAnnotation.typeName.name === 'Stripe'
const createsClient = (init) =>
  (init?.type === 'CallExpression' &&
    init.callee?.type === 'Identifier' &&
    init.callee.name === 'createStripeClient') ||
  (init?.type === 'NewExpression' &&
    init.callee?.type === 'Identifier' &&
    init.callee.name === 'Stripe')

function functionName(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i]
    if (node.type === 'FunctionDeclaration' && node.id?.name) return node.id.name
  }
  return null
}

/** 返回 [{ call: 'prices.retrieve', file, fn, category }] */
export function stripeCalls() {
  const calls = []
  for (const path of [...sources(join(billing, 'src')), ...sources(join(billing, 'scripts'))]) {
    const file = relative(billing, path)
    const { program } = parseSync(path, readFileSync(path, 'utf8'))
    const clients = new Set()
    // 先收集客户端名（参数与变量），别名在第二遍收集，直到不再增加
    for (let round = 0; round < 3; round++)
      walk(program, (node) => {
        if (node.type === 'Identifier' && typeIsStripe(node.typeAnnotation)) clients.add(node.name)
        if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') {
          if (typeIsStripe(node.id.typeAnnotation) || createsClient(node.init))
            clients.add(node.id.name)
          if (node.init?.type === 'Identifier' && clients.has(node.init.name))
            clients.add(node.id.name)
        }
      })
    walk(program, (node, ancestors) => {
      if (node.type !== 'CallExpression') return
      const parts = []
      let callee = node.callee
      while (
        callee?.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property?.type === 'Identifier'
      ) {
        parts.unshift(callee.property.name)
        callee = callee.object
      }
      if (callee?.type !== 'Identifier' || !clients.has(callee.name) || parts.length < 2) return
      const fn = functionName(ancestors)
      const category =
        file.startsWith('scripts/') || SYNC_FUNCTIONS.has(fn ?? '') ? 'sync' : 'runtime'
      calls.push({ call: parts.join('.'), file, fn, category })
    })
  }
  return calls
}
