// Nightly 失败问题单的标题与正文（nightly.yml 的 notify-failure 调用；docs/ci.md §6、§7）。
// 输入：needs 的结果（JOB_RESULTS）、当前运行的 job 记录（RUN_JOBS_FILE，gh api …/jobs?filter=latest 的 jobs 数组）。
// e2e-full 拆成多个 job，needs 只给得出合并后的结论，具体哪一片、哪套配置失败或超时从 job 记录里读。
import { readFileSync } from 'node:fs'
import { isMain } from '../lib/is-main.mjs'

const BAD = new Set(['failure', 'cancelled'])
// job 记录里超时或被取消的结论；GitHub 对超过 timeout-minutes 的 job 记为 cancelled，个别接口给 timed_out
const CANCELLED = new Set(['cancelled', 'timed_out'])
const FAILED = new Set(['failure', 'startup_failure'])
const E2E_FULL_PART = /^e2e-full \/ e2e-full \((.+)\)$/

// 与 .github/workflows/e2e-full.yml 一致（nightly-failure.test.mjs 断言）：全量矩阵片数、other configs job 里各配置的步骤名。
// 发版闸门（nightly-gate.mjs）按同一份片数核验，改矩阵时同步这里。
export const E2E_FULL_SHARDS = 3
export const E2E_FULL_CONFIG_STEPS = {
  'subject-chat': 'Run embedded subject chat e2e',
  'chat-disconnect': 'Run chat disconnect e2e',
  agents: 'Run agents e2e',
  'two-factor': 'Run two-factor sign-in e2e',
  'token-address': 'Run token address analytics e2e',
}
const E2E_FULL_STEPS = Object.keys(E2E_FULL_CONFIG_STEPS)

/** 拆分后 e2e-full 应有的全部 job（名字括号里的部分） */
export function e2eFullJobParts() {
  return [
    ...Array.from({ length: E2E_FULL_SHARDS }, (_, i) => `${i + 1}/${E2E_FULL_SHARDS}`),
    'other configs',
    'results',
  ]
}

const word = (conclusion) => (CANCELLED.has(conclusion) ? '超时或被取消' : '失败')

/** 拆分后的 e2e-full 各 job：{ part, conclusion }，汇总 job 不算；旧结构（单个 job）时为空 */
function e2eFullParts(runJobs) {
  return (runJobs ?? [])
    .map((job) => ({ part: E2E_FULL_PART.exec(job.name ?? '')?.[1], conclusion: job.conclusion }))
    .filter(({ part }) => part && part !== 'results')
}

/**
 * other configs 各配置的结论：优先取 outputs；job 超时或被取消时 outputs 为空，按 job 记录里的步骤补上
 * （正在跑的那一步为 cancelled，没轮到的为 skipped 或空）。
 */
function configOutcomes(result, runJobs) {
  const outputs = result.outputs ?? {}
  const job = (runJobs ?? []).find((j) => j.name === 'e2e-full / e2e-full (other configs)')
  const steps = new Map((job?.steps ?? []).map((step) => [step.name, step.conclusion]))
  return Object.fromEntries(
    E2E_FULL_STEPS.map((key) => [key, outputs[key] || steps.get(E2E_FULL_CONFIG_STEPS[key]) || '']),
  )
}

/** e2e-full 未通过的部分，如「2/3 超时或被取消」「chat-disconnect 失败」 */
function e2eFullBadParts(result, runJobs) {
  const outputs = { ...(result.outputs ?? {}), ...configOutcomes(result, runJobs) }
  const steps = E2E_FULL_STEPS.filter((step) => BAD.has(outputs[step])).map(
    (step) => `${step} ${word(outputs[step])}`,
  )
  const parts = e2eFullParts(runJobs)
  if (!parts.length)
    // 旧结构或读不到 job 记录：退回 outputs（full 也是 outputs 里的一项）
    return [...(BAD.has(outputs.full) ? [`full ${word(outputs.full)}`] : []), ...steps]
  const bad = parts.filter(({ conclusion }) => FAILED.has(conclusion) || CANCELLED.has(conclusion))
  return [
    // 独立配置 job 已由具体步骤说明时不再重复列出它
    ...bad
      .filter(({ part }) => part !== 'other configs' || !steps.length)
      .map(({ part, conclusion }) => `${part} ${word(conclusion)}`),
    ...steps,
  ]
}

