/**
 * 预发与生产发布前核对：目标提交的代码能不能配合数据库里已经应用的迁移。每次发布都跑，回退与向旧提交打标签也一样。
 *
 * 直接只读查询 drizzle 的迁移记录，不推断线上跑的是哪个提交：迁移成功而 Worker 没部署、手工部署过、健康接口不通时都准确。
 * 记录表为 drizzle.__drizzle_migrations：created_at 等于迁移日志的 when，hash 是 SQL 文件全文的 SHA-256
 * （drizzle-orm 0.45.3 的 migrator.js 与 pg-core/dialect.js）。
 *
 * 三种情况会停下：
 * - 已应用而目标提交没有的迁移：在 main 历史里找到内容与数据库一致的那一份，它带 `-- rollback-safe: <原因>` 才放行。
 * - 两边都有而内容不同：迁移器只比较时间，会把它们当成同一条。与数据库一致的那一份和目标只差整行注释与空行才放行
 *   （模板会给旧迁移补说明，哈希因此不同），`--> statement-breakpoint` 决定怎么分句，算内容。
 * - 目标有、数据库没有，而时间不晚于最新一条记录：迁移器只执行 when 严格大于最新 created_at 的迁移，它永远不会被执行。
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
  const commits = await git(root, [
    'log',
    '--full-history',
    '--format=%H',
    'origin/main',
    '--',
    MIGRATIONS,
  ])
  const texts = new Map()
  for (const commit of commits.split('\n').filter(Boolean)) {
    try {
      const journal = JSON.parse(await git(root, ['show', `${commit}:${JOURNAL}`]))
      // 一次取出这个提交里各文件的内容编号，同样的内容只读一次
      const tree = await git(root, ['ls-tree', commit, `${MIGRATIONS}/`])
      const blobs = new Map(
        tree.split('\n').map((line) => [line.split('\t')[1], line.split(/\s/)[2]]),
      )
      for (const { when, tag } of journal.entries) {
        const versions = found.get(when)
        if (!versions) continue
        const blob = blobs.get(`${MIGRATIONS}/${tag}.sql`)
        if (!texts.has(blob)) texts.set(blob, await git(root, ['cat-file', 'blob', blob]))
        const sql = texts.get(blob)
        if (!versions.some((version) => version.sql === sql)) versions.push({ tag, sql })
      }
    } catch {
      // 这个提交还没有迁移日志，或日志与文件不齐：当它没有，别处也找不到时照样停下
    }
  }
  return found
}

/** 目标提交检出里的迁移 [{ when, tag, sql }] */
export const targetMigrations = (root) =>
  JSON.parse(readFileSync(join(root, JOURNAL), 'utf8')).entries.map(({ when, tag }) => ({
    when,
    tag,
    sql: readFileSync(join(root, MIGRATIONS, `${tag}.sql`), 'utf8'),
  }))

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

/** 去掉整行注释与空行。drizzle 按 `--> statement-breakpoint` 的文字分句，含它的行都留下。 */
const statements = (sql) =>
  sql
    .split('\n')
    .filter((line) => line.trim() && (!/^\s*--/.test(line) || line.includes('-->')))
    .join('\n')

/** 返回退出码。`target` 给出目标提交迁移日志里的各条 [{ when, tag, sql }]。 */
export async function checkRollback({ applied, target, migrations, write = console.error }) {
  let step = '读取数据库的迁移记录'
  try {
    const rows = await applied()
    if (!rows.every(({ when, hash }) => Number.isSafeInteger(when) && when > 0 && hash))
      throw new Error('unexpected migration record')
    step = '读取目标提交与 main 历史里的迁移'
    const entries = await target()
    const own = new Map(entries.map((entry) => [entry.when, entry]))
    const differing = rows.filter(
      ({ when, hash }) => !own.has(when) || hash !== sha256(own.get(when).sql),
    )
    const known = differing.length ? await migrations(differing.map(({ when }) => when)) : new Map()
    const problems = []
    for (const { when, hash } of differing) {
      const versions = known.get(when) ?? []
      const match = versions.find(({ sql }) => sha256(sql) === hash)
      const mine = own.get(when)
      if (mine) {
        if (match && statements(match.sql) === statements(mine.sql)) continue
        problems.push(
          `迁移 ${mine.tag} 与数据库里已应用的那一份内容不同${match ? `（数据库里的是 ${match.tag}）` : '，数据库里的那一份在 main 历史里也找不到'}。先核对数据库的实际结构与哪一版一致，把这条迁移恢复成那一版，还缺的改动另写一条新迁移`,
        )
      } else if (!versions.length)
        problems.push(
          `数据库里有一条迁移（when ${when}）在 main 历史里找不到，可能是手工或从别的分支应用的。先查明它的来源，把原文和迁移日志补回 main 再发布`,
        )
      else if (!match)
        problems.push(
          `迁移 ${versions[0].tag} 在 main 历史里的内容与数据库记录的哈希不一致。先核对数据库的实际结构与哪一版一致，把那一版原文补回 main 再发布`,
        )
      else if (!ROLLBACK_SAFE.test(match.sql))
        problems.push(
          `迁移 ${match.tag} 应用时没有声明 -- rollback-safe: <原因>，目标提交的代码可能配合不了现在的数据库。改为在 main 上向前修复，再发布新的提交（正式发布要给新提交推送新的 v* 标签）`,
        )
      else write(`比目标提交新的迁移 ${match.tag} 已声明兼容旧代码`)
    }
    const seen = new Set(rows.map(({ when }) => when))
    const latest = Math.max(0, ...seen)
    for (const { when, tag } of entries)
      if (!seen.has(when) && when <= latest)
        problems.push(
          `迁移 ${tag} 还没有应用，而它的 when（${when}）早于数据库最新的记录（${latest}），迁移时会被永远跳过。把它在迁移日志里的 when 改到 ${latest} 之后，再发布新的提交`,
        )
    if (!problems.length) {
      write(`迁移兼容检查通过：数据库已应用 ${rows.length} 条迁移`)
      return 0
    }
    for (const problem of problems) write(`::error::${problem}。`)
    write(`${STOP}。`)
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
    target: () => targetMigrations(root),
    migrations: (whens) => mainMigrations(root, whens),
  })
}
