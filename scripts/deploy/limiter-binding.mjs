/**
 * 主 Worker 的限流计数绑定只有一种写法：恰好一条
 * { "name": "RATE_LIMITER", "class_name": "RateLimitCounter", "script_name": "<同环境计数 Worker>" }。
 * 指到别的环境会让两边共用计数，漏写 script_name 会要求主 Worker 自己带这个类、从此退不回旧提交，所以逐项核对。
 * 合并检查与发布核对共用。`limiterName` 为空表示目标提交没有计数 Worker（旧提交），这时不能有绑定。
 * 返回问题文字，null 表示通过。
 */
export function limiterBindingProblem(durableObjects, limiterName) {
  const list = (durableObjects?.bindings ?? []).filter(
    (item) => item?.name === 'RATE_LIMITER' || item?.class_name === 'RateLimitCounter',
  )
  if (!limiterName)
    return list.length
      ? '绑定了 RATE_LIMITER，却没有计数 Worker 的配置 wrangler.limiter.jsonc'
      : null
  const expected = `{ "name": "RATE_LIMITER", "class_name": "RateLimitCounter", "script_name": "${limiterName}" }`
  const [binding] = list
  if (
    list.length !== 1 ||
    binding.name !== 'RATE_LIMITER' ||
    binding.class_name !== 'RateLimitCounter' ||
    binding.script_name !== limiterName ||
    Object.keys(binding).length !== 3
  )
    return `的 durable_objects.bindings 应恰好有一条 ${expected}，指向同一环境的计数 Worker`
  return null
}
