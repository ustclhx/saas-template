import { existsSync, globSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseSync } from 'oxc-parser'
import { describe, expect, it } from 'vitest'

// 路由的加载骨架（pendingComponent）默认不拆包：它留在路由表里，每个页面的访客都会下载。
// 静态扫描模板、项目与插件的路由：写了 pendingComponent 就要在 codeSplitGroupings 里让它独占一组。
// `.lazy.tsx` 整个文件已经是单独的分包，不用写。

const ROOT = join(import.meta.dirname, '../../../../..')
const routeDirs = ['apps/web/src/routes', 'plugins/*/routes']

interface Node {
  readonly type: string
  readonly [key: string]: unknown
}
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'

function* walk(value: unknown): Generator<Node> {
  if (Array.isArray(value)) for (const item of value) yield* walk(item)
  else if (isNode(value)) {
    yield value
    for (const child of Object.values(value)) yield* walk(child)
  }
}

/** 拆包器给出的语法路径与变量绑定（Babel），只写用到的部分 */
interface BabelPath {
  readonly node: Node
  readonly parentPath: BabelPath | null
  readonly scope: {
    readonly bindings: Record<string, Binding>
    getBinding(name: string): Binding | undefined
  }
}
interface Binding {
  /** 声明后没有再赋值 */
  readonly constant: boolean
  readonly path: BabelPath
  readonly referencePaths: readonly BabelPath[]
}
interface Splitter {
  detectCodeSplitGroupingsFromRoute(options: { code: string }): { groupings?: string[][] }
  compileCodeSplitReferenceRoute(options: object): { code: string } | null
  compileCodeSplitVirtualRoute(options: object): { code: string }
}

/** 构建时用的那一份路由拆包器；它不公开导出编译函数，按依赖关系找到安装位置直接引用 */
async function installedSplitter(): Promise<Splitter> {
  let from = join(import.meta.dirname, '../../../package.json')
  for (const name of [
    '@tanstack/react-start',
    '@tanstack/start-plugin-core',
    '@tanstack/router-plugin',
  ])
    from = createRequire(from).resolve(`${name}/package.json`)
  return import(pathToFileURL(join(dirname(from), 'dist/esm/core/code-splitter/compilers.js')).href)
}
const splitter = await installedSplitter()

/** 路由没写 codeSplitGroupings 时拆包器的默认分组，骨架不在里面 */
const DEFAULT_GROUPINGS = [['component'], ['errorComponent'], ['notFoundComponent']]

const isInside = (path: BabelPath | null, nodes: ReadonlySet<Node>): boolean =>
  path !== null && (nodes.has(path.node) || isInside(path.parentPath, nodes))

const EXPORTS = new Set(['ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportSpecifier'])
const isExported = ({ path, referencePaths }: Binding) => {
  for (let at: BabelPath | null = path; at; at = at.parentPath)
    if (EXPORTS.has(at.node.type)) return true
  return referencePaths.some(({ parentPath }) => EXPORTS.has(parentPath?.node.type ?? ''))
}

/** 骨架直接或经本文件其他变量用到了被导出的内容；按变量绑定判断，同名的属性、参数和局部变量不算 */
function usesExported(skeleton: Node, program: BabelPath): boolean {
  const reached = new Set([skeleton])
  // Route 是每个路由都导出的，不算
  const pending = new Map(Object.entries(program.scope.bindings))
  pending.delete('Route')
  for (let grew = true; grew; ) {
    grew = false
    for (const [name, binding] of pending) {
      if (!binding.referencePaths.some((path) => isInside(path, reached))) continue
      if (isExported(binding)) return true
      reached.add(binding.path.node)
      pending.delete(name)
      grew = true
    }
  }
  return false
}

const UNREADABLE =
  '看不出这个路由有没有加载骨架：路由选项里有本文件之外的展开（`...x`）、改动过的对象、算出来的键，或整个选项来自函数或别的文件。把 pendingComponent 和 codeSplitGroupings 直接写在 createFileRoute 的选项里，并放在展开之后；没有骨架的写 pendingComponent: undefined'

