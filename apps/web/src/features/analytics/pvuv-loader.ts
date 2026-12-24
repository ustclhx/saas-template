import { templateConfig } from '../../server/template-config.ts'
import { APP_AREA_PREFIXES } from '../i18n/app-area.ts'
import type { PvuvHeadConfig } from './pvuv.ts'
import {
  PVUV_KEPT_QUERY_PARAMS,
  PVUV_PATH_FIELDS,
  PVUV_TOKEN_PATHS,
  PVUV_URL_FIELDS,
  rewritePvuvReport,
} from './pvuv-rewrite.ts'
import {
  installPvuvTransportGuard,
  pvuvTransportGuardActive,
  recordPvuvDrop,
} from './pvuv-transport.ts'

/**
 * pvuv 加载分包（由 pvuv.ts 的 loadPvuv 经 import() 按需加载，结构同 xuanxue-saas 的 pvuv-loader.ts）：
 * 传输闸与改写规则约 3.7 KB（gzip），只在解析到 site、通过 DNT / GPC 与应用区判断、准备插入 f.js 时才下载，
 * 未配置 pvuv 的项目不进任何页面的水合包。对 pvuv.ts 只做类型导入（脚本 id 由调用方传入）：值导入会让构建把 pvuv.ts
 * 从主包拆成单独的分包，水合时多一次请求。
 */

/**
 * 上报正文改写（pvuv-rewrite.ts 的纯函数）绑定本站配置：
 * 当前 origin 与 PVUV_SITES 映射的全部主机（含 www. 形式）算本站，本站地址只留脱敏路径与 utm_*；
 * 敏感前缀（route-path.ts 的 PVUV_SENSITIVE_PATHS：认证页、分享页 /s、分享卡片 /share-card 等）作为当前页时整条事件丢弃，
 * 作为来源等地址时前缀之后折叠为单个 :token；语言前缀按模板配置；应用区只留前缀。查询参数保留 utm_* 与 pvuv 的蜜罐 __pvhp=1；
 * 字段白名单与软字段用默认值。改写时丢弃的事件与字段计入 window.__pvuvDropped（e2e 断言正常场景为 0）。
 */
export function pvuvRewrite(body: string, config: PvuvHeadConfig): string | null {
  const hosts = Object.keys(config.sites).flatMap((host) => [host, `www.${host}`])
  return rewritePvuvReport(body, {
    origin: window.location.origin,
    hosts,
    tokenPaths: PVUV_TOKEN_PATHS,
    keptQueryParams: PVUV_KEPT_QUERY_PARAMS,
    locales: templateConfig.i18n.locales,
    urlFields: PVUV_URL_FIELDS,
    pathFields: PVUV_PATH_FIELDS,
    appAreaPrefixes: APP_AREA_PREFIXES,
    onDrop: (kind) => recordPvuvDrop(kind === 'event' ? 'events' : 'fields'),
  })
}

/**
 * 安装上报改写闸后插入一次 f.js，返回是否插入。安装抛错时异常交给调用方（loadPvuv 统一按失败关闭处理）；
 * 装完后 fetch / sendBeacon 不是包装函数时不插入（半装状态下加载 f.js 会失败开放）。f.js 经 currentScript 读取 data-* 属性。
 */
export function insertPvuvScript(config: PvuvHeadConfig, site: string, id: string): boolean {
  if (document.getElementById(id)) return false
  installPvuvTransportGuard(config.api, (body) => pvuvRewrite(body, config))
  if (!pvuvTransportGuardActive()) return false
  const script = document.createElement('script')
  script.id = id
  script.defer = true
  script.src = config.scriptUrl
  script.setAttribute('data-site', site)
  script.setAttribute('data-api', config.api)
  script.setAttribute('data-exclude', config.exclude)
  document.head.appendChild(script)
  return true
}
