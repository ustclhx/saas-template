import { describe, expect, it, vi } from 'vitest'

vi.mock('../local-demo.ts', () => ({ LOCAL_DEMO: true }))

import { checkEnv } from './env.ts'

describe('本地演示产物的启动校验', () => {
  it('只认启动时给的 LOCAL_DEMO=1；没给，或环境名是预发、正式时每个请求都是 500', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(checkEnv({ LOCAL_DEMO: '1' })).toBeNull()
    for (const env of [
      {},
      { SENTRY_ENVIRONMENT: 'development' },
      { LOCAL_DEMO: 'true' },
      { LOCAL_DEMO: '1', SENTRY_ENVIRONMENT: 'staging' },
      { LOCAL_DEMO: '1', SENTRY_ENVIRONMENT: 'production' },
    ])
      expect(checkEnv(env)?.status, JSON.stringify(env)).toBe(500)
  })
})
