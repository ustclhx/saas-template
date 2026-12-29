#!/usr/bin/env node
// 测试中的全库清理调用必须限定范围（fix/ai-cleanup-test-isolation；cleanupFiles 与 retryDeletionCleanup、
// purgeDeletedUserAiContent、runHoldSweep 与 purgeDeletedPersonalWorkspaceShareCards 随后加入；
// billing 的 runCreditExpiration、runSubscriptionReconciliation、clearResolvedRefundContacts、cleanupSignupBonusIpClaims，
// 以及 runPendingCompensations、runAnnualGrants、runCreditReconciliation，媒体孤立任务回收 runMediaOrphanReclaim）。
// 各包集成测试共用一个库，vitest 并行运行测试文件、turbo 并行运行多个包；不限范围的清理会处理
// 其他用例刚准备好的数据，让双方断言偶发失败（本地 9 个 worker 时约 20%，CI 3 个 worker 时罕见）。
// 本检查在 pnpm check 中静态扫描测试文件：下列函数的调用参数里必须字面出现对应的范围选项。
// 局限：只看调用处的参数文本，不追踪变量与展开（`fn(db, opts)` 会被拦下，请把选项写在调用处）；
// 确实无副作用的不限范围调用（如上限为 0 只为观察 SQL），在调用的上一行注明 `cleanup-scope: unscoped-ok <原因>`。
// 反向：非测试文件调用时不得传范围选项（只供测试），防止生产代码误用后漏清。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isMain } from './lib/is-main.mjs'

const ROOT = resolve(import.meta.dirname, '..')

/** 需要限定范围的清理函数与其范围选项 */
export const SCOPED_CLEANUPS = [
  { name: 'cleanupExpiredWorkspaces', option: 'workspaceIds' },
  { name: 'cleanupFiles', option: 'workspaceIds' },
  { name: 'retryDeletionCleanup', option: 'manifestIds' },
  { name: 'purgeDeletedUserAiContent', option: 'userIds' },
  { name: 'runHoldSweep', option: 'workspaceIds' },
  { name: 'purgeDeletedPersonalWorkspaceShareCards', option: 'workspaceIds' },
  { name: 'runCreditExpiration', option: 'workspaceIds' },
  { name: 'runSubscriptionReconciliation', option: 'workspaceIds' },
  { name: 'clearResolvedRefundContacts', option: 'workspaceIds' },
  { name: 'cleanupSignupBonusIpClaims', option: 'userIds' },
  { name: 'runPendingCompensations', option: 'workspaceIds' },
  { name: 'runAnnualGrants', option: 'workspaceIds' },
  { name: 'runCreditReconciliation', option: 'workspaceIds' },
  { name: 'runMediaOrphanReclaim', option: 'workspaceIds' },
]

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

/** 由单独 vitest 配置运行、文件名不带 .test 的位置：src/node 目录下，或文件名以 .node.ts 等结尾 */
const VITEST_RUNNER_PATH = /(^|[/\\])src[/\\]node[/\\]|\.node\.[cm]?[jt]sx?$/
/** `import … from 'vitest'`；子句不跨越引号与分号，多行具名导入也能匹配 */
const VITEST_IMPORT = /\bimport\s+(type\s+)?([^'";]*?)\s*from\s*['"]vitest['"]/g

/** 是否从 vitest 做值导入：`import type …` 与只含 `type X` 的具名导入只导入类型，不算 */
export function importsVitestValue(text) {
  for (const [, typeOnly, clause] of text.matchAll(VITEST_IMPORT)) {
    if (typeOnly) continue
    const named = /^\{([^}]*)\}$/.exec(clause.trim())
    const specifiers = named?.[1]
      ?.split(',')
      .map((specifier) => specifier.trim())
      .filter(Boolean)
    if (specifiers?.length && specifiers.every((specifier) => /^type\s/.test(specifier))) continue
    return true
  }
  return false
}

/**
 * 测试文件：*.test / *.spec / *.probe，位于 test、e2e、probe 目录下；或位于 src/node 下、文件名以
 * .node.ts 结尾且从 vitest 做值导入（如 apps/web/src/node/*.node.ts 由单独的 vitest 配置运行）。
 * 后一条限定路径并排除只导入类型的文件，避免生产文件只导入 vitest 类型就绕过反向规则。
 */
