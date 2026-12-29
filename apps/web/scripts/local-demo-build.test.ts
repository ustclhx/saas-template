import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import templateConfig from '../../../template.config.ts'
import {
  demoBuildCleanup,
  demoTemplateConfig,
  demoWorkerConfig,
  localDemoUrl,
  webOutput,
} from './local-demo-build.mjs'

const demo = { LOCAL_DEMO: '1', WEB_PORT: '3100' }

describe('本地演示的构建设置', () => {
  it('没有演示标记时地址为 null，产物目录不变', () => {
    expect(localDemoUrl({})).toBeNull()
    expect(webOutput('cloudflare', {})).toBe('dist')
    expect(webOutput('node', {})).toBe('.output')
  })

  it('演示产物写到另外的目录', () => {
    expect(localDemoUrl(demo)).toBe('http://localhost:3100')
    expect(webOutput('cloudflare', demo)).toBe('.wrangler/local-demo/cloudflare')
    expect(webOutput('node', demo)).toBe('.wrangler/local-demo/node')
  })

  it.each([
    { CI: 'true' },
    { CLOUDFLARE_ENV: 'production' },
    { WRANGLER_DEPLOY_CONFIG: 'wrangler.deploy.json' },
  ])('CI 与指定了部署环境的构建带演示标记时失败：%o', (env) => {
    expect(() => localDemoUrl({ ...demo, ...env })).toThrow(Object.keys(env)[0])
  })

  it('统计与人机验证关闭，其余配置不变', () => {
    const config = {
      ...templateConfig,
      analytics: { ...templateConfig.analytics, clarityProjectId: 'abc', pvuvSite: 'site' },
    }
    const result = demoTemplateConfig(config)
    expect(result.features.analytics).toBe(false)
    expect(result.auth.turnstile).toBe(false)
    expect(new Set(Object.values(result.analytics))).toEqual(new Set(['']))
    expect({ ...result, features: 0, analytics: 0, auth: 0 }).toEqual({
      ...config,
      features: 0,
      analytics: 0,
      auth: 0,
    })
  })

  it('Worker 配置不带数据库与 jobs 的绑定，变量里没有运行条件，账号无效、发布不了', () => {
    const config: Record<string, unknown> = {
      name: 'web',
      ai: {},
      hyperdrive: [{}],
      queues: {},
      workflows: [{}],
      vars: { TURNSTILE_SITE_KEY: 'key' },
    }
    demoWorkerConfig(config, 'http://localhost:3100')
    expect(config).toEqual({
      name: 'web',
      hyperdrive: [],
      workflows: [],
      queues: { producers: [], consumers: [] },
      vars: { APP_URL: 'http://localhost:3100' },
      account_id: 'local-demo',
    })
  })

  it.each([
    ['原来没有', null, null],
    ['指向正式产物', '../../dist/server/wrangler.json', '../../dist/server/wrangler.json'],
    ['上次中断留下的演示产物', '../local-demo/cloudflare/server/wrangler.json', null],
  ])('收尾删掉构建期的配置与运行条件，部署指向恢复原样：%s', (_, before, after) => {
    const root = mkdtempSync(join(tmpdir(), 'local-demo-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const pointer = join(root, '.wrangler/deploy/config.json')
    const output = join(root, '.wrangler/local-demo/cloudflare')
    for (const path of ['.wrangler/deploy', '.wrangler/local-demo/cloudflare/server'])
      mkdirSync(join(root, path), { recursive: true })
    if (before) writeFileSync(pointer, before)
    const clean = demoBuildCleanup(root)
    writeFileSync(pointer, '../local-demo/cloudflare/server/wrangler.json')
    for (const file of ['wrangler.json', '.dev.vars', 'index.js'])
      writeFileSync(join(output, 'server', file), '')
    clean()
    expect(existsSync(pointer) ? readFileSync(pointer, 'utf8') : null).toBe(after)
    expect(existsSync(join(output, 'server/wrangler.json'))).toBe(false)
    expect(existsSync(join(output, 'server/.dev.vars'))).toBe(false)
    expect(existsSync(join(output, 'server/index.js'))).toBe(true)
  })
})