/** 去掉 `as const`、`satisfies …` 这类只影响类型的外层 */
const unwrap = (node: unknown): Node | undefined =>
  isNode(node) && /^TS(?:As|Satisfies|NonNull)Expression$/.test(node.type)
    ? unwrap(node.expression)
    : isNode(node)
      ? node
      : undefined

/** 展开的内容：直接写的对象，或本文件里没改动过的对象变量；其他的认不出 */
function spreadObject(argument: unknown, call: BabelPath): Node | undefined {
  const value = unwrap(argument)
  if (value?.type === 'ObjectExpression') return value
  if (value?.type !== 'Identifier') return undefined
  const binding = call.scope.getBinding(String(value.name))
  // 只展开过或读过它的属性；给属性赋值、交给函数的都可能被改动
  const untouched = binding?.referencePaths.every(
    ({ parentPath }) =>
      parentPath?.node.type === 'SpreadElement' ||
      (parentPath?.node.type === 'MemberExpression' &&
        parentPath.parentPath?.node.type !== 'AssignmentExpression'),
  )
  const init = binding?.constant && untouched ? unwrap(binding.path.node.init) : undefined
  return init?.type === 'ObjectExpression' ? init : undefined
}

/** 实际生效的骨架（同名时后写的算）；认不出的展开或键之后没有再写明骨架时为 'unknown' */
function effectiveSkeleton(options: Node, call: BabelPath): Node | 'unknown' | undefined {
  let found: Node | 'unknown' | undefined
  for (const property of options.properties as Node[]) {
    const { type, key, computed, argument } = property
    if (type === 'SpreadElement') {
      const object = spreadObject(argument, call)
      found = object ? (effectiveSkeleton(object, call) ?? found) : 'unknown'
    } else if (isNode(key)) {
      if (computed && key.type !== 'StringLiteral') found = 'unknown'
      else if ((key.name ?? key.value) === 'pendingComponent') found = property
    }
  }
  return found
}

/** 选项的值是拆包器换上的 `lazyRouteComponent(importer, …)` 时，importer 动态导入的地址 */
function splitTarget({ value }: Node, output: string): unknown {
  if (!isNode(value) || value.type !== 'CallExpression') return undefined
  const [importer] = value.arguments as Node[]
  const { program } = parseSync('output.tsx', output)
  for (const statement of program.body as unknown as Node[]) {
    if (statement.type !== 'VariableDeclaration') continue
    for (const { id, init } of statement.declarations as Node[])
      if ((id as Node).name === importer?.name && isNode(init) && isNode(init.body))
        return init.body.type === 'ImportExpression' ? (init.body.source as Node).value : undefined
  }
  return undefined
}

const ROUTE_FACTORIES = new Set([
  'createFileRoute',
  'createRootRoute',
  'createRootRouteWithContext',
])

/** 文件里有带选项的路由创建调用：`createFileRoute('/x')(…)`、`createRootRoute(…)` */
const createsRoute = (code: string) =>
  [...walk(parseSync('route.tsx', code).program)].some(({ type, callee, arguments: args }) => {
    if (type !== 'CallExpression' || !isNode(callee) || (args as unknown[]).length === 0)
      return false
    const factory = callee.type === 'CallExpression' ? (callee.callee as Node) : callee
    return (
      ROUTE_FACTORIES.has(String(factory.name)) &&
      (callee.type === 'CallExpression' || factory.name === 'createRootRoute')
    )
  })

/**
 * 骨架留在路由表里，或与页面组件同组时为 true；看不出有没有骨架时抛错。选项对象由拆包器自己找，
 * 是否拆开看它给这个选项换上的动态导入：写成方法的、直接被导出的、展开进来的骨架它都不拆。
 * 骨架用到的导出内容它会留在路由文件里，也算没拆出去。
 */
