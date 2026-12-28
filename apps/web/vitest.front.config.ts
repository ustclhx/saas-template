import { defineConfig } from 'vitest/config'

// 只由 test/front/run.mjs 调用：它先起好数据库与两个 Worker，再把地址经环境变量传进来
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/front/built.ts', 'test/front/rounds/rounds.mjs'],
    reporters: ['verbose'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
