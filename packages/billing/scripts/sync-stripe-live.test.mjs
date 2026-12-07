import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmdirSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { plan } from '@saas/db'
import {
  AMBIGUOUS_DATABASE,
  catalogTuples,
  describeLiveSync,
  describeStatementDescriptors,
  failureLines,
  liveSyncConfig,
  runLiveSync,
  UNCONFIRMED,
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
    statementPrefix: null,
  })
  assert.equal(
    liveSyncConfig({ ...base, BILLING_SYNC_STATEMENT_PREFIX: ' LUCINUM ' }).statementPrefix,
    'LUCINUM',
  )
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
      type: interval ? 'subscription' : 'credit_pack',
      mapping: `price_live_${index}`,
    }
  })
}

test('目录完整的库：演练不报缺失或重复（反证基线）', () => {
  assert.deepEqual(describeLiveSync(completeCatalogRows()).problems, [])
})

/** 假数据库：current_database() 返回 connected；记录查询与写入 */
function fakeDb(connected, rows = [], terms = { plans: [], prices: [] }) {
  const calls = { selects: 0, writes: 0, ended: false }
  const client = Object.assign(async () => [{ current: connected }], {
    end: async () => {
      calls.ended = true
    },
  })
  let table
  const chain = {
    from: (t) => {
      table = t
      return chain
    },
    innerJoin: () => chain,
    where: () => chain,
    orderBy: async () => rows,
    // 套餐条款检查直接等待 where()：替身库里没有套餐行，按「无条款变化」处理
    // biome-ignore lint/suspicious/noThenProperty: 模拟 drizzle 查询构造器可等待
    then: (resolve) => resolve(table === plan ? terms.plans : terms.prices),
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
    runLiveSync(config, null, {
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
    'Would retire up to 0 replaced prices (candidates: only when the new price is sellable at write time; local sale stops first, then the Stripe price is archived with its ID kept; existing subscriptions keep renewing):',
    'Would re-check 0 inactive replaced prices on Stripe (archived only if still active there):',
  ])
})

