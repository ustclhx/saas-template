import { defineConfig } from 'vitest/config'

// 插件自身跑 test/ 与 Worker 侧源码旁的测试；src/web 的组件测试依赖 @web/* 别名，由 apps/web 的 unit 项目运行
export default defineConfig({
  test: { include: ['test/**/*.test.ts', 'src/worker/**/*.test.ts'] },
})
