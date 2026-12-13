import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'
import { describe, expect, it } from 'vitest'
import {
  publicReadFunctionId,
  publicReadFunctionIdList,
} from '../../scripts/public-read-function-ids.ts'
import { WEB_SRC } from '../../scripts/web-alias.ts'
import { isPublicReadFunctionId, PUBLIC_READ_FUNCTIONS } from './public-read-functions.ts'

const webRoot = fileURLToPath(new URL('../../', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
}

type Node = { type: string; start: number; [key: string]: unknown }
type Registry = Readonly<Record<string, readonly string[]>>

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'

function walk(node: Node, visit: (node: Node, parent: Node | undefined) => void, parent?: Node) {
  visit(node, parent)
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) walk(child, visit, node)
  }
}

/**
 * 导入路径解析成绝对路径再与 server/public-read 比较（去 .ts/.js/.mts/.mjs/.tsx/.jsx 扩展名；目录取 index）。
 * 相对路径与 @web/ 别名走同一套 resolve：别名按 Vite 实际的别名目录（scripts/web-alias.ts 的 WEB_SRC，
 * 与 tsconfig paths 同源，下方有测试对照）展开，./、../、重复斜杠都由 path.resolve 规范化。
 */
const PUBLIC_READ_TARGET = resolve(WEB_SRC, 'server/public-read')
function resolvesToPublicRead(from: string, importer: string) {
  let absolute: string
  if (from.startsWith('@web/'))
    absolute = resolve(`${WEB_SRC}${from.slice(5)}`) // 与 Vite 别名同为字符串替换，再规范化
  else if (from.startsWith('.')) absolute = resolve(webRoot, dirname(importer), from)
  else return false
  absolute = absolute.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/, '')
  return absolute === PUBLIC_READ_TARGET || absolute === join(PUBLIC_READ_TARGET, 'index')
}

const name = (node: unknown) =>
  isNode(node) && node.type === 'Identifier' ? (node.name as string) : undefined

/**
 * 按语法树找出实际挂了 publicRead（server/public-read.ts）的 createServerFn：认导入别名和命名空间导入，
 * 注释与字符串不算。publicRead 只许直接写在 createServerFn 链的 .middleware([...]) 里，
 * 其余引用（先放进变量、数组再传入等）无法确认挂到了哪个函数，记为 unresolved。
 */
function scanPublicRead(files: readonly { file: string; source: string }[]) {
  const found: Record<string, string[]> = {}
  const unresolved: string[] = []
  for (const { file, source } of files) {
    if (file === 'src/server/public-read.ts') continue
    const result = parseSync(file, source)
    if (result.errors.length > 0) throw new Error(`${file} 解析失败`)
    const program = result.program as unknown as Node
    const locals = new Set<string>()
    const namespaces = new Set<string>()
    const factories = new Set<string>()
    for (const statement of program.body as Node[]) {
      if (statement.type !== 'ImportDeclaration') continue
      const from = (statement.source as { value: string }).value
      const fromPublicRead = resolvesToPublicRead(from, file)
      for (const specifier of statement.specifiers as Node[]) {
        const local = name(specifier.local) as string
        const imported =
          name(specifier.imported) ?? (specifier.imported as { value?: string })?.value
        if (fromPublicRead && specifier.type === 'ImportSpecifier' && imported === 'publicRead')
          locals.add(local)
        if (fromPublicRead && specifier.type === 'ImportNamespaceSpecifier') namespaces.add(local)
        if (
          from === '@tanstack/react-start' &&
          specifier.type === 'ImportSpecifier' &&
          imported === 'createServerFn'
        )
          factories.add(local)
      }
    }
    // 成员名：ns.publicRead 或 ns['publicRead']；其余计算访问返回 undefined（无法静态确认）
    const memberName = (node: Node) =>
      node.computed
        ? isNode(node.property) &&
          node.property.type === 'Literal' &&
          typeof node.property.value === 'string'
          ? node.property.value
          : undefined
        : name(node.property)
    const isPublicReadRef = (node: Node) =>
      (node.type === 'Identifier' && locals.has(node.name as string)) ||
      (node.type === 'MemberExpression' &&
        namespaces.has(name(node.object) ?? '') &&
        memberName(node) === 'publicRead')
    // createServerFn 链里 .middleware([...]) 的直接元素
    const attached = new Set<Node>()
    walk(program, (node) => {
      if (node.type !== 'VariableDeclarator' || !isNode(node.init)) return
      const variable = name(node.id)
      let current: Node = node.init
      const middlewares: Node[] = []
      while (current.type === 'CallExpression' && isNode(current.callee)) {
        const callee = current.callee
        if (callee.type === 'Identifier') break
        if (callee.type !== 'MemberExpression' || !isNode(callee.object)) break
        if (name(callee.property) === 'middleware') {
          const list = (current.arguments as Node[])[0]
          if (list?.type === 'ArrayExpression')
            for (const element of list.elements as (Node | null)[])
              if (element && isPublicReadRef(element)) middlewares.push(element)
        }
        current = callee.object
      }
      const isServerFn =
        current.type === 'CallExpression' && factories.has(name(current.callee) ?? '')
      if (!isServerFn || !variable || middlewares.length === 0) return
      for (const element of middlewares) attached.add(element)
      found[file] = [...(found[file] ?? []), variable]
    })
    walk(program, (node, parent) => {
      if (parent?.type === 'ImportSpecifier' || parent?.type === 'ImportNamespaceSpecifier') return
      if (parent?.type === 'MemberExpression' && isPublicReadRef(parent)) return
      // 命名空间只许以 ns.xxx / ns['xxx'] 访问；计算访问、整体传递、解构都无法确认，记为 unresolved
      if (node.type === 'Identifier' && namespaces.has(node.name as string)) {
        const member = parent?.type === 'MemberExpression' && parent.object === node
        if (!member || memberName(parent as Node) === undefined)
          unresolved.push(`${file}:${source.slice(0, node.start).split('\n').length}`)
        return
      }
      if (!isPublicReadRef(node) || attached.has(node)) return
      if (node.type === 'MemberExpression' || name(node))
        unresolved.push(`${file}:${source.slice(0, node.start).split('\n').length}`)
    })
  }
  return { found, unresolved }
}

