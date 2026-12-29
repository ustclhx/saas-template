import { describe, expect, it } from 'vitest'
import { localDemoEnvError } from './local-demo.ts'
import { loadNodeEnv } from './node.ts'

describe('本地演示不能进预发与正式环境', () => {
  it.each(['staging', 'production', 'development', undefined])(
    '普通产物遇到演示变量不启动（%s）',
    (SENTRY_ENVIRONMENT) => {
      const env = { SENTRY_ENVIRONMENT, LOCAL_DEMO: '1' }
      expect(localDemoEnvError(env)?.invalid).toEqual(['LOCAL_DEMO'])
      expect(() => loadNodeEnv({ dotenvPath: false, env })).toThrow('LOCAL_DEMO')
    },
  )

  it('没有演示变量又缺数据库时照旧失败', () => {
    expect(localDemoEnvError({})).toBeNull()
    expect(() => loadNodeEnv({ dotenvPath: false, env: {} })).toThrow('DATABASE_URL')
  })
})
