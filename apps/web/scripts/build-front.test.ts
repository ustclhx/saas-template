import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { unstable_readConfig } from 'wrangler'
import templateConfig from '../../../template.config.ts'
import { bundleFront, frontDeployConfig, frontSecurity } from './build-front.ts'

const read = (file: string, env?: string) =>
  unstable_readConfig({ config: fileURLToPath(new URL(`../${file}`, import.meta.url)), env })
const environments = [undefined, ...(read('wrangler.front.jsonc').definedEnvironments ?? [])]

describe('前置 Worker 打包', () => {
  it('不带入校验库、数据库与主程序代码', async () => {
    const { metafile } = await bundleFront({
      security: { privatePaths: [] },
      project: {},
      version: 'v',
    })
    const code = Object.entries(metafile.outputs).find(([file]) => file.endsWith('.js'))?.[1]
    const sources = Object.entries(code?.inputs ?? {})
      .filter(([, { bytesInOutput }]) => bytesInOutput > 0)
      .map(([source]) => source)
    expect(sources.join('\n')).toContain('src/front/index.ts')
    expect(sources.join('\n')).not.toMatch(
      /\/(zod|postgres|drizzle-orm|@tanstack|@sentry)[@/]|packages\/db\/|packages\/config\/src\/(?!analytics)|template\.config|front\/config\.project|src\/server\.ts|project-gate/,
    )
  })

  it('产物不留只有 Vite 才提供的 import.meta.env', async () => {
    const { outputFiles } = await bundleFront({
      security: { privatePaths: [] },
      project: {},
      version: 'v',
    })
    const code = outputFiles?.find(({ path }) => path.endsWith('.js'))?.text
    expect(code).toContain('ASSETS')
    expect(code, '在 build-front.ts 的 define 里补上这个值').not.toContain('import.meta.env')
  })

  it('项目钩子的公开配置写进产物', async () => {
    const { outputFiles } = await bundleFront({
      security: { privatePaths: [] },
      project: { site: 'own-site-id' },
      version: 'v',
    })
    const bundle = outputFiles?.find(({ path }) => path.endsWith('.js'))
    expect(bundle?.text).toContain('own-site-id')
  })

  it.each(environments)('环境 %s 的前置转给同一环境的主 Worker', (env) => {
    const front = read('wrangler.front.jsonc', env)
    const config = frontDeployConfig(front, read('wrangler.jsonc', env).name)
    expect(config).toMatchObject({ main: 'index.js', no_bundle: true })
    expect(config.assets.directory).toBe('../client')
    expect(JSON.stringify(config)).not.toContain(fileURLToPath(new URL('../', import.meta.url)))
  })

  it('主 Worker 是另一个环境时停止', () => {
    expect(() => frontDeployConfig(read('wrangler.front.jsonc'), 'web-elsewhere')).toThrow(
      'CLOUDFLARE_ENV',
    )
  })

  it('静态页策略的公开值取自主 Worker 的配置', () => {
    const analytics = { ...templateConfig.analytics, clarityProjectId: 'abc' }
    const config = {
      features: { ...templateConfig.features, analytics: 'plausible' as const },
      analytics,
      i18n: { ...templateConfig.i18n, enabled: true, locales: ['en', 'zh'] as const },
    }
    const vars = {
      R2_ACCOUNT_ID: 'a'.repeat(32),
      PLAUSIBLE_DOMAIN: 'a.example',
      PLAUSIBLE_HOST: 'https://stats.example/path',
      PVUV_SITE: 'site',
    }
    expect(frontSecurity(vars, config)).toEqual({
      r2AccountId: vars.R2_ACCOUNT_ID,
      analyticsOrigin: 'https://stats.example',
      clarity: true,
      pvuv: true,
      privatePaths: expect.arrayContaining(['/app', '/login', '/en/login', '/zh/admin']),
    })
    expect(frontSecurity({}, templateConfig)).toMatchObject({ pvuv: false })
  })
})
