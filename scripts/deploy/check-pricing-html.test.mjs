import assert from 'node:assert/strict'
import test from 'node:test'
import { checkPricingHtml, failureMessage, WRONG_VERSION } from './check-pricing-html.mjs'
import { inspectPricingHtml } from './pricing-html.mjs'

const baseUrl = 'https://site.example'
const sha = 'a'.repeat(40)
const other = 'b'.repeat(40)
/** 每组金额是一个套餐 */
const offers = (groups, currency = 'USD') =>
  groups
    .map(
      (prices) =>
        `<script type="application/ld+json">${JSON.stringify({
          '@type': 'Product',
          offers: prices.map((price) => ({ '@type': 'Offer', price, priceCurrency: currency })),
        })}</script>`,
    )
    .join('')
const page = (body, { state = 'ready', plans = 1, lang = 'en' } = {}) =>
  `<html lang="${lang}"><body>` +
  `<section data-pricing-state="${state}"${plans === null ? '' : ` data-pricing-plans="${plans}"`}>${body}</section></body></html>`
const priced = page(`<p>$<b>19</b></p><p>$190 per year</p>${offers([['19.00', '190.00']])}`)
const loading = page('<p>Loading</p>', { state: 'loading', plans: null })
const empty = page('', { plans: 0 })
const pages = ['/pricing', '/zh/pricing']
const health = (overrides = {}, status = 200) =>
  Response.json(
    { version: sha, front: { version: sha }, pricing: { pages }, ...overrides },
    { status },
  )

/** 每个地址按次序给出响应，最后一个重复用 */
function site(answers) {
  const visits = []
  const steps = { '/api/health': [health()], ...answers }
  const fetchImpl = async (url, { redirect }) => {
    const { pathname, origin } = new URL(url)
    assert.equal(origin, baseUrl)
    assert.equal(redirect, 'manual')
    visits.push(pathname)
    const list = steps[pathname] ?? [new Response('', { status: 404 })]
    const next = list.length > 1 ? list.shift() : list[0]
    if (next instanceof Error) throw next
    return typeof next === 'string' ? new Response(next) : next.clone()
  }
  return {
    visits,
    run: () => checkPricingHtml({ baseUrl, sha, fetchImpl, attempts: 4, retryMs: 0 }),
  }
}

test('报价要连同币种出现在页面文字里：脚本里的、裸数字、别的币种、别的数字的一部分都不算', () => {
  assert.deepEqual(inspectPricingHtml(priced), {})
  for (const body of [
    '<script>"$19"</script>',
    '<p>19 members</p>',
    '<p>CA$19</p>',
    '<p>€19</p>',
    '<p>$199</p>',
    '<p>$19,500</p>',
    '<p>$19.50</p>',
    '<p>1$19</p>',
  ])
    assert.match(
      inspectPricingHtml(page(body + offers([['19.00']]))).problem ?? '通过了',
      /看不到这些报价：USD 19\.00/,
      body,
    )
  for (const body of ['<p>$19</p>', '<p>$19.00/mo</p>', '<p>$19, 500 credits</p>', '<p>USD 19</p>'])
    assert.deepEqual(inspectPricingHtml(page(body + offers([['19.00']]))), {}, body)
})

test('按页面语言的写法核对，含非拉丁数字、不同的分隔符与币种位置', () => {
  for (const lang of [
    'en',
    'zh',
    'zh-Hant',
    'ja',
    'de',
    'fr',
    'de-CH',
    'hi',
    'ar',
    'ar-EG',
    'fa',
    'bn',
    'my',
    'he',
  ])
    for (const [currency, price] of [
      ['USD', '1234567.50'],
      ['USD', '19.00'],
      ['EUR', '1900.00'],
      ['INR', '250000.00'],
    ]) {
      const amount = Number(price)
      const text = new Intl.NumberFormat(lang, {
        style: 'currency',
        currency,
        ...(Number.isInteger(amount) && { maximumFractionDigits: 0 }),
      }).format(amount)
      const html = (shown) => page(`<p>${shown}</p>${offers([[price]], currency)}`, { lang })
      assert.deepEqual(inspectPricingHtml(html(text)), {}, `${lang} ${text}`)
      const bare = new Intl.NumberFormat(lang).format(amount)
      assert.ok(inspectPricingHtml(html(bare)).problem, `${lang} ${bare}`)
    }
  const persian = page(`<p>\u200e$\u06f1\u06f9</p>${offers([['19.00']])}`, { lang: 'fa' })
  assert.deepEqual(inspectPricingHtml(persian), {})
})

