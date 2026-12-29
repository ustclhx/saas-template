import { DurableObject } from 'cloudflare:workers'

interface CountWindow {
  readonly count: number
  readonly resetAt: number
}

/**
 * 限流计数（openspec add-front-worker design §14）：每个「策略 + 键」一个实例，固定窗口，从窗口内第一次请求起算，与自托管一致。
 * 由独立的计数 Worker（apps/web/wrangler.limiter.jsonc）导出，主 Worker 经绑定调用；不能放进主 Worker：
 * 加了这个类以后，再部署没有它的旧提交会被 Cloudflare 拒绝，网站就退不回去。
 *
 * 计数写进存储再放行：实例闲置约 10 秒就休眠并清空内存，只记在内存里 60 秒窗口会提前清零
 * （https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/ ，2026-12-28 核对）。
 * 写入没有落盘时运行时不会把结果发给调用方，所以不会先放行后丢计数。
 * 被拒的请求不写存储，同一个键在一个窗口里最多写「限额 + 固定几行」；窗口结束由定时器清空全部数据。
 */
export class RateLimitCounter extends DurableObject {
  #window = this.ctx.storage.kv.get<CountWindow>('window')

  /** 计一次并返回是否放行。限额由调用方给，改限额不用动这个 Worker。 */
  async hit(limit: number, periodMs: number): Promise<boolean> {
    const now = Date.now()
    const current = this.#window && now < this.#window.resetAt ? this.#window : undefined
    if (current && current.count >= limit) return false
    const next = { count: (current?.count ?? 0) + 1, resetAt: current?.resetAt ?? now + periodMs }
    this.ctx.storage.kv.put('window', next)
    this.#window = next
    if (!current) await this.ctx.storage.setAlarm(next.resetAt)
    return true
  }

  override async alarm(): Promise<void> {
    // 触发前刚好开了新窗口：数据还要用，改到新窗口结束再清
    if (this.#window && Date.now() < this.#window.resetAt)
      return this.ctx.storage.setAlarm(this.#window.resetAt)
    this.#window = undefined
    await this.ctx.storage.deleteAll()
  }
}