function skeletonNotAlone(code: string): boolean {
  const result: { skeleton: Node | 'unknown' | undefined; exported: boolean } = {
    skeleton: createsRoute(code) ? 'unknown' : undefined,
    exported: false,
  }
  const output = splitter.compileCodeSplitReferenceRoute({
    code,
    filename: 'route.tsx',
    id: 'route.tsx',
    codeSplitGroupings:
      splitter.detectCodeSplitGroupingsFromRoute({ code }).groupings ?? DEFAULT_GROUPINGS,
    targetFramework: 'react',
    addHmr: false,
    compilerPlugins: [
      {
        name: 'pending-component-scan',
        onRouteOptions(found: {
          routeOptions: Node
          programPath: BabelPath
          callExpressionPath: BabelPath
        }) {
          const skeleton = effectiveSkeleton(found.routeOptions, found.callExpressionPath)
          result.skeleton = skeleton
          result.exported = isNode(skeleton) && usesExported(skeleton, found.programPath)
        },
      },
    ],
  })
  const { skeleton, exported } = result
  if (skeleton === 'unknown') throw new Error(UNREADABLE)
  if (!isNode(skeleton)) return false
  // 写明没有骨架
  if (isNode(skeleton.value) && skeleton.value.name === 'undefined') return false
  // 骨架要独占一组：与页面组件同组时，网速慢就得等整页下载完才看得到它
  const alone = splitTarget(skeleton, output?.code ?? '') === 'route.tsx?tsr-split=pendingComponent'
  return exported || !alone
}

/** 拆包器生成的骨架分包：它回头从路由文件引入的内容（Route 除外）都留在路由表里 */
function importedBack(code: string): string[] {
  const chunk = splitter.compileCodeSplitVirtualRoute({
    code,
    filename: 'route.tsx?tsr-split=pendingComponent',
    splitTargets: ['pendingComponent'],
  }).code
  return [...walk(parseSync('chunk.tsx', chunk).program)]
    .filter(
      ({ type, source }) =>
        type === 'ImportDeclaration' && isNode(source) && source.value === 'route.tsx',
    )
    .flatMap(({ specifiers }) =>
      (specifiers as Node[]).map(({ local }) => String((local as Node).name)),
    )
    .filter((name) => name !== 'Route')
}

/** `.lazy` 整个文件已经单独分包；测试与类型声明不是路由 */
const isRouteFile = (file: string) =>
  /\.tsx?$/.test(file) && !/\.(?:lazy|test)\.tsx?$|\.d\.ts$/.test(file)

const files = routeDirs
  .flatMap((dir) => globSync(`${dir}/**/*.{ts,tsx}`, { cwd: ROOT }))
  .filter(isRouteFile)

