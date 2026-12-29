import { existsSync, globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSync } from 'oxc-parser'
import { describe, expect, it } from 'vitest'

// 路由的加载骨架（pendingComponent）默认不拆包：它留在路由表里，每个页面的访客都会下载。
// 静态扫描模板、项目与插件的路由：写了 pendingComponent 就要在 codeSplitGroupings 里列出它。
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

/** 骨架留在路由表里时为 true */
function skeletonInRouteTable(source: string): boolean {
  const { program, errors } = parseSync('route.tsx', source)
  if (errors.length > 0) throw new Error('路由文件解析失败')
  const named = (name: string) =>
    [...walk(program)].filter(
      (node) => node.type === 'Property' && isNode(node.key) && node.key.name === name,
    )
  if (named('pendingComponent').length === 0) return false
  return !named('codeSplitGroupings').some((group) =>
    [...walk(group.value)].some(
      (node) => node.type === 'Literal' && node.value === 'pendingComponent',
    ),
  )
}

const files = routeDirs
  .flatMap((dir) => globSync(`${dir}/**/*.tsx`, { cwd: ROOT }))
  .filter((file) => !/\.(?:lazy|test)\.tsx$/.test(file))

describe('路由的加载骨架不进每页都下载的路由表', () => {
  it('没有拆出去的认得出，拆出去的与没有骨架的放行', () => {
    const route = (options: string) =>
      `export const Route = createFileRoute('/x')({ component: Page, ${options} })`
    expect(skeletonInRouteTable(route('pendingComponent: Skeleton'))).toBe(true)
    expect(
      skeletonInRouteTable(
        route("codeSplitGroupings: [['component']], pendingComponent: () => <Skeleton />"),
      ),
    ).toBe(true)
    expect(
      skeletonInRouteTable(
        route(
          "codeSplitGroupings: [['component', 'pendingComponent']], pendingComponent: Skeleton",
        ),
      ),
    ).toBe(false)
    expect(skeletonInRouteTable(route('// pendingComponent\n'))).toBe(false)
  })

  it('全部路由文件', () => {
    expect(existsSync(join(ROOT, 'apps/web/src/routes/index.tsx'))).toBe(true)
    expect(files.length).toBeGreaterThan(0)
    expect(
      files.filter((file) => skeletonInRouteTable(readFileSync(join(ROOT, file), 'utf8'))),
      "这些路由的加载骨架会随每个页面下载：在 createFileRoute 的选项里加 codeSplitGroupings: [['component'], ['pendingComponent'], ['errorComponent']]，把路由写了的组件都列进去",
    ).toEqual([])
  })
})
