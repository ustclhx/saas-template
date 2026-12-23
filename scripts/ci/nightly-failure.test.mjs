import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import {
  composeFailure,
  E2E_FULL_CONFIG_STEPS,
  E2E_FULL_SHARDS,
  e2eFullJobParts,
} from './nightly-failure.mjs'

const ok = { result: 'success', outputs: {} }
const configsOk = {
  'subject-chat': 'success',
  'chat-disconnect': 'success',
  agents: 'success',
  'two-factor': 'success',
  'token-address': 'success',
}
const needsWith = (e2e, rest = {}) => ({
  'e2e-full': e2e,
  'e2e-multi-tenant': ok,
  'create-project-verify': ok,
  'pvuv-fjs-check': { result: 'success', outputs: { reason: '' } },
  ...rest,
})
// 当前运行的 job 记录（拆分后的 e2e-full）
const runJobs = (over = {}) =>
  e2eFullJobParts().map((part) => ({
    name: `e2e-full / e2e-full (${part})`,
    conclusion: over[part] ?? 'success',
  }))
const compose = (needs, jobs, pvuvReason) =>
  composeFailure({
    needs,
    runJobs: jobs,
    pvuvReason,
    runUrl: 'https://example/run/1',
    date: '2026-12-19',
  })

test('分片失败：标题与正文写明片号', () => {
  const { title, body } = compose(
    needsWith({ result: 'failure', outputs: { full: 'failure', ...configsOk } }),
    runJobs({ '2/3': 'failure' }),
  )
  assert.equal(title, '[Nightly] 2026-12-19: e2e-full（2/3 失败） 失败')
  assert.match(
    body,
    /e2e-full 各部分：1\/3=success，2\/3=failure，3\/3=success，other configs=success；/,
  )
  assert.doesNotMatch(body, /超时或被取消：/)
})

test('分片超时：标为超时或被取消，正文提示看日志', () => {
  const { title, body } = compose(
    needsWith({ result: 'cancelled', outputs: { full: 'cancelled', ...configsOk } }),
    runJobs({ '3/3': 'cancelled' }),
  )
  assert.equal(title, '[Nightly] 2026-12-19: e2e-full（3/3 超时或被取消） 超时或被取消')
  assert.match(body, /超时或被取消：job 没有跑完/)
  assert.match(body, /3\/3=cancelled/)
  assert.match(body, /报告可能没有上传/)
})

test('独立配置的步骤失败：写步骤名，不重复列 other configs', () => {
  const { title } = compose(
    needsWith({
      result: 'failure',
      outputs: { full: 'success', ...configsOk, 'chat-disconnect': 'failure' },
    }),
    runJobs({ 'other configs': 'failure' }),
  )
  assert.equal(title, '[Nightly] 2026-12-19: e2e-full（chat-disconnect 失败） 失败')
})

test('独立配置 job 超时、步骤来不及写结果：写 other configs，缺的步骤记无结果', () => {
  const { title, body } = compose(
    needsWith({ result: 'cancelled', outputs: { full: 'success', 'subject-chat': 'success' } }),
    runJobs({ 'other configs': 'cancelled' }),
  )
  assert.equal(title, '[Nightly] 2026-12-19: e2e-full（other configs 超时或被取消） 超时或被取消')
  assert.match(
    body,
    /subject-chat=success，chat-disconnect=无结果，agents=无结果，two-factor=无结果，token-address=无结果/,
  )
})

test('同时有分片失败与另一片超时，各自写明', () => {
  const { title } = compose(
    needsWith({ result: 'failure', outputs: { full: 'failure', ...configsOk } }),
    runJobs({ '1/3': 'failure', '2/3': 'cancelled' }),
  )
  assert.equal(title, '[Nightly] 2026-12-19: e2e-full（1/3 失败、2/3 超时或被取消） 失败')
})

test('读不到 job 记录或旧结构时退回 outputs', () => {
  const { title, body } = compose(
    needsWith({ result: 'failure', outputs: { full: 'failure', ...configsOk } }),
    [],
  )
  assert.equal(title, '[Nightly] 2026-12-19: e2e-full（full 失败） 失败')
  assert.match(body, /e2e-full 各部分：full=failure；/)
})

test('只有 pvuv 失败：不附 e2e 指引，按原因给说明', () => {
  const { title, body } = compose(
    needsWith(ok, { 'pvuv-fjs-check': { result: 'failure', outputs: { reason: 'changed' } } }),
    runJobs(),
    'changed',
  )
  assert.equal(title, '[Nightly] 2026-12-19: pvuv-fjs-check 失败')
  assert.match(body, /pvuv-fjs-check（reason=changed）：线上 f\.js 内容变化/)
  assert.doesNotMatch(body, /e2e 与生成器验证/)
  assert.doesNotMatch(body, /e2e-full 各部分/)
})

