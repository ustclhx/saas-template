// 由路由目录推出地址（TanStack 文件路由命名），供登录回跳前缀校验与「核心不写死插件路径」检查共用。
// 只读文件名，不依赖生成的路由树，安装依赖前也能用。
import { readdirSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { localePrefix } from '../../apps/web/src/features/i18n/locale-url.ts'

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

const lowerSegments = (path) => path.toLowerCase().split('/').filter(Boolean)

/**
 * 路由段里的参数：`$id`、`$`（匹配剩余全部）、`a{$id}.xml`、`{-$id}`（可省略）；字面段返回 null。
 * 识别规则与 TanStack Router 的 parseSegment 相同：只看第一对花括号，不成参数写法就整段按字面匹配。
 */
function paramOf(segment) {
  if (segment.startsWith('$'))
    return { before: '', after: '', optional: false, rest: segment === '$' }
  const match = segment.match(/^([^{]*)\{(-?)\$([^}]*)\}(.*)$/)
  if (!match) return null
  const [, before, optional, name, after] = match
  if (optional && !name) return null
  return { before, after, optional: optional !== '', rest: !name }
}

/** 地址前缀下是否可能出现该路由的页面：带参数的段按能取到的值算，字面段不分大小写（路由匹配同样不分） */
function prefixCovers(prefix, route) {
  const wanted = lowerSegments(prefix)
  const segments = lowerSegments(route)
  const match = (i, j) => {
    if (i === wanted.length) return true
    if (j === segments.length) return false
    const param = paramOf(segments[j])
    if (!param) return wanted[i] === segments[j] && match(i + 1, j + 1)
    // 后缀只管整个地址的结尾，前缀之后总能接上，不用比较
    if (param.rest) return wanted[i].startsWith(param.before)
    if (param.optional && match(i, j + 1)) return true
    // 固定前后缀之间可以为空：路由器把 doc-v2 匹配到 doc{$id}-v2，id 为空字符串
    return (
      wanted[i].length >= param.before.length + param.after.length &&
      wanted[i].startsWith(param.before) &&
      wanted[i].endsWith(param.after) &&
      match(i + 1, j + 1)
    )
  }
  return match(0, 0)
}

/**
 * 登录回跳前缀与路由的关系：只能是本插件独占的公开页，不能带语言前缀，不能落进核心的地址（/api、/admin、/app、/login 等），
 * 也不能盖住其他插件的页面。
 *
 * `config`：语言取 i18n.locales 的全部语言，不看是否启用多语言；多站点各站的语言必须在其中（defineTemplateConfig 校验）。
 * `enabled`：参与插件之间比较的插件 id。两个插件都启用时页面才会同时存在，停用插件的页面不在站点里，不占地址。
 */
export function signInReturnPathProblems(root, plugins, { config, enabled }) {
  const core = new Set(coreRoutePaths(root).map((path) => lowerSegments(path)[0]))
  const locales = new Set(config.i18n.locales.map(localePrefix))
  const active = new Set(enabled)
  const pages = new Map(plugins.map((plugin) => [plugin.manifest.id, pluginRoutePaths(plugin)]))
  return plugins.flatMap(({ manifest }) =>
    (manifest.signInReturnPaths ?? []).flatMap((prefix) => {
      const field = `plugins/${manifest.id}/plugin.ts: signInReturnPaths ${JSON.stringify(prefix)}`
      const [top] = lowerSegments(prefix)
      if (locales.has(top))
        return [
          `${field} 以语言前缀 /${top}/ 开头：改成不带语言前缀的公开页地址，已启用语言的前缀由程序自动处理`,
        ]
      if (core.has(top))
        return [
          `${field} 与核心地址 /${top} 冲突：只能声明插件自己的顶层公开页；/app/ 下的页面登录后本来就能回到，删掉这一条`,
        ]
      if (!pages.get(manifest.id).some((path) => `${path}/`.startsWith(prefix)))
        return [
          `${field} 不对应本插件的任何页面：改成 routes 目录里公开页的地址前缀（不带语言前缀），或删掉这一条`,
        ]
      if (!active.has(manifest.id)) return []
      const covered = [...pages].flatMap(([id, paths]) => {
        const page =
          id !== manifest.id && active.has(id) && paths.find((path) => prefixCovers(prefix, path))
        return page ? [`插件 ${id} 的 ${page}`] : []
      })
      if (covered.length)
        return [
          `${field} 覆盖了${covered.join('、')}：只声明本插件独占的范围，例如共用目录下自己的子目录；没有独占的目录时，先把页面移到单独的目录`,
        ]
      return []
    }),
  )
}
