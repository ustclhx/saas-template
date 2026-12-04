import {
  createStripeProvider as createStripeAdapter,
  type StripeProviderOptions as StripeAdapterOptions,
} from './adapter.ts'
import { createStripeClient } from './client.ts'
import { createStripeOperations } from './operations.ts'

export interface StripeProviderOptions extends StripeAdapterOptions {
  appId?: string | null
}

export function createStripeProvider({ appId, ...options }: StripeProviderOptions) {
  const provider = createStripeAdapter(options)
  if (!appId) return provider
  const stripe = createStripeClient(options.secretKey, options.fetch)
  const { createCheckout } = createStripeOperations(stripe, appId)
  return { ...provider, createCheckout }
}
