import { existsSync, globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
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

/** 对象里直接写的某个选项，键带不带引号都认 */
const option = (object: Node, name: string) =>
  (object.properties as Node[]).find(
    ({ type, key, computed }) =>
      type === 'Property' &&
      isNode(key) &&
      ((!computed && key.name === name) || (key.type === 'Literal' && key.value === name)),
  )

const ROUTE_FACTORIES = new Set([
  'createFileRoute',
  'createRootRoute',
  'createRootRouteWithContext',
])

/** 路由创建调用收到的选项对象：`createFileRoute('/x')({…})`、`createRootRoute({…})`；选项先存进变量的，取变量的值 */
function routeOptions(program: unknown): Node[] {
  const nodes = [...walk(program)]
  const resolve = (value: unknown): unknown =>
    isNode(value) && value.type === 'Identifier'
      ? nodes.find(
          ({ type, id }) => type === 'VariableDeclarator' && isNode(id) && id.name === value.name,
        )?.init
      : value
  return nodes
    .filter(({ type, callee }) => {
      if (type !== 'CallExpression' || !isNode(callee)) return false
      const factory = callee.type === 'CallExpression' ? callee.callee : callee
      return isNode(factory) && ROUTE_FACTORIES.has(String(factory.name))
    })
    .map((call) => resolve((call.arguments as unknown[])[0]))
    .filter((value): value is Node => isNode(value) && value.type === 'ObjectExpression')
}

/** 本文件导出的名字（本地名）：`export function A`、`export const A`、`export { A }`、`export default A` */
function exportedNames(program: unknown): Set<unknown> {
  const names = new Set<unknown>()
  for (const { type, declaration, specifiers, source } of walk(program)) {
    if (type !== 'ExportNamedDeclaration' && type !== 'ExportDefaultDeclaration') continue
    if (isNode(declaration)) {
      if (declaration.type === 'Identifier') names.add(declaration.name)
      if (isNode(declaration.id)) names.add(declaration.id.name)
      // 解构导出（`export const { A } = …`）里的名字也算
      for (const { id } of (declaration.declarations ?? []) as Node[])
        for (const node of walk(id)) if (node.type === 'Identifier') names.add(node.name)
    }
    if (!source)
      for (const { local } of (specifiers ?? []) as Node[]) if (isNode(local)) names.add(local.name)
  }
  return names
}

/**
 * 骨架留在路由表里，或与页面组件同组时为 true。只看路由自己的选项对象，拆包设置也只认写在这个对象里的，与拆包插件一致。
 * 写成方法（`pendingComponent() {}`）的，以及被本文件导出的骨架，插件都不拆，写了分组也留在路由表里。
 */
function skeletonNotAlone(source: string): boolean {
  const { program, errors } = parseSync('route.tsx', source)
  if (errors.length > 0) throw new Error('路由文件解析失败')
  return routeOptions(program).some((options) => {
    const skeleton = option(options, 'pendingComponent')
    if (!skeleton) return false
    // 骨架直接用或在行内组件里用到的名字；Route 是每个路由都导出的，不算
    const names = exportedNames(program)
    const exported = [...walk(skeleton.value)].some(
      ({ type, name }) => /^(?:JSX)?Identifier$/.test(type) && name !== 'Route' && names.has(name),
    )
    // 骨架要独占一组：与页面组件同组时，网速慢就得等整页下载完才看得到它
    const alone = [...walk(option(options, 'codeSplitGroupings')?.value)].some(
      ({ type, elements }) =>
        type === 'ArrayExpression' &&
        (elements as (Node | null)[]).length === 1 &&
        (elements as (Node | null)[])[0]?.value === 'pendingComponent',
    )
    return skeleton.method === true || exported || !alone
  })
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
      files.filter((file) => skeletonNotAlone(readFileSync(join(ROOT, file), 'utf8'))),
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
