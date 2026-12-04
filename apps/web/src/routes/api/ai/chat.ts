import { createFileRoute } from '@tanstack/react-router'
import { handleChatRequest } from '../../../features/ai/chat.ts'
import { getAiHttpDeps } from '../../../features/ai/runtime.ts'
import { disabledFeatureResponse } from '../../../server/feature-gates.ts'

export const Route = createFileRoute('/api/ai/chat')({
  server: {
    handlers: {
      POST: ({ request }) => {
        const disabled = disabledFeatureResponse('billing', 'aiText')
        if (disabled) return disabled
        return handleChatRequest(request, getAiHttpDeps())
      },
    },
  },
})
