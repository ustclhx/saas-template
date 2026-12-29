import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEMO_MARKER, demoFiles } from './check-demo-artifact.mjs'

const script = fileURLToPath(new URL('./check-demo-artifact.mjs', import.meta.url))
let directory: string
const write = (path: string, text: string) => {
  mkdirSync(join(directory, path, '..'), { recursive: true })
  writeFileSync(join(directory, path), text)
}
const run = () => spawnSync(process.execPath, [script, directory], { encoding: 'utf8' })

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'demo-artifact-'))
  write('client/assets/index.js', 'export const ready = true')
  write('server/wrangler.json', JSON.stringify({ vars: { APP_URL: 'https://example.com' } }))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

describe('产物里的本地演示标记', () => {
  it('正式产物通过；源码映射里有演示源码不算', () => {
    write(
      'server/index.js.map',
      JSON.stringify({ sources: ['a.ts'], mappings: 'AAAA', sourcesContent: [DEMO_MARKER] }),
    )
    expect(run().status).toBe(0)
  })

  it('服务端、浏览器脚本或 Worker 配置带标记时失败，并列出文件', () => {
    write('server/index.js', `const cookie = "${DEMO_MARKER}"`)
    write('client/assets/login.js', `jsx("div", { "data-local-demo": "${DEMO_MARKER}" })`)
    write('server/wrangler.json', JSON.stringify({ vars: { LOCAL_DEMO: '1' } }))
    expect(demoFiles(directory).sort()).toEqual([
      'client/assets/login.js',
      'server/index.js',
      'server/wrangler.json',
    ])
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('server/index.js')
  })

  it('没有标记，但源码映射里还有演示专用模块时也失败', () => {
    const map = { sources: ['../../src/server/demo-guard.ts'] }
    write('server/index.js.map', JSON.stringify({ ...map, mappings: 'AAAA' }))
    // 只列在来源里、代码已被删掉的不算
    write('server/other.js.map', JSON.stringify({ ...map, mappings: '' }))
    expect(demoFiles(directory)).toEqual(['server/index.js.map'])
  })

  it('检查认的标记就是演示代码里写的那个', () => {
    for (const file of [
      '../src/server/demo-runtime.ts',
      '../src/features/auth/auth-layout.tsx',
      '../src/features/growth/forms.tsx',
    ])
      expect(readFileSync(new URL(file, import.meta.url), 'utf8')).toContain(DEMO_MARKER)
  })
})