/** e2e-full 正文一行：每一部分的结论 */
function e2eFullLine(result, runJobs) {
  const missing = result.result === 'cancelled' ? '无结果' : '未运行'
  const outputs = { ...(result.outputs ?? {}), ...configOutcomes(result, runJobs) }
  const value = (v) => (v ? v : missing)
  const parts = e2eFullParts(runJobs)
  const jobs = parts.length
    ? parts.map(({ part, conclusion }) => `${part}=${value(conclusion)}`)
    : [`full=${value(outputs.full)}`]
  const steps = E2E_FULL_STEPS.map((step) => `${step}=${value(outputs[step])}`)
  return `${jobs.join('，')}；${steps.join('，')}`
}

const PVUV_NOTES = {
  changed:
    '线上 f.js 内容变化（哈希不同或辅助检查不通过），按 docs/runbooks/pvuv-fjs.md「收到报警后」核对，确认后再更新哈希。',
  download:
    '下载 f.js 失败（已重试一次），不代表内容变化；手动重跑 nightly，持续失败时见 docs/runbooks/pvuv-fjs.md「报警含义」。',
}

/**
 * @param {{ needs: Record<string, { result: string, outputs?: Record<string, string> }>, runJobs?: any[], pvuvReason?: string, runUrl: string, date: string }} input
 * @returns {{ title: string, body: string }}
 */
export function composeFailure({ needs, runJobs, pvuvReason, runUrl, date }) {
  const entries = Object.entries(needs).filter(([, v]) => BAD.has(v.result))
  // 每个 job 后标明「失败」或「超时或被取消」；e2e-full 在括号里写明未通过的分片、配置与步骤，
  // 括号为空说明问题在 e2e 之外（安装等），看日志。
  const badJobs = entries
    .map(([name, v]) => {
      let detail = []
      if (name === 'e2e-full') detail = e2eFullBadParts(v, runJobs)
      else
        detail = Object.entries(v.outputs ?? {})
          .filter(([, out]) => BAD.has(out))
          .map(([key]) => key)
      return `${name}${detail.length ? `（${detail.join('、')}）` : ''} ${word(v.result)}`
    })
    .join(', ')
  const lines = [`日期（UTC）：${date}`, '', `未通过的 job：${badJobs}`, '', `运行：${runUrl}`]
  const add = (text) => lines.push('', text)
  if (entries.some(([, v]) => v.result === 'cancelled'))
    add(
      '超时或被取消：job 没有跑完（超过 timeout-minutes，或运行被手动取消），结果不完整。看日志里最后在跑的步骤和耗时，常见原因是用例变慢或卡住、累计超过时限；不要只调大时限掩盖。',
    )
  const e2e = needs['e2e-full']
  if (e2e && BAD.has(e2e.result)) {
    // 报告只在失败时上传；取消（含超时）时 job 可能来不及写出结果，缺失的记为「无结果」
    const reports =
      '全量在 artifact playwright-full-report-and-traces-<片号>，其余配置在 playwright-configs-report-and-traces 的同名子目录。'
    const note =
      e2e.result === 'cancelled'
        ? `job 超时或被取消，报告可能没有上传，先看各 job 的日志；已上传时${reports}`
        : `报告：${reports}`
    add(`e2e-full 各部分：${e2eFullLine(e2e, runJobs)}。${note}`)
  }
  if (entries.some(([name]) => name !== 'pvuv-fjs-check'))
    add(
      'e2e 与生成器验证：请检查日志与 Playwright artifact（如已上传），区分过时断言与真实缺陷；不得跳过、删除用例或增加 retry 掩盖失败。',
    )
  const pvuv = needs['pvuv-fjs-check']?.result
  if (pvuv === 'cancelled')
    add(
      'pvuv-fjs-check 超时或被取消：巡检没有跑完，不代表 f.js 变化；手动重跑 nightly，持续超时时查看该 job 日志。',
    )
  if (pvuv === 'failure')
    add(
      `pvuv-fjs-check（reason=${pvuvReason || 'unknown'}）：${PVUV_NOTES[pvuvReason] ?? '巡检脚本异常或原因未知，查看该 job 日志；见 docs/runbooks/pvuv-fjs.md。'}`,
    )
  return { title: `[Nightly] ${date}: ${badJobs}`, body: `${lines.join('\n')}\n` }
}

if (isMain(import.meta.url)) {
  const { JOB_RESULTS, RUN_JOBS_FILE, PVUV_REASON, RUN_URL } = process.env
  let runJobs = []
  try {
    runJobs = JSON.parse(readFileSync(RUN_JOBS_FILE ?? '', 'utf8'))
  } catch {
    // 读不到 job 记录时退回 needs 的 outputs，问题单照常开
  }
  const result = composeFailure({
    needs: JSON.parse(JOB_RESULTS ?? '{}'),
    runJobs,
    pvuvReason: PVUV_REASON,
    runUrl: RUN_URL ?? '',
    date: new Date().toISOString().slice(0, 10),
  })
  process.stdout.write(JSON.stringify(result))
}