const sorted = (record: Registry) =>
  Object.fromEntries(
    Object.entries(record)
      .map(([file, names]) => [file, [...names].sort()] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  )

const repoFiles = sourceFiles(join(webRoot, 'src')).map((path) => ({
  file: relative(webRoot, path).replace(/\\/g, '/'),
  source: readFileSync(path, 'utf8'),
}))

const PRICING = 'src/features/marketing/pricing.functions.ts'

/** 在源码副本上改一个文件或加一个文件，扫描结果与登记表比对 */
function scanWith(edit: { file: string; source: (current: string) => string }) {
  const files = repoFiles.some((entry) => entry.file === edit.file)
    ? repoFiles.map((entry) =>
        entry.file === edit.file ? { ...entry, source: edit.source(entry.source) } : entry,
      )
    : [...repoFiles, { file: edit.file, source: edit.source('') }]
  return scanPublicRead(files)
}

describe('公开读取登记表与源码一致', () => {
  it('实际挂 publicRead 的 server function 都登记在 PUBLIC_READ_FUNCTIONS，登记的都确实挂了', () => {
    const { found, unresolved } = scanPublicRead(repoFiles)
    // publicRead 只能直接写在 createServerFn(...).middleware([...]) 里，登记表才能按变量名核对
    expect(unresolved, 'publicRead 须直接写在 createServerFn 的 .middleware([...]) 里').toEqual([])
    // 不一致时：新挂 publicRead 的函数补进 src/server/public-read-functions.ts，去掉的从登记表删除
    expect(sorted(found)).toEqual(sorted(PUBLIC_READ_FUNCTIONS))
  })
})

describe('登记守卫自身', () => {
  const original = repoFiles.find((entry) => entry.file === PRICING)?.source ?? ''
  const withMiddleware = '.middleware([publicRead, withBilling])'

  it('定价读取在源码里挂着 publicRead（以下变体以它为准）', () => {
    expect(original).toContain(withMiddleware)
  })

  it('删掉登记、源码仍挂着时不一致', () => {
    const { [PRICING]: _removed, ...registry } = PUBLIC_READ_FUNCTIONS
    expect(sorted(scanPublicRead(repoFiles).found)).not.toEqual(sorted(registry))
  })

  it('移除中间件、登记还在时不一致', () => {
    const { found } = scanWith({
      file: PRICING,
      source: (s) => s.replace(withMiddleware, '.middleware([withBilling])'),
    })
    expect(sorted(found)).not.toEqual(sorted(PUBLIC_READ_FUNCTIONS))
  })

  it('中间件只留在注释里不算挂上', () => {
    const { found } = scanWith({
      file: PRICING,
      source: (s) => s.replace(withMiddleware, '.middleware([/* publicRead, */ withBilling])'),
    })
    expect(found[PRICING]).toBeUndefined()
    expect(sorted(found)).not.toEqual(sorted(PUBLIC_READ_FUNCTIONS))
  })

  it.each([
    ['导入别名', "import { publicRead as markPublic } from './public-read.ts'", 'markPublic'],
    ['命名空间导入', "import * as reads from './public-read.ts'", 'reads.publicRead'],
    ['方括号访问', "import * as reads from './public-read.ts'", "reads['publicRead']"],
    ['.js 扩展名导入', "import { publicRead } from './public-read.js'", 'publicRead'],
    ['.mjs 扩展名导入', "import { publicRead } from './public-read.mjs'", 'publicRead'],
    ['无扩展名导入', "import { publicRead } from './public-read'", 'publicRead'],
    ['别名路径导入', "import { publicRead } from '@web/server/public-read.js'", 'publicRead'],
    ['别名含 ./', "import { publicRead } from '@web/server/./public-read.ts'", 'publicRead'],
    ['别名含 ../', "import { publicRead } from '@web/server/../server/public-read'", 'publicRead'],
    ['别名含重复斜杠', "import { publicRead } from '@web//server///public-read.ts'", 'publicRead'],
    [
      '别名绕出 src 再回来',
      "import { publicRead } from '@web/../src/server/public-read.ts'",
      'publicRead',
    ],
    [
      '别名目录 index',
      "import { publicRead } from '@web/server/public-read/index.ts'",
      'publicRead',
    ],
    ['相对路径含 ./', "import { publicRead } from './././public-read.ts'", 'publicRead'],
    ['相对路径含 ../', "import { publicRead } from '../server/public-read.ts'", 'publicRead'],
    ['相对路径含重复斜杠', "import { publicRead } from './/public-read.ts'", 'publicRead'],
  ])('%s挂上公开中间件、没登记时不一致', (_label, importLine, reference) => {
    const file = 'src/server/guard-fixture.functions.ts'
    const { found } = scanWith({
      file,
      source: () =>
        `import { createServerFn as serverFn } from '@tanstack/react-start'\n${importLine}\n` +
        `export const publicFixture = serverFn({ method: 'GET' }).middleware([${reference}]).handler(() => true)\n`,
    })
    expect(found[file]).toEqual(['publicFixture'])
    expect(sorted(found)).not.toEqual(sorted(PUBLIC_READ_FUNCTIONS))
  })

  it.each([
    ['计算访问', 'reads[key]'],
    ['模板字符串访问', 'reads[`publicRead`]'],
    ['整体传递', 'pick(reads)'],
  ])('命名空间%s无法确认时报错', (_label, expression) => {
    const file = 'src/server/guard-fixture.functions.ts'
    const { unresolved } = scanWith({
      file,
      source: () =>
        "import { createServerFn } from '@tanstack/react-start'\n" +
        "import * as reads from './public-read.ts'\n" +
        `const key = 'publicRead'\nconst pick = (x: unknown) => [x]\nconst list = [${expression}]\n` +
        "export const hidden = createServerFn({ method: 'GET' }).middleware(list).handler(() => true)\n",
    })
    expect(unresolved.length).toBeGreaterThan(0)
  })

  it('publicRead 先放进变量再传入时报无法确认', () => {
    const file = 'src/server/guard-fixture.functions.ts'
    const { unresolved } = scanWith({
      file,
      source: () =>
        "import { createServerFn } from '@tanstack/react-start'\n" +
        "import { publicRead } from './public-read.ts'\n" +
        'const list = [publicRead]\n' +
        "export const hidden = createServerFn({ method: 'GET' }).middleware(list).handler(() => true)\n",
    })
    expect(unresolved).toEqual([`${file}:3`])
  })
})

describe('@web 别名来源', () => {
  it('tsconfig paths 与 Vite 别名指向同一目录（守卫按它展开）', () => {
    const tsconfig = readFileSync(join(webRoot, 'tsconfig.json'), 'utf8')
    expect(tsconfig).toMatch(/"@web\/\*":\s*\[\s*"\.\/src\/\*"\s*\]/)
    expect(resolve(webRoot, 'src')).toBe(resolve(WEB_SRC))
  })
})

describe('公开读取函数 ID', () => {
  it('沿用框架默认 ID：定价读取与 0.21.1 生产包相同，发布前打开的页面照常可用', () => {
    expect(publicReadFunctionId(PRICING, 'getMarketingPricing')).toBe(
      'c05ac382f275eea1c31b8fc2da11eb53154d99a62de17d502d2b4db48fde05c0',
    )
  })

  it('登记的 ID 精确命中，伪造的 ID 不算公开读取', () => {
    const ids = publicReadFunctionIdList()
    expect(ids).toHaveLength(Object.values(PUBLIC_READ_FUNCTIONS).flat().length)
    for (const id of ids) expect(isPublicReadFunctionId(id)).toBe(true)
    const pricing = publicReadFunctionId(PRICING, 'getMarketingPricing')
    for (const forged of [
      'a'.repeat(64),
      `public-read-${pricing}`,
      `${pricing}_1`,
      pricing.toUpperCase(),
      publicReadFunctionId(
        'src/features/notifications/notifications.functions.ts',
        'getNotifications',
      ),
    ])
      expect(isPublicReadFunctionId(forged), forged).toBe(false)
  })
})
