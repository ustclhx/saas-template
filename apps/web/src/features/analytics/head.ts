import type { TemplateConfig } from '@saas/config'
import {
  isTokenAddress,
  MAX_DECODE_ROUNDS,
  PVUV_SHARE_PATHS,
  TOKEN_QUERY_PATTERN,
} from '@saas/shared/route-path'
import { isAppAreaPath } from '../i18n/app-area.ts'
import { pvuvHeadScript } from './pvuv.ts'

const NOT_TRACKED = /^\/(?:admin|api)(?:\/|$)/

/** 多站内联配置的元素 id：track.ts 读取它选择 site，发布门禁 check-site-isolation 也按它校验。 */
export const PLAUSIBLE_CONFIG_ID = 'saas-plausible'

export interface MultiSiteConfig {
  readonly sites: Readonly<Record<string, string>>
  /** 未登记访问域名的兜底 site，空串表示不统计 */
  readonly fallback: string
  readonly scriptUrl: string
}

function plausibleScript(plausible: {
  domain: string
  scriptUrl: string
  sites?: Readonly<Record<string, string>> | undefined
}) {
  if (!plausible.sites)
    return { src: plausible.scriptUrl, defer: true, 'data-domain': plausible.domain }
  // 预渲染 HTML 被所有访问域名共用，构建时不知道访客从哪个域名进来：只输出不执行的 JSON，
  // 由浏览器按 location.hostname 选择 site 后再插入脚本。转义 `<` 防止内容提前结束 script。
  const config: MultiSiteConfig = {
    sites: plausible.sites,
    fallback: plausible.domain,
    scriptUrl: plausible.scriptUrl,
  }
  return {
    type: 'application/json',
    id: PLAUSIBLE_CONFIG_ID,
    children: JSON.stringify(config).replaceAll('<', '\\u003c'),
  }
}

/**
 * 带令牌的地址上的来源策略：整页离开或新标签打开链接时，浏览器只把域名当来源（`document.referrer`），下一页的统计脚本读不到令牌。
 * 从那里站内跳走后换回全站默认值（security-headers.ts）；移除 meta 不会恢复策略，所以要写明。
 * 服务端函数请求按来源页判断语言，不受它影响（start.ts 单独指定）。
 */
export function referrerMeta({ now, seen }: { now: boolean; seen: boolean }) {
  if (now) return [{ name: 'referrer', content: 'strict-origin' }]
  return seen ? [{ name: 'referrer', content: 'strict-origin-when-cross-origin' }] : []
}

/**
 * Cloudflare 脚本的守门代码，紧跟在它前面同步执行。脚本启动时把标签里的配置写进 `window.__cfBeacon` 再读回，每次上报前也都读它，
 * 读不到就不启动、不上报（xuanxue-saas #469 于 2026-12-23 核对 beacon.min.js 2026.10.1；官方没有停用接口）。这里接管这个变量：
 * 地址带令牌，或文档到过带令牌的地址，就读不到。因此脚本不论还在下载、已启动，还是页面尚未水合就后退，都同时停住，
 * 等整页重载（track.ts 的 reloadTokenAddress）。水合前没有应用代码可用，所以把 shared 的 isTokenAddress 在这里再写一遍：
 * 函数逐个对应（z 反复解码、t 分享路径、h 段比较），正则、前缀与轮数直接取自 shared，一致性由 head.test.ts 用大量组合逐条比对，
 * 改 route-path.ts 的判定时两处一起改。再次执行（路由重插）时保留第一次的状态。
 */
export function cloudflareGuardScript(): string {
  const prefixes = PVUV_SHARE_PATHS.map((path) => path.split('/').filter(Boolean))
  const code = `(function(w,k,P,Q,R,v,b){
if(k in w)return;
var L=/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i;
function d(x){try{return decodeURIComponent(x)}catch(e){return x}}
function z(x){for(var i=0;;i++){var n=x.replace(/(?:%[0-9A-Fa-f]{2})+/g,d);if(n===x)return x;if(i===R)return null;x=n}}
function q(a,c){return a.toLowerCase()===c.toLowerCase()||a.toUpperCase()===c.toUpperCase()}
function h(s){return P.some(function(p){return[0,1].some(function(o){return(!o||L.test(s[0]||''))&&p.every(function(n,i){return s[o+i]!==undefined&&q(n,s[o+i])})})})}
function t(p){var x=z(p),s=[];if(x===null||h(p.split('/').filter(Boolean).map(function(e){return d(e).toLowerCase()})))return true;x.split(/[/\\\\]/).forEach(function(e){if(e==='..')s.pop();else if(e&&e!=='.')s.push(e)});return h(s)}
function c(){if(!b){var l=location,x=l.search&&z(l.pathname+l.search);b=w.__sawTokenAddress||t(l.pathname)||x===null||!!x&&Q.test(x)}return b}
addEventListener('popstate',c);
Object.defineProperty(w,k,{get:function(){return c()?void 0:v},set:function(x){v=x}})
})(window,'__cfBeacon',${JSON.stringify(prefixes)},new RegExp(${JSON.stringify(TOKEN_QUERY_PATTERN)},'i'),${MAX_DECODE_ROUNDS})`
  return code.replaceAll('\n', '')
}

/**
 * 无 Cookie 的流量统计只放在公开页面；未配置公开 token 时不输出脚本。
 * 它自己读取地址、没有脱敏钩子：到过带令牌地址（分享页、重置密码、邀请等）的文档全程不输出，站内跳到别的页面也不补上。
 * 输出过脚本的文档后来到了这种地址的，由 {@link cloudflareGuardScript} 当场停住，再整页重载。
 * Plausible 负责产品漏斗，应用区也要加载，但不进入后台与接口路径。
 * pvuv 是可选的附加流量统计，只在公开页面输出配置（pvuv.ts）；未配置时不输出任何内容。
 */
export function analyticsHeadScripts(
  pathname: string,
  config: TemplateConfig,
  plausible?: {
    domain: string
    scriptUrl: string
    sites?: Readonly<Record<string, string>> | undefined
  } | null,
  pvuv?: { fallback: string; sites: Readonly<Record<string, string>> } | null,
  /** pvuv 按访客实际地址判断（page-path.isomorphic.ts），不给时同 pathname */
  pvuvPathname = pathname,
  /** 这份文档能否带 Cloudflare 脚本（page-path.isomorphic.ts 的 tokenAddressState），不给时按 pathname 判断 */
  beaconAllowed = !isTokenAddress(pathname),
) {
  return [
    ...(plausible && !NOT_TRACKED.test(pathname) ? [plausibleScript(plausible)] : []),
    ...(isAppAreaPath(pathname) || !beaconAllowed || !config.analytics.cloudflareToken.trim()
      ? []
      : [
          { children: cloudflareGuardScript() },
          {
            src: 'https://static.cloudflareinsights.com/beacon.min.js',
            defer: true,
            // 自动 SPA 监听会跨到后台路径；这里只统计公开页面的文档加载。
            'data-cf-beacon': JSON.stringify({
              token: config.analytics.cloudflareToken,
              spa: false,
            }),
          },
        ]),
    ...pvuvHeadScript(pvuvPathname, pvuv),
  ]
}
