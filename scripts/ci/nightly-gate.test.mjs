import assert from 'node:assert/strict'
import test from 'node:test'
import { checkNightly, MAC_STATUS_PREFIX, SUITES } from './nightly-gate.mjs'

const sha = (c) => c.repeat(40)
const RELEASE = sha('a')
const OLD = sha('b')
const OTHER = sha('c')

const run = (id, over = {}) => ({
  id,
  status: 'completed',
  conclusion: 'success',
  head_branch: 'main',
  event: 'schedule',
  head_sha: RELEASE,
  created_at: `2026-12-0${id}T19:00:00Z`,
  html_url: `https://example/run/${id}`,
  ...over,
})
const job = (name, conclusion = 'success') => ({ name, conclusion })
// 两套 e2e 是可复用 workflow，API 里叫「调用方 / 被调用方」
const allGreen = () => [
  job('e2e-full / e2e-full'),
  job('e2e-multi-tenant / e2e-multi-tenant'),
  job('create-project-verify'),
  job('pvuv-fjs-check'),
  job('notify-failure', 'skipped'),
]
const macMode = () => [
  job('e2e-full', 'skipped'),
  job('e2e-multi-tenant', 'skipped'),
  job('create-project-verify'),
  job('pvuv-fjs-check'),
]
const macStatus = (suite, state) => ({ context: `${MAC_STATUS_PREFIX}${suite}`, state })

function gate({ runs, jobs, statuses = {}, ancestors = [OLD] }) {
  return checkNightly({
    sha: RELEASE,
    api: {
      runs: async () => runs,
      runJobs: async (id) => jobs[id] ?? [],
      statuses: async (s) => statuses[s] ?? [],
    },
    isAncestor: (a, b) => b === RELEASE && ancestors.includes(a),
  })
}

test('最近一次完整运行四项全绿时通过', async () => {
  const result = await gate({ runs: [run(1)], jobs: { 1: allGreen() } })
  assert.equal(result.ok, true, result.reason)
  assert.equal(SUITES.length, 4)
})

test('只跑部分 job 的手动运行与全部跳过的定时运行不算完整，继续往前找', async () => {
  const partial = run(3, { event: 'workflow_dispatch' })
  const allSkipped = run(2)
  const result = await gate({
    runs: [run(1, { head_sha: OLD }), allSkipped, partial],
    jobs: {
      1: allGreen(),
      2: SUITES.map((s) => job(s, 'skipped')),
      3: [job('e2e-full / e2e-full'), ...SUITES.slice(1).map((s) => job(s, 'skipped'))],
    },
  })
  assert.equal(result.ok, true, result.reason)
  assert.match(result.reason, /运行 1/)
  assert.equal(result.skipped.length, 2)
})

test('部分运行全绿也不能代替完整运行', async () => {
  const result = await gate({
    runs: [run(2, { event: 'workflow_dispatch' })],
    jobs: { 2: [job('create-project-verify'), job('pvuv-fjs-check')] },
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /没有完整的 Nightly/)
})

test('最近一次完整运行有失败项时不回头采信更早的全绿', async () => {
  const result = await gate({
    runs: [run(1, { head_sha: OLD }), run(2, { conclusion: 'failure' })],
    jobs: {
      1: allGreen(),
      2: [...allGreen().slice(0, 3), job('pvuv-fjs-check', 'failure')],
    },
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /pvuv-fjs-check/)
  assert.match(result.reason, /gh run rerun 2 --failed/)
})

test('同一运行里重跑失败项后按最新结果通过', async () => {
  // runJobs 用 filter=latest：重跑成功后返回的是新 attempt 的 job
  const result = await gate({ runs: [run(2, { run_attempt: 2 })], jobs: { 2: allGreen() } })
  assert.equal(result.ok, true, result.reason)
})

test('超时或被取消算失败', async () => {
  const result = await gate({
    runs: [run(1)],
    jobs: { 1: [job('e2e-full / e2e-full', 'cancelled'), ...allGreen().slice(1)] },
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /e2e-full/)
})

test('e2e 交给 Mac 时以同一提交上的 nightly-mac 状态代替', async (t) => {
  await t.test('两项成功', async () => {
    const result = await gate({
      runs: [run(1)],
      jobs: { 1: macMode() },
      statuses: {
        [RELEASE]: [macStatus('e2e-full', 'success'), macStatus('e2e-multi-tenant', 'success')],
      },
    })
    assert.equal(result.ok, true, result.reason)
    assert.match(result.reason, /Mac/)
  })
  await t.test('最新状态失败（较早的成功不算）', async () => {
    const result = await gate({
      runs: [run(1)],
      jobs: { 1: macMode() },
      statuses: {
        [RELEASE]: [
          macStatus('e2e-full', 'failure'),
          macStatus('e2e-full', 'success'),
          macStatus('e2e-multi-tenant', 'success'),
        ],
      },
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /e2e-full（Mac）/)
  })
  await t.test('状态还没出现：不完整', async () => {
    const result = await gate({
      runs: [run(1)],
      jobs: { 1: macMode() },
      statuses: {
        [RELEASE]: [macStatus('e2e-full', 'success'), macStatus('e2e-multi-tenant', 'pending')],
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.skipped.length, 1)
  })
  await t.test('状态在别的提交上不算', async () => {
    const result = await gate({
      runs: [run(1)],
      jobs: { 1: macMode() },
      statuses: {
        [OTHER]: [macStatus('e2e-full', 'success'), macStatus('e2e-multi-tenant', 'success')],
      },
    })
    assert.equal(result.ok, false)
  })
})

test('只认发版提交及其祖先上的 main 运行', async (t) => {
  const cases = {
    不是祖先: run(1, { head_sha: OTHER }),
    不是main: run(1, { head_branch: 'feat' }),
    来自PR: run(1, { event: 'pull_request' }),
    未完成: run(1, { status: 'in_progress', conclusion: null }),
  }
  for (const [name, r] of Object.entries(cases))
    await t.test(name, async () => {
      const result = await gate({ runs: [r], jobs: { 1: allGreen() } })
      assert.equal(result.ok, false)
    })
  await t.test('祖先提交上的完整运行通过', async () => {
    const result = await gate({ runs: [run(1, { head_sha: OLD })], jobs: { 1: allGreen() } })
    assert.equal(result.ok, true, result.reason)
  })
})
