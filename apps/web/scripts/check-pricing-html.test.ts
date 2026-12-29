import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkPricingHtml, pricingHtmlProblems } from './check-pricing-html.mjs'
import { AMBIGUOUS_CODES } from './visible-amount.mjs'

const loading =
  '<html><head><script type="application/ld+json">{"@type":"BreadcrumbList"}</script></head>' +
  '<body><h1>Plans</h1><section data-pricing-state="loading"></section>' +
  '<p>Kept for 24 hours. 1,000 credits, 30 days, 5 GB.</p><script>window.status={available:true}</script>' +
  '<script>$_TSR={plans:[],prices:[],providers:[],snapshot:!0,unread:!0}</script></body></html>'
const config = {
  marketing: { enabled: true },
  billing: { enabled: true },
  i18n: { enabled: true, locales: ['en', 'zh'], defaultLocale: 'en' },
  seo: { linking: { sites: [] } },
}
// 固定规则：不随项目自己的预渲染选择变化
const rules = { prefixes: ['/pricing'], pricingPages: undefined, authPages: [] }
const ready = loading.replace('"loading"', '"ready"')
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
      checkPricingHtml(
        output({
          'pricing.html': loading,
          'zh/pricing.html': loading,
          'blog/a.html': '<p>$19</p>',
        }),
        config,
        rules,
      ),
    ).toEqual([])
  })

  it.each([
    ['美元', '<p>$19</p>'],
    ['被空注释隔开', '<p>$<!-- -->19</p>'],
    ['符号在后', '<p>19,00\u00a0€</p>'],
    ['货币代码', '<p>USD 19</p>'],
    ['中文单位', '<p>199 元</p>'],
    ['瑞士法郎', '<p>19.00 CHF</p>'],
    ['北欧克朗', '<p>19,00\u00a0kr.</p>'],
    ['波兰兹罗提', '<p>19,00 zł</p>'],
    ['数字实体', '<p>&#36;19</p>'],
    ['命名实体', '<p>&euro;19</p>'],
    ['水合数据里的金额', '<script>$_TSR.x={prices:[{amount:1900}]}</script>'],
    ['水合数据里的可买状态', '<script>$_TSR.x={providers:[{id:"stripe",available:!1}]}</script>'],
    ['套餐报价', '<script type="application/ld+json">{"@type":"Offer"}</script>'],
    ['数组类型的报价', '<script type="application/ld+json">{"@type":["Thing","Offer"]}</script>'],
    [
      '完整网址的报价',
      '<script type="application/ld+json">{"@type":"https://schema.org/Offer"}</script>',
    ],
    ['加载区之外的可买标记', '<a data-available="true" href="/app">Buy</a>'],
    ['与单词同形的代码带小数', '<p>TRY 199.00</p>'],
    ['与单词同形的代码在后', '<p>1.199,00 TRY</p>'],
    ['标签属性里的报价', '<meta itemprop="price" content="19">'],
  ])('拦住%s', (_name, html) => {
    expect(pricingHtmlProblems(loading.replace('</body>', `${html}</body>`))).toHaveLength(1)
  })

  it('全部币种代码带两位小数时都拦住；与单词同形的代码跟着整数时放行', () => {
    const page = (text: string) => loading.replace('</body>', `<p>${text}</p></body>`)
    for (const code of Intl.supportedValuesOf('currency'))
      for (const text of [`${code} 199.00`, `199.00 ${code}`])
        expect(pricingHtmlProblems(page(text)), text).toHaveLength(1)
    for (const code of AMBIGUOUS_CODES)
      for (const text of [`${code} 10`, `10 ${code}`, `${code} 1,900 items`])
        expect(pricingHtmlProblems(page(text)), text).toEqual([])
  })

  it.each([
    'TOP 10',
    'ALL 50 states',
    'TRY 3 models',
    'PHP 8.3',
    'COP 28',
    'STOP 10.00',
    '<a data-available="false">Soon</a>',
  ])('普通文字通过：%s', (text) => {
    expect(pricingHtmlProblems(loading.replace('</body>', `<p>${text}</p></body>`))).toEqual([])
  })

  it.each([
    ['只剩购买按钮、没有状态标记', '<body><a href="/app">Buy</a></body>'],
    ['目录区已是正式目录', ready],
    ['一处加载态、另一处已确认', loading + ready],
    ['标记只出现在脚本里', '<script>x=\'<i data-pricing-state="loading">\'</script>'],
  ])('不是加载态就失败：%s', (_name, html) => {
    expect(pricingHtmlProblems(html)).toHaveLength(1)
  })

  it('缺少某个语言、关闭计费后仍生成都失败；关闭计费且没有生成时通过', () => {
    const dir = output({ 'pricing.html': loading })
    expect(checkPricingHtml(dir, config, rules)).toEqual([
      expect.stringContaining('zh/pricing.html'),
    ])
    const withoutBilling = { ...config, billing: { enabled: false } }
    expect(checkPricingHtml(dir, withoutBilling, rules)).toHaveLength(1)
    expect(checkPricingHtml(output({ 'index.html': '' }), withoutBilling, rules)).toEqual([])
    // 去掉 /pricing、保持动态的项目
    const dynamic = { ...rules, prefixes: [] }
    expect(checkPricingHtml(dir, config, dynamic)).toHaveLength(1)
    expect(checkPricingHtml(output({ 'index.html': '' }), config, dynamic)).toEqual([])
  })

  it('公开文章的末段叫 pricing：不当成定价页', () => {
    const articles = { 'guides/pricing.html': '<p>$19</p>', 'zh/blog/pricing.html': '<p>$19</p>' }
    const pages = { 'pricing.html': loading, 'zh/pricing.html': loading, ...articles }
    expect(checkPricingHtml(output(pages), config, rules)).toEqual([])
    const dynamic = { ...rules, prefixes: [] }
    expect(checkPricingHtml(output(articles), config, dynamic)).toEqual([])
    expect(
      checkPricingHtml(output({ 'zh/pricing.html': '<p>x</p>' }), config, dynamic),
    ).toHaveLength(1)
  })

  it('项目自有清单：按站点分目录与自有路径逐份检查，少一份、清单外多一份都失败', () => {
    const own = { ...rules, pricingPages: ['/west/pricing', '/east/zh/pricing', '/east/plans'] }
    const files = {
      'west/pricing.html': loading,
      'east/zh/pricing/index.html': loading,
      'east/plans.html': loading,
    }
    expect(checkPricingHtml(output(files), config, own)).toEqual([])
    const { 'west/pricing.html': _west, ...oneSite } = files
    expect(checkPricingHtml(output(oneSite), config, own)).toEqual([
      expect.stringContaining('west/pricing.html'),
    ])
    expect(
      checkPricingHtml(output({ ...files, 'east/plans.html': '<p>$19</p>' }), config, own),
    ).toHaveLength(2)
    expect(
      checkPricingHtml(
        output({ ...files, 'pricing.html': loading, 'north/plans.html': loading }),
        config,
        own,
      ),
    ).toEqual([
      expect.stringContaining('north/plans.html'),
      expect.stringContaining('pricing.html'),
    ])
  })
})
