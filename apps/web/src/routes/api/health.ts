import { createFileRoute } from '@tanstack/react-router'
import { pricingAddresses } from '../../features/marketing/pricing-addresses.ts'
import { healthResponse } from '../../server/health.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'

export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      GET: ({ request }) => {
        const runtime = getWebRuntime()
        return healthResponse({
          database: () => runtime.db,
          version: __APP_VERSION__,
          pricingPages: pricingAddresses(new URL(request.url), templateConfig),
          ...(runtime.workerVersionId && { workerVersionId: runtime.workerVersionId }),
          ...(runtime.front !== undefined && { front: runtime.front }),
          ...(runtime.health && { dependencies: runtime.health }),
          ...(runtime.pluginStatus && { plugins: runtime.pluginStatus }),
        })
      },
    },
  },
})