test('每个带价格的套餐都要有报价；同价的几个套餐，页面上也要出现几次', () => {
  const two = offers([['19.00'], ['19.00']])
  assert.deepEqual(inspectPricingHtml(page(`<p>$19</p><p>$19</p>${two}`, { plans: 2 })), {})
  assert.match(inspectPricingHtml(page(`<p>$19</p>${two}`, { plans: 2 })).problem, /USD 19\.00/)
  assert.match(
    inspectPricingHtml(page(`<p>$19</p>${offers([['19.00']])}`, { plans: 2 })).problem,
    /2 个.*只有 1 个/,
  )
  assert.match(inspectPricingHtml(page('<p>$19</p>')).problem, /没有报价/)
  assert.match(inspectPricingHtml(page(offers([['19.00']], '$'))).problem, /格式不对/)
  assert.match(inspectPricingHtml(loading).problem, /加载态/)
  assert.match(inspectPricingHtml('<html></html>').problem, /没有套餐区/)
  assert.deepEqual(inspectPricingHtml(empty), { empty: true })
})

test('刚发布还在加载：有限次重试，读到就通过；健康接口列出的各语言都查，开始和结束各核对一次版本', async () => {
  const { run, visits } = site({
    // 数据库还没就绪时健康接口返回 503，版本照样可信
    '/api/health': [health({}, 503), health()],
    '/pricing': [new Error('reset'), loading, priced],
    '/zh/pricing': [priced],
  })
  assert.deepEqual(await run(), { pages, problems: [] })
  assert.deepEqual(visits, [
    '/api/health',
    '/pricing',
    '/pricing',
    '/pricing',
    '/zh/pricing',
    '/api/health',
  ])
})

test('任一语言缺价格、404、目录为空而别的有价都判失败，写明是哪一页', async () => {
  const stuck = site({ '/pricing': [loading], '/zh/pricing': [priced] })
  assert.deepEqual((await stuck.run()).problems, ['/pricing：一直读不到正式目录，页面停在加载态'])
  for (const [answer, reason] of [
    [page(offers([['19.00']])), '页面文字里看不到这些报价：USD 19.00'],
    [new Response('', { status: 404 }), '返回 404'],
    [empty, '目录是空的，别的语言有价格'],
  ]) {
    const { problems } = await site({ '/pricing': [priced], '/zh/pricing': [answer] }).run()
    assert.deepEqual(problems, [`/zh/pricing：${reason}`])
  }
})

test('前置或主程序在开始、结束时不是目标提交都失败，看得到价格也不算', async () => {
  const answers = { '/pricing': [priced], '/zh/pricing': [priced] }
  for (const wrong of [
    health({ version: other }),
    health({ front: { version: other } }),
    health({ front: null }),
  ])
    for (const steps of [[wrong], [health(), wrong]]) {
      const result = await site({ ...answers, '/api/health': steps }).run()
      assert.deepEqual(result, { wrongVersion: true })
    }
  // 自托管没有前置，响应里没有这一项
  const { front: _, ...selfhost } = await health().json()
  const result = await site({ ...answers, '/api/health': [Response.json(selfhost)] }).run()
  assert.deepEqual(result.problems, [])
})

test('跳过只认健康接口说明没有定价页，或每个语言的正式目录都是空的', async () => {
  const off = site({ '/api/health': [health({ pricing: { pages: [] } })] })
  assert.match((await off.run()).skipped, /关闭了计费/)
  assert.match(
    (await site({ '/pricing': [empty], '/zh/pricing': [empty] }).run()).skipped,
    /还没有带价格的公开套餐/,
  )
  const unknown = await site({ '/api/health': [health({ pricing: undefined })] }).run()
  assert.deepEqual(unknown.problems, ['/api/health：没有列出定价页地址'])
  assert.equal((await site({}).run()).problems.length, 2)
})

test('只跟随同一站点的跳转', async () => {
  const to = (location) => new Response(null, { status: 307, headers: { location } })
  const same = site({ '/pricing': [to('/plans')], '/plans': [priced], '/zh/pricing': [priced] })
  assert.deepEqual((await same.run()).problems, [])
  const away = site({ '/pricing': [to('https://other.example/pricing')], '/zh/pricing': [priced] })
  assert.deepEqual((await away.run()).problems, ['/pricing：跳转到了别的站点'])
  const loop = site({ '/pricing': [to('/pricing')], '/zh/pricing': [priced] })
  assert.deepEqual((await loop.run()).problems, ['/pricing：跳转次数过多'])
})

test('失败提示写明已发布且不自动退回、缺什么、先查什么和怎么只重跑；版本不对时要求重新发布', () => {
  const text = failureMessage(baseUrl, sha, { problems: ['/zh/pricing：缺价格'] }, '42')
  for (const part of [
    '已经全部发布',
    '不会自动退回',
    '/zh/pricing：缺价格',
    `${baseUrl}/api/health`,
    '不用重新发布',
    'gh run rerun 42 --failed',
    `node scripts/deploy/check-pricing-html.mjs ${baseUrl} ${sha}`,
  ])
    assert.ok(text.includes(part), part)
  assert.ok(!failureMessage(baseUrl, sha, { problems: [] }).includes('gh run'))
  const wrong = failureMessage(baseUrl, sha, { wrongVersion: true }, '42')
  assert.ok(wrong.includes(WRONG_VERSION) && wrong.includes(sha) && !wrong.includes('gh run'))
})
