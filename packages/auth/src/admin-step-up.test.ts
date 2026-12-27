import { defineTemplateConfig } from '@saas/config'
import { describe, expect, it } from 'vitest'
import { isRescueEnabled, parseBootstrapEmails } from './admin-step-up.ts'
import { parseAuthEnv } from './env.ts'

// 自托管的 Compose 总会传入这两个变量，没填时是空字符串，必须与没设置一样。
describe('救援开关与引导名单留空', () => {
  it.each([undefined, '', ' ', '0', 'false', 'off'])('救援开关为 %j 时关闭', (value) => {
    expect(isRescueEnabled(value)).toBe(false)
  })

  it.each(['1', 'true', 'TRUE'])('救援开关为 %j 时开启', (value) => {
    expect(isRescueEnabled(value)).toBe(true)
  })

  it.each([undefined, '', ' , , '])('引导名单为 %j 时没有任何人', (value) => {
    expect(parseBootstrapEmails(value).size).toBe(0)
  })

  it('认证环境校验接受空值', () => {
    const config = defineTemplateConfig({
      app: { name: 'Test', url: 'https://example.com', supportEmail: 'test@example.com' },
      auth: { oauth: [], turnstile: false },
    })
    const env = parseAuthEnv(
      {
        BETTER_AUTH_SECRET: 'x'.repeat(32),
        APP_URL: 'https://example.com',
        BOOTSTRAP_ADMIN_EMAILS: '',
        ADMIN_STEP_UP_RESCUE: '',
      },
      config,
    )
    expect(isRescueEnabled(env.ADMIN_STEP_UP_RESCUE)).toBe(false)
    expect(parseBootstrapEmails(env.BOOTSTRAP_ADMIN_EMAILS).size).toBe(0)
  })
})
