// Node 产物重复检查：本仓库的每个源文件只能进入 .output/server 的一个文件。
// 同一个文件打包成两份时，两边各有一套类与进程内状态：一边抛出的 AppError 在另一边 `instanceof` 不成立，
// 业务错误变成笼统的 500，按请求保存的上下文与登记表也读不到。锁文件层面的单实例检查拦不住这类问题。
// 用法：node scripts/check-node-duplicates.mjs [.output/server]；`build:node` 在 bootstrap 之后自动执行。
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../../scripts/lib/is-main.mjs'

/** 启动文件在监控就绪前运行，单独打包，与应用只传摘要（src/node/observer-context.ts） */
const BOOTSTRAP_MAP = 'index.mjs.map'

/** 按 source map 找出进入了多个产物文件的仓库源文件；第三方依赖与虚拟模块不在范围内 */
export function findDuplicateSources(serverDir, repoRoot) {
  const chunks = new Map()
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.endsWith('.mjs.map') && relative(serverDir, path) !== BOOTSTRAP_MAP) {
        for (const source of JSON.parse(readFileSync(path, 'utf8')).sources) {
          if (!source?.startsWith('.')) continue
          const file = relative(repoRoot, resolve(dirname(path), source)).replaceAll('\\', '/')
          if (file.startsWith('../') || file.split('/').includes('node_modules')) continue
          const output = relative(serverDir, path).replaceAll('\\', '/').slice(0, -'.map'.length)
          chunks.set(file, (chunks.get(file) ?? new Set()).add(output))
        }
      }
    }
  }
  walk(serverDir)
  return {
    checked: chunks.size,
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
  const { checked, duplicates } = findDuplicateSources(serverDir, repoRoot)
  if (checked === 0) {
    console.error(
      `Node 产物重复检查失败：${serverDir} 的 source map 里没有本仓库的源文件，无法核对`,
    )
    process.exit(1)
  }
  if (duplicates.length > 0) {
    console.error(
      `Node 产物重复检查失败：${duplicates.length} 个源文件被打包成多份。HTTP 入口与页面代码要在同一遍构建里编译，` +
        '工作区包留给 Nitro 统一打包（见 vite.node.config.ts 的 httpEntryChunk、compiledHttpEntry 与 sharedPackageImport）：',
    )
    for (const { file, outputs } of duplicates) console.error(`  - ${file}: ${outputs.join('、')}`)
    process.exit(1)
  }
  console.log(`Node 产物重复检查通过：${checked} 个源文件各只打包一份`)
}
