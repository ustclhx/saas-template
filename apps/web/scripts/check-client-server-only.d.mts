export const SERVER_ONLY_PACKAGES: readonly string[]
export function sourcePackages(source: string): string[]
export function isForwardOnly(code: string): boolean
export function isBundlerRuntime(file: string, code: string): boolean
export function findServerOnlyModules(clientDir: string): {
  file: string
  reason: 'missing-sourcemap' | 'invalid-sourcemap' | 'server-only-package'
  package?: string
  source?: string
}[]