export function isTestFile(path, text = '') {
  return (
    /\.(test|spec|probe)\.[cm]?[jt]sx?$/.test(path) ||
    /(^|[/\\])(test|tests|e2e|probe)[/\\]/.test(path) ||
    (VITEST_RUNNER_PATH.test(path) && importsVitestValue(text))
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

/** 豁免注释必须带非空原因：`cleanup-scope: unscoped-ok <原因>` */
const ALLOW_WITH_REASON = /cleanup-scope: unscoped-ok\s+\S/

/**
 * 测试文件（test=true）：调用须字面传入范围选项且不能是 undefined；不允许脱离调用括号的引用
 * （赋值给变量、作为对象属性值、.call/.apply/.bind），否则调用处无法检查。
 * 非测试文件（test=false）：范围选项只供测试，生产代码传入即报错。
 * 返回 { name, option, line, reason }，reason 为 alias / unscoped / undefined-scope / reference /
 * allow-without-reason / production-scope。
 */
export function findScopeProblems(text, { test = true } = {}) {
  const lines = text.split('\n')
  const lineOf = (index) => text.slice(0, index).split('\n').length
  const problems = []
  for (const { name, option } of SCOPED_CLEANUPS) {
    const push = (line, reason) => problems.push({ name, option, line, reason })
    if (test) {
      // 改名导入会绕过按名称的扫描，直接拒绝
      if (new RegExp(`\\b${name}\\s+as\\s+\\w`).test(text)) push(0, 'alias')
      // 脱离调用括号的引用：.call/.apply/.bind、赋值（排除 == / === / =>）、对象属性值
      const reference = new RegExp(
        `\\b${name}\\s*\\.\\s*(?:call|apply|bind)\\b|(?<![=!<>])=\\s*${name}\\b(?!\\s*\\()|[^?\\s]\\s*:\\s*${name}\\b(?!\\s*\\()`,
        'g',
      )
      for (const match of text.matchAll(reference)) push(lineOf(match.index), 'reference')
    }
    const call = new RegExp(`\\b${name}\\s*\\(`, 'g')
    for (const match of text.matchAll(call)) {
      const before = text.slice(0, match.index)
      if (/\bfunction\s+$/.test(before)) continue
      const line = lineOf(match.index)
      const args = argumentText(text, match.index + match[0].length - 1)
      const scoped = new RegExp(`\\b${option}\\b`).test(args)
      if (!test) {
        if (scoped) push(line, 'production-scope')
        continue
      }
      if (scoped) {
        if (new RegExp(`\\b${option}\\s*:\\s*(?:undefined|void\\s+0)\\b`).test(args))
          push(line, 'undefined-scope')
        continue
      }
      const marker = [lines[line - 2] ?? '', lines[line - 1] ?? ''].find((l) => l.includes(ALLOW))
      if (!marker) push(line, 'unscoped')
      else if (!ALLOW_WITH_REASON.test(marker)) push(line, 'allow-without-reason')
    }
  }
  return problems
}

export function checkCleanupScope(root = ROOT) {
  const problems = []
  for (const dir of SCAN_DIRS) {
    for (const path of walk(join(root, dir))) {
      const file = relative(root, path)
      const text = readFileSync(path, 'utf8')
      if (!SCOPED_CLEANUPS.some(({ name }) => text.includes(name))) continue
      for (const problem of findScopeProblems(text, { test: isTestFile(file, text) }))
        problems.push({ file, ...problem })
    }
  }
  return problems
}

const MESSAGES = {
  alias: (p) => `测试中不要改名导入 ${p.name}，否则无法检查范围`,
  unscoped: (p) =>
    `测试中调用 ${p.name} 须传 ${p.option}，只处理本用例的数据（或在上一行注明 ${ALLOW} <原因>）`,
  'undefined-scope': (p) => `${p.option} 不能是 undefined，否则等于不限范围`,
  reference: (p) => `测试中只能直接调用 ${p.name}，不要赋值、作为属性值或经 call/apply/bind 调用`,
  'allow-without-reason': () => `${ALLOW} 后面须写明原因`,
  'production-scope': (p) => `${p.option} 只供测试收窄范围，生产代码调用 ${p.name} 不得传入`,
}

if (isMain(import.meta.url)) {
  const problems = checkCleanupScope()
  if (problems.length) {
    for (const p of problems) console.error(`${p.file}:${p.line}: ${MESSAGES[p.reason](p)}`)
    process.exit(1)
  }
  console.log('check-cleanup-scope: ok')
}
