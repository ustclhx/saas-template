import './security-client.ts'
import { StrictMode, startTransition } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { installChunkReload, reloadOnce } from './features/routing/chunk-reload.ts'

// 发布后短时间内脚本分块可能 404：在加载任何动态分块之前装好「失败时刷新一次」
installChunkReload()

// 先配置 Zod，再加载含业务 schema 的路由图；静态 import 会先执行依赖中的 schema 初始化。
void import('@tanstack/react-start/client').then(
  ({ StartClient }) => {
    startTransition(() => {
      hydrateRoot(
        document,
        <StrictMode>
          <StartClient />
        </StrictMode>,
      )
    })
  },
  (error: unknown) => {
    // 入口自己的分块取不到（没有预加载依赖时不会触发 vite:preloadError）：同样刷新一次
    if (!reloadOnce(window)) throw error
  },
)
