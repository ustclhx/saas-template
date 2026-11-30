import { MEDIA_PROVIDER_IDS } from '@saas/config'
import { describe, expect, it } from 'vitest'
import { getMediaProviderCatalogEntry, mediaProviderCatalog } from './catalog.ts'
import { mediaProviderDefinitions } from './registry.ts'

describe('mediaProviderCatalog', () => {
  it('covers every provider ID once and matches the registry', () => {
    expect(mediaProviderCatalog.map((entry) => entry.id).sort()).toEqual(
      [...MEDIA_PROVIDER_IDS].sort(),
    )
    expect(mediaProviderDefinitions.map((definition) => definition.id)).toEqual(
      mediaProviderCatalog.map((entry) => entry.id),
    )
    for (const definition of mediaProviderDefinitions) {
      const entry = getMediaProviderCatalogEntry(definition.id)
      expect(definition.supportedKinds).toBe(entry?.supportedKinds)
      expect(definition.synchronous).toBe(entry?.synchronous)
    }
    expect(getMediaProviderCatalogEntry('midjourney')).toBeUndefined()
  })

  it('reports configuration without adapters', () => {
    const configured = (id: string, env: Record<string, unknown>) =>
      getMediaProviderCatalogEntry(id)?.isConfigured(env)
    expect(configured('fal', { FAL_KEY: 'x' })).toBe(true)
    expect(configured('replicate', { REPLICATE_API_TOKEN: 'x' })).toBe(false)
    expect(configured('kie', { KIE_API_KEY: 'x', KIE_WEBHOOK_SECRET: 'y' })).toBe(true)
    expect(configured('workers-ai', {})).toBe(false)
  })
})