test('命令行入口：读 JOB_RESULTS 与 job 记录文件输出标题和正文', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nightly-failure-'))
  const file = join(dir, 'jobs.json')
  writeFileSync(file, JSON.stringify(runJobs({ '2/3': 'cancelled' })))
  const out = execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./nightly-failure.mjs', import.meta.url))],
    {
      env: {
        ...process.env,
        JOB_RESULTS: JSON.stringify(
          needsWith({ result: 'cancelled', outputs: { full: 'cancelled', ...configsOk } }),
        ),
        RUN_JOBS_FILE: file,
        RUN_URL: 'https://example/run/1',
        PVUV_REASON: '',
      },
      encoding: 'utf8',
    },
  )
  const { title, body } = JSON.parse(out)
  assert.match(title, /e2e-full（2\/3 超时或被取消） 超时或被取消$/)
  assert.match(body, /运行：https:\/\/example\/run\/1/)
})

test('other configs 超时、outputs 为空时按 job 记录的步骤写出具体配置', () => {
  const jobs = runJobs({ 'other configs': 'cancelled' }).map((job) =>
    job.name.endsWith('(other configs)')
      ? {
          ...job,
          steps: [
            { name: 'Run actions/checkout@v7', conclusion: 'success' },
            { name: E2E_FULL_CONFIG_STEPS['subject-chat'], conclusion: 'success' },
            { name: E2E_FULL_CONFIG_STEPS['chat-disconnect'], conclusion: 'success' },
            { name: E2E_FULL_CONFIG_STEPS.agents, conclusion: 'success' },
            { name: E2E_FULL_CONFIG_STEPS['two-factor'], conclusion: 'cancelled' },
          ],
        }
      : job,
  )
  const { title, body } = compose(
    needsWith({ result: 'cancelled', outputs: { full: 'success' } }),
    jobs,
  )
  assert.equal(title, '[Nightly] 2026-12-19: e2e-full（two-factor 超时或被取消） 超时或被取消')
  assert.match(
    body,
    /other configs=cancelled；subject-chat=success，chat-disconnect=success，agents=success，two-factor=cancelled，token-address=无结果/,
  )
})

test('片数与配置步骤名和 e2e-full.yml 一致', () => {
  const wf = parse(
    readFileSync(
      fileURLToPath(new URL('../../.github/workflows/e2e-full.yml', import.meta.url)),
      'utf8',
    ),
  )
  const full = wf.jobs.full
  assert.deepEqual(
    full.strategy.matrix.shard,
    Array.from({ length: E2E_FULL_SHARDS }, (_, i) => i + 1),
    '改 e2e-full.yml 的分片矩阵时同步 nightly-failure.mjs 的 E2E_FULL_SHARDS',
  )
  assert.equal(full.name, `e2e-full (\${{ matrix.shard }}/${E2E_FULL_SHARDS})`)
  const run = full.steps.find((step) => step.name === 'Run full local e2e').run
  assert.match(run, new RegExp(`--shard=\\$\\{\\{ matrix\\.shard \\}\\}/${E2E_FULL_SHARDS} `))
  assert.equal(wf.jobs.configs.name, 'e2e-full (other configs)')
  assert.equal(wf.jobs.results.name, 'e2e-full (results)')
  for (const [id, name] of Object.entries(E2E_FULL_CONFIG_STEPS)) {
    const step = wf.jobs.configs.steps.find((s) => s.id === id)
    assert.equal(step?.name, name, `configs job 的步骤 ${id} 改名时同步 E2E_FULL_CONFIG_STEPS`)
  }
})

/** 从 entry 出发、按相对 import 收集的文件（仓库相对路径） */
function importClosure(entry) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const seen = new Set()
  const visit = (rel) => {
    if (seen.has(rel)) return
    seen.add(rel)
    const text = readFileSync(join(root, rel), 'utf8')
    for (const [, spec] of text.matchAll(/^import[^'"]*['"](\.{1,2}\/[^'"]+)['"]/gm))
      visit(relative(root, join(root, dirname(rel), spec)))
  }
  visit(entry)
  return [...seen].sort()
}

test('notify-failure 只检出问题单脚本及其导入的文件', () => {
  const wf = parse(
    readFileSync(
      fileURLToPath(new URL('../../.github/workflows/nightly.yml', import.meta.url)),
      'utf8',
    ),
  )
  const checkout = wf.jobs['notify-failure'].steps.find((step) =>
    step.uses?.startsWith('actions/checkout@'),
  )
  assert.equal(checkout.with['sparse-checkout-cone-mode'], false, '用非 cone 模式，不带根目录文件')
  const patterns = checkout.with['sparse-checkout']
    .trim()
    .split('\n')
    .map((line) => line.trim().replace(/^\//, ''))
    .sort()
  assert.deepEqual(patterns, importClosure('scripts/ci/nightly-failure.mjs'))
})
