import { type APIRequestContext, expect } from '@playwright/test'

/** 发布后的只读检查：存在的脚本缓存一年，不存在的脚本与样式表 404 且不缓存（wrangler.jsonc 的 run_worker_first） */
export async function expectStaticFileCaching(request: APIRequestContext) {
  // 边缘可能还有上一版在应答（发版后约 1 分钟），只为读到这一版的响应头而重试
  await expect(async () => {
    const html = await (await request.get('/')).text()
    const script = html.match(/\/assets\/[\w-]+\.js/)?.[0]
    expect(script, '首页里没有找到 /assets/ 下的脚本').toBeTruthy()
    const found = await request.get(script ?? '')
    expect(found.status(), script).toBe(200)
    expect(found.headers()['cache-control'], script).toBe('public, max-age=31536000, immutable')
    // 每次换一个地址：混用期里旧版本给过的 404 可能还在缓存里
    for (const type of ['js', 'css']) {
      const missing = `/assets/missing-${Date.now().toString(36)}.${type}`
      const response = await request.get(missing)
      expect(response.status(), missing).toBe(404)
      expect(
        response.headers()['cache-control'],
        `${missing} 会被浏览器长期记住：检查 apps/web/wrangler.jsonc 的 run_worker_first 是否又用 "!" 排除了静态目录`,
      ).toBe('no-store')
    }
  }).toPass({ timeout: 90_000, intervals: [5_000] })
}
