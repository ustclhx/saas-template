// 正式构建里不能有本地演示的代码（openspec add-local-demo-mode 决策 8）：演示把所有人当访客、不连数据库，混进线上就是停摆。
// 查三样：带演示标记的脚本与页面（src/server/demo-runtime.ts、auth-layout.tsx、growth/forms.tsx，前置由 build-front.ts 写上），
// 源码映射里仍有代码来自演示专用模块的脚本，以及写着演示变量的 Worker 配置。正式构建时常量为 false，打包器应把它们整段删掉。
// 不带标记、又写在别的模块里的演示分支查不出来，新增演示代码要放进专用模块或带上标记。
// scripts/deploy/deploy-web.mjs 发布前对整个 dist（主 Worker、前置与静态文件）用同一个检查。
// 用法：node scripts/check-demo-artifact.mjs <产物目录>（Cloudflare 为 dist，自托管为 .output）
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { decodeMappings } from './check-home-bundle.mjs'

export const DEMO_MARKER = 'saas-local-demo-artifact'

/** 只有演示才用的模块；正式产物的源码映射里不该有它们 */
const DEMO_MODULE = /\/server\/demo-(?:runtime|guard)\.ts$/

/** 产物里属于演示的文件（相对路径） */
export function demoFiles(directory) {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (isDemo(entry.name, path)) found.push(relative(directory, path))
    }
  }
  walk(directory)
  return found
}

function isDemo(name, path) {
  const text = () => readFileSync(path, 'utf8')
  if (/\.(?:[cm]?js|html)$/.test(name)) return text().includes(DEMO_MARKER)
  if (/\.[cm]?js\.map$/.test(name)) {
    const { sources, mappings } = JSON.parse(text())
    const demo = new Set(
      sources.flatMap((source, index) => (DEMO_MODULE.test(source) ? index : [])),
    )
    // 被整段删掉的模块仍会列在 sources 里，要看有没有代码真的来自它
    return demo.size > 0 && decodeMappings(mappings).some(([index]) => demo.has(index))
  }
  if (name !== 'wrangler.json') return false
  const config = text()
  // 演示目录里的那份故意写成读不通的内容，带着标记
  return config.includes(DEMO_MARKER) || JSON.parse(config).vars?.LOCAL_DEMO !== undefined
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
  console.log('本地演示检查通过：没有演示标记、演示专用模块和演示变量')
}
