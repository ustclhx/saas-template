declare namespace Cloudflare {
  interface Env {
    CACHE: KVNamespace
    RATE_LIMITER: DurableObjectNamespace<
      import('../src/cloudflare/rate-limit-counter.ts').RateLimitCounter
    >
  }
}
