import { createFileRoute } from '@tanstack/react-router'
import { pricingAddresses } from '../../features/marketing/pricing-addresses.ts'
import { demoHealthResponse, healthResponse } from '../../server/health.ts'
import { LOCAL_DEMO } from '../../server/local-demo.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'

export const Route = createFileRoute('/api/health')({
  server: {
    handlers: {
      GET: ({ request }) => {
        if (LOCAL_DEMO) return demoHealthResponse(__APP_VERSION__)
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
