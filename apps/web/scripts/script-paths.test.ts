// 脚本由 import.meta.url 求目录时必须用 fileURLToPath：URL 的 pathname 是百分号编码的，
// 路径含空格或中文时（如 `/x/含 空格` → `/x/%E5%90%AB%20%E7%A9%BA%E6%A0%BC`）指向不存在的位置。
// 这里把脚本复制到含空格和中文的目录里实际调用或运行，并对照旧写法求得的路径。
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const scripts = fileURLToPath(new URL('.', import.meta.url))
const roots: string[] = []

// 返回 `<临时目录>/含 空格 中文/web`，scripts 下放入指定脚本的副本
function spacedWebRoot(files: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'script-paths-'))
  roots.push(root)
  const web = join(root, '含 空格 中文', 'web')
  mkdirSync(join(web, 'scripts'), { recursive: true })
  for (const file of files) copyFileSync(join(scripts, file), join(web, 'scripts', file))
  return web
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('脚本目录在含空格与中文的路径下', () => {
  it('prerender-env.ts 的默认根目录找到 .dev.vars.example', async () => {
    const web = spacedWebRoot(['prerender-env.ts'])
    // prerender-env.ts 用 Wrangler 解析变量
    symlinkSync(join(scripts, '../node_modules'), join(web, 'node_modules'))
    writeFileSync(join(web, '.dev.vars.example'), 'APP_URL=http://localhost:3000\n')
    const module = pathToFileURL(join(web, 'scripts', 'prerender-env.ts'))
    // 旧写法求得的目录不存在
    expect(existsSync(join(new URL('..', module).pathname, '.dev.vars.example'))).toBe(false)
    const { fallbackDevVars } = (await import(module.href)) as typeof import('./prerender-env.ts')
    expect(fallbackDevVars()).toContain('APP_URL=')
  })

  it('inline-critical-css.mjs 读到 dist 下的构建配置', () => {
    const web = spacedWebRoot([
      'inline-critical-css.mjs',
      'local-demo-build.mjs',
      'critical-css.project.mjs',
      'marketing-html.mjs',
    ])
    symlinkSync(join(scripts, '../node_modules'), join(web, 'node_modules'))
    mkdirSync(join(web, 'dist/.build'), { recursive: true })
    writeFileSync(join(web, 'dist/.build/marketing-performance.json'), '{"prerender":false}')
    const script = join(web, 'scripts', 'inline-critical-css.mjs')
    // 旧写法求得的 dist 不存在：读不到「未启用预渲染」，会按默认值去读不存在的 dist/client 而失败
    expect(existsSync(new URL('../dist/', pathToFileURL(script)).pathname)).toBe(false)
    const result = spawnSync(process.execPath, [script], { cwd: web, encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('本次构建未启用营销预渲染')
  })
})
