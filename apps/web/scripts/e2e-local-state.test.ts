import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

// e2e 夹具经 `wrangler --local --persist-to .wrangler/state` 写入 R2 素材、清理 KV 缓存（e2e/local-cache.ts），
// 开发服务器只有用默认模式、默认持久化启动时才读同一份本地状态（#743）。
const webDir = fileURLToPath(new URL('../', import.meta.url))

/** 根目录只看本层，e2e 递归到所有子目录（含 staging-acceptance）。 */
function files(dir: string, match: (name: string) => boolean, root = webDir): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return dir === '.' ? [] : files(path, match, root)
    return match(entry.name) ? [path] : []
  })
}

/** 文件里所有启动 vite dev 的命令字符串。 */
function viteDevCommands(source: string) {
  return [...source.matchAll(/(['"`])((?:(?!\1)[^\n])*?\bvite dev\b(?:(?!\1)[^\n])*)\1/g)].map(
    (match) => match[2] ?? '',
  )
}

/** 找出 root 下所有启动 vite dev 的 playwright 配置（根目录本层 + e2e 递归）及其命令。 */
function viteDevConfigs(root: string) {
  const isConfig = (name: string) => name.endsWith('.config.ts')
  const configs = [...files('.', isConfig, root), ...files('e2e', isConfig, root)]
  return configs.flatMap((path) =>
    viteDevCommands(readFileSync(join(root, path), 'utf8')).map((command) => ({ path, command })),
  )
}

const modeFlag = /(^|\s)(--mode|-m)(\s|=|$)/

it('扫描范围覆盖根目录和嵌套多层的配置，带 --mode / -m 的都判为违规', () => {
  const root = mkdtempSync(join(tmpdir(), 'e2e-local-state-'))
  try {
    const write = (path: string, command: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), `export default { webServer: { command: '${command}' } }\n`)
    }
    mkdirSync(join(root, 'e2e'), { recursive: true })
    write('playwright.config.ts', 'pnpm vite dev -m e2e')
    write('e2e/a/one.config.ts', 'pnpm vite dev --mode e2e')
    write('e2e/a/b/two.config.ts', 'pnpm vite dev --mode=e2e')
    write('e2e/a/b/clean.config.ts', 'pnpm vite dev --port 1')
    write('sub/ignored.config.ts', 'pnpm vite dev --mode e2e') // 根目录只看本层
    const found = viteDevConfigs(root)
    expect(found.map((entry) => entry.path).sort()).toEqual(
      [
        'e2e/a/b/clean.config.ts',
        'e2e/a/b/two.config.ts',
        'e2e/a/one.config.ts',
        'playwright.config.ts',
      ].sort(),
    )
    expect(
      found
        .filter(({ command }) => modeFlag.test(command))
        .map((entry) => entry.path)
        .sort(),
    ).toEqual(['e2e/a/b/two.config.ts', 'e2e/a/one.config.ts', 'playwright.config.ts'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it('e2e 开发服务器不改 Vite 模式，也不关闭本地状态持久化', () => {
  const commands = viteDevConfigs(webDir)
  expect(commands.length).toBeGreaterThan(0)
  const viteConfigs = [
    'vite.config.ts',
    ...files('e2e', (name) => name === 'vite.ts' || name.endsWith('.vite.ts')),
  ]
  const violations = [
    ...commands
      .filter(({ command }) => modeFlag.test(command))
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
