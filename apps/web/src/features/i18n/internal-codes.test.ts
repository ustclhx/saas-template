import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'
import { describe, expect, it } from 'vitest'

// 界面上不显示内部错误码（全大写加下划线，如 MEDIA_SUBMISSION_UNCERTAIN）：用户看不懂，也会露出实现细节。
// #640 两次查出页面直接显示了库里的英文原因和内部错误码。两层检查：
// 1. 文案文件（站点与后台文案：apps/web/messages(-admin)、plugins/*/messages(-admin)，以及邮件 messages.ts 的字符串）里不出现这类词；
// 2. 页面 .tsx 里不把错误码（`.errorCode`、错误对象的 `.code`、变量 errorCode）直接放进 JSX 正文。
// 已有的违规记在下面的欠账清单里（写明原因），只许减少；新代码一处也不许有。
// 已知局限：第 2 层只看 JSX 正文里直接渲染的表达式（含三元、&&、模板字符串里的这些写法），
// 经函数参数传进文案、拼进 toast 或 title 属性、换了别的变量名后再渲染的写法看不出来。

// 站点文案与后台单独的中英文文案（messages-admin）
const MESSAGE_DIRS = ['messages', 'messages-admin']

const FIX = '改成本地化说明（m.xxx），不要把内部错误码显示给用户'
const root = fileURLToPath(new URL('../../../../../', import.meta.url))
const CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g

/**
 * 欠账：文案里允许出现的配置名（后台给运维看的环境变量名，不是错误码），按「键 + 允许的词」逐词豁免。
 * 这些键里再出现别的全大写加下划线词照样报错。只许减少
 */
const COPY_DEBT = new Map<string, { words: readonly string[]; reason: string }>([
  [
    'admin_step_up_none_body',
    {
      words: ['BOOTSTRAP_ADMIN_EMAILS', 'ADMIN_STEP_UP_RESCUE'],
      reason: '后台说明要管理员去配置的环境变量名',
    },
  ],
  [
    'admin_step_up_rescue_banner',
    {
      words: ['BOOTSTRAP_ADMIN_EMAILS', 'ADMIN_STEP_UP_RESCUE'],
      reason: '救援模式横幅里的环境变量名',
    },
  ],
  ['admin_step_up_rescue_banner_short', { words: ['ADMIN_STEP_UP_RESCUE'], reason: '同上' }],
])
/** 欠账：页面直接渲染错误码的位置（文件 → 原因）。只许减少 */
const JSX_DEBT = new Map<string, string>([])

function files(dir: string, test: (name: string) => boolean): string[] {
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory())
      return entry.name === 'node_modules' || entry.name === 'paraglide' ? [] : files(path, test)
    return test(entry.name) ? [path] : []
  })
}
const rel = (path: string) => path.slice(root.length)

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings)
  return []
}

type Node = { type: string; start: number; [key: string]: unknown }
const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'
function walk(node: Node, visit: (node: Node, parent: Node | undefined) => void, parent?: Node) {
  visit(node, parent)
  for (const value of Object.values(node))
    for (const child of Array.isArray(value) ? value : [value])
      if (isNode(child)) walk(child, visit, node)
}

/**
 * 错误对象的常见名字：`.code` 只在这些对象上算错误码（`copy.code` 之类的文案、代码块变量 code 不算）。
 * 看整条属性链：`error.cause?.code`、`err.data.code`、`result.error.code`、`cause.code` 都算
 */
const ERROR_OBJECT = /err|fail|result|response|res$|task|problem|issue|status|cause/i

const isMember = (node: Node | undefined) =>
  node?.type === 'MemberExpression' || node?.type === 'StaticMemberExpression'
