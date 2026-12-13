import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

// e2e 夹具经 `wrangler --local --persist-to .wrangler/state` 写入 R2 素材、清理 KV 缓存（e2e/local-cache.ts），
// 开发服务器只有用默认模式、默认持久化启动时才读同一份本地状态（#743）。
const webDir = fileURLToPath(new URL('../', import.meta.url))

function files(dir: string, match: (name: string) => boolean): string[] {
  return readdirSync(join(webDir, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return dir === 'e2e' ? files(path, match) : []
    return match(entry.name) ? [path] : []
  })
}

it('e2e 开发服务器不改 Vite 模式，也不关闭本地状态持久化', () => {
  const playwrightConfigs = files('.', (name) => /^playwright.*\.config\.ts$/.test(name))
  const viteConfigs = [
    'vite.config.ts',
    ...files('e2e', (name) => name === 'vite.ts' || name.endsWith('.vite.ts')),
  ]
  expect(playwrightConfigs.length).toBeGreaterThan(1)
  const violations = [
    ...playwrightConfigs
      .filter((path) => /vite dev[^\n'`]*--mode/.test(readFileSync(join(webDir, path), 'utf8')))
      .map(
        (path) =>
          `${path}: 开发服务器命令去掉 --mode；要清掉上次运行的缓存，在 globalSetup 里用 deleteLocalCacheKey`,
      ),
    ...viteConfigs
      .filter((path) => readFileSync(join(webDir, path), 'utf8').includes('persistState'))
      .map(
        (path) =>
          `${path}: 不设置 Cloudflare 插件的 persistState，夹具写入的本地状态要被开发服务器读到`,
      ),
  ]
  expect(violations).toEqual([])
})
