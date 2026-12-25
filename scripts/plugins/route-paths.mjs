// 由路由目录推出地址（TanStack 文件路由命名），供登录回跳前缀校验与「核心不写死插件路径」检查共用。
// 只读文件名，不依赖生成的路由树，安装依赖前也能用。
import { readdirSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'

/** 按 / 与方括号外的 . 拆段，[.] 还原成字面字符 */
function splitSegments(path) {
  const segments = ['']
  for (const [, escaped, char] of path.matchAll(/\[([^\]]*)\]|([\s\S])/g)) {
    if (char === '/' || char === '.') segments.push('')
    else segments[segments.length - 1] += escaped ?? char
  }
  return segments
}

/** 路由文件（相对路由目录，/ 分隔）对应的地址；根布局、测试与 `-` 开头的非路由文件返回 null */
export function routePathOf(file, mount = '') {
  if (!/\.[jt]sx?$/.test(file) || /\.(?:test|spec)\.[jt]sx?$/.test(file)) return null
  if (file.split('/').some((part) => part.startsWith('-') || part.startsWith('__'))) return null
  const segments = splitSegments(file.replace(/(?:\.lazy)?\.[jt]sx?$/, ''))
  if (['index', 'route'].includes(segments.at(-1))) segments.pop()
  const visible = segments
    .filter((segment) => !segment.startsWith('_') && !/^\(.*\)$/.test(segment))
    .map((segment) => segment.replace(/_$/, ''))
  return `/${[...mount.split('/').filter(Boolean), ...visible].join('/')}`
}

/** 目录下全部路由地址（去重、排序）；不是目录时为空（清单路径检查另行报出） */
export function routePaths(dir, mount = '') {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return []
  const paths = readdirSync(dir, { recursive: true })
    .map((file) => routePathOf(file.split(sep).join('/'), mount))
    .filter((path) => path !== null)
  return [...new Set(paths)].sort()
}

export const coreRoutePaths = (root) => routePaths(join(root, 'apps/web/src/routes'))

export const pluginRoutePaths = ({ manifest, dir }) =>
  manifest.routes ? routePaths(join(dir, manifest.routes.dir), manifest.routes.mount) : []

const topSegment = (path) => path.split('/')[1]

/** 登录回跳前缀与路由的关系：只能是本插件自己的公开页，不能落进核心的地址（/api、/admin、/app、/login 等） */
export function signInReturnPathProblems(root, plugins) {
  const core = new Set(coreRoutePaths(root).map(topSegment))
  return plugins.flatMap((plugin) => {
    const own = pluginRoutePaths(plugin)
    return (plugin.manifest.signInReturnPaths ?? []).flatMap((prefix) => {
      const field = `plugins/${plugin.manifest.id}/plugin.ts: signInReturnPaths ${JSON.stringify(prefix)}`
      if (core.has(topSegment(prefix)))
        return [
          `${field} 与核心地址 /${topSegment(prefix)} 冲突：只能声明插件自己的顶层公开页；/app/ 下的页面登录后本来就能回到，删掉这一条`,
        ]
      if (!own.some((path) => `${path}/`.startsWith(prefix)))
        return [
          `${field} 不对应本插件的任何页面：改成 routes 目录里公开页的地址前缀（不带语言前缀），或删掉这一条`,
        ]
      return []
    })
  })
}