/** 属性链上出现的名字：`error.cause?.data` → error、cause、data */
function chainNames(node: Node | undefined): string[] {
  if (!node) return []
  if (node.type === 'Identifier') return [node.name as string]
  if (node.type === 'ChainExpression' || node.type === 'ParenthesizedExpression')
    return chainNames(node.expression as Node)
  if (isMember(node)) {
    const property = node.property as Node | undefined
    return [
      ...chainNames(node.object as Node),
      ...(property?.type === 'Identifier' && !node.computed ? [property.name as string] : []),
    ]
  }
  return []
}

/** 是否就是一个错误码：`x.errorCode`、错误对象属性链上的 `.code`、变量 errorCode */
function isCodeExpression(node: Node | undefined): boolean {
  if (!node) return false
  if (node.type === 'Identifier') return node.name === 'errorCode'
  if (node.type === 'ChainExpression' || node.type === 'ParenthesizedExpression')
    return isCodeExpression(node.expression as Node)
  if (!isMember(node)) return false
  const property = node.property as Node | undefined
  if (node.computed || property?.type !== 'Identifier') return false
  if (property.name === 'errorCode') return true
  if (property.name !== 'code') return false
  return chainNames(node.object as Node).some((name) => ERROR_OBJECT.test(name))
}

/** JSX 正文里会被渲染出来的部分：三元两支、&& / || 右侧、模板字符串里的插值 */
function renderedParts(node: Node | undefined): Node[] {
  if (!node) return []
  switch (node.type) {
    case 'ConditionalExpression':
      return [...renderedParts(node.consequent as Node), ...renderedParts(node.alternate as Node)]
    case 'LogicalExpression':
      return [...renderedParts(node.left as Node), ...renderedParts(node.right as Node)]
    case 'TemplateLiteral':
      return (node.expressions as Node[]).flatMap(renderedParts)
    case 'ParenthesizedExpression':
      return renderedParts(node.expression as Node)
    default:
      return [node]
  }
}

/** 一个 .tsx 源码里把错误码直接放进 JSX 正文的位置（行号） */
function jsxCodeLines(source: string, name = 'page.tsx'): number[] {
  const { program } = parseSync(name, source)
  const lines: number[] = []
  walk(program as unknown as Node, (node, parent) => {
    if (node.type !== 'JSXExpressionContainer') return
    // 只看元素正文里的 {…}，属性值另当别论
    if (parent?.type !== 'JSXElement' && parent?.type !== 'JSXFragment') return
    if (renderedParts(node.expression as Node).some(isCodeExpression))
      lines.push(source.slice(0, node.start).split('\n').length)
  })
  return lines
}

