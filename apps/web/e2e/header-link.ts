import { parseSync } from 'oxc-parser'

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

/** 属性的固定值：`"/x"`、`{'/x'}`、不带变量的模板字符串 */
function staticValue(value: unknown): unknown {
  if (!isNode(value)) return undefined
  if (value.type === 'JSXExpressionContainer') return staticValue(value.expression)
  if (value.type === 'TemplateLiteral') {
    const quasis = value.quasis as { value: { cooked: string } }[]
    return quasis.length === 1 ? quasis[0]?.value.cooked : undefined
  }
  return value.type === 'Literal' ? value.value : undefined
}

/** 源码里有没有指向 `path` 的路由 Link（不论怎么写、有没有改名导入）；路由 Link 点击是站内打开 */
export function hasRouterLink(source: string, path: string): boolean {
  const nodes = [...walk(parseSync('header.tsx', source).program)]
  const names = new Set(
    nodes
      .filter(
        ({ type, source: from }) =>
          type === 'ImportDeclaration' && (from as Node).value === '@tanstack/react-router',
      )
      .flatMap(({ specifiers }) => specifiers as Node[])
      .filter(({ imported }) => isNode(imported) && imported.name === 'Link')
      .map(({ local }) => (local as Node).name),
  )
  return nodes.some(
    ({ type, name, attributes }) =>
      type === 'JSXOpeningElement' &&
      names.has((name as Node).name) &&
      (attributes as Node[]).some(
        (attribute) =>
          attribute.type === 'JSXAttribute' &&
          (attribute.name as Node).name === 'to' &&
          staticValue(attribute.value) === path,
      ),
  )
}
