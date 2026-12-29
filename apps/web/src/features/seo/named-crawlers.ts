/**
 * robots.txt 逐个点名放行的爬虫，全站只在这里写一份：`robots()` 按它输出，上线检查 `scripts/check-geo.mjs` 按它核对。
 * 分三类：搜索索引、用户在对话里触发的访问、预训练语料。三类都放行；要拦某一家先看 docs/runbooks/launch-gate.md §1。
 */
export const NAMED_CRAWLERS = [
  // 搜索索引
  'OAI-SearchBot',
  'Claude-SearchBot',
  'PerplexityBot',
  'Googlebot',
  'Bingbot',
  'DuckDuckBot',
  // 用户触发
  'ChatGPT-User',
  'Claude-User',
  'Perplexity-User',
  // 预训练
  'CCBot',
  'GPTBot',
  'ClaudeBot',
  'Google-Extended',
] as const
