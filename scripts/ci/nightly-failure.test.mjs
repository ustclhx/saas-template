import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { composeFailure } from './nightly-failure.mjs'

const ok = { result: 'success', outputs: {} }
const configsOk = {
  'subject-chat': 'success',
  'chat-disconnect': 'success',
  agents: 'success',
  'two-factor': 'success',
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
  ['1/3', '2/3', '3/3', 'other configs', 'results'].map((part) => ({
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
    /subject-chat=success，chat-disconnect=无结果，agents=无结果，two-factor=无结果/,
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
