/**
 * 测试替身记录的请求列表：按下标读超出已发请求数时直接失败。
 * `requests[n]?.x` 越界会得到 undefined，配上 not.toBe 之类的断言会恒过（#635 曾把 requests[4] 改成并不存在的 requests[6]）。
 */
export function guardRequests<T>(requests: T[]): T[] {
  return new Proxy(requests, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key) && Number(key) >= target.length)
        throw new Error(
          `requests[${key}] is out of range: only ${target.length} requests were sent`,
        )
      return Reflect.get(target, key, receiver)
    },
  })
}
