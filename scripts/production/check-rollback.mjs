/**
 * 手动发布（含回退）前核对数据库迁移能否兼容：线上正在运行的每个提交相对目标提交新增的迁移，都必须声明 rollback-safe。
 *
 * 线上运行的是哪个提交，取自 Cloudflare 的部署记录，不读公开健康接口：需要回退时它往往正返回 502 或 503。
 * 流水线上传 jobs 与主 Worker 时都把完整提交写进版本说明（wrangler deploy --message）。两个都读：发布停在半路时
 * 它们可能是不同的提交，要逐个核对。前置 Worker 不访问数据库，不读。
 * 提交还必须在 main 的历史上；读不到或对不上就停，不猜。
 *
 * 用法：在目标提交的检出里运行 node check-rollback.mjs <目标提交>，凭据读 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID。
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createCloudflareApi } from '../deploy/cloudflare-api.mjs'
import { errorText, ReleaseBlocked } from '../deploy/release-target.mjs'
import { isMain } from '../lib/is-main.mjs'
import { parseJsonc } from './check-wrangler-envs.mjs'
import { isOnMainViaGit } from './release-policy.mjs'

const execFileAsync = promisify(execFile)
const fullSha = /^[0-9a-f]{40}$/
const FORWARD = '改为推送新的 v* 标签向前修复'

/**
 * 某个 Worker 线上版本的提交。改密钥也会产生并部署一个新版本
 * （https://developers.cloudflare.com/workers/configuration/secrets/ ，2026-12-24 核对），它的说明里没有提交：
 * 这时往前找最近一个写了提交的版本，代码哈希相同才采用。
 */
export async function runningCommit(api, worker) {
  const deployments = await api.recentDeployments(worker)
  const active = deployments[0]?.versions ?? []
  if (active.length !== 1 || active[0].percentage !== 100)
    throw new ReleaseBlocked(
      `${worker} ${active.length ? '有多个版本在分流' : '还没有部署'}，无法确定线上是哪个提交；${FORWARD}`,
    )
  const current = active[0].versionId
  const versions = deployments.flatMap((item) => item.versions.map(({ versionId }) => versionId))
  for (const versionId of new Set(versions)) {
    const commit = await api.versionMessage(worker, versionId)
    if (!fullSha.test(commit ?? '')) continue
    if (versionId === current) return commit
    const [running, recorded] = await Promise.all([
      api.versionCodeHash(worker, current),
      api.versionCodeHash(worker, versionId),
    ])
    if (running === recorded) return commit
    break
  }
  throw new ReleaseBlocked(
    `${worker} 线上版本的部署记录里没有对应的提交，可能不是由发布流水线部署的；${FORWARD}`,
  )
}

export async function checkRollback(
  target,
  { runningCommits, isReleased, isAncestor, addedMigrations, migrationSql, write = console.error },
) {
  try {
    if (!fullSha.test(target ?? '')) {
      write('rollback check: target must be a full commit SHA')
      return 1
    }
    for (const current of new Set(await runningCommits())) {
      if (!fullSha.test(current ?? '') || !(await isReleased(current)))
        throw new ReleaseBlocked(`线上版本记录的提交不在 main 的历史上；${FORWARD}`)
      write(`rollback check: production is running ${current}`)
      if (target === current || (await isAncestor(current, target))) {
        write('rollback check: same version or forward release')
        continue
      }
      if (!(await isAncestor(target, current))) {
        write('rollback check: versions have divergent history; use a forward fix')
        return 1
      }
      const files = await addedMigrations(target, current)
      for (const file of files) {
        // 声明必须来自已运行版本，不能用目标 tag 或后补注释冒充已部署的兼容约定。
        const sql = await migrationSql(current, file)
        if (!/^\s*-- rollback-safe:[ \t]*\S[^\r\n]*$/m.test(sql)) {
          write(`rollback check: ${file} lacks -- rollback-safe: <reason>; use a forward fix`)
          return 1
        }
        write(`rollback check: compatible migration ${file}`)
      }
      write(`rollback check: ${files.length} newer migrations are compatible`)
    }
    return 0
  } catch (error) {
    // git 的原始错误可能含地址或凭据；errorText 只放行自己拼的文字与脱敏后的接口错误
    write(`rollback check: ${errorText(error)}`)
    write(
      'rollback check: cannot verify production version or migration history; use a forward fix',
    )
    return 1
  }
}

async function git(args) {
  return (await execFileAsync('git', args)).stdout.trim()
}

async function isAncestor(a, b) {
  try {
    await git(['merge-base', '--is-ancestor', a, b])
    return true
  } catch (error) {
    if (error.code === 1) return false
    throw error
  }
}

function productionWorkers(root) {
  return ['jobs', 'web'].map((app) => {
    const path = `apps/${app}/wrangler.jsonc`
    const name = parseJsonc(readFileSync(join(root, path), 'utf8')).env?.production?.name
    if (!name) throw new ReleaseBlocked(`${path} 的 env.production 没有 name`)
    return name
  })
}

if (isMain(import.meta.url)) {
  process.exitCode = await checkRollback(process.argv[2], {
    runningCommits: async () => {
      const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId } = process.env
      if (!token || !accountId)
        throw new ReleaseBlocked('需要 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID')
      const api = createCloudflareApi({ token, accountId })
      return Promise.all(
        productionWorkers(process.cwd()).map((worker) => runningCommit(api, worker)),
      )
    },
    isReleased: isOnMainViaGit,
    isAncestor,
    addedMigrations: async (target, current) => {
      const files = await git([
        'diff',
        '--name-only',
        '--diff-filter=A',
        target,
        current,
        '--',
        'packages/db/migrations/*.sql',
      ])
      return files ? files.split('\n') : []
    },
    migrationSql: (current, file) => git(['show', `${current}:${file}`]),
  })
}
