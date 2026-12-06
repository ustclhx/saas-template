import { createFileRoute } from '@tanstack/react-router'
import { handleChatRequest } from '../../../features/ai/chat.ts'
import { getAiHttpDeps } from '../../../features/ai/runtime.ts'
import { aiTextEnabled } from '../../../features/ai/text-enabled.ts'

export const Route = createFileRoute('/api/ai/chat')({
  server: {
    handlers: {
      POST: ({ request }) => {
        if (!aiTextEnabled()) return new Response('Not Found', { status: 404 })
        return handleChatRequest(request, getAiHttpDeps())
      },
    },
  },
})
