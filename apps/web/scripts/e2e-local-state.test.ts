import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

// e2e 夹具经 `wrangler --local --persist-to .wrangler/state` 写入 R2 素材、清理 KV 缓存（e2e/local-cache.ts），
// 开发服务器只有用默认模式、默认持久化启动时才读同一份本地状态（#743）。
const webDir = fileURLToPath(new URL('../', import.meta.url))

/** 根目录只看本层，e2e 递归到所有子目录（含 staging-acceptance）。 */
function files(dir: string, match: (name: string) => boolean): string[] {
  return readdirSync(join(webDir, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return dir === '.' ? [] : files(path, match)
    return match(entry.name) ? [path] : []
  })
}

/** 文件里所有启动 vite dev 的命令字符串。 */
function viteDevCommands(source: string) {
  return [...source.matchAll(/(['"`])((?:(?!\1)[^\n])*?\bvite dev\b(?:(?!\1)[^\n])*)\1/g)].map(
    (match) => match[2] ?? '',
  )
}

it('e2e 开发服务器不改 Vite 模式，也不关闭本地状态持久化', () => {
  const isConfig = (name: string) => name.endsWith('.config.ts')
  const configs = [...files('.', isConfig), ...files('e2e', isConfig)]
  const commands = configs.flatMap((path) =>
    viteDevCommands(readFileSync(join(webDir, path), 'utf8')).map((command) => ({ path, command })),
  )
  const viteConfigs = [
    'vite.config.ts',
    ...files('e2e', (name) => name === 'vite.ts' || name.endsWith('.vite.ts')),
  ]
  // 凡是字符串里出现 `vite dev` 的配置都必须被扫到，扫描范围漏掉时这里先失败；
  // 不写死 staging-acceptance 的路径：生成器会在衍生项目里删掉这个目录。
  const mentioning = configs.filter((path) =>
    /['"`][^'"`\n]*\bvite dev\b/.test(readFileSync(join(webDir, path), 'utf8')),
  )
  expect(mentioning.length).toBeGreaterThan(0)
  expect(commands.map((entry) => entry.path)).toEqual(expect.arrayContaining(mentioning))
  const violations = [
    ...commands
      .filter(({ command }) => /(^|\s)(--mode|-m)(\s|=|$)/.test(command))
      .map(
        ({ path }) =>
          `${path}: 开发服务器命令去掉 --mode / -m；要清掉上次运行的缓存，在 globalSetup 里用 deleteLocalCacheKey`,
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
