/**
 * 只放静态文件的路径（`*` 匹配任意字符）：文件存在时由 Cloudflare 静态层直接返回，不存在时返回不缓存的 404、不渲染页面。
 * `.html`、`.txt`、`.xml` 与带转义的地址会先经过 Worker（wrangler.jsonc 的 run_worker_first），内容与缓存不变。
 * 写解码后的路径，中文等字符照写，不写 `%E4` 这类编码。
 * 项目自有的静态目录或文件加在这里；要先过项目闸门（front/project.ts）的改为写进 wrangler.jsonc 的 run_worker_first。
 * 两边都没登记的文件由 scripts/check-static-routing.ts 在构建时拦下。只写静态文件：命中的地址不会再进路由。
 */
export const STATIC_FILES: readonly string[] = ['/assets/*', '/fonts/share-card/*', '/og/*']

/** 与 Workers 静态路由相同的匹配：`*` 匹配任意字符，其余逐字比较整个路径 */
export const matchesPattern = (pattern: string, path: string): boolean =>
  new RegExp(
    `^${pattern
      .split('*')
      .map((part) => part.replace(/[\\^$+?.()|[\]{}]/g, '\\$&'))
      .join('.*')}$`,
    's',
  ).test(path)

/** 静态层查找文件前的地址规范化：逐段解码，连续斜杠合并 */
export const decodePath = (pathname: string): string =>
  pathname
    .split('/')
    .map((part) => {
      try {
        return decodeURIComponent(part)
      } catch {
        return part
      }
    })
    .join('/')
    .replace(/\/+/g, '/')

/** 带转义的写法（如 `/%61ssets/`）与原写法同样判断 */
export function isStaticFile(request: Request, patterns = STATIC_FILES): boolean {
  const path = decodePath(new URL(request.url).pathname)
  return patterns.some((pattern) => matchesPattern(pattern, path))
}

/**
 * 缺失静态文件的响应。发版时新旧版本混用约 1 分钟，新页面的脚本可能落到还没有它的旧版本，
 * 这个 404 一旦被浏览器长期记住，页面就一直不能用。
 */
export const missingStaticFile = (): Response =>
  new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } })
