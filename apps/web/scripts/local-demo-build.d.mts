type Env = Readonly<Record<string, string | undefined>>

export function localDemoUrl(env?: Env): string | null
export function webOutput(target: 'cloudflare' | 'node', env?: Env): string
export function demoTemplateConfig<T extends { features: object; analytics: object; auth: object }>(
  config: T,
): T
export function demoWorkerConfig(config: Record<string, unknown>, url: string): void
export function demoBuildCleanup(root: string): () => void
