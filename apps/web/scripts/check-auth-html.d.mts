import type { TemplateConfig } from '@saas/config'
import type { PrerenderRules } from '../src/features/marketing/prerender.ts'

export function authOptions(html: string): Record<string, unknown> | null
export function environmentProblems(wanted: string | undefined, built: string | undefined): string[]
export function checkAuthHtml(
  clientDir: string,
  config: Pick<TemplateConfig, 'marketing' | 'billing' | 'i18n' | 'auth'>,
  options: {
    readonly rules: PrerenderRules
    readonly siteKey: string | undefined
    readonly production?: boolean
  },
): string[]
