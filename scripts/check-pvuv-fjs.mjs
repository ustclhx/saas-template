#!/usr/bin/env node
/**
 * pvuv f.js 巡检（报警用，不是保护）：
 * 1. 主检查：线上 f.js 的 SHA-256 必须等于 {@link PVUV_FJS_SHA256}。任何变化都报警，由人对照 diff 复核
 *    （核对与更新步骤见 docs/runbooks/pvuv-fjs.md）。哈希能发现传输方式之外的变化，例如新增带地址片段的字段。
 * 2. 辅助检查（下面的说明）：
 * 公开页的保护靠客户端传输闸（apps/web/src/features/analytics/pvuv-transport.ts）——只放行 fetch / sendBeacon 到 `/in`
 * 并改写正文，XHR、WebSocket、EventSource 与图片等元素地址一律拦截。本脚本每晚下载线上 f.js，
 * 发现它改用了传输闸会拦截或不认识的方式时失败，提示复核传输闸与改写规则（届时统计可能已被传输闸丢弃）。
 * 传输闸只管上报，不管 f.js 加载的其他脚本：12-20 版起页面有 pvuv 广告位标记时 f.js 会加载未复核的 fs.js，
 * 传输闸不拦它。scripts/check-pvuv-slot.mjs（pnpm check）只拦已覆盖写法的已跟踪源码，其余写法靠人工复核。
 *
 * 运行：nightly.yml 的 pvuv-fjs-check job；失败时 notify-failure 开或更新 `nightly-failure` issue，
 * 并按退出码（{@link EXIT}）区分下载失败与内容变化。
 * 本地：`node scripts/check-pvuv-fjs.mjs`（需要网络）。离线用例见 check-pvuv-fjs.test.mjs。
 */

import { isMain } from './lib/is-main.mjs'

export const PVUV_SCRIPT_URL = 'https://www.pvuv.ai/f.js'

/**
 * 已复核的 f.js 版本（2026-12-25 复核，22061 字节）；更新步骤见 docs/runbooks/pvuv-fjs.md。
 * 这一版两处行为变化（改写规则、字段白名单与传输闸不用改）：点击类名含 `plausible-event-name` 的元素时，元素没有 pvuv 事件属性就按
 * `plausible-event-<键>=<值>` 类名发自定义事件，仍走 `/in`、经改写函数；地址片段恰为 `#pvuv-ignore` 时在本机存储记 `pvuv_ignore`，
 * 之后这个浏览器不发页面浏览、互动与自定义事件（identify 不受它限制，模板不调用），为 `#pvuv-track` 时清除。
 * 12-23 版起：走后备 fetch（失败重试，或离页时 sendBeacon 不可用、返回失败、抛错）时访客已撤回同意的，未带 cl 的事件先去掉 vid、sid、ft
 * 并标记 cl=1，uid 不去掉；503 与 200 一样读取响应里的 cl（只在仍允许 Cookie 且访客未明确同意时）。
 * 12-20 版起：按页面广告位标记从 f.js 所在主机加载 fs.js（触发条件见 docs/runbooks/pvuv-fjs.md「加载其他脚本」）；传输闸不拦它。scripts/check-pvuv-slot.mjs
 * 只拦已覆盖写法的已跟踪源码，其余写法靠人工复核。
 */
export const PVUV_FJS_SHA256 = '962e62760b4aefd1e3360fe329afa4c38acf36e8606cd7a5ea1b1b30882a77a8'

/**
 * 已复核过触发条件的额外脚本名（f.js 按自身地址拼出）。辅助检查只认 `new URL("<文件>", …)` 这一种写法，
 * 只作人工复核的线索，不代表已覆盖其他写法。
 */
