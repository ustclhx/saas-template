import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'

// 用语法树找出计费包对 Stripe 客户端的真实调用（注释、字符串不算），供受限密钥权限表核对。
// 按作用域解析：类型标注为 Stripe 的参数或变量、createStripeClient(...) / new Stripe(...) 的结果、它们的别名，
// 以及从客户端解构或取出的资源（const { paymentIntents } = stripe、const prices = stripe.prices）。
// 同名但不是 Stripe 客户端的普通变量（内层作用域重新声明）不算。
// 每个调用按所在的具名函数与文件归类：网站运行（runtime）、价格同步脚本（sync）。

const billing = fileURLToPath(new URL('..', import.meta.url))

/** 只在价格同步（billing:sync / billing:sync-stripe-live）里执行的函数；网站代码不得调用（见 syncReferences） */
export const SYNC_FUNCTIONS = new Set([
  'matchingPrices',
  'findCreatedPrice',
  'readStripeStatementPrefix',
  'accountStatementPrefix',
  'syncStripePlan',
  'archiveStripePrice',
])
/** createStripeOperations 里挂同步函数的属性：只有价格同步（catalog.ts 的 syncCatalog，仅脚本调用）会用 */
const SYNC_ENTRY_KEYS = new Set(['syncPlan', 'archivePrice'])

function sources(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      if (!['fixtures', 'node_modules', 'test'].includes(name)) out.push(...sources(path))
    } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(path)
  }
  return out
}

const isNode = (value) =>
  typeof value === 'object' && value !== null && typeof value.type === 'string'
const FUNCTION = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'])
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

/** 成员链 a.b.c → { root: 'a', parts: ['b','c'] }；不是纯标识符链时返回 null */
function chain(node) {
  const parts = []
  let current = node
  while (
    current?.type === 'MemberExpression' &&
    !current.computed &&
    current.property?.type === 'Identifier'
  ) {
    parts.unshift(current.property.name)
    current = current.object
  }
  return current?.type === 'Identifier' ? { root: current.name, parts } : null
}

/** 返回 { calls: [{ call, file, fn, category }], syncReferences: [{ name, file, fn }] } */
export function analyzeStripeUsage() {
  const calls = []
  const syncReferences = []
  for (const path of [...sources(join(billing, 'src')), ...sources(join(billing, 'scripts'))]) {
    const file = relative(billing, path)
    const inScripts = file.startsWith('scripts/')
    const { program } = parseSync(path, readFileSync(path, 'utf8'))
    // 作用域栈：每层 Map<name, { kind: 'client' } | { kind: 'resource', resource } | { kind: 'other' }>
    const scopes = [new Map()]
    const lookup = (name) => {
      for (let i = scopes.length - 1; i >= 0; i--)
        if (scopes[i].has(name)) return scopes[i].get(name)
      return undefined
    }
    /** 一个初值是不是客户端 / 客户端的资源 */
    const classify = (init, annotation) => {
      if (typeIsStripe(annotation) || createsClient(init)) return { kind: 'client' }
      if (init?.type === 'Identifier') {
        const bound = lookup(init.name)
        if (bound?.kind === 'client' || bound?.kind === 'resource') return bound
      }
      const c = init ? chain(init) : null
      if (c && c.parts.length >= 1) {
        const bound = lookup(c.root)
        if (bound?.kind === 'client') return { kind: 'resource', resource: c.parts.join('.') }
        if (bound?.kind === 'resource')
          return { kind: 'resource', resource: [bound.resource, ...c.parts].join('.') }
      }
      return { kind: 'other' }
    }
    const declare = (pattern, init, scope = scopes[scopes.length - 1]) => {
      if (!pattern) return
      if (pattern.type === 'Identifier')
        scope.set(pattern.name, classify(init, pattern.typeAnnotation))
      else if (pattern.type === 'ObjectPattern') {
        const source = init ? classify(init, undefined) : { kind: 'other' }
        for (const prop of pattern.properties ?? []) {
          if (prop.type === 'RestElement') continue
          const key = prop.key?.type === 'Identifier' ? prop.key.name : null
          const target = prop.value?.type === 'AssignmentPattern' ? prop.value.left : prop.value
          if (target?.type !== 'Identifier') continue
          if (key && source.kind === 'client')
            scope.set(target.name, { kind: 'resource', resource: key })
          else if (key && source.kind === 'resource')
            scope.set(target.name, { kind: 'resource', resource: `${source.resource}.${key}` })
          else scope.set(target.name, { kind: 'other' })
        }
      } else if (pattern.type === 'AssignmentPattern') declare(pattern.left, pattern.right, scope)
    }
    // 同步专用函数按导入绑定识别：import { readStripeStatementPrefix as readPrefix } 之后的 readPrefix 同样算
    const syncLocals = new Map([...SYNC_FUNCTIONS].map((name) => [name, name]))
    for (const statement of program.body ?? [])
      if (statement.type === 'ImportDeclaration')
        for (const spec of statement.specifiers ?? [])
          if (spec.type === 'ImportSpecifier' && SYNC_FUNCTIONS.has(spec.imported?.name ?? ''))
            syncLocals.set(spec.local.name, spec.imported.name)
    const fnNames = []
    const visit = (node, ancestors) => {
      const isFunction = FUNCTION.has(node.type)
      if (isFunction) {
        scopes.push(new Map())
        fnNames.push(
          node.type === 'FunctionDeclaration' && node.id?.name
            ? node.id.name
            : (fnNames.at(-1) ?? null),
        )
        for (const param of node.params ?? [])
          declare(param.type === 'TSParameterProperty' ? param.parameter : param, undefined)
      }
      const isBlock = node.type === 'BlockStatement' && !FUNCTION.has(ancestors.at(-1)?.type)
      if (isBlock) scopes.push(new Map())
      if (node.type === 'VariableDeclarator') declare(node.id, node.init)
      if (node.type === 'CallExpression') {
        const fn = fnNames.at(-1) ?? null
        const c = chain(node.callee)
        if (c) {
          const bound = lookup(c.root)
          let parts = null
          if (bound?.kind === 'client' && c.parts.length >= 2) parts = c.parts
          if (bound?.kind === 'resource' && c.parts.length >= 1)
            parts = [bound.resource, ...c.parts]
          if (parts) {
            const category = inScripts || SYNC_FUNCTIONS.has(fn ?? '') ? 'sync' : 'runtime'
            calls.push({ call: parts.join('.'), file, fn, category })
          }
        }
      }
      // 同步专用函数被引用的地方：只许在同步函数里、脚本里，或 createStripeOperations 的同步入口属性上
      if (node.type === 'Identifier' && syncLocals.has(node.name)) {
        const parent = ancestors.at(-1)
        const declaring =
          (parent?.type === 'FunctionDeclaration' && parent.id === node) ||
          parent?.type === 'ExportSpecifier' ||
          parent?.type === 'ImportSpecifier'
        const syncEntry = ancestors.some(
          (a) =>
            a.type === 'Property' &&
            a.key?.type === 'Identifier' &&
            SYNC_ENTRY_KEYS.has(a.key.name),
        )
        const fn = fnNames.at(-1) ?? null
        if (!declaring && !inScripts && !syncEntry && !SYNC_FUNCTIONS.has(fn ?? ''))
          syncReferences.push({ name: syncLocals.get(node.name), file, fn })
      }
      for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value])
          if (isNode(child)) visit(child, [...ancestors, node])
      }
      if (isBlock) scopes.pop()
      if (isFunction) {
        scopes.pop()
        fnNames.pop()
      }
    }
    visit(program, [])
  }
  return { calls, syncReferences }
}

