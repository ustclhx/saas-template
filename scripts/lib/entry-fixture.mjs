import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

/**
 * 发布入口测试用的临时仓库：复制真实脚本（脚本以自身位置定仓库根），按预发形态写配置，
 * 并在 PATH 前放替身命令（gh / git / pnpm），记录实际参数。只用于测试，不触网、不调用 Wrangler。
 *
 * @param {object} options
 * @param {'full' | 'none' | 'half'} options.staging 完整有预发 / 完整无预发 / 只删了预发工作流
 * @param {string[]} options.scripts 要复制的脚本（相对仓库根），含它们的相对 import
 * @param {Record<string, string>} [options.bins] 替身命令名 → sh 脚本正文；参数会先写进日志
 */
export function entryFixture({ staging, scripts, bins = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'entry-fixture-'))
  for (const path of scripts) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    copyFileSync(join(repoRoot, path), join(root, path))
  }
  for (const app of ['web', 'jobs']) {
    const env = { production: { vars: {} } }
    if (staging !== 'none') env.staging = { vars: {} }
    mkdirSync(join(root, 'apps', app), { recursive: true })
    writeFileSync(
      join(root, 'apps', app, 'wrangler.jsonc'),
      `// ${app}\n${JSON.stringify({ env })}\n`,
    )
  }
  mkdirSync(join(root, '.github/workflows'), { recursive: true })
  if (staging === 'full')
    writeFileSync(join(root, '.github/workflows/deploy-staging.yml'), 'name: x\n')
  const bin = join(root, '.bin')
  const log = join(root, '.calls.log')
  mkdirSync(bin)
  writeFileSync(log, '')
  for (const [name, body] of Object.entries(bins)) {
    const file = join(bin, name)
    writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "$ENTRY_LOG"\n${body}\n`)
    chmodSync(file, 0o755)
  }
  return {
    root,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
    run(script, args = [], env = {}) {
      const result = spawnSync(process.execPath, [join(root, script), ...args], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          ...env,
          ENTRY_LOG: log,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
        },
      })
      return { code: result.status, out: `${result.stdout}${result.stderr}` }
    },
  }
}