describe('界面不显示内部错误码', () => {
  it('文案文件里没有全大写加下划线的内部码', () => {
    const offenders: string[] = []
    const messageFiles = MESSAGE_DIRS.flatMap((dir) => [
      ...files(join(root, 'apps/web', dir), (name) => name.endsWith('.json')),
      ...readdirSync(join(root, 'plugins')).flatMap((plugin) =>
        files(join(root, 'plugins', plugin, dir), (name) => name.endsWith('.json')),
      ),
    ])
    for (const file of messageFiles) {
      const source = readFileSync(file, 'utf8')
      const messages = JSON.parse(source) as Record<string, unknown>
      const lines = source.split('\n')
      for (const [key, value] of Object.entries(messages)) {
        const allowed = COPY_DEBT.get(key)?.words ?? []
        // 报 JSON 里这个键所在的行
        const line = lines.findIndex((text) => text.includes(`${JSON.stringify(key)}:`)) + 1
        for (const text of strings(value))
          for (const code of text.match(CODE) ?? [])
            if (!allowed.includes(code)) offenders.push(`${rel(file)}:${line} → ${key}：${code}`)
      }
    }
    // 邮件文字只看字符串和模板字符串里的字面部分（注释、类型名不算）
    const email = join(root, 'packages/email/src/messages.ts')
    const emailSource = readFileSync(email, 'utf8')
    const { program } = parseSync('messages.ts', emailSource)
    walk(program as unknown as Node, (node) => {
      const text =
        node.type === 'StringLiteral' || (node.type === 'Literal' && typeof node.value === 'string')
          ? (node.value as string)
          : node.type === 'TemplateElement'
            ? ((node.value as { cooked?: string }).cooked ?? '')
            : ''
      for (const code of text.match(CODE) ?? [])
        offenders.push(
          `${rel(email)}:${emailSource.slice(0, node.start).split('\n').length}：${code}`,
        )
    })
    expect(offenders, `文案里出现了内部码：${FIX}`).toEqual([])
  })

  it('欠账清单里豁免的词仍然存在（删掉或改好后从清单移除）', () => {
    const all = MESSAGE_DIRS.flatMap((dir) =>
      files(join(root, 'apps/web', dir), (name) => name.endsWith('.json')),
    ).map((file) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)
    for (const [key, { words }] of COPY_DEBT) {
      const values = all.flatMap((messages) => strings(messages[key]))
      expect(values.length, `${key} 已不存在，从 COPY_DEBT 里删掉`).toBeGreaterThan(0)
      for (const word of words)
        expect(
          values.some((text) => text.includes(word)),
          `${key} 已不含 ${word}，从 COPY_DEBT 里删掉这个词`,
        ).toBe(true)
    }
  })

  it('页面不把错误码直接放进 JSX 正文', () => {
    const sources = [
      ...files(join(root, 'apps/web/src'), (name) => name.endsWith('.tsx')),
      ...files(join(root, 'plugins'), (name) => name.endsWith('.tsx')),
      ...files(join(root, 'packages/ui/src'), (name) => name.endsWith('.tsx')),
    ].filter((file) => !/\.(?:test|spec|stories)\.tsx$/.test(file))
    const offenders: string[] = []
    const seen = new Set<string>()
    for (const file of sources) {
      const lines = jsxCodeLines(readFileSync(file, 'utf8'), file)
      if (lines.length === 0) continue
      seen.add(rel(file))
      if (JSX_DEBT.has(rel(file))) continue
      offenders.push(...lines.map((line) => `${rel(file)}:${line}`))
    }
    expect(offenders, `页面直接显示了错误码：${FIX}`).toEqual([])
    for (const file of JSX_DEBT.keys())
      expect(seen.has(file), `${file} 已不再直接显示错误码，从 JSX_DEBT 里删掉`).toBe(true)
  })

  it('检查本身能认出常见写法（反例）', () => {
    const page = (body: string) =>
      `export const P = ({ task, error, code }) => (\n<div>\n${body}\n</div>\n)`
    expect(jsxCodeLines(page('{task.errorCode}'))).toEqual([3])
    expect(jsxCodeLines(page('{task.errorCode ? <p>{task.errorCode}</p> : null}'))).toEqual([3])
    expect(jsxCodeLines(page('{error?.code}'))).toEqual([3])
    expect(jsxCodeLines(page('{`失败：${error.code}`}'))).toEqual([3])
    expect(jsxCodeLines(page('{show && errorCode}'))).toEqual([3])
    expect(jsxCodeLines(page('{result.error.code}'))).toEqual([3])
    expect(jsxCodeLines(page('{error.cause?.code}'))).toEqual([3])
    expect(jsxCodeLines(page('{err.data.code}'))).toEqual([3])
    expect(jsxCodeLines(page('{cause.code}'))).toEqual([3])
    // 文案对象的 code 字段、代码块里的 code 变量：不算
    expect(jsxCodeLines(page('<Label>{copy.code}</Label>'))).toEqual([])
    expect(jsxCodeLines(page('<code>{code}</code>'))).toEqual([])
    // 只用错误码做判断、渲染本地化文案：不算
    expect(jsxCodeLines(page("{task.errorCode === 'X' ? <p>{m.a()}</p> : null}"))).toEqual([])
    expect(jsxCodeLines(page('<p data-code={task.errorCode}>{m.a()}</p>'))).toEqual([])
  })
})
