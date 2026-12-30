/** IndexNow 密钥格式：8–128 位字母、数字与连字符（https://www.indexnow.org/documentation，2026-12-23 核对） */
const KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/

/**
 * 根目录下公开的 `.txt` 文件名里，长得像密钥（合乎上面的格式）的几个，小写。它们是保留名，不能拿来当密钥：
 * 否则密钥文件会占用公开地址，日志也分不清是哪一个。新增这类公开文件时加在这里；本文件不引用任何模块，前置 Worker 也用它。
 */
const RESERVED_NAMES = new Set(['indexnow', 'llms-full', 'security'])

/** 是否为保留的公开文件名（不分大小写）。密钥校验与请求日志（web 的 request-log-path.ts）共用 */
export const isReservedTextName = (name: string): boolean => RESERVED_NAMES.has(name.toLowerCase())

/** 环境变量填了密钥却不能用时的说明，两处提交脚本共用 */
export const INDEXNOW_KEY_RULE = {
  zh: `INDEXNOW_KEY 须为 8–128 位字母、数字或连字符，且不能是公开文件名 ${[...RESERVED_NAMES].join('、')}`,
  en: `INDEXNOW_KEY not set, not 8-128 letters, digits or dashes, or a reserved file name (${[...RESERVED_NAMES].join(', ')})`,
}

/**
 * 可用的 IndexNow 密钥，全部域名共用（docs/analytics.md §6）。未配置、不合协议格式或与保留的公开文件名重合时为 undefined：站点返回 404、不提交。
 * 站点响应与提交脚本（scripts/production/submit-indexnow.mjs）共用这一份。
 */
export function indexNowKey(env: { INDEXNOW_KEY?: string | undefined }): string | undefined {
  const key = env.INDEXNOW_KEY?.trim() ?? ''
  return KEY_PATTERN.test(key) && !isReservedTextName(key) ? key : undefined
}
