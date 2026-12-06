import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  AMBIGUOUS_DATABASE,
  catalogTuples,
  describeLiveSync,
  failureLines,
  liveSyncConfig,
  runLiveSync,
} from './sync-stripe-live.ts'

const base = {
  STRIPE_SECRET_KEY: 'rk_live_offline',
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: 'postgres://app@db.example/myapp',
  BILLING_SYNC_DATABASE_CONFIRM: 'myapp',
}

test('默认演练；写入才要求 live 密钥；目标库名必须确认', () => {
  assert.equal(liveSyncConfig(base).apply, false)
  assert.equal(liveSyncConfig({ ...base, BILLING_SYNC_CONFIRM: 'stripe-live' }).apply, true)
  // 演练不调用 Stripe，不需要也不校验密钥
  assert.deepEqual(liveSyncConfig({ ...base, STRIPE_SECRET_KEY: undefined }), {
    apply: false,
    connectionString: base.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
    database: 'myapp',
  })
  for (const key of [undefined, 'sk_test_offline', 'pk_live_offline'])
    assert.throws(
      () =>
        liveSyncConfig({ ...base, STRIPE_SECRET_KEY: key, BILLING_SYNC_CONFIRM: 'stripe-live' }),
      /Stripe live credentials are required/,
    )
  assert.throws(
    () => liveSyncConfig({ ...base, BILLING_SYNC_DATABASE_CONFIRM: 'other' }),
    /must match the target database name/,
  )
  assert.throws(
    () =>
      liveSyncConfig({
        ...base,
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: undefined,
      }),
    /Explicit billing database URL is required/,
  )
  assert.throws(
    () =>
      liveSyncConfig({
        ...base,
        CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: 'mysql://db.example/myapp',
      }),
    /Expected a PostgreSQL billing database URL/,
  )
})

test('库名有歧义的连接串一律拒绝：路径与 database 参数冲突、重复或别名参数、百分号编码', () => {
  const url = (value) => ({
    ...base,
    BILLING_SYNC_CONFIRM: 'stripe-live',
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: value,
  })
  for (const value of [
    'postgres://app@db.example/myapp?database=saas_wt_other',
    'postgres://app@db.example/?database=myapp&database=other',
    'postgres://app@db.example/myapp?dbname=myapp',
    'postgres://app@db.example/my%61pp',
  ])
    assert.throws(() => liveSyncConfig(url(value)), /Ambiguous billing database name/, value)
  // 只写一个 database 参数、路径为空时可以
  assert.equal(liveSyncConfig(url('postgres://app@db.example/?database=myapp')).database, 'myapp')
})

/** 当前目录的每一项各一条、均已映射的价格记录 */
function completeCatalogRows() {
  return [...catalogTuples()].map((tuple, index) => {
    const [key, currency, amount, interval] = tuple.split('|')
    return {
      key,
      currency,
      amount: Number(amount),
      interval: interval || null,
      mapping: `price_live_${index}`,
    }
  })
}

test('目录完整的库：演练不报缺失或重复（反证基线）', () => {
  assert.deepEqual(describeLiveSync(completeCatalogRows()).problems, [])
})

/** 假数据库：current_database() 返回 connected；记录查询与写入 */
function fakeDb(connected, rows = []) {
  const calls = { selects: 0, writes: 0, ended: false }
  const client = Object.assign(async () => [{ current: connected }], {
    end: async () => {
      calls.ended = true
    },
  })
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: async () => rows,
  }
  return {
    calls,
    db: {
      $client: client,
      select: () => {
        calls.selects++
        return chain
      },
      update: () => {
        calls.writes++
        throw new Error('no writes expected')
      },
      insert: () => {
        calls.writes++
        throw new Error('no writes expected')
      },
    },
  }
}

test('实际连接的库与确认名不一致：在列清单、构造 Stripe 客户端和任何写入前退出', async () => {
  const config = liveSyncConfig({ ...base, BILLING_SYNC_CONFIRM: 'stripe-live' })
  // 库里目录完整：失败只能来自库名核实，而不是缺项
  const fake = fakeDb('saas_wt_other', completeCatalogRows())
  let stripeClients = 0
  const lines = []
  await assert.rejects(
    runLiveSync(config, {
      connect: () => fake.db,
      provider: () => {
        stripeClients++
        throw new Error('no Stripe expected')
      },
      log: (line) => lines.push(line),
    }),
    /Connected database does not match/,
  )
  assert.equal(stripeClients, 0)
  assert.equal(fake.calls.selects, 0)
  assert.equal(fake.calls.writes, 0)
  assert.deepEqual(lines, [])
  assert.equal(fake.calls.ended, true)
})

