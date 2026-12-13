/**
 * 声明了公开读取（server/public-read.ts 的 publicRead）的 server function 登记表：文件（相对 apps/web）与导出名。
 * 构建时按它算出这些函数的默认函数 ID 集合并注入服务端（scripts/public-read-function-ids.ts），函数 ID 本身不改写；
 * 语言中间件对请求地址里的函数 ID 精确查表，确认目标确实是公开读取才跳过账号语言（features/i18n/request.server.ts）。
 * 客户端无法把受保护函数伪装成公开读取。与源码里实际挂 publicRead 的函数一一对应，
 * 由 public-read-functions.test.ts 按语法树检查。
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

/** 构建时注入的公开读取函数 ID（scripts/public-read-function-ids.ts）；未注入时为空，没有函数被当成公开读取。 */
declare const __PUBLIC_READ_FUNCTION_IDS__: readonly string[] | undefined

const PUBLIC_READ_FUNCTION_IDS: ReadonlySet<string> = new Set(
  typeof __PUBLIC_READ_FUNCTION_IDS__ === 'undefined' ? [] : __PUBLIC_READ_FUNCTION_IDS__,
)

/** TanStack Start 给 createServerFn 生成的处理函数导出名是「变量名_createServerFn_handler」，重名时再带 _数字。 */
function exportName(functionName: string) {
  return functionName.replace(/_createServerFn_handler(?:_\d+)?$/, '')
}

export function isDeclaredPublicRead(filename: string, functionName: string) {
  const file = filename.replace(/\\/g, '/').replace(/^\.\//, '').split('?')[0] ?? ''
  return PUBLIC_READ_FUNCTIONS[file]?.includes(exportName(functionName)) ?? false
}

/**
 * 请求地址里的函数 ID 是否属于登记的公开读取函数。生产构建对构建时的 ID 集合精确查表；开发服务器的 ID 是
 * base64url 编码的 {file, export}（file 形如 /src/...?tss-serverfn-split），解码后查登记表。
 */
export function isPublicReadFunctionId(id: string) {
  if (PUBLIC_READ_FUNCTION_IDS.has(id)) return true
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
