import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseAuthEnv } from '@saas/auth'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unstable_getVarsForDev } from 'wrangler'
import { templateConfig } from '../src/server/template-config.ts'
import { fallbackDevVars, mergeDevVars, prerenderEnvFallback } from './prerender-env.ts'

const roots: string[] = []
function root(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'prerender-env-'))
  roots.push(dir)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  return dir
}

/** 按 preview 的读法（Wrangler 读 dist/server/.dev.vars）解析生成的变量 */
function asPreview(source: string | null): Record<string, string> {
  const dir = root({ '.dev.vars': source ?? '' })
  const loaded = unstable_getVarsForDev(join(dir, 'wrangler.json'), undefined, {}, undefined, true)
  return Object.fromEntries(
    Object.entries(loaded).map(([key, binding]) => [
      key,
      String((binding as { value: unknown }).value),
    ]),
  )
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('fallbackDevVars', () => {
  const example =
    'APP_URL=http://localhost:3000\nBETTER_AUTH_SECRET=\nSITE_TOKEN=\nGOOGLE_CLIENT_SECRET=fake\n'

  it('没有示例文件时返回 null', () => {
    expect(fallbackDevVars(root({}))).toBeNull()
  })

  it('补全预渲染需要的空认证值和密钥，保留其他示例值', () => {
    vi.stubEnv('APP_URL', '')
    const generatedExample =
      `${example}GOOGLE_CLIENT_ID=\nGITHUB_CLIENT_ID=\nTURNSTILE_SITE_KEY=\nTURNSTILE_SECRET_KEY=\n` +
      'EMAIL_FROM=\n'
    const vars = asPreview(fallbackDevVars(root({ '.dev.vars.example': generatedExample })))
    expect(vars.BETTER_AUTH_SECRET?.length).toBeGreaterThanOrEqual(40)
    expect(vars.SITE_TOKEN?.length).toBeGreaterThanOrEqual(40)
    expect(vars.GOOGLE_CLIENT_SECRET).toBe('fake')
    expect(vars.GOOGLE_CLIENT_ID).toMatch(/\S+/)
    expect(vars.GITHUB_CLIENT_ID).toMatch(/\S+/)
    expect(vars.TURNSTILE_SITE_KEY).toMatch(/\S+/)
    expect(vars.TURNSTILE_SECRET_KEY).toMatch(/\S+/)
    expect(vars.EMAIL_FROM).toBe('')
    expect(vars.APP_URL).toBe('http://localhost:3000')
  })

  it('本地非空值优先，空值不覆盖示例值，APP_URL 环境变量最后覆盖', () => {
    vi.stubEnv('APP_URL', 'https://ci.example')
    const vars = asPreview(
      fallbackDevVars(
        root({
          '.dev.vars.example': example,
          '.dev.vars': 'SITE_TOKEN=local\nPROJECT_ONLY=1\nBETTER_AUTH_SECRET=""\n',
        }),
      ),
    )
    expect(vars.SITE_TOKEN).toBe('local')
    expect(vars.PROJECT_ONLY).toBe('1')
    expect(vars.BETTER_AUTH_SECRET?.length).toBeGreaterThanOrEqual(40)
    expect(vars.APP_URL).toBe('https://ci.example')
  })

  it('行尾注释的空值按空值补齐，多行值原样保留', () => {
    vi.stubEnv('APP_URL', '')
    const key = '-----BEGIN KEY-----\nline-2\n-----END KEY-----'
    const vars = asPreview(
      fallbackDevVars(
        root({
          '.dev.vars.example': 'BETTER_AUTH_SECRET= # 至少 32 个字符\nSITE_TOKEN=\n',
          '.dev.vars': `SITE_TOKEN= # 本地未填\nPRIVATE_KEY="${key}"\n`,
        }),
      ),
    )
    expect(vars.BETTER_AUTH_SECRET?.length).toBeGreaterThanOrEqual(40)
    expect(vars.SITE_TOKEN?.length).toBeGreaterThanOrEqual(40)
    expect(vars.PRIVATE_KEY).toBe(key)
  })

  it('按 CLOUDFLARE_ENV 选中 .dev.vars.<env> 时不混入通用 .dev.vars', () => {
    vi.stubEnv('APP_URL', '')
    vi.stubEnv('CLOUDFLARE_ENV', 'production')
    const vars = asPreview(
      fallbackDevVars(
        root({
          '.dev.vars.example': example,
          '.dev.vars.production': 'SITE_TOKEN=prod\n',
          '.dev.vars': 'SITE_TOKEN=generic\nGENERIC_ONLY=1\n',
        }),
      ),
    )
    expect(vars.SITE_TOKEN).toBe('prod')
    expect(vars.GENERIC_ONLY).toBeUndefined()
  })
})

describe('prerenderEnvFallback', () => {
  const realExample = readFileSync(
    fileURLToPath(new URL('../.dev.vars.example', import.meta.url)),
    'utf8',
  )
  // 本地支付同步（scripts/local-payment-env.mjs）在没有认证 .dev.vars 的工作区只写支付五项
  const paymentOnly =
    '# BEGIN managed local payment env\nSTRIPE_SECRET_KEY=""\nPAYPAL_CLIENT_ID=""\n# END managed local payment env\n'

  function preview(local: string | undefined) {
    const files: Record<string, string> = { '.dev.vars.example': realExample }
    if (local !== undefined) files['.dev.vars'] = local
    // Cloudflare 插件发现本地变量时先生成的那份（内容不影响结果：以同一本地来源重新生成）
    const bundle: Record<string, unknown> =
      local === undefined
        ? {}
        : { '.dev.vars': { type: 'asset', source: "STRIPE_SECRET_KEY=''\n" } }
    const emitted: { source: string }[] = []
    const hook = prerenderEnvFallback(root(files)).generateBundle as (
      this: unknown,
      options: unknown,
      bundle: unknown,
    ) => void
    hook.call({ emitFile: (file: { source: string }) => emitted.push(file) }, {}, bundle)
    const asset = bundle['.dev.vars'] as { source: string } | undefined
    return asPreview(asset?.source ?? emitted[0]?.source ?? null)
  }

  it.each([
    ['没有本地变量', undefined],
    ['本地只有支付项', paymentOnly],
    ['本地认证密钥为空', "BETTER_AUTH_SECRET=''\nGOOGLE_CLIENT_ID= # 未填\n"],
  ])('%s时 preview 变量仍通过认证启动校验（预渲染首页不 500）', (_name, local) => {
    vi.stubEnv('APP_URL', '')
    const vars = preview(local)
    // APP_URL 在 preview 中来自 wrangler 配置的 vars
    expect(() =>
      parseAuthEnv({ APP_URL: 'http://localhost:3000', ...vars }, templateConfig),
    ).not.toThrow()
  })
})

describe('mergeDevVars', () => {
  it('已有键原位替换、新键追加，忽略注释与空行', () => {
    expect(mergeDevVars('# a\nA=1\nB=2', '# x\n\nB=3\nC=$4\n')).toBe('# a\nA=1\nB=3\nC=$4\n')
  })

  it('每个键仅保留最后的赋值，覆盖项优先于基础内容', () => {
    const base = 'A=first\r\nSITE_TOKEN=generated\r\n# 保留注释\r\nA=last\r\nSITE_TOKEN=old\r\n'
    const overrides = 'SITE_TOKEN=\nNEW=first\nNEW=last\n'
    expect(mergeDevVars(base, overrides)).toBe(
      'A=last\r\nSITE_TOKEN=\r\n# 保留注释\r\nNEW=last\r\n',
    )
  })
})