const row = (key, amount, interval, mapping) => ({
  key,
  currency: 'USD',
  amount,
  interval,
  mapping,
})
const catalog = new Set(['pro|USD|1900|month', 'credits|USD|1000|'])

test('演练清单：已映射列出 Price ID，目录内未映射计入新增，目录外（含整档移除或无价套餐）的旧占位标为历史', () => {
  const report = describeLiveSync(
    [
      row('pro', 1900, 'month', 'unsynced:stripe:a'),
      row('pro', 999, 'month', 'unsynced:stripe:old'),
      row('free', 999, 'month', 'unsynced:stripe:free-old'),
      row('credits', 1000, null, 'price_live_1'),
    ],
    catalog,
  )
  assert.deepEqual(report.problems, [])
  assert.deepEqual(report.lines, [
    'pro USD 1900 /month unsynced',
    'pro USD 999 /month unsynced:stripe:old (not in catalog, historical, ignored)',
    'free USD 999 /month unsynced:stripe:free-old (not in catalog, historical, ignored)',
    'credits USD 1000 price_live_1',
    'Would create 1 live Stripe prices:',
    '  + pro USD 1900 /month',
  ])
})

test('目录项缺失或重复：演练标明，写入在首次 Stripe 请求前退出', async () => {
  // 积分包当前行金额被改成 1001：目录里的 1000 没有记录
  const missing = describeLiveSync(
    [
      row('pro', 1900, 'month', 'unsynced:stripe:a'),
      row('credits', 1001, null, 'unsynced:stripe:b'),
    ],
    catalog,
  )
  assert.deepEqual(missing.problems, [
    'Missing catalog price credits USD 1000: run billing:seed first',
  ])
  assert.ok(
    missing.lines.includes('! Missing catalog price credits USD 1000: run billing:seed first'),
  )
  const duplicate = describeLiveSync(
    [
      row('pro', 1900, 'month', 'unsynced:stripe:a'),
      row('pro', 1900, 'month', 'unsynced:stripe:b'),
      row('credits', 1000, null, 'price_live_1'),
    ],
    catalog,
  )
  assert.deepEqual(duplicate.problems, [
    'Duplicate catalog price pro USD 1900 /month: 2 rows, keep exactly one',
  ])
  // 写入入口复用同一检查（真实目录：库里一条价格都没有 → 全部缺失）
  const config = liveSyncConfig({ ...base, BILLING_SYNC_CONFIRM: 'stripe-live' })
  const fake = fakeDb('myapp', [])
  let stripeClients = 0
  await assert.rejects(
    runLiveSync(config, {
      connect: () => fake.db,
      provider: () => {
        stripeClients++
        throw new Error('no Stripe expected')
      },
      log: () => {},
    }),
    /missing or duplicated/,
  )
  assert.equal(stripeClients, 0)
  assert.equal(fake.calls.writes, 0)
})

test('目录元组与模板价目一致（衍生项目改价目后演练随之变化）', () => {
  const tuples = catalogTuples()
  assert.ok(tuples.size > 0)
  for (const tuple of tuples) assert.match(tuple, /^[a-z0-9_-]+\|USD\|\d+\|(month|year)?$/)
})

// 命令行实跑：把带虚构口令的连接串分别塞进库名、查询参数，以及让驱动连接失败，标准输出与错误输出都不含口令和主机
const SCRIPT = fileURLToPath(new URL('./sync-stripe-live.ts', import.meta.url))
const FAKE_SECRET = 'Fict1onalPass'
const FAKE_HOST = 'secret-db.internal.example'
const nested = `postgres://leak:${FAKE_SECRET}@${FAKE_HOST}:5432/prod`
const PROBE_SCRIPT = fileURLToPath(new URL('./test/sync-stripe-live-probe.ts', import.meta.url))
function runCli(env, script = SCRIPT) {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return { status: result.status, out: `${result.stdout}\n${result.stderr}`, stderr: result.stderr }
}
const assertNoLeak = (out, ...extra) => {
  for (const text of [FAKE_SECRET, FAKE_HOST, 'leak:', ...extra])
    assert.ok(!out.includes(text), `输出不应含 ${text}：${out}`)
}

