import assert from 'node:assert/strict'
import test from 'node:test'
import { checkNightly, checkRelease, MAC_STATUS_PREFIX, needsMac, SUITES } from './nightly-gate.mjs'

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
// 只跑生成矩阵与巡检的手动运行：两套 e2e 被跳过
const partial = () => [
  job('e2e-full', 'skipped'),
  job('e2e-multi-tenant', 'skipped'),
  job('create-project-verify'),
  job('pvuv-fjs-check'),
]

const api = ({ runs, jobs, statuses = {} }) => ({
  runs: async () => runs,
  runJobs: async (id) => jobs[id] ?? [],
  statuses: async (s) => statuses[s] ?? [],
})
const isAncestor =
  (ancestors = [OLD]) =>
  (a, b) =>
    b === RELEASE && ancestors.includes(a)

function gate({ runs, jobs, ancestors }) {
  return checkNightly({ sha: RELEASE, api: api({ runs, jobs }), isAncestor: isAncestor(ancestors) })
}

test('最近一次完整运行四项全绿时通过', async () => {
  const result = await gate({ runs: [run(1)], jobs: { 1: allGreen() } })
  assert.equal(result.ok, true, result.reason)
  assert.equal(SUITES.length, 4)
})

test('只跑部分 job 的手动运行与全部跳过的定时运行不算完整，继续往前找', async () => {
  const result = await gate({
    runs: [run(1, { head_sha: OLD }), run(2), run(3, { event: 'workflow_dispatch' })],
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

test('不同运行的结果不拼成一次完整运行', async () => {
  // 一次只跑 e2e，另一次只跑生成矩阵与巡检：各自不完整，合起来也不算
  const result = await gate({
    runs: [run(2, { event: 'workflow_dispatch' }), run(3, { event: 'workflow_dispatch' })],
    jobs: {
      2: partial(),
      3: [job('e2e-full / e2e-full'), job('e2e-multi-tenant / e2e-multi-tenant')],
    },
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /没有完整的 Nightly/)
})

test('最近一次完整运行有失败项时不回头采信更早的全绿', async () => {
  const result = await gate({
    runs: [run(1, { head_sha: OLD }), run(2, { conclusion: 'failure' })],
    jobs: { 1: allGreen(), 2: [...allGreen().slice(0, 3), job('pvuv-fjs-check', 'failure')] },
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /pvuv-fjs-check/)
  assert.match(result.reason, /gh run rerun 2 --failed/)
})

test('同一运行里重跑失败项后按最新结果通过', async () => {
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

// 拆分后的 e2e-full：3 个分片、独立配置与汇总 job
const splitE2eFull = (over = {}) =>
  ['1/3', '2/3', '3/3', 'other configs', 'results']
    .filter((part) => over[part] !== null)
    .map((part) => job(`e2e-full / e2e-full (${part})`, over[part] ?? 'success'))
const withE2eFull = (e2e) => [...e2e, ...allGreen().slice(1)]

test('拆分后的 e2e-full 各部分齐全且成功时通过', async () => {
  const result = await gate({ runs: [run(1)], jobs: { 1: withE2eFull(splitE2eFull()) } })
  assert.equal(result.ok, true, result.reason)
})

test('拆分后的 e2e-full 缺片、跳片、某部分失败或只剩汇总成功都不放行', async (t) => {
  const cases = {
    分片失败: [splitE2eFull({ '2/3': 'failure' }), /2\/3=failure/],
    分片超时: [splitE2eFull({ '3/3': 'cancelled' }), /3\/3=cancelled/],
    缺第2片: [splitE2eFull({ '2/3': null }), /2\/3=缺失/],
    第2片被跳过: [splitE2eFull({ '2/3': 'skipped' }), /2\/3=skipped/],
    缺独立配置: [splitE2eFull({ 'other configs': null }), /other configs=缺失/],
    汇总被跳过: [splitE2eFull({ results: 'skipped' }), /results=skipped/],
    只剩汇总成功: [[job('e2e-full / e2e-full (results)')], /1\/3=缺失/],
    分片总数不一致: [
      [...splitE2eFull({ '3/3': null }), job('e2e-full / e2e-full (3/4)')],
      /3\/3=缺失.*多出 3\/4/,
    ],
    片数变少但全绿: [
      [
        job('e2e-full / e2e-full (1/2)'),
        job('e2e-full / e2e-full (2/2)'),
        job('e2e-full / e2e-full (other configs)'),
        job('e2e-full / e2e-full (results)'),
      ],
      /1\/3=缺失.*多出 1\/2/,
    ],
    片数变多但全绿: [[...splitE2eFull(), job('e2e-full / e2e-full (4/4)')], /多出 4\/4/],
    // 完整的四片，编号自洽：从运行结果推断片数的旧写法会放行，只有按固定片数核验才拒绝
    完整四片全绿: [
      [
        ...['1/4', '2/4', '3/4', '4/4'].map((part) => job(`e2e-full / e2e-full (${part})`)),
        job('e2e-full / e2e-full (other configs)'),
        job('e2e-full / e2e-full (results)'),
      ],
      /1\/3=缺失.*多出 1\/4.*多出 4\/4/,
    ],
  }
  for (const [name, [e2e, reason]] of Object.entries(cases))
    await t.test(name, async () => {
      const result = await gate({ runs: [run(1)], jobs: { 1: withE2eFull(e2e) } })
      assert.equal(result.ok, false)
      assert.match(result.reason, reason)
    })
})

test('旧结构（单个 e2e-full job）的完整 Nightly 仍然认', async () => {
  const result = await gate({ runs: [run(1)], jobs: { 1: allGreen() } })
  assert.equal(result.ok, true, result.reason)
  const red = await gate({
    runs: [run(1)],
    jobs: { 1: [job('e2e-full / e2e-full', 'failure'), ...allGreen().slice(1)] },
  })
  assert.equal(red.ok, false)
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
      assert.equal((await gate({ runs: [r], jobs: { 1: allGreen() } })).ok, false)
    })
  await t.test('祖先提交上的完整运行通过', async () => {
    const result = await gate({ runs: [run(1, { head_sha: OLD })], jobs: { 1: allGreen() } })
    assert.equal(result.ok, true, result.reason)
  })
})

test('MINOR 及以上（x.y.0）需要 Mac 那一次，补丁版本不需要', () => {
  for (const v of ['0.17.0', '1.0.0', '2.3.0-rc.1', 'bad']) assert.equal(needsMac(v), true, v)
  for (const v of ['0.16.1', '1.2.10']) assert.equal(needsMac(v), false, v)
})

const MAC = { reporter: 'mac-e2e-status[bot]', repo: 'acme/saas-mac-e2e' }
let statusId = 0
const macStatus = (suite, state, over = {}) => ({
  id: ++statusId,
  context: `${MAC_STATUS_PREFIX}${suite}`,
  state,
  creator: { login: MAC.reporter },
  target_url: `https://github.com/${MAC.repo}/actions/runs/9`,
  created_at: '2026-12-01T20:00:00Z',
  ...over,
})
const macGreen = (over) => [
  macStatus('e2e-full', 'success', over),
  macStatus('e2e-multi-tenant', 'success', over),
]
function release(opts = {}) {
  const {
    version = '0.17.0',
    statuses = { [RELEASE]: macGreen() },
    jobs = { 1: allGreen() },
  } = opts
  // 显式传 mac: undefined 时表示没有配置，不能落到默认值
  const mac = 'mac' in opts ? opts.mac : MAC
  return checkRelease({
    sha: RELEASE,
    version,
    api: api({ runs: [run(1, { head_sha: OLD })], jobs, statuses }),
    isAncestor: isAncestor(),
    mac,
  })
}

test('补丁版本只看完整 Nightly，不读 Mac 状态', async () => {
  const result = await release({ version: '0.16.1', statuses: {}, mac: undefined })
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.mac, undefined)
})

test('大版本：完整 Nightly 全绿且发版提交上经核验的 Mac 两项成功才通过', async (t) => {
  await t.test('都通过', async () => {
    const result = await release()
    assert.equal(result.ok, true, result.mac?.reason)
  })
  await t.test('Nightly 不完整时 Mac 全绿也不通过', async () => {
    const result = await release({ jobs: { 1: partial() } })
    assert.equal(result.ok, false)
  })
  await t.test('Mac 状态在祖先提交上不算，必须在发版提交上', async () => {
    const result = await release({ statuses: { [OLD]: macGreen() } })
    assert.equal(result.ok, false)
    assert.match(result.mac.reason, /gh workflow run nightly-mac\.yml/)
  })
  await t.test('最新一条失败时较早的成功不算', async () => {
    const result = await release({
      statuses: {
        [RELEASE]: [
          macStatus('e2e-full', 'failure', { created_at: '2026-12-02T00:00:00Z' }),
          ...macGreen(),
        ],
      },
    })
    assert.equal(result.ok, false)
    assert.match(result.mac.reason, /e2e-full=failure/)
  })
  await t.test('只有一项', async () => {
    const result = await release({ statuses: { [RELEASE]: [macStatus('e2e-full', 'success')] } })
    assert.equal(result.ok, false)
  })
})

test('Mac 状态只认指定发布者与私有仓库运行链接', async (t) => {
  const cases = {
    其他发布者: { creator: { login: 'someone' } },
    Actions机器人: { creator: { login: 'github-actions[bot]' } },
    没有发布者: { creator: null },
    链接指向别的仓库: { target_url: 'https://github.com/evil/x/actions/runs/9' },
  }
  for (const [name, over] of Object.entries(cases))
    await t.test(name, async () => {
      assert.equal((await release({ statuses: { [RELEASE]: macGreen(over) } })).ok, false)
    })
  await t.test('冒名的新失败状态不能盖过真实的成功', async () => {
    const forged = macStatus('e2e-full', 'failure', {
      creator: { login: 'someone' },
      created_at: '2026-12-02T00:00:00Z',
    })
    const result = await release({ statuses: { [RELEASE]: [forged, ...macGreen()] } })
    assert.equal(result.ok, true, result.mac?.reason)
  })
  await t.test('只设了发布者、没设私有仓库时不采信任何 Mac 状态', async () => {
    assert.equal((await release({ mac: { reporter: MAC.reporter } })).ok, false)
  })
})

test('Mac 还没装好（没设发布者）时大版本不卡住，只警告；设了之后才强制', async (t) => {
  for (const mac of [undefined, { repo: MAC.repo }, { reporter: '', repo: '' }])
    await t.test(JSON.stringify(mac ?? null), async () => {
      const result = await release({ mac, statuses: {} })
      assert.equal(result.ok, true, result.reason)
      assert.equal(result.mac.warning, true)
      assert.match(result.mac.reason, /本版未跑 Mac 整套/)
    })
  await t.test('没设发布者时 Nightly 不完整仍然不通过', async () => {
    assert.equal((await release({ mac: undefined, jobs: { 1: partial() } })).ok, false)
  })
  await t.test('设了发布者而发版提交上没有 Mac 结果：不通过', async () => {
    const result = await release({ statuses: {} })
    assert.equal(result.ok, false)
    assert.equal(result.mac.warning, undefined)
  })
})

test('没设发布者时不查提交状态，接口出错也只警告', async () => {
  let called = false
  const result = await checkRelease({
    sha: RELEASE,
    version: '0.17.0',
    api: {
      ...api({ runs: [run(1, { head_sha: OLD })], jobs: { 1: allGreen() } }),
      statuses: async () => {
        called = true
        throw new Error('statuses 502')
      },
    },
    isAncestor: isAncestor(),
    mac: { reporter: '', repo: '' },
  })
  assert.equal(called, false)
  assert.equal(result.ok, true, result.reason)
  assert.match(result.mac.reason, /本版未跑 Mac 整套/)
})

test('Mac 状态链接按解析后的完整路径核对，不比前缀', async (t) => {
  const ok = [
    `https://github.com/${MAC.repo}/actions/runs/9`,
    `https://github.com/${MAC.repo}/actions/runs/9/job/12`,
    `https://github.com/${MAC.repo}/actions/runs/9/attempts/2`,
  ]
  const bad = {
    前缀相同但是别的仓库: `https://github.com/${MAC.repo}-fork/actions/runs/9`,
    仓库名带前缀: `https://github.com/${MAC.repo}x/actions/runs/9`,
    带上级目录: `https://github.com/${MAC.repo}/actions/runs/../../../../evil/x/actions/runs/9`,
    上级目录换仓库: `https://github.com/evil/x/../../${MAC.repo}/../../evil/x/actions/runs/9`,
    其他host: `https://github.com.evil.io/${MAC.repo}/actions/runs/9`,
    子域名: `https://api.github.com/${MAC.repo}/actions/runs/9`,
    http: `http://github.com/${MAC.repo}/actions/runs/9`,
    带用户名: `https://evil@github.com/${MAC.repo}/actions/runs/9`,
    带查询串: `https://github.com/${MAC.repo}/actions/runs/9?x=1`,
    运行号不是数字: `https://github.com/${MAC.repo}/actions/runs/abc`,
    路径多一段: `https://github.com/${MAC.repo}/actions/runs/9/extra`,
    不是链接: 'not a url',
  }
  for (const url of ok)
    await t.test(url, async () => {
      assert.equal(
        (await release({ statuses: { [RELEASE]: macGreen({ target_url: url }) } })).ok,
        true,
      )
    })
  for (const [name, url] of Object.entries(bad))
    await t.test(name, async () => {
      assert.equal(
        (await release({ statuses: { [RELEASE]: macGreen({ target_url: url }) } })).ok,
        false,
      )
    })
})