test('调价演练：仍在出售的同套餐同周期旧价列为候选（以新价可售为前提）；已停用、套餐已停用或别的周期仍是历史；编号按格式显示', () => {
  const report = describeLiveSync(
    [
      row('pro', 1900, 'month', 'unsynced:stripe:a'),
      { ...row('pro', 1500, 'month', 'price_old_pro'), active: true },
      { ...row('pro', 1200, 'month', 'price_older_pro'), active: false },
      { ...row('pro', 1400, 'year', 'price_other_interval'), active: true },
      { ...row('credits', 900, null, "postgres://u:a'b@h/db"), active: true },
      { ...row('pro', 1700, 'month', 'price_plan_off'), active: true, planActive: false },
      row('credits', 1000, null, 'price_live_1'),
    ],
    catalog,
  )
  assert.deepEqual(report.problems, [])
  assert.deepEqual(report.lines, [
    'pro USD 1900 /month unsynced',
    'pro USD 1500 /month price_old_pro (replacement candidate; stops selling only if the new price is sellable at write time)',
    'pro USD 1200 /month price_older_pro (inactive here; re-checked on Stripe at write time and archived if still active)',
    'pro USD 1400 /year price_other_interval (not in catalog, historical, ignored)',
    'credits USD 900 [unrecognized price id] (replacement candidate; stops selling only if the new price is sellable at write time)',
    'pro USD 1700 /month price_plan_off (not in catalog, historical, ignored)',
    'credits USD 1000 price_live_1',
    'Would create 1 live Stripe prices:',
    '  + pro USD 1900 /month',
    'Would retire up to 2 replaced prices (candidates: only when the new price is sellable at write time; local sale stops first, then the Stripe price is archived with its ID kept; existing subscriptions keep renewing):',
    '  - pro USD 1500 /month price_old_pro',
    '  - credits USD 900 [unrecognized price id]',
    'Would re-check 1 inactive replaced prices on Stripe (archived only if still active there):',
    '  ? pro USD 1200 /month price_older_pro',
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
    runLiveSync(config, null, {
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
const BILLING_DIR = fileURLToPath(new URL('..', import.meta.url))
/** 按 package.json 里 sync 的实际命令跑测试模式入口（工作目录与 pnpm 运行时一致），不另拼参数 */
function runSyncEntry(env) {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const [command, ...args] = manifest.scripts.sync.split(' ')
  assert.equal(command, 'node')
  const result = spawnSync(process.execPath, args, {
    cwd: BILLING_DIR,
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  })
  return {
    status: result.status,
    out: `${result.stdout}\n${result.stderr}`,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}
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

test('命令行收尾：某一步 Stripe 请求失败，按字段校验编号，打印步骤、目录项和错误码，不打印原错误', async () => {
  const { CatalogSyncStepError } = await import('../src/provider.ts')
  const product = `saas_plan_${'a'.repeat(32)}`
  const failed = new CatalogSyncStepError({
    provider: 'stripe',
    step: 'create the product',
    product,
    planPriceId: '0190a0a0-0000-7000-8000-000000000001',
    reason: 'parameter_missing',
    cause: new Error(`stripe said ${nested}`),
  })
  failed.catalogItem = 'pro month 2000'
  const lines = failureLines(failed).join('\n')
  assert.match(lines, /Catalog item pro month 2000/)
  assert.ok(lines.includes(`step "create the product" for product ${product} (parameter_missing)`))
  assertNoLeak(lines)
  // 误填的映射值（字母加连字符的私密标记）、不合格式的商品编号与错误码都换成固定标记
  const odd = new CatalogSyncStepError({
    provider: 'stripe',
    step: 'look up the mapped price',
    price: 'acme-private-token',
    product: 'acme-other-token',
    planPriceId: 'acme-third-token',
    reason: 'Private-Code',
    cause: new Error('detail-text'),
  })
  const oddLines = failureLines(odd).join('\n')
  for (const leaked of [
    'acme-private-token',
    'acme-other-token',
    'acme-third-token',
    'Private-Code',
    'detail-text',
  ])
    assert.ok(!oddLines.includes(leaked), oddLines)
  assert.match(
    oddLines,
    /\[unrecognized price id\].*\[unrecognized product id\] \(unrecognized_error\)/,
  )
})

test('测试模式命令：失败时只打印安全的固定文本并以非零状态退出，不打印原始异常和 cause', () => {
  const { status, out, stderr } = runSyncEntry({
    BILLING_SYNC_MODE: 'test',
    STRIPE_SECRET_KEY: 'sk_test_offline',
    PAYPAL_CLIENT_ID: 'offline',
    PAYPAL_CLIENT_SECRET: 'offline',
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: `postgres://leak:${FAKE_SECRET}@127.0.0.1:1/myapp`,
  })
  assert.equal(status, 1)
  assert.equal(stderr.trim(), 'Billing sync failed')
  assertNoLeak(out, '127.0.0.1', 'ECONNREFUSED', 'cause')
})

test('测试模式命令：按实际入口运行，根目录 .env.local 是目录时只打印固定文本并以 1 退出', (t) => {
  const envFile = fileURLToPath(new URL('../../../.env.local', import.meta.url))
  // 本机已有真实 .env.local 时不动它，跳过；CI 与干净工作区没有这个文件，临时建成目录再删掉
  if (existsSync(envFile)) return t.skip('a real .env.local exists in this checkout')
  mkdirSync(envFile)
  try {
    const { status, stdout, stderr } = runSyncEntry({})
    assert.equal(status, 1)
    assert.equal(stdout, '')
    assert.equal(
      stderr,
      'Could not read .env.local; make it a readable KEY=value file or remove it\n',
    )
  } finally {
    rmdirSync(envFile)
  }
})

test('读本地环境文件：不存在跳过，已在进程环境里的变量不被文件覆盖', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { loadOptionalEnvFile } = await import('./sync-failure.ts')
  const dir = mkdtempSync(join(tmpdir(), 'billing-env-'))
  loadOptionalEnvFile(join(dir, 'missing.env'))
  const file = join(dir, 'ok.env')
  writeFileSync(file, 'BILLING_ENV_PROBE=from-file\n')
  process.env.BILLING_ENV_PROBE = 'preset'
  loadOptionalEnvFile(file)
  assert.equal(process.env.BILLING_ENV_PROBE, 'preset')
  delete process.env.BILLING_ENV_PROBE
})

test('测试模式命令：连接串端口无效（客户端初始化就失败）时同样只打印固定文本，不回显连接串', () => {
  const { status, out, stderr } = runSyncEntry({
    BILLING_SYNC_MODE: 'test',
    STRIPE_SECRET_KEY: 'sk_test_offline',
    PAYPAL_CLIENT_ID: 'offline',
    PAYPAL_CLIENT_SECRET: 'offline',
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: `postgres://leak:${FAKE_SECRET}@127.0.0.1:99999999/myapp`,
  })
  assert.equal(status, 1)
  assert.equal(stderr.trim(), 'Billing sync failed')
  assertNoLeak(out, '127.0.0.1', 'ERR_INVALID_URL', '99999999')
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

// —— 卡账单站名描述（billing.statementSuffix）——
const subRow = (key, mapping, amount = 1900) => ({
  key,
  currency: 'USD',
  amount,
  interval: 'month',
  type: 'subscription',
  mapping,
})
const subCatalog = new Set(['pro|USD|1900|month', 'team|USD|4900|month', 'credits|USD|1000|'])
const subRows = [
  subRow('pro', 'price_live_pro'),
  subRow('team', 'unsynced:stripe:team', 4900),
  { ...row('credits', 1000, null, 'unsynced:stripe:c'), type: 'credit_pack' },
]

test('演练描述：给了前缀时待新建的订阅商品列出最终描述，已有商品保持原样，积分包不列', () => {
  const report = describeStatementDescriptors(
    subRows,
    { suffix: 'GANJIDAY', prefix: 'LUCINUM' },
    subCatalog,
  )
  assert.deepEqual(report.problems, [])
  assert.deepEqual(report.newProducts, ['team'])
  assert.deepEqual(report.lines, [
    'Statement descriptors for subscription products (suffix "GANJIDAY"):',
    '  pro: existing product, kept as is',
    `  team: ${UNCONFIRMED}; if created: "LUCINUM GANJIDAY"`,
  ])
})

test('演练描述：没给前缀时标明写入时按账户前缀计算；未设后缀时说明不设描述', () => {
  const noPrefix = describeStatementDescriptors(
    subRows,
    { suffix: 'GANJIDAY', prefix: null },
    subCatalog,
  )
  assert.ok(
    noPrefix.lines.includes(
      `  team: ${UNCONFIRMED}; if created it gets a descriptor from the account prefix (no BILLING_SYNC_STATEMENT_PREFIX given)`,
    ),
  )
  assert.deepEqual(noPrefix.problems, [])
  const off = describeStatementDescriptors(subRows, { suffix: null, prefix: 'LUCINUM' }, subCatalog)
  assert.deepEqual(off.lines, [
    'Statement descriptor: billing.statementSuffix is not set; new products get none.',
  ])
  assert.deepEqual(off.newProducts, [])
})

test('演练描述：最终描述不合格（超过 22 个字符）标为问题', () => {
  const report = describeStatementDescriptors(
    subRows,
    { suffix: 'GANJIDAY', prefix: 'VERY LONG MERCHANT' },
    subCatalog,
  )
  assert.ok(report.lines.includes(`  team: ${UNCONFIRMED}; descriptor if created is invalid`))
  assert.equal(report.problems.length, 1)
  assert.match(report.problems[0] ?? '', /must be 5-22 characters/)
})

/** 有新建订阅商品的完整目录：第一个订阅套餐全部还是占位 */
function catalogWithNewProduct() {
  const rows = completeCatalogRows()
  const firstSub = rows.find((r) => r.type === 'subscription')?.key
  return rows.map((r) =>
    r.key === firstSub ? { ...r, mapping: `unsynced:stripe:${r.amount}` } : r,
  )
}

test('演练：命令行入口打印描述预览，不读 Stripe 账户、不建客户端、不写库', async () => {
  const config = liveSyncConfig({ ...base, BILLING_SYNC_STATEMENT_PREFIX: 'LUCINUM' })
  const fake = fakeDb('myapp', catalogWithNewProduct())
  const lines = []
  let stripeCalls = 0
  await runLiveSync(config, 'GANJIDAY', {
    connect: () => fake.db,
    provider: () => {
      stripeCalls++
      throw new Error('no Stripe expected')
    },
    accountPrefix: async () => {
      stripeCalls++
      return 'LUCINUM'
    },
    log: (line) => lines.push(line),
  })
  assert.equal(stripeCalls, 0)
  assert.equal(fake.calls.writes, 0)
  assert.ok(lines.some((line) => line.endsWith('; if created: "LUCINUM GANJIDAY"')))
  assert.ok(lines.some((line) => line.endsWith('existing product, kept as is')))
})

test('写入：账户实际前缀与演练时给的前缀不一致，在首次写请求前退出', async () => {
  const config = liveSyncConfig({
    ...base,
    BILLING_SYNC_CONFIRM: 'stripe-live',
    BILLING_SYNC_STATEMENT_PREFIX: 'LUCINUM',
  })
  const fake = fakeDb('myapp', catalogWithNewProduct())
  let providers = 0
  let reads = 0
  await assert.rejects(
    runLiveSync(config, 'GANJIDAY', {
      connect: () => fake.db,
      provider: () => {
        providers++
        throw new Error('no Stripe writes expected')
      },
      accountPrefix: async () => {
        reads++
        return 'OTHERCO'
      },
      log: () => {},
    }),
    /does not match the Stripe account prefix "OTHERCO"/,
  )
  assert.equal(reads, 1)
  assert.equal(providers, 0)
  assert.equal(fake.calls.writes, 0)
})

test('写入：按账户实际前缀算出的描述不合格或账户没有前缀，在首次写请求前退出', async () => {
  const config = liveSyncConfig({ ...base, BILLING_SYNC_CONFIRM: 'stripe-live' })
  for (const [prefix, message] of [
    ['VERY LONG MERCHANT', /Statement descriptor is invalid/],
    [null, /no statement descriptor or shortened prefix/],
  ]) {
    const fake = fakeDb('myapp', catalogWithNewProduct())
    let providers = 0
    await assert.rejects(
      runLiveSync(config, 'GANJIDAY', {
        connect: () => fake.db,
        provider: () => {
          providers++
          throw new Error('no Stripe writes expected')
        },
        accountPrefix: async () => prefix,
        log: () => {},
      }),
      message,
    )
    assert.equal(providers, 0)
    assert.equal(fake.calls.writes, 0)
  }
})

test('写入：前缀核对通过后把站名后缀交给 Stripe 适配器（新建订阅商品带描述）', async () => {
  const config = liveSyncConfig({
    ...base,
    BILLING_SYNC_CONFIRM: 'stripe-live',
    BILLING_SYNC_STATEMENT_PREFIX: 'LUCINUM',
  })
  const fake = fakeDb('myapp', catalogWithNewProduct())
  let options
  let reads = 0
  await assert.rejects(
    runLiveSync(config, 'GANJIDAY', {
      connect: () => fake.db,
      provider: (received) => {
        options = received
        throw new Error('stop after constructing the provider')
      },
      accountPrefix: async () => {
        reads++
        return 'LUCINUM'
      },
      log: () => {},
    }),
    /stop after constructing the provider/,
  )
  assert.equal(options?.statementSuffix, 'GANJIDAY')
  assert.equal(options?.expectedMode, 'live')
  // 写入前核对过的前缀交给适配器：整次执行用它生成描述，不再读账户
  assert.equal(options?.statementPrefix, 'LUCINUM')
  assert.equal(reads, 1)
})

test('演练：Stripe 上已有商品、本地价格仍全是占位——标为本地无法确认、写入时以远端为准，不把描述当成定局', () => {
  // 上次写入在 Stripe 建好商品后中断：本地看起来与全新套餐一样，演练只能如实说明
  const report = describeStatementDescriptors(
    [subRow('pro', 'unsynced:stripe:pro')],
    { suffix: 'GANJIDAY', prefix: 'LUCINUM' },
    subCatalog,
  )
  assert.equal(report.lines.length, 2)
  assert.match(report.lines[1] ?? '', /cannot confirm locally whether the Stripe product exists/)
  assert.match(report.lines[1] ?? '', /an existing product is kept as is/)
  assert.doesNotMatch(report.lines[1] ?? '', /new product ->/)
})

// —— 混合映射：同一订阅套餐月付已手工映射（挂在别的商品编号下）、年付还是占位 ——
const { EXAMPLE_CATALOG } = await import('../src/catalog.ts')
const { createStripeProvider } = await import('../src/stripe/adapter.ts')

/** 按目录顺序应答 syncCatalog 的查询：pro、team 的月付已手工映射，其余还是占位 */
function mixedCatalog() {
  const plans = EXAMPLE_CATALOG.filter((entry) => entry.prices.length).map((entry, index) => ({
    id: `019a0000-0000-7000-8000-0000000001${String(index).padStart(2, '0')}`,
    key: entry.key,
    name: entry.name,
    type: entry.type,
    active: true,
    prices: entry.prices.map((price, i) => ({
      id: `019a0000-0000-7000-8000-0000000002${index}${i}`,
      interval: price.interval,
      amount: price.amount,
      currency: 'USD',
      active: false,
      providerPriceId:
        entry.type === 'subscription' && price.interval === 'month'
          ? `price_manual_${entry.key}`
          : `unsynced:stripe:${entry.key}-${i}`,
    })),
  }))
  const listing = plans.flatMap((p) =>
    p.prices.map((price) => ({
      key: p.key,
      currency: 'USD',
      amount: price.amount,
      interval: price.interval,
      type: p.type,
      mapping: price.providerPriceId,
    })),
  )
  // 套餐条款检查（演练一次、syncCatalog 开头一次）：按目录顺序逐个查套餐，条款与目录一致，不再查价格
  const terms = () =>
    EXAMPLE_CATALOG.map((entry) => [
      {
        id: `terms-${entry.key}`,
        key: entry.key,
        type: entry.type,
        credits: entry.credits,
        creditExpiryDays: entry.creditExpiryDays,
        rollover: entry.rollover,
      },
    ])
  // syncCatalog 的查询顺序：每个有价格的套餐先查套餐，再逐条查价格，新价可售时再查同槽位的其他价格（这里没有）
  const queue = [
    ...terms(),
    ...terms(),
    ...plans.flatMap((p) => [
      [p],
      ...p.prices.flatMap((price) => [[{ ...price, planId: p.id }], []]),
    ]),
  ]
  const writes = []
  const where = () => {
    const result = queue.shift() ?? []
    return Object.assign(Promise.resolve(result), { orderBy: async () => listing })
  }
  const db = {
    $client: Object.assign(async () => [{ current: 'myapp' }], { end: async () => {} }),
    select: (fields) =>
      fields
        ? {
            from: () => ({
              innerJoin: () => ({ where: () => ({ orderBy: async () => listing }) }),
            }),
          }
        : { from: () => ({ where }) },
    update: () => ({
      set: (values) => ({
        where: () => ({
          returning: async () => {
            writes.push(values)
            return [values]
          },
        }),
      }),
    }), // 本地切换在一个事务里完成；替身直接在同一个对象上执行
    transaction: async (fn) => fn(db),
  }
  return { db, plans, writes }
}

/** 离线 Stripe：手工价格挂在别的商品下；确定性商品编号一开始都不存在；记录读账户次数与新建商品的描述 */
function offlineStripe(plans, accountPrefixes) {
  const created = new Map()
  const calls = { account: 0, writes: 0, descriptors: [] }
  const byManual = new Map(
    plans.flatMap((p) =>
      p.prices
        .filter((price) => price.providerPriceId.startsWith('price_manual_'))
        .map((price) => [price.providerPriceId, { plan: p, price }]),
    ),
  )
  const fetchFn = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const body = new URLSearchParams(String(init?.body ?? ''))
    if (url.pathname === '/v1/account') {
      calls.account++
      const prefix = accountPrefixes[Math.min(calls.account - 1, accountPrefixes.length - 1)]
      return Response.json({
        id: 'acct_x',
        settings: { card_payments: { statement_descriptor_prefix: prefix } },
      })
    }
    const manual = /^\/v1\/prices\/(price_manual_\w+)$/.exec(url.pathname)
    if (method === 'GET' && manual) {
      const { plan, price } = byManual.get(manual[1])
      return Response.json({
        id: manual[1],
        object: 'price',
        active: true,
        product: `prod_manual_${plan.key}`,
        unit_amount: price.amount,
        currency: 'usd',
        recurring: { interval: price.interval, interval_count: 1 },
        metadata: { planId: plan.id, planPriceId: price.id },
      })
    }
    if (method === 'GET' && url.pathname === '/v1/prices')
      return Response.json({ object: 'list', data: [], has_more: false })
    const product = /^\/v1\/products\/(\w+)$/.exec(url.pathname)
    if (method === 'GET' && product)
      return created.has(product[1])
        ? Response.json(created.get(product[1]))
        : Response.json(
            { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'x' } },
            { status: 404 },
          )
    if (method === 'POST' && url.pathname === '/v1/products') {
      calls.writes++
      const id = body.get('id')
      created.set(id, { id, object: 'product' })
      if (body.has('statement_descriptor')) calls.descriptors.push(body.get('statement_descriptor'))
      return Response.json(created.get(id))
    }
    if (method === 'POST' && url.pathname === '/v1/prices') {
      calls.writes++
      return Response.json({ id: `price_new_${calls.writes}`, object: 'price', active: true })
    }
    throw new Error(`Unexpected offline request: ${method} ${url.pathname}`)
  }
  return { fetchFn, calls }
}

const mixedDeps = (db, fetchFn, logs = []) => ({
  connect: () => db,
  provider: (options) => createStripeProvider({ ...options, fetch: fetchFn }),
  accountPrefix: async (secretKey) => {
    const { createStripeClient } = await import('../src/stripe/client.ts')
    const { readStripeStatementPrefix } = await import('../src/stripe/operations.ts')
    return readStripeStatementPrefix(createStripeClient(secretKey, fetchFn))
  },
  log: (line) => logs.push(line),
})

test('混合映射（月付已手工映射、年付是占位）：演练标本地无法确认并预览字样', () => {
  const { db } = mixedCatalog()
  const rows = []
  return db
    .select({})
    .from()
    .innerJoin()
    .where()
    .orderBy()
    .then((listing) => {
      rows.push(...listing)
      const report = describeStatementDescriptors(rows, {
        suffix: 'ARCANUMBER',
        prefix: 'LONG MERCH',
      })
      assert.deepEqual(report.newProducts.sort(), ['pro', 'team'])
      assert.ok(report.lines.every((line) => !line.endsWith('existing product, kept as is')))
      assert.ok(report.lines.some((line) => line.endsWith('if created: "LONG MERCH ARCANUMBER"')))
    })
})

test('混合映射写入：只读一次账户，新建订阅商品的描述等于确认的前缀加后缀（账户之后再变也不用）', async () => {
  const { db, plans, writes } = mixedCatalog()
  const stripe = offlineStripe(plans, ['LONG MERCH', 'CHANGED'])
  const config = liveSyncConfig({
    ...base,
    BILLING_SYNC_CONFIRM: 'stripe-live',
    BILLING_SYNC_STATEMENT_PREFIX: 'LONG MERCH',
  })
  await runLiveSync(config, 'ARCANUMBER', mixedDeps(db, stripe.fetchFn))
  assert.equal(stripe.calls.account, 1)
  assert.deepEqual(stripe.calls.descriptors, ['LONG MERCH ARCANUMBER', 'LONG MERCH ARCANUMBER'])
  assert.ok(writes.length > 0)
})

test('混合映射写入：账户前缀与演练确认的不一致，在首个 Stripe 写请求和库写入前退出', async () => {
  const { db, plans, writes } = mixedCatalog()
  const stripe = offlineStripe(plans, ['ACTUAL'])
  const config = liveSyncConfig({
    ...base,
    BILLING_SYNC_CONFIRM: 'stripe-live',
    BILLING_SYNC_STATEMENT_PREFIX: 'LONG MERCH',
  })
  await assert.rejects(
    runLiveSync(config, 'ARCANUMBER', mixedDeps(db, stripe.fetchFn)),
    /does not match the Stripe account prefix "ACTUAL"/,
  )
  assert.equal(stripe.calls.account, 1)
  assert.equal(stripe.calls.writes, 0)
  assert.equal(writes.length, 0)
})

test('部分旧价没能归档：命令行打印固定提示和数量，提示重跑', async () => {
  const { CatalogArchiveIncompleteError } = await import('../src/catalog.ts')
  assert.deepEqual(failureLines(new CatalogArchiveIncompleteError(2)), [
    '2 replaced price(s) were not archived on the payment provider; local prices are already switched. Rerun the sync to retry archiving.',
  ])
})

test('演练标出套餐条款变化：已有同步过价格的套餐改了积分，打印问题并在任何 Stripe 请求前退出', async () => {
  const config = liveSyncConfig(base)
  const pro = EXAMPLE_CATALOG.find((entry) => entry.key === 'pro')
  const fake = fakeDb('myapp', completeCatalogRows(), {
    plans: [
      {
        id: 'plan-pro',
        key: 'pro',
        type: pro.type,
        credits: pro.credits + 1,
        creditExpiryDays: pro.creditExpiryDays,
        rollover: pro.rollover,
      },
    ],
    prices: [{ providerPriceId: 'price_live_pro' }],
  })
  const lines = []
  await assert.rejects(
    runLiveSync(config, null, {
      connect: () => fake.db,
      provider: () => {
        throw new Error('no Stripe expected')
      },
      log: (line) => lines.push(line),
    }),
    /Plan terms changed on plans with synced prices/,
  )
  assert.ok(
    lines.some((line) =>
      /^! Plan pro: credits \d+ -> \d+, but the plan already has synced prices/.test(line),
    ),
    lines.join('\n'),
  )
  assert.equal(fake.calls.writes, 0)
})

test('回滚演练：目录里的价格已映射但本地没在卖，标出要先在平台重新启用', () => {
  const report = describeLiveSync(
    [
      { ...row('pro', 1900, 'month', 'price_target'), active: false },
      { ...row('pro', 2500, 'month', 'price_current_new'), active: true },
      row('credits', 1000, null, 'price_live_1'),
    ],
    catalog,
  )
  assert.ok(
    report.lines.includes(
      'pro USD 1900 /month price_target (mapped but not on sale here; switched to only if the provider still sells it — when rolling back, re-enable it on the provider first)',
    ),
    report.lines.join('\n'),
  )
  assert.ok(report.lines.includes('  - pro USD 2500 /month price_current_new'))
})

test('写入：读账户账单前缀时 Stripe 报错，写明步骤、受影响套餐和安全错误码，Stripe 与库都零写入', async () => {
  const { db, plans, writes } = mixedCatalog()
  const stripe = offlineStripe(plans, ['LONG MERCH'])
  const denied = async (input, init) =>
    new URL(String(input)).pathname === '/v1/account'
      ? Response.json(
          {
            error: {
              type: 'invalid_request_error',
              code: 'secret_key_required',
              message: `detail-text ${nested}`,
            },
          },
          { status: 403 },
        )
      : stripe.fetchFn(input, init)
  const config = liveSyncConfig({
    ...base,
    BILLING_SYNC_CONFIRM: 'stripe-live',
    BILLING_SYNC_STATEMENT_PREFIX: 'LONG MERCH',
  })
  const error = await runLiveSync(config, 'ARCANUMBER', mixedDeps(db, denied)).catch((e) => e)
  const lines = failureLines(error).join('\n')
  assert.match(
    lines,
    /step "read the account statement prefix" for the Stripe account \(secret_key_required\)/,
  )
  assert.match(lines, /affected subscription plans: pro, team/)
  assertNoLeak(lines, 'detail-text')
  assert.equal(stripe.calls.writes, 0)
  assert.equal(writes.length, 0)
})
