import { createFileRoute } from '@tanstack/react-router'
import { handleChatRequestStopRequest } from '../../../features/ai/chat.ts'
import { aiTextEnabled } from '../../../features/ai/text-enabled.ts'
import { getWebRuntime } from '../../../server/runtime.ts'

export const Route = createFileRoute('/api/ai/chat/stop')({
  server: {
    handlers: {
      POST: ({ request }) => {
        if (!aiTextEnabled()) return new Response('Not Found', { status: 404 })
        const { db, auth } = getWebRuntime()
        return handleChatRequestStopRequest(request, { db, auth })
      },
    },
  },
})
