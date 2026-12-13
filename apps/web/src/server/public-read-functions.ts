/**
 * 声明了公开读取（server/public-read.ts 的 publicRead）的 server function 登记表：文件（相对 apps/web）与导出名。
 * 构建时 TanStack Start 按它给这些函数生成带 PUBLIC_READ_ID_PREFIX 的函数 ID（scripts/vite-shared.ts）；
 * 语言中间件按请求地址里的函数 ID 确认目标确实是公开读取，才跳过账号语言（features/i18n/request.server.ts）。
 * 函数 ID 在构建时定死，客户端无法把受保护函数伪装成公开读取。与源码里挂 publicRead 的函数一一对应，
 * 由 public-read-functions.test.ts 检查。
 */
export const PUBLIC_READ_FUNCTIONS: Readonly<Record<string, readonly string[]>> = {
  'src/features/admin/settings-announcement.functions.ts': ['getAnnouncement'],
  'src/features/marketing/content.functions.ts': [
    'getBlogIndex',
    'getBlogPost',
    'getLegalPage',
    'getDocsPage',
    'getGuideIndex',
    'getGuide',
  ],
  'src/features/marketing/pricing.functions.ts': ['getMarketingPricing'],
  'src/features/seo/origin.functions.ts': ['getSeoOrigin', 'getAnalyticsSites'],
  'src/features/share-cards/page.functions.ts': ['getSharePage'],
}

/** 生产构建里公开读取函数 ID 的前缀；其余函数沿用框架默认 ID（sha256 十六进制，不会以它开头）。 */
export const PUBLIC_READ_ID_PREFIX = 'public-read-'

/** TanStack Start 给 createServerFn 生成的处理函数导出名是「变量名_createServerFn_handler」，重名时再带 _数字。 */
function exportName(functionName: string) {
  return functionName.replace(/_createServerFn_handler(?:_\d+)?$/, '')
}

export function isDeclaredPublicRead(filename: string, functionName: string) {
  const file = filename.replace(/\\/g, '/').replace(/^\.\//, '').split('?')[0] ?? ''
  return PUBLIC_READ_FUNCTIONS[file]?.includes(exportName(functionName)) ?? false
}

/**
 * 请求地址里的函数 ID 是否属于登记的公开读取函数。生产构建看前缀；开发服务器的 ID 是
 * base64url 编码的 {file, export}（file 形如 /src/...?tss-serverfn-split），解码后查登记表。
 */
export function isPublicReadFunctionId(id: string) {
  if (id.startsWith(PUBLIC_READ_ID_PREFIX)) return true
  if (!import.meta.env.DEV) return false
  try {
    const decoded = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(id.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
      ),
    ) as { file?: unknown; export?: unknown }
    return (
      typeof decoded.file === 'string' &&
      typeof decoded.export === 'string' &&
      isDeclaredPublicRead(decoded.file.replace(/^\//, ''), decoded.export)
    )
  } catch {
    return false
  }
}
