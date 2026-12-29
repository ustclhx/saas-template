type Entry = Readonly<Record<string, unknown>>
export function logEntries(output: string): Entry[]
export function errorEvents(bodies: readonly string[]): Entry[]
export function hasDiagnosis(
  source: 'Sentry' | 'admin.gate_unavailable' | 'auth.library_log',
  requestId: string | null,
  records: { readonly logs: readonly Entry[]; readonly events: readonly Entry[] },
): boolean
export function hasRequestLog(
  requestId: string | null,
  path: string,
  status: number,
  logs: readonly Entry[],
): boolean
