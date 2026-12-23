import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { unstable_readConfig, unstable_startWorker } from 'wrangler'
import { withSecurityHeaders } from '../src/security-headers.ts'

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))
const policy = withSecurityHeaders({}, { https: true }).get('Referrer-Policy')

it('来源策略只在 /* 规则里写一次：命中多条规则时同名头会拼接成无效值', () => {
  let rule = ''
  const found: string[][] = []
  for (const line of readFileSync(path('../public/_headers'), 'utf8').split('\n')) {
    if (/^[^\s#]/.test(line)) rule = line.trim()
    const value = line.match(/^\s+Referrer-Policy:\s*(.*)/i)?.[1]
    if (value) found.push([rule, value.trim()])
  }
  expect(found, 'public/_headers 只在 /* 下写 Referrer-Policy').toEqual([['/*', policy]])
})

it('wrangler.jsonc 里每个不经 Worker 的路径，静态资源层直接返回时都带来源策略与原有缓存头', async () => {
  const { assets } = unstable_readConfig({ config: path('../wrangler.jsonc') })
  const rules = assets?.run_worker_first
  if (!Array.isArray(rules)) throw new Error('wrangler.jsonc 没有 assets.run_worker_first 列表')
  const files = rules.filter((rule) => rule.startsWith('!')).map((rule) => rule.slice(1, -1))
  expect(files).toContain('/assets/')
  const root = mkdtempSync(join(tmpdir(), 'asset-headers-'))
  try {
    // 用真实规则和占位文件启动 workerd；Worker 只回 worker，读到文件内容就说明没有经过它
    for (const dir of files) {
      const file = join(root, 'public', dir, 'probe.txt')
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, 'asset')
    }
    cpSync(path('../public/_headers'), join(root, 'public/_headers'))
    writeFileSync(join(root, 'worker.js'), 'export default { fetch: () => new Response("worker") }')
    writeFileSync(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'asset-headers-test',
        main: 'worker.js',
        compatibility_date: '2026-10-01',
        assets: { directory: 'public', binding: 'ASSETS', run_worker_first: rules },
      }),
    )
    const worker = await unstable_startWorker({
      config: join(root, 'wrangler.json'),
      dev: { server: { port: 0 }, inspector: false, logLevel: 'error', watch: false },
    })
    try {
      const get = (url: string) => worker.fetch(`http://localhost${url}`)
      expect(await (await get('/probe.txt')).text()).toBe('worker')
      for (const dir of files) {
        const response = await get(`${dir}probe.txt`)
        expect(await response.text(), dir).toBe('asset')
        expect(response.headers.get('Referrer-Policy'), dir).toBe(policy)
        if (dir !== '/e2e/')
          expect(response.headers.get('Cache-Control'), dir).toMatch(/^public, max-age=\d+/)
      }
    } finally {
      await worker.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)
