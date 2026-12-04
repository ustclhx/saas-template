import { createFileRoute } from '@tanstack/react-router'
import { handleChatRequestStopRequest } from '../../../features/ai/chat.ts'
import { disabledFeatureResponse } from '../../../server/feature-gates.ts'
import { getWebRuntime } from '../../../server/runtime.ts'

export const Route = createFileRoute('/api/ai/chat/stop')({
  server: {
    handlers: {
      POST: ({ request }) => {
        const disabled = disabledFeatureResponse('billing', 'aiText')
        if (disabled) return disabled
        const { db, auth } = getWebRuntime()
        return handleChatRequestStopRequest(request, { db, auth })
      },
    },
  },
})
