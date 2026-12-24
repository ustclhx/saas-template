import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkPricingHtml, pricingHtmlProblems } from './check-pricing-html.mjs'

const loading =
  '<html><head><script type="application/ld+json">{"@type":"BreadcrumbList"}</script></head>' +
  '<body><h1>Plans</h1><div role="status"></div><p>Kept for 24 hours.</p>' +
  '<script>$_TSR={plans:[],prices:[],providers:[],snapshot:!0,unread:!0}</script></body></html>'
const config = {
  marketing: { enabled: true },
  billing: { enabled: true },
  i18n: { enabled: true, locales: ['en', 'zh'], defaultLocale: 'en' },
}
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function output(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'pricing-html-'))
  dirs.push(dir)
  for (const [file, html] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), html)
  }
  return dir
}

describe('预渲染定价页产物检查', () => {
  it('只有加载态时通过', () => {
    expect(pricingHtmlProblems(loading)).toEqual([])
    expect(
      checkPricingHtml(output({ 'pricing.html': loading, 'zh/pricing.html': loading }), config),
    ).toEqual([])
  })

  it.each([
    ['美元', '<p>$19</p>'],
    ['被空注释隔开', '<p>$<!-- -->19</p>'],
    ['符号在后', '<p>19,00\u00a0€</p>'],
    ['货币代码', '<p>USD 19</p>'],
    ['中文单位', '<p>199 元</p>'],
    ['水合数据里的金额', '<script>x={prices:[{amount:1900}]}</script>'],
    ['水合数据里的可买状态', '<script>x={providers:[{id:"stripe",available:!1}]}</script>'],
    ['套餐报价', '<script type="application/ld+json">{"@type":"Offer"}</script>'],
  ])('拦住%s', (_name, html) => {
    expect(pricingHtmlProblems(loading.replace('</body>', `${html}</body>`))).toHaveLength(1)
  })

  it('缺少某个语言、关闭计费后仍生成都失败；关闭计费且没有生成时通过', () => {
    const dir = output({ 'pricing.html': loading })
    expect(checkPricingHtml(dir, config)).toEqual([expect.stringContaining('zh/pricing.html')])
    const withoutBilling = { ...config, billing: { enabled: false } }
    expect(checkPricingHtml(dir, withoutBilling)).toHaveLength(1)
    expect(checkPricingHtml(output({ 'index.html': loading }), withoutBilling)).toEqual([])
  })
})