test('命令行：库名里塞进带口令的连接串，只给固定提示，不回显输入', () => {
  const url = `postgres://app@127.0.0.1:1/${encodeURIComponent(nested)}`
  const { status, out, stderr } = runCli({
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: url,
    BILLING_SYNC_DATABASE_CONFIRM: nested,
  })
  assert.equal(status, 1)
  assert.equal(stderr.trim(), AMBIGUOUS_DATABASE)
  assertNoLeak(out)
})

test('命令行：database 查询参数里误填带口令的连接串，只给固定提示，不回显输入', () => {
  const url = `postgres://app@127.0.0.1:1/myapp?database=${nested}`
  const { status, out, stderr } = runCli({
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: url,
    BILLING_SYNC_DATABASE_CONFIRM: 'myapp',
  })
  assert.equal(status, 1)
  assert.equal(stderr.trim(), AMBIGUOUS_DATABASE)
  assertNoLeak(out)
})

test('命令行：连接串带口令、驱动连接失败，只打印固定文本', () => {
  const { status, out, stderr } = runCli({
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: `postgres://leak:${FAKE_SECRET}@127.0.0.1:1/myapp`,
    BILLING_SYNC_DATABASE_CONFIRM: 'myapp',
  })
  assert.equal(status, 1)
  assert.equal(stderr.trim(), 'Live Stripe sync failed')
  assertNoLeak(out, '127.0.0.1')
})

test('命令行收尾：目录候选冲突打印目录项、对象编号和手动选定的操作；其他错误只给固定文本', async () => {
  const { CatalogMappingConflictError } = await import('../src/provider.ts')
  const conflict = new CatalogMappingConflictError({
    provider: 'stripe',
    planPriceId: '0190a0a0-0000-7000-8000-000000000001',
    container: 'saas_plan_abc',
    candidates: ['price_a', 'price_b', `${nested}`],
  })
  conflict.catalogItem = 'pro month 2000'
  const lines = failureLines(conflict).join('\n')
  assert.match(lines, /Catalog item pro month 2000/)
  assert.match(lines, /price_a, price_b, \(unrecognized id\)/)
  assert.match(lines, /saas_plan_abc/)
  assert.match(lines, /set plan_price\.provider_price_id to the chosen Price ID/)
  assertNoLeak(lines)
  assert.deepEqual(failureLines(new Error(`driver ${nested}`)), ['Live Stripe sync failed'])
})

test('价格编号只按确定格式原样打印，其他内容（误填的连接串、带引号的文本）打印固定标记', async () => {
  const { shownMapping } = await import('./sync-stripe-live.ts')
  assert.equal(shownMapping('price_1Pq2Rs3T'), 'price_1Pq2Rs3T')
  assert.equal(
    shownMapping('unsynced:stripe:01937a9e-1b2c-7d3e-8f40-5a6b7c8d9e0f'),
    'unsynced:stripe:01937a9e-1b2c-7d3e-8f40-5a6b7c8d9e0f',
  )
  for (const bad of ["postgres://u:a'b@h/db", "price_x' or 1", 'price_', 'unsynced:stripe:a b', ''])
    assert.equal(shownMapping(bad), '[unrecognized price id]')
})

test('目录里格式不对的占位编号（如 unsynced:stripe:bad id）同样只打固定标记，不按占位显示', () => {
  const rows = completeCatalogRows()
  rows[0] = { ...rows[0], mapping: "unsynced:stripe:bad id'x" }
  const lines = describeLiveSync(rows).lines.join('\n')
  assert.ok(lines.includes('[unrecognized price id]'), lines)
  assert.ok(!lines.includes("bad id'x"), lines)
})

test('正式入口的启动函数装上了输出遮挡：测试包装入口在遮挡后打印虚构连接串，输出已遮挡（main() 少了 redactConsoleOutput() 就会露出）', () => {
  const quoted = `postgresql://leak:ab'${FAKE_SECRET}@${FAKE_HOST}/prod`
  const { out } = runCli({ REDACTION_PROBE: quoted }, PROBE_SCRIPT)
  assert.ok(out.includes('redaction probe: [REDACTED]'), out)
  assertNoLeak(out, "ab'")
})

test('正式入口不认探针：设了探针变量也不打印探针值', () => {
  const { out } = runCli({
    REDACTION_PROBE: 'probe-marker',
    BILLING_SYNC_REDACTION_PROBE: 'probe-marker',
  })
  assert.ok(!out.includes('probe-marker'), out)
  assert.ok(!out.includes('redaction probe'), out)
})
