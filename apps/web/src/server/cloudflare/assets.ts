import * as projectGate from '../project-gate.ts'
import { decodePath, isStaticFile, missingStaticFile } from '../static-files.ts'

/** 项目闸门（server/project-gate.ts）收到的上下文；钩子运行在环境校验与运行时之前。 */
export interface ProjectGateContext {
  env: Cloudflare.Env
  /** 环境校验是否通过；失败时钩子仍先执行，之后动态请求返回 500。 */
  envValid: boolean
}

/** Response 直接返回；Request 为只用于查找静态资源的改写请求；undefined 表示不处理。 */
export type ProjectGateResult = Response | Request | undefined

export interface ProjectGate {
  staticFirst: boolean
  gateProjectRequest(
    request: Request,
    context: ProjectGateContext,
  ): ProjectGateResult | Promise<ProjectGateResult>
}

/**
 * 运行时之前的响应：先经项目闸门，再查预渲染静态资源；null 表示交给环境校验结果与 TanStack Start。
 * staticFirst 为 true（默认）时环境校验失败也先返回命中的静态资源（public-site-availability）；
 * 为 false 时只在校验通过后查静态资源。返回的响应都按静态响应补安全头。
 */
export async function responseBeforeRuntime(
  request: Request,
  context: ProjectGateContext,
  gate: ProjectGate = projectGate,
): Promise<Response | null> {
  const gated = await gate.gateProjectRequest(request, context)
  if (gated instanceof Response) return gated
  if (!gate.staticFirst && !context.envValid) return null
  return staticAsset(gated ?? request, context.env.ASSETS)
}

/**
 * 送到 Worker 的静态文件请求（static-files.ts）：文件不存在，或地址带转义而文件存在（静态层答 307 到规范地址，原样返回）。
 * 真的没有时回不缓存的 404，不渲染页面；其他路径返回 null。
 */
export async function staticFileResponse(
  request: Request,
  assets: Cloudflare.Env['ASSETS'] | undefined,
): Promise<Response | null> {
  if (!isStaticFile(request)) return null
  if (!assets || !readable(request)) return missingStaticFile()
  const asset = await assets.fetch(request)
  if (asset.status !== 404) return asset
  await asset.body?.cancel()
  return missingStaticFile()
}

/**
 * WebSocket 升级（agents 插件的 /agents/*）不查静态资源：本地 dev 中 ASSETS 是 Vite 的 Node 服务，
 * 收到升级请求会让 miniflare 断言失败并退出 dev 进程。
 */
const readable = (request: Request) =>
  (request.method === 'GET' || request.method === 'HEAD') &&
  request.headers.get('upgrade')?.toLowerCase() !== 'websocket'

/**
 * 地址可能对应的文件与它的规范地址，靠前的优先。wrangler.jsonc 的 html_handling 为 none（否则静态层会不经 Worker 直接
 * 返回预渲染页，缺安全头也不过项目闸门），这里沿用平台默认 auto-trailing-slash 的对应关系：
 * https://developers.cloudflare.com/workers/static-assets/routing/advanced/html-handling/ （2026-12-24 核对）
 */
function pageFiles(path: string): [file: string, address: string][] {
  const cut = (suffix: string) => path.slice(0, -suffix.length)
  let files: [string, string][]
  if (path.endsWith('/index.html'))
    files = [
      [path, cut('index.html')],
      [`${cut('/index.html')}.html`, cut('/index.html')],
    ]
  else if (path.endsWith('.html'))
    files = [
      [path, cut('.html')],
      [`${cut('.html')}/index.html`, `${cut('.html')}/`],
    ]
  else if (path.endsWith('/'))
    files = [
      [`${path}index.html`, path],
      [`${cut('/')}.html`, cut('/')],
    ]
  else if (path.endsWith('/index'))
    files = [
      [path, path],
      [`${path}.html`, cut('index')],
      [`${cut('/index')}.html`, cut('/index')],
    ]
  else
    files = [
      [path, path],
      [`${path}.html`, path],
      [`${path}/index.html`, `${path}/`],
    ]
  return files.filter(([, address]) => address)
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/** 3xx（304 除外）是静态层对别的地址的跳转，不是找到了文件：转发会让访客跳到候选文件的地址，甚至来回循环 */
const isFile = ({ status }: Response) =>
  status !== 404 && (status < 300 || status === 304 || status >= 400)

/** 命中的预渲染页面或其他静态文件；地址不是规范写法时 307 到规范地址；未命中返回 null。 */
export async function staticAsset(
  request: Request,
  assets: Cloudflare.Env['ASSETS'] | undefined,
): Promise<Response | null> {
  if (!assets || !readable(request)) return null
  // 本地开发由 Vite 按原地址提供文件：重新编码会把 /@vite/client 变成 /%40vite/client，页面脚本全部 404
  if (import.meta.env.DEV) {
    const asset = await assets.fetch(request)
    if (asset.status !== 404) return asset
    await asset.body?.cancel()
    return null
  }
  const url = new URL(request.url)
  const files = pageFiles(decodePath(url.pathname))
  const responses = await Promise.all(
    files.map(([file]) =>
      assets.fetch(new Request(new URL(encodePath(file) + url.search, url), request)),
    ),
  )
  const found = responses.findIndex(isFile)
  const address = encodePath(files[found]?.[1] ?? '')
  const moved = found >= 0 && address !== url.pathname
  await Promise.all(
    responses.map((response, index) =>
      index === found && !moved ? undefined : response.body?.cancel(),
    ),
  )
  if (moved) return new Response(null, { status: 307, headers: { location: address + url.search } })
  return responses[found] ?? null
}
