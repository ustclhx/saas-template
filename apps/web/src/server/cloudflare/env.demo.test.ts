import { describe, expect, it, vi } from 'vitest'

vi.mock('../local-demo.ts', () => ({ LOCAL_DEMO: true }))

import { checkEnv } from './env.ts'

describe('本地演示产物的启动校验', () => {
  it('本机不要求任何变量；放进预发或正式环境时每个请求都是 500', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(checkEnv({ SENTRY_ENVIRONMENT: 'development' })).toBeNull()
    for (const SENTRY_ENVIRONMENT of ['staging', 'production'])
      expect(checkEnv({ SENTRY_ENVIRONMENT })?.status).toBe(500)
  })
})