describe('路由的加载骨架不进每页都下载的路由表', () => {
  it('没有拆出去的认得出，拆出去的与没有骨架的放行', () => {
    const route = (options: string) =>
      `export const Route = createFileRoute('/x')({ component: Page, ${options} })`
    expect(skeletonNotAlone(route('pendingComponent: Skeleton'))).toBe(true)
    expect(
      skeletonNotAlone(
        route("codeSplitGroupings: [['component']], pendingComponent: () => <Skeleton />"),
      ),
    ).toBe(true)
    expect(
      skeletonNotAlone(
        route(
          "codeSplitGroupings: [['component'], ['pendingComponent']], pendingComponent: Skeleton",
        ),
      ),
    ).toBe(false)
    expect(
      skeletonNotAlone(
        route(
          "codeSplitGroupings: [['component', 'pendingComponent']], pendingComponent: Skeleton",
        ),
      ),
    ).toBe(true)
    expect(skeletonNotAlone(route('// pendingComponent\n'))).toBe(false)
  })

  it('键带引号、写成方法的骨架认得出，别的对象里的拆包设置不算数', () => {
    const plugin = (options: string, rest = '') =>
      `${rest}export const Route = createFileRoute('/app/$slug/x')({ ${options} })`
    const groups = "codeSplitGroupings: [['component'], ['pendingComponent']]"
    expect(skeletonNotAlone(plugin("'pendingComponent': Skeleton"))).toBe(true)
    expect(skeletonNotAlone(plugin("['pendingComponent']: Skeleton"))).toBe(true)
    expect(
      skeletonNotAlone(plugin('pendingComponent: Skeleton', `const other = { ${groups} }\n`)),
    ).toBe(true)
    expect(skeletonNotAlone(plugin(`pendingComponent: Skeleton, context: { ${groups} }`))).toBe(
      true,
    )
    expect(skeletonNotAlone(plugin(`${groups}, pendingComponent() { return null }`))).toBe(true)
    expect(
      skeletonNotAlone(
        plugin(
          "'codeSplitGroupings': [['component'], ['pendingComponent']], 'pendingComponent': Skeleton",
        ),
      ),
    ).toBe(false)
  })

  it('被本文件导出的骨架拆不出去，要报；路由选项以外的对象不管', () => {
    const split = `export const Route = createFileRoute('/x')({
      codeSplitGroupings: [['component'], ['pendingComponent']],
      component: Page,
      pendingComponent: Skeleton,
    })\n`
    expect(skeletonNotAlone(`function Skeleton() { return null }\n${split}`)).toBe(false)
    for (const declared of [
      'export function Skeleton() { return null }\n',
      'export const Skeleton = () => null\n',
      'const Skeleton = () => null\nexport { Skeleton }\n',
      'const Skeleton = () => null\nexport { Skeleton as Loading }\n',
      'export default function Skeleton() { return null }\n',
    ])
      expect(skeletonNotAlone(declared + split), declared).toBe(true)

    const inline = split.replace('Skeleton', '() => <Skeleton to={Route.fullPath} />')
    expect(skeletonNotAlone(`const Skeleton = () => null\n${inline}`)).toBe(false)
    expect(skeletonNotAlone(`export const Skeleton = () => null\n${inline}`)).toBe(true)

    const plain = "export const Route = createFileRoute('/x')({ component: Page })\n"
    expect(skeletonNotAlone(`const story = { pendingComponent: Skeleton }\n${plain}`)).toBe(false)
    expect(skeletonNotAlone(`preview({ pendingComponent: Skeleton })\n${plain}`)).toBe(false)
    // 选项先存进变量、根路由，都是真的路由选项
    expect(
      skeletonNotAlone(
        "const options = { pendingComponent: Skeleton }\nexport const Route = createFileRoute('/x')(options)",
      ),
    ).toBe(true)
    expect(
      skeletonNotAlone('export const Route = createRootRoute({ pendingComponent: Skeleton })'),
    ).toBe(true)
  })

  it('只认骨架真正引用到的导出：同名的标签属性、参数和局部变量不算，结果与拆包器的分包一致', () => {
    const split = (skeleton: string) => `export const Route = createFileRoute('/x')({
      codeSplitGroupings: [['component'], ['pendingComponent']],
      component: Page,
      pendingComponent: ${skeleton},
    })\n`
    const title = "export const title = 'x'\n"
    for (const [source, kept] of [
      [`${title}${split('() => <Skeleton title="a" />')}`, []],
      [`${title}${split('({ title }) => <p>{title}</p>')}`, []],
      [`${title}${split("() => { const title = 'a'; return <p>{title}</p> }")}`, []],
      [`${title}${split('() => <p title={title} />')}`, ['title']],
      [`${title}const Skeleton = () => <p>{title}</p>\n${split('Skeleton')}`, ['title']],
    ] as const) {
      expect(importedBack(source), source).toEqual(kept)
      expect(skeletonNotAlone(source), source).toBe(kept.length > 0)
    }
  })

  it('选项存进变量时按路由调用的位置取，前面函数里的同名变量不算', () => {
    const groups = "codeSplitGroupings: [['component'], ['pendingComponent']]"
    const route = (inner: string, outer: string) => `
      function preview() { const options = { ${inner} }; return options }
      const options = { ${outer} }
      export const Route = createFileRoute('/x')(options)`
    const skeleton = 'component: Page, pendingComponent: Skeleton'
    expect(skeletonNotAlone(route('component: Page', skeleton))).toBe(true)
    expect(skeletonNotAlone(route(skeleton, 'component: Page'))).toBe(false)
    expect(skeletonNotAlone(route(skeleton, `${groups}, ${skeleton}`))).toBe(false)
  })

  it('只看骨架这个选项的动态导入，代码里别处的相同文字不算', () => {
    for (const text of [
      'export const url = "asset?tsr-split=pendingComponent"\n',
      "const other = () => import('route.tsx?tsr-split=pendingComponent')\nother()\n",
    ])
      expect(
        skeletonNotAlone(
          `${text}export const Route = createFileRoute('/x')({ component: Page, pendingComponent: () => <p /> })`,
        ),
        text,
      ).toBe(true)
  })

  it('展开进来的骨架拆不出去，要报；看不出有没有骨架的写法直接报错', () => {
    const groups = "codeSplitGroupings: [['component'], ['pendingComponent']]"
    const route = (options: string, rest = '') =>
      `${rest}\nexport const Route = createFileRoute('/x')({ ${options}, component: Page })`
    const waiting = 'const waiting = { pendingComponent: () => <p /> }'
    for (const [source, kept] of [
      [route('...waiting', waiting), true],
      [route(`${groups}, ...waiting`, waiting), true],
      [route('...waiting', `${waiting} as const`), true],
      [route('...outer', `${waiting}\nconst outer = { ...waiting }`), true],
      [route('...{ pendingComponent: Skeleton }'), true],
      [route('...shared', 'const shared = { ssr: false }'), false],
      // 后写的覆盖先写的
      [route(`${groups}, ...waiting, pendingComponent: Skeleton`, waiting), false],
      [route(`${groups}, ...imported, pendingComponent: Skeleton`), false],
      [route('...imported, pendingComponent: undefined'), false],
      [route(`${groups}, pendingComponent: Skeleton, ...waiting`, waiting), true],
    ] as const)
      expect(skeletonNotAlone(source), source).toBe(kept)
    for (const source of [
      route('...imported', "import { imported } from './shared.ts'"),
      route('...waitingOptions()'),
      route('...(slow ? waiting : {})', waiting),
      route('...late', 'const late = {}\nlate.pendingComponent = Skeleton'),
      route('...late', 'const late = {}\nObject.assign(late, waiting)'),
      route("['pending' + 'Component']: Skeleton"),
      "export const Route = createFileRoute('/x')(routeOptions())",
    ])
      expect(() => skeletonNotAlone(source), source).toThrow(UNREADABLE)
  })

  it('.ts 与 .tsx 路由都查，.lazy 与测试不查', () => {
    expect(
      ['a.ts', 'a.tsx', 'a.lazy.tsx', 'a.lazy.ts', 'a.test.ts', 'a.test.tsx', 'a.d.ts'].filter(
        isRouteFile,
      ),
    ).toEqual(['a.ts', 'a.tsx'])
    expect(files).toContain('apps/web/src/routes/robots[.]txt.ts')
    expect(files.some((file) => file.startsWith('plugins/'))).toBe(true)
  })

  it('全部路由文件', () => {
    expect(existsSync(join(ROOT, 'apps/web/src/routes/index.tsx'))).toBe(true)
    expect(files.length).toBeGreaterThan(0)
    expect(
      files.filter((file) => {
        try {
          return skeletonNotAlone(readFileSync(join(ROOT, file), 'utf8'))
        } catch (error) {
          throw new Error(`${file}：${error instanceof Error ? error.message : error}`)
        }
      }),
      "这些路由的加载骨架会随每个页面下载，或要等整页下载完才显示：在 createFileRoute 的选项里加 codeSplitGroupings: [['component'], ['pendingComponent'], ['errorComponent']]，骨架独占一组，把路由写了的组件都列进去；骨架不要从路由文件里导出，要共用就移到单独的文件",
    ).toEqual([])
  })

  it('定价页的骨架不引用套餐内容，下载它不会带上整页', () => {
    const { program } = parseSync(
      'pricing-frame.tsx',
      readFileSync(join(ROOT, 'apps/web/src/features/marketing/pricing-frame.tsx'), 'utf8'),
    )
    const imports = [...walk(program)]
      .filter(({ type }) => type === 'ImportDeclaration')
      .map(({ source }) => (source as Node).value)
    expect(imports).toContain('./marketing-shell.tsx')
    expect(imports).not.toContain('./pricing-page.tsx')
    expect(imports).not.toContain('./sections/pricing.tsx')
    expect(readFileSync(join(ROOT, 'apps/web/src/routes/pricing.tsx'), 'utf8')).toMatch(
      /import \{[^}]*\bPricingPending\b[^}]*\} from '[^']*\/pricing-frame\.tsx'/,
    )
  })
})
