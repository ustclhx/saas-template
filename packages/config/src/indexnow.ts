/** IndexNow 密钥格式：8–128 位字母、数字与连字符（https://www.indexnow.org/documentation，2026-12-23 核对） */
const KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/

/**
 * 可用的 IndexNow 密钥，全部域名共用（docs/analytics.md §6）。未配置或不合协议格式时为 undefined：站点返回 404、不提交。
 * 站点响应与提交脚本（scripts/production/submit-indexnow.mjs）共用这一份。
 */
export function indexNowKey(env: { INDEXNOW_KEY?: string | undefined }): string | undefined {
  const key = env.INDEXNOW_KEY?.trim() ?? ''
  return KEY_PATTERN.test(key) ? key : undefined
}
