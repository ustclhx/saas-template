#!/usr/bin/env node
// 测试中的全库清理调用必须限定范围（fix/ai-cleanup-test-isolation）。
// 各包集成测试共用一个库，vitest 并行运行测试文件、turbo 并行运行多个包；不限范围的清理会处理
// 其他用例刚准备好的数据，让双方断言偶发失败（本地 9 个 worker 时约 20%，CI 3 个 worker 时罕见）。
// 本检查在 pnpm check 中静态扫描测试文件：下列函数的调用参数里必须字面出现对应的范围选项。
// 局限：只看调用处的参数文本，不追踪变量与展开（`fn(db, opts)` 会被拦下，请把选项写在调用处）；
// 确实无副作用的不限范围调用（如上限为 0 只为观察 SQL），在调用的上一行注明 `cleanup-scope: unscoped-ok <原因>`。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')

/** 需要限定范围的清理函数与其范围选项 */
export const SCOPED_CLEANUPS = [{ name: 'cleanupExpiredWorkspaces', option: 'workspaceIds' }]

const SCAN_DIRS = ['apps', 'packages', 'plugins']
const SKIP_DIRS = new Set(['node_modules', 'dist', '.wrangler', '.output', '.turbo'])
const ALLOW = 'cleanup-scope: unscoped-ok'

function walk(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return SKIP_DIRS.has(name) ? [] : walk(path)
    return /\.(m|c)?[jt]sx?$/.test(name) ? [path] : []
  })
}

/** 测试文件：*.test / *.spec / *.probe，或位于 test、e2e、probe 目录下 */
export function isTestFile(path) {
  return (
    /\.(test|spec|probe)\.[cm]?[jt]sx?$/.test(path) ||
    /(^|[/\\])(test|tests|e2e|probe)[/\\]/.test(path)
  )
}

/** 从 `(` 之后开始取到配对的 `)`，跳过字符串与模板字面量中的括号 */
function argumentText(text, open) {
  let depth = 0
  let quote = null
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')' && --depth === 0) return text.slice(open + 1, i)
  }
  return text.slice(open + 1)
}

/** 返回文本中未限定范围的调用：{ name, option, line } */
export function findUnscopedCalls(text) {
  const lines = text.split('\n')
  const problems = []
  for (const { name, option } of SCOPED_CLEANUPS) {
    // 改名导入会绕过按名称的扫描，直接拒绝
    if (new RegExp(`\\b${name}\\s+as\\s+\\w`).test(text))
      problems.push({ name, option, line: 0, reason: 'alias' })
    const call = new RegExp(`\\b${name}\\s*\\(`, 'g')
    for (const match of text.matchAll(call)) {
      const before = text.slice(0, match.index)
      if (/\bfunction\s+$/.test(before)) continue
      const line = before.split('\n').length
      const args = argumentText(text, match.index + match[0].length - 1)
      if (new RegExp(`\\b${option}\\b`).test(args)) continue
      if ((lines[line - 2] ?? '').includes(ALLOW) || (lines[line - 1] ?? '').includes(ALLOW))
        continue
      problems.push({ name, option, line, reason: 'unscoped' })
    }
  }
  return problems
}

export function checkCleanupScope(root = ROOT) {
  const problems = []
  for (const dir of SCAN_DIRS) {
    for (const path of walk(join(root, dir))) {
      const file = relative(root, path)
      if (!isTestFile(file)) continue
      const text = readFileSync(path, 'utf8')
      if (!SCOPED_CLEANUPS.some(({ name }) => text.includes(name))) continue
      for (const problem of findUnscopedCalls(text)) problems.push({ file, ...problem })
    }
  }
  return problems
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = checkCleanupScope()
  if (problems.length) {
    for (const p of problems)
      console.error(
        p.reason === 'alias'
          ? `${p.file}: 测试中不要改名导入 ${p.name}，否则无法检查范围`
          : `${p.file}:${p.line}: 测试中调用 ${p.name} 须传 ${p.option}，只处理本用例的数据（或在上一行注明 ${ALLOW} <原因>）`,
      )
    process.exit(1)
  }
  console.log('check-cleanup-scope: ok')
}
