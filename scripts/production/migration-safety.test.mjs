import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appliedMigrations, checkRollback } from './check-rollback.mjs'
import { checkIgnoreReasons, lintMigrations } from './lint-migrations.mjs'
import { migrationUrl, runMigrations } from './migrate.mjs'

const require = createRequire(new URL('../../packages/db/package.json', import.meta.url))
const postgres = require('postgres')

function fixture(sql) {
  const dir = mkdtempSync(join(tmpdir(), 'migration-safety-'))
  mkdirSync(join(dir, 'meta'))
  writeFileSync(
    join(dir, 'meta/_journal.json'),
    JSON.stringify({
      entries: [{ idx: 0, when: Date.now(), tag: '0000_probe', breakpoints: true }],
    }),
  )
  writeFileSync(join(dir, '0000_probe.sql'), sql)
  return dir
}

test('a control script outside the checkout resolves target dependencies and redacts failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'migration-control-'))
  try {
    // 与部署流水线的 $RUNNER_TEMP/release-tools 一样保留 scripts/ 目录结构：入口判断导入 ../lib/is-main.mjs
    mkdirSync(join(dir, 'scripts/production'), { recursive: true })
    mkdirSync(join(dir, 'scripts/lib'))
    const script = join(dir, 'scripts/production/migrate.mjs')
    writeFileSync(script, readFileSync(new URL('./migrate.mjs', import.meta.url)))
    writeFileSync(
      join(dir, 'scripts/lib/is-main.mjs'),
      readFileSync(new URL('../lib/is-main.mjs', import.meta.url)),
    )
    const env = { ...process.env }
    delete env.MIGRATION_DATABASE_URL
    const result = spawnSync(process.execPath, [script], { env, encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.equal(result.stderr.trim(), 'Migration failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dangerous migrations fail and native ignores require a same-line reason', () => {
  const dir = fixture(
    "SET lock_timeout = '5s'; SET statement_timeout = '15min';\nCREATE INDEX probe_idx ON existing_table (id);",
  )
  try {
    const file = join(dir, '0000_probe.sql')
    assert.equal(lintMigrations([file], () => {}).code, 1)
    for (const sql of [
      'ALTER TABLE existing_table ADD COLUMN required text NOT NULL;',
      'ALTER TABLE existing_table ALTER COLUMN value TYPE integer USING value::integer;',
    ]) {
      writeFileSync(file, `SET lock_timeout = '5s'; SET statement_timeout = '15min';\n${sql}`)
      assert.equal(lintMigrations([file], () => {}).code, 1)
    }
    writeFileSync(
      file,
      "SET lock_timeout = '5s'; SET statement_timeout = '15min';\n-- squawk-ignore require-concurrent-index-creation\nCREATE INDEX probe_idx ON existing_table (id);",
    )
    assert.equal(lintMigrations([file], () => {}).code, 1)
    writeFileSync(
      file,
      "SET lock_timeout = '5s'; SET statement_timeout = '15min';\n-- squawk-ignore require-concurrent-index-creation -- reason: table is empty before first deployment\nCREATE INDEX probe_idx ON existing_table (id);",
    )
    assert.equal(lintMigrations([file], () => {}).code, 0)
    assert.deepEqual(checkIgnoreReasons('-- squawk-ignore-file\nSELECT 1;'), [1])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// biome-ignore lint/suspicious/noUndeclaredEnvVars: 直接运行的 Node 测试不经过 Turbo 缓存。
let localUrl = process.env.MIGRATION_DATABASE_URL
const worktreeEnv = new URL('../../.env.worktree', import.meta.url)
if (!localUrl && existsSync(worktreeEnv)) {
  localUrl = readFileSync(worktreeEnv, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('MIGRATION_DATABASE_URL='))
    ?.slice('MIGRATION_DATABASE_URL='.length)
}
const isolated =
  localUrl &&
  ['localhost', '127.0.0.1', '[::1]'].includes(new URL(localUrl).hostname) &&
  /^saas_(?:wt_|ci)/.test(new URL(localUrl).pathname.slice(1))

test('postgres.js startup options enforce timeouts and a blocked migration fails', {
  skip: !isolated,
  timeout: 15000,
}, async () => {
  const table = `migration_lock_probe_${process.pid}`
  const journal = `migration_probe_${process.pid}`
  const owner = postgres(localUrl, { max: 1, onnotice: () => {} })
  const session = postgres(
    migrationUrl(
      `${localUrl}${localUrl.includes('?') ? '&' : '?'}options=-c%20lock_timeout%3D0%20-c%20statement_timeout%3D0&lock_timeout=0&statement_timeout=0`,
    ),
    { max: 1 },
  )
  const dir = fixture(`ALTER TABLE "${table}" ADD COLUMN added text;`)
  try {
    assert.equal((await session`SHOW lock_timeout`)[0].lock_timeout, '5s')
    assert.equal((await session`SHOW statement_timeout`)[0].statement_timeout, '15min')
    await owner.unsafe(`CREATE TABLE "${table}" (id integer)`)
    await owner.unsafe('BEGIN')
    await owner.unsafe(`LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`)
    const started = Date.now()
    await assert.rejects(
      runMigrations({ url: localUrl, migrationsFolder: dir, migrationsSchema: journal }),
      (error) => (error.cause ?? error).code === '55P03',
    )
    assert.ok(Date.now() - started >= 4500)
    await owner.unsafe('ROLLBACK')
    assert.equal(
      (
        await owner`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = ${table} AND column_name = 'added'`
      )[0].n,
      0,
    )
  } finally {
    await owner.unsafe('ROLLBACK')
    await owner.unsafe(`DROP TABLE IF EXISTS "${table}"`)
    await owner.unsafe(`DROP SCHEMA IF EXISTS "${journal}" CASCADE`)
    await Promise.all([owner.end(), session.end()])
    rmSync(dir, { recursive: true, force: true })
  }
})

test('发布门禁读真实的迁移记录：记录表不存在、迁移器写入的时间与哈希、只读且带时限', {
  skip: !isolated,
  timeout: 30000,
}, async () => {
  const schema = `rollback_probe_${process.pid}`
  const dir = mkdtempSync(join(tmpdir(), 'rollback-probe-'))
  const owner = postgres(localUrl, { max: 1, onnotice: () => {} })
  const entries = [
    { idx: 0, when: 1000, tag: '0000_base', breakpoints: true },
    { idx: 1, when: 1001, tag: '0001_next', breakpoints: true },
  ]
  const sql = { '0000_base': 'SELECT 1;', '0001_next': '-- rollback-safe: 只加可空列\nSELECT 2;' }
  const migrateTo = async (count) => {
    mkdirSync(join(dir, 'meta'), { recursive: true })
    for (const { tag } of entries) writeFileSync(join(dir, `${tag}.sql`), sql[tag])
    writeFileSync(
      join(dir, 'meta/_journal.json'),
      JSON.stringify({ entries: entries.slice(0, count) }),
    )
    await runMigrations({ url: localUrl, migrationsFolder: dir, migrationsSchema: schema })
  }
  const read = () => appliedMigrations({ url: localUrl, schema })
  const check = (content) =>
    checkRollback({
      applied: read,
      targetWhens: async () => [1000],
      migrations: async () => new Map([[1001, [{ tag: '0001_next', sql: content }]]]),
      write: () => {},
    })
  try {
    assert.deepEqual(await read(), [])
    const [{ found }] = await owner`SELECT to_regnamespace(${schema}) IS NOT NULL AS found`
    assert.equal(found, false, '只读查询不能建表或建 schema')
    await migrateTo(1)
    assert.equal(await check(''), 0)
    // 迁移成功、Worker 没有部署：数据库已经比目标提交新
    await migrateTo(2)
    assert.deepEqual(
      (await read()).map(({ when }) => when),
      [1000, 1001],
    )
    assert.equal(await check(sql['0001_next']), 0)
    assert.equal(await check(sql['0001_next'].replace('可空', '非空')), 1)
    // 表被锁住时在 5 秒锁时限内失败，不会一直等
    await owner.unsafe('BEGIN')
    await owner.unsafe(`LOCK TABLE "${schema}"."__drizzle_migrations" IN ACCESS EXCLUSIVE MODE`)
    await assert.rejects(read(), (error) => error.code === '55P03')
    await owner.unsafe('ROLLBACK')
  } finally {
    await owner.unsafe('ROLLBACK')
    await owner.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await owner.end()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('发布门禁命令：数据库不可达或没给连接串时停下，不输出连接信息，也不请求健康接口', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-cli-'))
  try {
    const preload = join(dir, 'fetch.mjs')
    writeFileSync(
      preload,
      "globalThis.fetch = () => { console.error('发出了公开请求'); throw new Error('502') }",
    )
    for (const url of ['postgres://user:secret-pass@127.0.0.1:1/secret_db', '']) {
      const result = spawnSync(
        process.execPath,
        ['--import', preload, join(import.meta.dirname, 'check-rollback.mjs')],
        { encoding: 'utf8', env: { ...process.env, MIGRATION_DATABASE_URL: url } },
      )
      assert.equal(result.status, 1)
      assert.match(result.stderr, /读取生产数据库的迁移记录失败/)
      assert.doesNotMatch(result.stderr, /secret|127\.0\.0\.1|ECONN|公开请求/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