export const stripeCalls = () => analyzeStripeUsage().calls

const repo = fileURLToPath(new URL('../../../', import.meta.url))
/** 价格同步入口：只许在 catalog.ts（syncCatalog）与价格同步脚本里用；syncCatalog 只许脚本调用 */
const SYNC_ENTRY_ALLOWED = new Map([
  ['syncPlan', ['packages/billing/src/catalog.ts']],
  ['archivePrice', ['packages/billing/src/catalog.ts']],
  ['syncCatalog', ['packages/billing/src/catalog.ts']],
])

function repoSources(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    if (
      ['node_modules', '.git', 'dist', '.output', '.wrangler', '.turbo', 'test-results'].includes(
        name,
      )
    )
      continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...repoSources(path))
    else if (/\.(ts|tsx|mts|mjs)$/.test(name) && !/\.test\.(ts|tsx|mjs)$/.test(name)) out.push(path)
  }
  return out
}

/** 全仓库（apps、packages、plugins，测试与 e2e 除外）里在允许位置之外使用价格同步入口的地方 */
export function syncEntryViolations() {
  const violations = []
  for (const top of ['apps', 'packages', 'plugins']) {
    for (const path of repoSources(join(repo, top))) {
      const file = relative(repo, path)
      if (/\/(e2e|e2e-live|test)\//.test(file) || /\/scripts\//.test(file)) continue
      const text = readFileSync(path, 'utf8')
      if (!/syncPlan|archivePrice|syncCatalog/.test(text)) continue
      const { program } = parseSync(path, text)
      const walkAll = (node, ancestors) => {
        let name = null
        if (
          node.type === 'MemberExpression' &&
          !node.computed &&
          node.property?.type === 'Identifier'
        )
          name = node.property.name
        else if (node.type === 'Identifier') name = node.name
        const parent = ancestors.at(-1)
        const isKey =
          (parent?.type === 'Property' && parent.key === node && !parent.computed) ||
          parent?.type === 'TSPropertySignature' ||
          parent?.type === 'TSMethodSignature' ||
          (parent?.type === 'MemberExpression' && parent.property === node)
        // 支付平台适配器实现入口本身（函数定义、createXxxOperations 里的 syncPlan: / archivePrice: 属性值）不算使用
        const defining =
          (parent?.type === 'FunctionDeclaration' && parent.id === node) ||
          ancestors.some(
            (a) =>
              a.type === 'Property' &&
              !a.computed &&
              a.key?.type === 'Identifier' &&
              SYNC_ENTRY_ALLOWED.has(a.key.name),
          )
        if (
          name &&
          SYNC_ENTRY_ALLOWED.has(name) &&
          !isKey &&
          !defining &&
          !SYNC_ENTRY_ALLOWED.get(name).includes(file)
        )
          violations.push({ name, file })
        for (const value of Object.values(node))
          for (const child of Array.isArray(value) ? value : [value])
            if (isNode(child)) walkAll(child, [...ancestors, node])
      }
      walkAll(program, [])
    }
  }
  return violations
}
