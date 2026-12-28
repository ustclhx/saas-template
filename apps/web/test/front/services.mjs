// run.mjs 与 rounds/run.mjs 共用：一次性数据库容器与假密钥，不连外部服务。
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localDirectory, onExit } from '../../scripts/local-site.ts'

const repository = fileURLToPath(new URL('../../../../', import.meta.url))

function docker(...args) {
  // 首次运行要下载镜像，时限放宽
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 300_000 })
  if (result.error?.code === 'ENOENT')
    throw new Error('找不到 docker 命令：这里用它起一次性数据库，请先安装并启动 Docker')
  if (result.error) throw new Error(`docker ${args[0]} 没有完成：${result.error.message}`)
  if (result.status !== 0)
    throw new Error(
      `docker ${args[0]} 失败（${result.signal ?? `退出码 ${result.status}`}）：${result.stderr.trim()}`,
    )
  return result.stdout.trim()
}

/** 起一个只属于本次运行的测试库并跑完迁移，返回应用账号的连接串 */
export async function startDatabase() {
  // 编号由 docker 在建好容器时写入：命令中途被打断也能按编号清理；没有编号就什么都不删
  const idFile = join(localDirectory(), 'container-id')
  const id = () => (existsSync(idFile) ? readFileSync(idFile, 'utf8').trim() : '')
  onExit(() => {
    if (id()) spawnSync('docker', ['rm', '--force', id()], { stdio: 'ignore', timeout: 30_000 })
  })
  // 账号与权限用本地开发同一套初始化脚本；库名须是隔离检查接受的测试库
  docker(
    'run',
    '--detach',
    '--rm',
    '--cidfile',
    idFile,
    '--publish',
    '127.0.0.1::5432',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '--env',
    'POSTGRES_PASSWORD=postgres',
    '--env',
    'POSTGRES_DB=saas_test',
    '--volume',
    `${join(repository, 'infra/local/initdb')}:/docker-entrypoint-initdb.d:ro`,
    'postgres:17',
  )
  const port = docker('port', id(), '5432/tcp').split(':').at(-1)
  // 初始化期间的临时实例只监听 socket，从 TCP 连得上才算就绪
  const ready = ['exec', id(), 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']
  for (let attempt = 0; spawnSync('docker', ready).status !== 0; attempt++) {
    if (attempt > 150) throw new Error('测试数据库没有就绪')
    await new Promise((done) => setTimeout(done, 200))
  }
  const url = (user) => `postgres://${user}:${user}@127.0.0.1:${port}/saas_test`
  process.env.MIGRATION_DATABASE_URL = url('migrator')
  await (await import('@saas/db/test/global-setup')).default()
  return url('app')
}

export const secrets = {
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  PAYMENT_MODE: 'test',
  STRIPE_SECRET_KEY: 'sk_test_offline_only',
  STRIPE_WEBHOOK_SECRET: `whsec_${randomBytes(16).toString('hex')}`,
  R2_ACCOUNT_ID: '0'.repeat(32),
  R2_ACCESS_KEY_ID: 'local',
  R2_SECRET_ACCESS_KEY: 'local',
  AI_TEXT_EGRESS: 'direct',
  OPENAI_API_KEY: 'local',
}
