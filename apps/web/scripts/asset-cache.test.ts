import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('仅带指纹的资源和分享卡片字体缓存一年，分享图缓存一天', () => {
  const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8')
  // 列出所有缓存规则，防止通配符或单独的 HTML 规则让访客一直看到旧页面。
  const rules = []
  let path = ''
  for (const line of headers.split('\n')) {
    if (/^[^\s#]/.test(line)) path = line.trim()
    const cache = line.match(/^\s+Cache-Control:\s*(.*)/i)
    if (cache) rules.push([path, cache[1]?.trim()])
  }
  expect(rules).toEqual([
    ['/assets/*', 'public, max-age=31536000, immutable'],
    ['/og/*', 'public, max-age=86400'],
    ['/fonts/share-card/*', 'public, max-age=31536000, immutable'],
  ])
})
