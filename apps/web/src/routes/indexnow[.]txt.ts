import { createFileRoute } from '@tanstack/react-router'
import { indexNowKeyResponse } from '../features/seo/indexnow-key.ts'
import { getWebRuntime } from '../server/runtime.ts'

// 旧的 keyLocation 地址，保留给已提交过的记录；标准地址 /<密钥>.txt 由入口的 indexNowKeyFile 返回（docs/analytics.md）。
export const Route = createFileRoute('/indexnow.txt')({
  server: {
    handlers: {
      GET: ({ request }) => indexNowKeyResponse(request, getWebRuntime().config),
    },
  },
})
