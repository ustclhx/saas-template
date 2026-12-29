// 正式构建里不能有本地演示的代码（openspec add-local-demo-mode 决策 8）：演示把所有人当访客、不连数据库，混进线上就是停摆。
// 演示代码都带同一个标记（src/server/demo-runtime.ts、auth-layout.tsx、growth/forms.tsx），正式构建时常量为
// false，打包器应把它们整段删掉；脚本里还找得到标记，说明有代码绕过了 server/local-demo.ts 的常量。
// 用法：node scripts/check-demo-artifact.mjs <产物目录>（Cloudflare 为 dist，自托管为 .output）
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isMain } from '../../../scripts/lib/is-main.mjs'

export const DEMO_MARKER = 'saas-local-demo-artifact'

/** 产物里带演示标记的脚本与页面，以及写着演示变量的 Worker 配置 */
export function demoFiles(directory) {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(?:[cm]?js|html)$/.test(entry.name)) {
        if (readFileSync(path, 'utf8').includes(DEMO_MARKER)) found.push(relative(directory, path))
      } else if (entry.name === 'wrangler.json') {
        if (JSON.parse(readFileSync(path, 'utf8')).vars?.LOCAL_DEMO !== undefined)
          found.push(relative(directory, path))
      }
    }
  }
  walk(directory)
  return found
}

if (isMain(import.meta.url)) {
  const directory = resolve(process.argv[2] ?? 'dist')
  if (!existsSync(directory)) throw new Error(`没有找到产物目录 ${directory}`)
  const files = demoFiles(directory)
  if (files.length) {
    console.error(
      `构建产物里有本地演示的代码，不能发布：\n${files.map((file) => `  - ${file}`).join('\n')}\n` +
        '演示只能经 src/server/local-demo.ts 的 LOCAL_DEMO 判断；产物本身是演示时，用 pnpm build 重新构建。',
    )
    process.exit(1)
  }
  console.log('演示标记检查通过：产物里没有本地演示的代码')
}
