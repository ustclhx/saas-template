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

/**
 * 骨架留在路由表里，或与页面组件同组时为 true。拆包设置只认与骨架写在同一个选项对象里的：拆包插件也只读这一个对象，文件里别处的不算。
 * 写成方法（`pendingComponent() {}`）的不会被拆出去。
 */
function skeletonNotAlone(source: string): boolean {
  const { program, errors } = parseSync('route.tsx', source)
  if (errors.length > 0) throw new Error('路由文件解析失败')
  return [...walk(program)].some((node) => {
    if (node.type !== 'ObjectExpression') return false
    const skeleton = option(node, 'pendingComponent')
    if (!skeleton) return false
    const groups = option(node, 'codeSplitGroupings')
    // 骨架要独占一组：与页面组件同组时，网速慢就得等整页下载完才看得到它
    const alone = [...walk(groups?.value)].some(
      ({ type, elements }) =>
        type === 'ArrayExpression' &&
        (elements as (Node | null)[]).length === 1 &&
        (elements as (Node | null)[])[0]?.value === 'pendingComponent',
    )
    return skeleton.method === true || !alone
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
      "这些路由的加载骨架会随每个页面下载，或要等整页下载完才显示：在 createFileRoute 的选项里加 codeSplitGroupings: [['component'], ['pendingComponent'], ['errorComponent']]，骨架独占一组，把路由写了的组件都列进去",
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
