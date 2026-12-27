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

  it('插件选中的非空值优先，空值不覆盖示例值，APP_URL 环境变量最后覆盖', () => {
    vi.stubEnv('APP_URL', 'https://ci.example')
    const vars = asPreview(
      fallbackDevVars(
        root({ '.dev.vars.example': example }),
        "SITE_TOKEN='local'\nPROJECT_ONLY='1'\nBETTER_AUTH_SECRET=''\n",
      ),
    )
    expect(vars.SITE_TOKEN).toBe('local')
    expect(vars.PROJECT_ONLY).toBe('1')
    expect(vars.BETTER_AUTH_SECRET?.length).toBeGreaterThanOrEqual(40)
    expect(vars.APP_URL).toBe('https://ci.example')
  })

  it('APP_URL 例外：插件选中值与进程值都非空时进程值优先，进程未设置时用插件选中值', () => {
    const dir = root({ '.dev.vars.example': example })
    const selected = "APP_URL='https://staging.from-dev-vars.example'\n"
    vi.stubEnv('APP_URL', 'https://build.example')
    expect(asPreview(fallbackDevVars(dir, selected)).APP_URL).toBe('https://build.example')
    vi.stubEnv('APP_URL', '')
    expect(asPreview(fallbackDevVars(dir, selected)).APP_URL).toBe(
      'https://staging.from-dev-vars.example',
    )
  })

  it('行尾注释的空值按空值补齐，多行值原样保留', () => {
    vi.stubEnv('APP_URL', '')
    const key = '-----BEGIN KEY-----\nline-2\n-----END KEY-----'
    const vars = asPreview(
      fallbackDevVars(
        root({ '.dev.vars.example': 'BETTER_AUTH_SECRET= # 至少 32 个字符\nSITE_TOKEN=\n' }),
        `SITE_TOKEN= # 本地未填\nPRIVATE_KEY="${key}"\n`,
      ),
    )
    expect(vars.BETTER_AUTH_SECRET?.length).toBeGreaterThanOrEqual(40)
    expect(vars.SITE_TOKEN?.length).toBeGreaterThanOrEqual(40)
    expect(vars.PRIVATE_KEY).toBe(key)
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

  /** copied：Cloudflare 插件生成的变量（它实际选中的本地变量）；undefined 表示插件没有生成 */
  function preview(
    copied: string | undefined,
    files: Record<string, string> = {},
    vars?: Record<string, string>,
  ) {
    const bundle: Record<string, unknown> = {
      ...(copied !== undefined && { '.dev.vars': { type: 'asset', source: copied } }),
      ...(vars && { 'wrangler.json': { type: 'asset', source: JSON.stringify({ vars }) } }),
    }
    const emitted: { source: string }[] = []
    const hook = prerenderEnvFallback(root({ '.dev.vars.example': realExample, ...files }))
      .generateBundle as (this: unknown, options: unknown, bundle: unknown) => void
    hook.call({ emitFile: (file: { source: string }) => emitted.push(file) }, {}, bundle)
    const asset = bundle['.dev.vars'] as { source: string } | undefined
    return asPreview(asset?.source ?? emitted[0]?.source ?? null)
  }

  it('以插件生成的变量为唯一本地来源，不重新读取工作区的 .dev.vars', () => {
    vi.stubEnv('APP_URL', '')
    // 插件按备用配置目录、CLOUDFLARE_ENV 或 secrets 声明选中的值，与 apps/web/.dev.vars 不同
    const vars = preview("SITE_TOKEN='selected'\n", {
      '.dev.vars': 'SITE_TOKEN=generic\nGENERIC_ONLY=1\n',
    })
    expect(vars.SITE_TOKEN).toBe('selected')
    expect(vars.GENERIC_ONLY).toBeUndefined()
    expect(vars.BETTER_AUTH_SECRET?.length).toBeGreaterThanOrEqual(40)
  })

  it('人机验证的公开 key 以所选环境的配置为准，本地变量与示例都不覆盖；配置没写时才补', () => {
    const local = "TURNSTILE_SITE_KEY='local-key'\nTURNSTILE_SECRET_KEY='local-secret'\n"
    const vars = preview(local, {}, { TURNSTILE_SITE_KEY: 'production-key' })
    expect(vars).not.toHaveProperty('TURNSTILE_SITE_KEY')
    expect(vars.TURNSTILE_SECRET_KEY).toBe('local-secret')
    expect(preview(local, {}, { TURNSTILE_SITE_KEY: '' }).TURNSTILE_SITE_KEY).toBe('local-key')
  })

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
  it('按键合并，覆盖项优先，新键追加', () => {
    const merged = asPreview(mergeDevVars('# a\nA=1\nB=2', '# x\n\nB=3\nC=4\n'))
    expect(merged).toEqual({ A: '1', B: '3', C: '4' })
  })

  it('多行值整体替换，不残留旧值的续行', () => {
    const merged = asPreview(mergeDevVars('KEY="one\nPART=two"\nA=1\n', 'KEY=new\n'))
    expect(merged).toEqual({ KEY: 'new', A: '1' })
  })
})
