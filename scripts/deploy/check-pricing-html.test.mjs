import assert from 'node:assert/strict'
import test from 'node:test'
import { checkPricingHtml, failureMessage, inspectPricingHtml } from './check-pricing-html.mjs'

const baseUrl = 'https://site.example'
const offers = (...prices) =>
  `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Product',
    offers: prices.map((price) => ({ '@type': 'Offer', price })),
  })}</script>`
const page = (body, { state = 'ready', plans = 1, links = '' } = {}) =>
  `<html><head><link rel="canonical" href="https://main.example/pricing"/>${links}</head><body>` +
  `<section data-pricing-state="${state}"${plans === null ? '' : ` data-pricing-plans="${plans}"`}>${body}</section></body></html>`
const priced = page(`<p>$<b>19</b></p><p>$190 per year</p>${offers('19.00', '190.00')}`)
const loading = page('<p>Loading</p>', { state: 'loading', plans: null })
const alternates = ['/pricing', '/zh/pricing']
  .map((path) => `<link rel="alternate" hreflang="x" href="https://main.example${path}"/>`)
  .join('')
  .concat('<link rel="alternate" hreflang="fr" href="https://other.example/fr/pricing"/>')

/** 每个地址按次序给出响应，最后一个重复用 */
function site(pages) {
  const visits = []
  const fetchImpl = async (url) => {
    const { pathname, origin } = new URL(url)
    assert.equal(origin, baseUrl)
    visits.push(pathname)
    const list = pages[pathname] ?? [new Response('', { status: 404 })]
    const next = list.length > 1 ? list.shift() : list[0]
    if (next instanceof Error) throw next
    return typeof next === 'string' ? new Response(next) : next.clone()
  }
  return { visits, run: () => checkPricingHtml({ baseUrl, fetchImpl, attempts: 4, retryMs: 0 }) }
}

test('页面文字与报价对得上才算通过：脚本里的金额不算，只写了一部分要指出是哪几笔', () => {
  assert.deepEqual(inspectPricingHtml(priced), {})
  assert.deepEqual(
    inspectPricingHtml(page(`<p>1.900,00 €</p><p>¥ 1,234.56</p>${offers('1900.00', '1234.56')}`)),
    {},
  )
  assert.match(
    inspectPricingHtml(page(`<p>$19</p><script>"$190"</script>${offers('19.00', '190.00')}`))
      .problem,
    /看不到这些报价：190\.00/,
  )
  assert.match(inspectPricingHtml(page('<p>$199</p>'.concat(offers('19.00')))).problem, /19\.00/)
  assert.match(inspectPricingHtml(page('<p>$19</p>')).problem, /没有报价/)
  assert.match(inspectPricingHtml(loading).problem, /加载态/)
  assert.deepEqual(inspectPricingHtml(page('', { plans: 0 })), { empty: true })
})

test('刚发布还在加载：有限次重试，读到就通过；各语言的定价页都查，别的站点的不查', async () => {
  const full = priced.replace('</head>', `${alternates}</head>`)
  const { run, visits } = site({
    '/pricing': [new Error('reset'), loading, full],
    '/zh/pricing': [full],
  })
  assert.deepEqual(await run(), { pages: ['/pricing', '/zh/pricing'], problems: [] })
  assert.deepEqual(visits, ['/pricing', '/pricing', '/pricing', '/zh/pricing'])
})

test('一直读不到正式目录、只有某种语言缺价格都判失败，写明是哪一页', async () => {
  const stuck = site({ '/pricing': [loading] })
  assert.deepEqual((await stuck.run()).problems, ['/pricing：一直读不到正式目录，页面停在加载态'])
  assert.equal(stuck.visits.length, 4)
  const full = priced.replace('</head>', `${alternates}</head>`)
  const { problems } = await site({
    '/pricing': [full],
    '/zh/pricing': [page(offers('19.00'))],
  }).run()
  assert.deepEqual(problems, ['/zh/pricing：页面文字里看不到这些报价：19.00'])
})

test('没有定价页、还没建公开套餐时明确跳过，不算失败', async () => {
  assert.match((await site({}).run()).skipped, /关闭了计费/)
  assert.match(
    (await site({ '/pricing': [page('', { plans: 0 })] }).run()).skipped,
    /还没有带价格的公开套餐/,
  )
})

test('失败提示写明三件事：已发布且不自动退回、缺什么、先查什么和怎么只重跑这一步', () => {
  const text = failureMessage(baseUrl, ['/zh/pricing：缺价格'], '42')
  for (const part of [
    '已经全部发布',
    '不会自动退回',
    '/zh/pricing：缺价格',
    `${baseUrl}/api/health`,
    '不用重新发布',
    'gh run rerun 42 --failed',
    `node scripts/deploy/check-pricing-html.mjs ${baseUrl}`,
  ])
    assert.ok(text.includes(part), part)
  assert.ok(!failureMessage(baseUrl, []).includes('gh run'))
})