const KNOWN_EXTRA_SCRIPTS = ['fs.js']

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
 * - 没有出现传输闸拦截或未处理的传输方式；
 * - `new URL("<文件>", …)` 拼出的额外脚本名都在 {@link KNOWN_EXTRA_SCRIPTS} 中（只是线索，见那里的说明）。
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
  const extra = [...source.matchAll(/new\s+URL\(\s*["'`]([^"'`]+)["'`]/g)]
    .map((match) => match[1])
    .filter((name) => !KNOWN_EXTRA_SCRIPTS.includes(name))
  if (extra.length)
    problems.push(
      `发现新的 new URL() 字面量首参：${extra.join(', ')}，需人工复核其用途、触发条件、地址来源和插入方式`,
    )
  for (const [name, pattern] of FORBIDDEN)
    if (pattern.test(source)) problems.push(`出现传输闸拦截或未处理的传输方式：${name}`)
  return problems
}

/**
 * 退出码（nightly 的 pvuv-fjs-check 据此输出 reason，notify-failure 在 issue 里区分原因）：
 * 0 一致；1 内容变化（哈希不同，或辅助检查不通过）；2 下载失败（重试后仍失败）；3 脚本自身异常。
 */
export const EXIT = { ok: 0, changed: 1, download: 2, error: 3 }

function describeError(error) {
  if (error?.name === 'TimeoutError') return '超时'
  return error instanceof Error ? error.message : String(error)
}

/**
 * 下载 f.js；失败（HTTP 非 2xx、网络错误、超时）时等待后重试，共 attempts 次。
 * 返回 `{ ok: true, source }` 或 `{ ok: false, error }`，不抛出。
 */
export async function downloadScript({
  fetchImpl = fetch,
  attempts = 2,
  retryDelayMs = 5_000,
  timeoutMs = 20_000,
  log = console.error,
} = {}) {
  let lastError = ''
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(PVUV_SCRIPT_URL, { signal: AbortSignal.timeout(timeoutMs) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return { ok: true, source: await response.text() }
    } catch (error) {
      lastError = describeError(error)
      log(`下载 ${PVUV_SCRIPT_URL} 失败（第 ${attempt}/${attempts} 次）：${lastError}`)
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
    }
  }
  return { ok: false, error: lastError }
}

/** 下载并核对，返回 {@link EXIT} 中的退出码。 */
export async function run({
  download = downloadScript,
  log = console.log,
  error = console.error,
} = {}) {
  const result = await download()
  if (!result.ok) {
    error(
      `下载 ${PVUV_SCRIPT_URL} 失败，重试后仍失败：${result.error}。这是下载问题，不代表 f.js 内容变化；见 docs/runbooks/pvuv-fjs.md「报警含义」。`,
    )
    return EXIT.download
  }
  const { source } = result
  const hash = await sha256(source)
  const problems = checkPvuvScript(source)
  if (hash !== PVUV_FJS_SHA256) {
    error(
      [
        `pvuv f.js 已变化：SHA-256 ${hash}（${source.length} 字节），已复核的版本是 ${PVUV_FJS_SHA256}。`,
        `上一份认可原件在私有证据库 saas-template-evidence 的 pvuv-fjs/ 目录（文件名含 ${PVUV_FJS_SHA256.slice(0, 12)}），先与新版做差异。`,
        '按 docs/runbooks/pvuv-fjs.md「收到报警后」核对：传输方式、发送的字段、地址相关的读取，确认改写规则仍然覆盖后再更新哈希，并留存新原件。',
        problems.length
          ? `辅助检查同时发现：\n- ${problems.join('\n- ')}`
          : '辅助检查（传输方式）未发现问题，但仍须人工复核。',
      ].join('\n'),
    )
    return EXIT.changed
  }
  if (problems.length) {
    error(
      `pvuv f.js 的传输方式与传输闸的假设不一致，请复核 apps/web/src/features/analytics/pvuv-transport.ts 与 pvuv-rewrite.ts：\n- ${problems.join('\n- ')}`,
    )
    return EXIT.changed
  }
  log('pvuv f.js 与已复核版本一致，只经 fetch / sendBeacon 发往 /in')
  return EXIT.ok
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = await run()
  } catch (error) {
    console.error(
      `pvuv f.js 巡检脚本异常：${error instanceof Error ? (error.stack ?? error.message) : error}`,
    )
    process.exitCode = EXIT.error
  }
}
