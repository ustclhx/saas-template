import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { unstable_readConfig, unstable_startWorker } from 'wrangler'
import { withSecurityHeaders } from '../src/security-headers.ts'
import { STATIC_FILES } from '../src/server/static-files.ts'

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

describe('真实 workerd 按仓库的路由规则与 _headers 应答', () => {
  const root = mkdtempSync(join(tmpdir(), 'asset-headers-'))
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>
  const probe = (pattern: string) => pattern.replace('*', 'probe.bin')
  const get = (url: string) => worker.fetch(`http://localhost${url}`, { redirect: 'manual' })
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, 'public', file)), { recursive: true })
    writeFileSync(join(root, 'public', file), text)
  }

  beforeAll(async () => {
    for (const pattern of STATIC_FILES) write(probe(pattern), 'asset')
    for (const page of ['index', 'zh', 'blog/a b', 'docs/index']) write(`${page}.html`, page)
    write('favicon.ico', 'icon')
    cpSync(path('../public/_headers'), join(root, 'public/_headers'))
    // 与 src/server.ts 相同的查找顺序；其余请求回 worker，读到它就说明交给了页面渲染
    writeFileSync(
      join(root, 'worker.ts'),
      `import { responseBeforeRuntime, staticFileResponse } from ${JSON.stringify(path('../src/server/cloudflare/assets.ts'))}
export default {
  async fetch(request, env) {
    const response = (await staticFileResponse(request, env.ASSETS)) ??
      (await responseBeforeRuntime(request, { env, envValid: true })) ??
      new Response('worker')
    const headers = new Headers(response.headers)
    headers.set('x-via', 'worker')
    return new Response(response.body, { status: response.status, headers })
  },
}`,
    )
    const { assets } = unstable_readConfig({ config: path('../wrangler.jsonc') })
    writeFileSync(
      join(root, 'wrangler.json'),
      JSON.stringify({
        name: 'asset-headers-test',
        main: 'worker.ts',
        compatibility_date: '2026-10-01',
        assets: { ...assets, directory: 'public' },
        // 与生产构建一致：vite build 把它替换为 false
        define: { 'import.meta.env.DEV': 'false' },
      }),
    )
    worker = await unstable_startWorker({
      config: join(root, 'wrangler.json'),
      dev: { server: { port: 0 }, inspector: false, logLevel: 'error', watch: false },
    })
  }, 60_000)

  afterAll(async () => {
    await worker?.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  it.each(STATIC_FILES)('%s：文件存在时由静态层直接返回，缓存与来源策略不变', async (pattern) => {
    const response = await get(probe(pattern))
    expect(await response.text()).toBe('asset')
    expect(response.headers.has('x-via')).toBe(false)
    expect(response.headers.get('Referrer-Policy')).toBe(policy)
    expect(response.headers.get('Cache-Control')).toMatch(/^public, max-age=\d+/)
  })

  it.each([
    ...STATIC_FILES.map((pattern) => pattern.replace('*', 'missing.js')),
    '/assets/missing.css',
    '/assets/missing.txt',
    '/%61ssets/missing.js',
  ])('%s：文件不存在时是不缓存的 404，不渲染页面', async (url) => {
    const response = await get(url)
    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.text()).toBe('Not Found')
  })

  it.each([
    ['/', 'index'],
    ['/zh', 'zh'],
    ['/blog/a%20b', 'blog/a b'],
    ['/docs/', 'docs/index'],
    ['/favicon.ico', 'icon'],
    ['/login', 'worker'],
    ['/probe.txt', 'worker'],
    ['/e2e/missing.ts', 'worker'],
  ])('%s 先到 Worker', async (url, body) => {
    const response = await get(url)
    expect(response.headers.get('x-via')).toBe('worker')
    expect(response.headers.get('Cache-Control') ?? '').not.toMatch(/max-age=[1-9]/)
    expect(await response.text()).toBe(body)
  })

  it.each([
    ['/index.html', '/'],
    ['/index', '/'],
    ['/zh/', '/zh'],
    ['/zh.html?a=1', '/zh?a=1'],
    ['/zh/index', '/zh'],
    ['/zh/index.html', '/zh'],
    ['/zh%2Ehtml', '/zh'],
    ['/%7Ah', '/zh'],
    ['/%2Fzh/', '/zh'],
    ['/docs', '/docs/'],
    ['/docs/index.html', '/docs/'],
    ['/assets/probe%2Ebin', '/assets/probe.bin'],
  ])('%s 跳到规范地址 %s', async (url, location) => {
    const response = await get(url)
    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe(location)
  })
})
