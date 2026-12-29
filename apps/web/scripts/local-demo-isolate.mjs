// 本地演示不读本机的环境文件（openspec add-local-demo-mode 决策 7）：在其他模块之前加载，让仓库里的 .env*、.dev.vars*
// 对本进程表现为不存在。命令自己先导入它，再经 NODE_OPTIONS 带给 Vite、构建脚本与本机 Worker 进程。
// 不逐个关插件的读取：Cloudflare 插件（.dev.vars、.env 与 loadEnv）、TanStack Start（整份 .env 写进 process.env）、
// Vite、worktree 端口与数据库变量各读各的，Cloudflare 与 TanStack 两处没有关闭的选项，项目自己的 Vite 插件也可能读。
// 已核对 @cloudflare/vite-plugin 1.62.4、wrangler 4.146.0、vite 8.3.2 都经 node:fs 读取（2026-12-30）；
// 本机变量的规则见 https://developers.cloudflare.com/workers/configuration/secrets/ （同日核对）。
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repository = fileURLToPath(new URL('../../../', import.meta.url))
/** 构建期预渲染的变量由演示自己写在产物目录里（vite.config.ts），不算本机文件 */
const output = fileURLToPath(new URL('../.wrangler/local-demo/', import.meta.url))

function hidden(path) {
  if (typeof path === 'number') return false
  const file = resolve(path instanceof URL ? fileURLToPath(path) : String(path))
  return (
    /^\.(?:env|dev\.vars)(?:\.|$)/.test(basename(file)) &&
    file.startsWith(repository) &&
    !`${file}${sep}`.startsWith(output)
  )
}

const missing = (path) =>
  Object.assign(new Error(`ENOENT: 本地演示不读环境文件 ${path}`), { code: 'ENOENT', path })

const { existsSync } = fs
fs.existsSync = (path) => !hidden(path) && existsSync(path)
for (const name of ['readFile', 'open', 'stat', 'lstat', 'access']) {
  const { [name]: callback, [`${name}Sync`]: sync } = fs
  fs[name] = (path, ...rest) =>
    hidden(path) ? process.nextTick(rest.at(-1), missing(path)) : callback(path, ...rest)
  fs[`${name}Sync`] = (path, ...rest) => {
    if (!hidden(path)) return sync(path, ...rest)
    if (rest[0]?.throwIfNoEntry === false) return undefined
    throw missing(path)
  }
  const promised = fs.promises[name]
  fs.promises[name] = async (path, ...rest) => {
    if (hidden(path)) throw missing(path)
    return promised(path, ...rest)
  }
}
syncBuiltinESMExports()
