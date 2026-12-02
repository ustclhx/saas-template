#!/usr/bin/env node
/**
 * pvuv f.js 巡检（报警用，不是保护）：
 * 1. 主检查：线上 f.js 的 SHA-256 必须等于 {@link PVUV_FJS_SHA256}。任何变化都报警，由人对照 diff 复核
 *    （核对与更新步骤见 docs/runbooks/pvuv-fjs.md）。哈希能发现传输方式之外的变化，例如新增带地址片段的字段。
 * 2. 辅助检查（下面的说明）：
 * 公开页的保护靠客户端传输闸（apps/web/src/features/analytics/pvuv-transport.ts）——只放行 fetch / sendBeacon 到 `/in`
 * 并改写正文，XHR、WebSocket、EventSource 与图片等元素地址一律拦截。本脚本每晚下载线上 f.js，
 * 发现它改用了传输闸会拦截或不认识的方式时失败，提示复核传输闸与改写规则（届时统计可能已被传输闸丢弃，但不会泄露）。
 *
 * 运行：nightly.yml 的 pvuv-fjs-check job；失败时 notify-failure 开或更新 `nightly-failure` issue。
 * 本地：`node scripts/check-pvuv-fjs.mjs`（需要网络）。离线用例见 check-pvuv-fjs.test.mjs。
 */

export const PVUV_SCRIPT_URL = 'https://www.pvuv.ai/f.js'

/** 已复核的 f.js 版本（2026-12-02，18461 字节）；更新步骤见 docs/runbooks/pvuv-fjs.md */
export const PVUV_FJS_SHA256 = '0654bae0713673985aa3ddb73a3bc0b11ec63cfde395f76954393c3640935da2'

export async function sha256(text) {
  const { createHash } = await import('node:crypto')
  return createHash('sha256').update(text).digest('hex')
}

/** 传输闸会拦截、或传输闸没有处理过的传输方式与地址来源 */
const FORBIDDEN = [
  ['XMLHttpRequest', /XMLHttpRequest/],
  ['WebSocket', /WebSocket/],
  ['EventSource', /EventSource/],
  ['图片信标', /new\s+Image\b|createElement\(\s*["'`]img["'`]\s*\)/],
  ['iframe', /createElement\(\s*["'`]iframe["'`]\s*\)/],
  ['form 提交', /\.submit\(\)/],
  ['postMessage', /postMessage\(/],
  ['Worker', /new\s+(?:Shared)?Worker\b/],
  ['import()', /\bimport\(/],
  ['fetchLater', /fetchLater/],
  ['Request 对象', /new\s+Request\b/],
  ['原型上的 sendBeacon', /Navigator\.prototype/],
  ['页面跳转', /location\.assign|location\.replace|window\.open\(/],
  ['requestSubmit', /requestSubmit\(/],
]

/**
 * 检查 f.js 源码，返回问题列表（空数组表示与传输闸的假设一致）：
 * - 仍有 `sendBeacon(` 与 `fetch(`；
 * - 拼在上报地址后的路径只有传输闸放行的 `/in` 与已知的 `/v`（adguard，默认关闭，传输闸丢弃）；
 * - 没有出现传输闸拦截或未处理的传输方式。
 */
export function checkPvuvScript(source) {
  const problems = []
  if (typeof source !== 'string' || source.length < 1000) return ['f.js 内容为空或过短']
  if (!/sendBeacon\(/.test(source)) problems.push('不再使用 sendBeacon')
  if (!/\bfetch\(/.test(source)) problems.push('不再使用 fetch')
  const paths = new Set([
    ...[...source.matchAll(/\+\s*["'`](\/[a-z0-9_-]*)["'`]/gi)].map((match) => match[1]),
    // 模板字符串拼接的路径：`${api}/collect`
    ...[...source.matchAll(/\$\{[^}]+\}(\/[a-z0-9_-]+)/gi)].map((match) => match[1]),
  ])
  if (!paths.has('/in')) problems.push('上报路径中没有 /in')
  const unknown = [...paths].filter((path) => !['/in', '/v'].includes(path))
  if (unknown.length) problems.push(`出现新的上报路径：${unknown.join(', ')}`)
  for (const [name, pattern] of FORBIDDEN)
    if (pattern.test(source)) problems.push(`出现传输闸拦截或未处理的传输方式：${name}`)
  return problems
}

async function main() {
  const response = await fetch(PVUV_SCRIPT_URL, { signal: AbortSignal.timeout(20_000) })
  if (!response.ok) {
    console.error(`下载 ${PVUV_SCRIPT_URL} 失败：HTTP ${response.status}`)
    process.exit(1)
  }
  const source = await response.text()
  const hash = await sha256(source)
  const problems = checkPvuvScript(source)
  if (hash !== PVUV_FJS_SHA256) {
    console.error(
      [
        `pvuv f.js 已变化：SHA-256 ${hash}（${source.length} 字节），已复核的版本是 ${PVUV_FJS_SHA256}。`,
        '按 docs/runbooks/pvuv-fjs.md 核对 diff：传输方式、发送的字段、地址相关的读取，确认改写规则仍然覆盖后再更新哈希。',
        problems.length
          ? `辅助检查同时发现：\n- ${problems.join('\n- ')}`
          : '辅助检查（传输方式）未发现问题，但仍须人工复核。',
      ].join('\n'),
    )
    process.exit(1)
  }
  if (problems.length) {
    console.error(
      `pvuv f.js 的传输方式与传输闸的假设不一致，请复核 apps/web/src/features/analytics/pvuv-transport.ts 与 pvuv-rewrite.ts：\n- ${problems.join('\n- ')}`,
    )
    process.exit(1)
  }
  console.log('pvuv f.js 与已复核版本一致，只经 fetch / sendBeacon 发往 /in')
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
