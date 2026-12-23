import { parsePlausibleSites, resolvePlausibleSite } from './analytics.ts'

/** IndexNow 密钥格式：8–128 位字母、数字与连字符（https://www.indexnow.org/documentation，2026-12-23 核对） */
const KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/

/**
 * 某个访问域名使用的 IndexNow 密钥。INDEXNOW_KEYS 为 `host=key,host=key`，与 PLAUSIBLE_SITES 同一解析和域名比较规则；
 * 未登记的域名用 INDEXNOW_KEY。未配置、映射格式错误或密钥不合协议格式时为 undefined：站点返回 404、不提交，
 * 不猜测部分可用的映射。站点响应与提交脚本（scripts/production/submit-indexnow.mjs）共用这一份。
 */
export function indexNowKey(
  env: { INDEXNOW_KEY?: string | undefined; INDEXNOW_KEYS?: string | undefined },
  host: string,
): string | undefined {
  const parsed = parsePlausibleSites(env.INDEXNOW_KEYS)
  if ('error' in parsed) return undefined
  const key = resolvePlausibleSite(parsed.sites, env.INDEXNOW_KEY?.trim() ?? '', host)
  return KEY_PATTERN.test(key) ? key : undefined
}
