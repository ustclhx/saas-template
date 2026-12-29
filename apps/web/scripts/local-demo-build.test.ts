import { describe, expect, it } from 'vitest'
import templateConfig from '../../../template.config.ts'
import {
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

  it('Worker 配置不带数据库与 jobs 的绑定，变量里有演示标记', () => {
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
      vars: {
        SENTRY_ENVIRONMENT: 'development',
        APP_URL: 'http://localhost:3100',
        LOCAL_DEMO: '1',
      },
    })
  })
})
