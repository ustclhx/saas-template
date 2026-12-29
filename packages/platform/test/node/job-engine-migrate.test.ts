import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const source = fileURLToPath(new URL('../../src/node/', import.meta.url))

it('经符号链接的目录运行迁移命令时照常执行，缺配置就失败，不会什么都不做就正常退出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'job-engine-migrate-'))
  try {
    const linked = join(dir, 'linked')
    symlinkSync(source, linked)
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', join(linked, 'job-engine-migrate.ts')],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' }, timeout: 60_000 },
    )
    expect(result.status).toBe(1)
    expect(result.stdout + result.stderr).toContain('platform.job_engine.migration_config_missing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60_000)
