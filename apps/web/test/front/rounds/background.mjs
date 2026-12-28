import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseAst } from 'vite'

/**
 * 把 `background.waitUntil(工作())` 改成「响应正文发完再开始这份工作」：工作照做，但不再和页面渲染重叠，
 * 正文结束前的往返就都是响应自己等的。响应本来就不等它，所以推迟不影响响应前的次数。
 * 传进来的是变量时工作已经开始，无法推迟，原样保留（缓存回填的写 KV 属于这种）。
 */
export function deferBackground(source) {
  const starts = []
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit)
    if (!node || typeof node.type !== 'string') return
    if (node.type === 'CallExpression' && node.callee.property?.name === 'waitUntil') {
      const owner = node.callee.object
      const [work] = node.arguments
      if ((owner.property?.name ?? owner.name) === 'background' && work?.type === 'CallExpression')
        starts.push(work)
    }
    Object.values(node).forEach(visit)
  }
  visit(parseAst(source))
  let changed = source
  for (const { start, end } of starts.sort((a, b) => b.start - a.start))
    changed = `${changed.slice(0, start)}globalThis.__afterResponse(() => ${changed.slice(start, end)})${changed.slice(end)}`
  return changed
}

/** 改写主 Worker 副本里的全部脚本；一处都没找到说明产物写法变了，数出来会不对，直接报错 */
export function deferBackgroundIn(directory) {
  let changed = 0
  for (const file of readdirSync(directory, { recursive: true })) {
    if (!file.endsWith('.js')) continue
    const source = readFileSync(join(directory, file), 'utf8')
    if (!/background\??\.waitUntil\(/.test(source)) continue
    const deferred = deferBackground(source)
    if (deferred === source) continue
    writeFileSync(join(directory, file), deferred)
    changed++
  }
  if (!changed) throw new Error('构建产物里没有找到 background.waitUntil 的调用，无法分开后台工作')
}
