import { execFileSync } from 'node:child_process'

/**
 * 删除本地开发服务器 CACHE 绑定里的一个 key。夹具与开发服务器共用 .wrangler/state 下的本地状态
 * （R2 素材、KV 缓存），开发服务器必须保持默认的状态持久化，夹具写入和清理才能被它读到。
 */
export function deleteLocalCacheKey(key: string, timeout = 90_000) {
  execFileSync(
    'pnpm',
    [
      'exec',
      'wrangler',
      'kv',
      'key',
      'delete',
      key,
      '--config',
      'wrangler.jsonc',
      '--binding',
      'CACHE',
      '--local',
      '--persist-to',
      '.wrangler/state',
    ],
    { cwd: new URL('../', import.meta.url), timeout, stdio: ['ignore', 'ignore', 'inherit'] },
  )
}
