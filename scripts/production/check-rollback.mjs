/**
 * 生产发布前核对：目标提交的代码能不能配合数据库里已经应用的迁移。每次发布都跑，回退与向旧提交打标签也一样。
 *
 * 直接只读查询 drizzle 的迁移记录，不推断线上跑的是哪个提交：迁移成功而 Worker 没部署、手工部署过、健康接口不通时都准确。
 * 记录表为 drizzle.__drizzle_migrations：created_at 等于迁移日志的 when，hash 是 SQL 文件全文的 SHA-256
 * （drizzle-orm 0.45.3 的 migrator.js 与 pg-core/dialect.js）。
 *
 * 已应用而目标提交没有的，就是比目标新的迁移：在 main 历史里找到内容与数据库一致的那一份，它带 `-- rollback-safe: <原因>` 才放行。
 * 目标提交已有的迁移不比哈希：同步模板时只改注释的旧迁移哈希会变，不能因此拦住正常发布。
 *
 * 用法：在目标提交的检出里、安装依赖之后运行 node check-rollback.mjs，连接串读 MIGRATION_DATABASE_URL。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { isMain } from '../lib/is-main.mjs'

const execFileAsync = promisify(execFile)
const MIGRATIONS = 'packages/db/migrations'
const JOURNAL = `${MIGRATIONS}/meta/_journal.json`
const ROLLBACK_SAFE = /^\s*-- rollback-safe:[ \t]*\S[^\r\n]*$/m
const STOP = '已在改动数据库和线上版本之前停止'

/** 数据库里已应用的迁移 [{ when, hash }]；记录表不存在（真正首次上线）时为空。只读事务，不建表。 */
export async function appliedMigrations({ url, schema = 'drizzle', root = process.cwd() }) {
  const { migrationUrl } = await import('./migrate.mjs')
  const postgres = createRequire(join(root, 'packages/db/package.json'))('postgres')
  const client = postgres(migrationUrl(url), { max: 1, connect_timeout: 15, onnotice: () => {} })
  try {
    return await client.begin('read only', async (sql) => {
      await sql`SET LOCAL statement_timeout = '15s'`
      const table = `"${schema}"."__drizzle_migrations"`
      const [{ found }] = await sql`SELECT to_regclass(${table}) IS NOT NULL AS found`
      if (!found) return []
      const rows = await sql.unsafe(`SELECT created_at, hash FROM ${table} ORDER BY created_at`)
      return rows.map((row) => ({ when: Number(row.created_at), hash: row.hash }))
    })
  } finally {
    await client.end({ timeout: 5 })
  }
}

const git = async (root, args) =>
  (await execFileAsync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 })).stdout

/** main 历史里同一个 when 的迁移的各个版本，新的在前：[{ tag, sql }]。迁移被改过或后来删掉都能找到。 */
export async function mainMigrations(root, whens) {
  const found = new Map(whens.map((when) => [when, []]))
  const commits = await git(root, ['log', '--format=%H', 'origin/main', '--', MIGRATIONS])
  for (const commit of commits.split('\n').filter(Boolean)) {
    try {
      const journal = JSON.parse(await git(root, ['show', `${commit}:${JOURNAL}`]))
      for (const { when, tag } of journal.entries) {
        const versions = found.get(when)
        if (!versions) continue
        const sql = await git(root, ['show', `${commit}:${MIGRATIONS}/${tag}.sql`])
        if (!versions.some((version) => version.sql === sql)) versions.push({ tag, sql })
      }
    } catch {
      // 这个提交还没有迁移日志，或日志与文件不齐：当它没有，别处也找不到时照样停下
    }
  }
  return found
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

/** 返回退出码。`targetWhens` 为目标提交迁移日志里的 when。 */
export async function checkRollback({ applied, targetWhens, migrations, write = console.error }) {
  let step = '读取生产数据库的迁移记录'
  try {
    const rows = await applied()
    if (!rows.every(({ when, hash }) => Number.isSafeInteger(when) && when > 0 && hash))
      throw new Error('unexpected migration record')
    step = '读取目标提交与 main 历史里的迁移'
    const target = new Set(await targetWhens())
    const newer = rows.filter(({ when }) => !target.has(when))
    if (!newer.length) {
      write(`迁移兼容检查通过：数据库已应用 ${rows.length} 条迁移，目标提交都有`)
      return 0
    }
    const known = await migrations(newer.map(({ when }) => when))
    const problems = []
    for (const { when, hash } of newer) {
      const versions = known.get(when) ?? []
      const match = versions.find(({ sql }) => sha256(sql) === hash)
      if (!versions.length)
        problems.push(
          `数据库里有一条迁移（when ${when}）在 main 历史里找不到，可能是手工或从别的分支应用的`,
        )
      else if (!match)
        problems.push(`迁移 ${versions[0].tag} 在 main 历史里的内容与数据库记录的哈希不一致`)
      else if (!ROLLBACK_SAFE.test(match.sql))
        problems.push(
          `迁移 ${match.tag} 应用时没有声明 -- rollback-safe: <原因>，目标提交的代码可能配合不了现在的数据库`,
        )
      else write(`比目标提交新的迁移 ${match.tag} 已声明兼容旧代码`)
    }
    if (!problems.length) return 0
    for (const problem of problems) write(`::error::${problem}`)
    write(`${STOP}：改为在 main 上向前修复，再对新提交推送 v* 标签。`)
    return 1
  } catch {
    // 驱动与 git 的原始错误可能含主机名、库名或凭据，只写固定文字
    write(`::error::${step}失败，无法确认目标提交与数据库是否兼容。${STOP}；恢复后重跑本次发布。`)
    return 1
  }
}

if (isMain(import.meta.url)) {
  const root = process.cwd()
  process.exitCode = await checkRollback({
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: 发布入口直接执行，不经过 Turbo 缓存。
    applied: () => appliedMigrations({ url: process.env.MIGRATION_DATABASE_URL }),
    targetWhens: () =>
      JSON.parse(readFileSync(join(root, JOURNAL), 'utf8')).entries.map(({ when }) => when),
    migrations: (whens) => mainMigrations(root, whens),
  })
}
