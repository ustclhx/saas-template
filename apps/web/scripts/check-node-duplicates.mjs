// Node 产物重复检查：本仓库的每个源文件只能进入 .output/server 的一个文件。
// 同一个文件打包成两份时，两边各有一套类与进程内状态：一边抛出的 AppError 在另一边 `instanceof` 不成立，
// 业务错误变成笼统的 500，按请求保存的上下文与登记表也读不到。锁文件层面的单实例检查拦不住这类问题。
// 用法：node scripts/check-node-duplicates.mjs [.output/server]；`build:node` 在 bootstrap 之后自动执行。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { decodeMappings } from './check-home-bundle.mjs'

/** 启动文件在监控就绪前运行，单独打包，与应用只传摘要（src/node/observer-context.ts） */
const BOOTSTRAP = 'index.mjs'
/** 第一遍构建的中间产物：映射停在这里，说明没有接回原源码（vite.node.config.ts 的 serviceInputMaps） */
const INTERMEDIATE = '/.nitro/vite/services/'

/** 只转发 CommonJS 依赖的文件（packages/ui/src/icons.ts）编译后剩下的取值语句，依赖本体在另一个文件里 */
const CJS_FORWARD =
  /^var import_[\w$]+ = (?:require_[\w$]+\(\)|(?:\/\* @__PURE__ \*\/ )?__toESM\(require_[\w$]+\(\)(?:, 1)?\));$/gm

/**
 * 代码里只有打包器生成的虚拟模块（区段名以 `\0` 开头）、导入导出语句和 CommonJS 依赖的转接，本来就没有仓库源码可映射。
 * 只按内容判断，认不出的一律不放行。取值语句只在 source map 列出了源文件（`listed`）时放行，由调用方继续比对那些源文件。
 */
function isGenerated(code, listed = false) {
  return (
    (listed ? code.replace(CJS_FORWARD, '') : code)
      .replace(/^\/\/#region \\0[\s\S]*?^\/\/#endregion$/gm, '')
      .replace(/^import (?:[^;"']*? from )?["'][^"']*["'];/gm, '')
      .replace(/^export (?:\{[^}]*\}|\*(?: as [\w$]+)?)(?: from ["'][^"']*["'])?;/gm, '')
      // 构建后注入的 Sentry 调试编号（scripts/sentry-node-maps.mjs）
      .replace(/^!function\(\)\{try\{.*_sentryDebugIds.*$/gm, '')
      .replace(/^\/\/.*$/gm, '')
      .trim() === ''
  )
}

/**
 * 按 source map 找出进入了多个产物文件的仓库源文件；第三方依赖与虚拟模块不在范围内。
 * 没有一处能追到源位置的文件，内容必须只是转发，它列出的源文件仍计入比对：形状像转发的语句也可能来自仓库源码。
 * `unverifiable` 是有代码却追不到原源码的产物文件：里面有没有重复无从得知，同样算失败。
 */
export function findDuplicateSources(serverDir, repoRoot) {
  const chunks = new Map()
  const unverifiable = []
  const inspect = (path) => {
    const output = relative(serverDir, path).replaceAll('\\', '/')
    if (output === BOOTSTRAP) return
    const map = existsSync(`${path}.map`) ? JSON.parse(readFileSync(`${path}.map`, 'utf8')) : null
    const mapped = decodeMappings(map?.mappings ?? '').some(([index]) => map.sources?.[index])
    if (!mapped && !isGenerated(readFileSync(path, 'utf8'), Boolean(map?.sources?.length))) {
      unverifiable.push({ output, reason: map ? 'source map 没有源位置' : '缺少 source map' })
      return
    }
    for (const [index, source] of (map?.sources ?? []).entries()) {
      if (!source?.startsWith('.')) continue
      const absolute = resolve(dirname(path), source).replaceAll('\\', '/')
      if (absolute.includes(INTERMEDIATE)) {
        if (!isGenerated(map.sourcesContent?.[index] ?? source))
          unverifiable.push({ output, reason: `source map 停在中间文件 ${source}` })
        continue
      }
      const file = relative(repoRoot, absolute).replaceAll('\\', '/')
      if (file.startsWith('../') || file.split('/').includes('node_modules')) continue
      chunks.set(file, (chunks.get(file) ?? new Set()).add(output))
    }
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.[cm]?js$/.test(entry.name)) inspect(path)
    }
  }
  walk(serverDir)
  return {
    checked: chunks.size,
    unverifiable: unverifiable.sort((a, b) => a.output.localeCompare(b.output)),
    duplicates: [...chunks]
      .filter(([, outputs]) => outputs.size > 1)
      .map(([file, outputs]) => ({ file, outputs: [...outputs].sort() }))
      .sort((a, b) => a.file.localeCompare(b.file)),
  }
}

if (isMain(import.meta.url)) {
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
  const serverDir = resolve(
    process.argv[2] ?? fileURLToPath(new URL('../.output/server', import.meta.url)),
  )
  const { checked, unverifiable, duplicates } = findDuplicateSources(serverDir, repoRoot)
  if (checked === 0) {
    console.error(
      `Node 产物重复检查失败：${serverDir} 的 source map 里没有本仓库的源文件，无法核对`,
    )
    process.exit(1)
  }
  if (unverifiable.length > 0) {
    console.error(
      `Node 产物重复检查失败：${unverifiable.length} 个产物文件追不到原源码，无法核对。每个文件都要有 source map，` +
        '并经 vite.node.config.ts 的 serviceInputMaps 接回仓库源码：',
    )
    for (const { output, reason } of unverifiable) console.error(`  - ${output}: ${reason}`)
  }
  if (duplicates.length > 0) {
    console.error(
      `Node 产物重复检查失败：${duplicates.length} 个源文件被打包成多份。HTTP 入口与页面代码要在同一遍构建里编译，` +
        '工作区包留给 Nitro 统一打包（见 vite.node.config.ts 的 httpEntryChunk、compiledHttpEntry 与 sharedPackageImport）：',
    )
    for (const { file, outputs } of duplicates) console.error(`  - ${file}: ${outputs.join('、')}`)
  }
  if (unverifiable.length > 0 || duplicates.length > 0) process.exit(1)
  console.log(`Node 产物重复检查通过：${checked} 个源文件各只打包一份`)
}
