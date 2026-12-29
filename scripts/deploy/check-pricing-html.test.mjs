import assert from 'node:assert/strict'
import test from 'node:test'
import { checkPricingHtml, failureMessage, WRONG_VERSION } from './check-pricing-html.mjs'
import { inspectPricingHtml as inspect } from './pricing-html.mjs'

const baseUrl = 'https://site.example'
const sha = 'a'.repeat(40)
const other = 'b'.repeat(40)
const inspectPricingHtml = (html, lang = 'en') => inspect(html, lang)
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
const pricedIn = (lang, amount = '$') =>
  page(`<p>${amount}<b>19</b></p><p>${amount}190 per year</p>${offers([['19.00', '190.00']])}`, {
    lang,
  })
const priced = pricedIn('en')
const pricedZh = pricedIn('zh', 'US$')
const loading = page('<p>Loading</p>', { state: 'loading', plans: null })
const empty = page('', { plans: 0 })
const emptyZh = page('', { plans: 0, lang: 'zh' })
const pages = ['/pricing', '/zh/pricing']
const entries = [
  { path: '/pricing', lang: 'en' },
  { path: '/zh/pricing', lang: 'zh' },
]
const health = (overrides = {}, status = 200) =>
  Response.json(
    { version: sha, front: { version: sha }, pricing: { pages: entries }, ...overrides },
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
    '<title>$19</title>',
  ])
    assert.match(
      inspectPricingHtml(page(body + offers([['19.00']]))).problem ?? '通过了',
      /看不到这些报价：USD 19\.00/,
      body,
    )
  for (const body of ['<p>$19</p>', '<p>$19.00/mo</p>', '<p>$19, 500 credits</p>', '<p>USD 19</p>'])
    assert.deepEqual(inspectPricingHtml(page(body + offers([['19.00']]))), {}, body)
})

test('金额只在同一块看得见的文字里匹配：不跨段落拼接，隐藏的节点不算', () => {
  const problem = (body) => inspectPricingHtml(page(body + offers([['500.00']]))).problem
  for (const body of [
    '<p>Prices in $</p><p>500 credits</p>',
    '<div>$<div>500</div></div>',
    '<p>$<br>500</p>',
    '<p hidden>$500</p>',
    '<div class="a" hidden=""><div>x</div><p>$500</p></div>',
    '<p aria-hidden="true">$500</p>',
    '<p style="color:red; display: none">$500</p>',
    '<p>$<span hidden>500</span></p>',
  ])
    assert.match(problem(body) ?? '通过了', /看不到这些报价：USD 500\.00/, body)
  for (const body of [
    '<p><span>$</span><!-- --><b>500</b> <i>/mo</i></p>',
    '<p hidden>x</p><p>$500</p>',
    '<div hidden><div>x</div><br></div><p>$500</p>',
    '<p class="hidden sm:block" title="a > b" aria-hidden="false">$500</p>',
    '<svg aria-hidden="true"><path d=""></path></svg><p>$500</p>',
  ])
    assert.equal(problem(body), undefined, body)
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
      assert.deepEqual(inspectPricingHtml(html(text), lang), {}, `${lang} ${text}`)
      const bare = new Intl.NumberFormat(lang).format(amount)
      assert.ok(inspectPricingHtml(html(bare), lang).problem, `${lang} ${bare}`)
    }
  const persian = page(`<p>\u200e$\u06f1\u06f9</p>${offers([['19.00']])}`, { lang: 'fa' })
  assert.deepEqual(inspectPricingHtml(persian, 'fa'), {})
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
  assert.match(inspectPricingHtml('<html lang="en"></html>').problem, /没有套餐区/)
  assert.deepEqual(inspectPricingHtml(empty), { empty: true })
  assert.match(
    inspectPricingHtml(page(`<p>$19</p>${offers([['19.00']])}`, { plans: 0 })).problem,
    /没有带价格的公开套餐，结构化数据里却有 1 个/,
  )
})

test('刚发布还在加载：有限次重试，读到就通过；健康接口列出的各语言都查，开始和结束各核对一次版本', async () => {
  const { run, visits } = site({
    // 数据库还没就绪时健康接口返回 503，版本照样可信
    '/api/health': [health({}, 503), health()],
    '/pricing': [new Error('reset'), loading, priced],
    '/zh/pricing': [pricedZh],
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
  const stuck = site({ '/pricing': [loading], '/zh/pricing': [pricedZh] })
  assert.deepEqual((await stuck.run()).problems, ['/pricing：一直读不到正式目录，页面停在加载态'])
  for (const [answer, reason] of [
    [page(offers([['19.00']]), { lang: 'zh' }), '页面文字里看不到这些报价：USD 19.00'],
    [new Response('', { status: 404 }), '返回 404'],
    [emptyZh, '目录是空的，别的语言有价格'],
  ]) {
    const { problems } = await site({ '/pricing': [priced], '/zh/pricing': [answer] }).run()
    assert.deepEqual(problems, [`/zh/pricing：${reason}`])
  }
})

test('前置或主程序在开始、结束时不是目标提交都失败，看得到价格也不算', async () => {
  const answers = { '/pricing': [priced], '/zh/pricing': [pricedZh] }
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
    (await site({ '/pricing': [empty], '/zh/pricing': [emptyZh] }).run()).skipped,
    /还没有带价格的公开套餐/,
  )
  const unknown = await site({ '/api/health': [health({ pricing: undefined })] }).run()
  assert.deepEqual(unknown.problems, ['/api/health：没有列出定价页地址'])
  assert.equal((await site({}).run()).problems.length, 2)
})

test('只跟随同一站点的跳转', async () => {
  const to = (location) => new Response(null, { status: 307, headers: { location } })
  const same = site({ '/pricing': [to('/plans')], '/plans': [priced], '/zh/pricing': [pricedZh] })
  assert.deepEqual((await same.run()).problems, [])
  const away = site({
    '/pricing': [to('https://other/pricing')],
    '/zh/pricing': [pricedZh],
  })
  assert.deepEqual((await away.run()).problems, ['/pricing：跳转到了别的站点'])
  // 健康接口给的地址解析后落到别的站点
  const listed = { pages: [{ path: '//other/pricing', lang: 'en' }] }
  const elsewhere = await site({ '/api/health': [health({ pricing: listed })] }).run()
  assert.deepEqual(elsewhere.problems, ['//other/pricing：地址不在这个站点上'])
  const loop = site({ '/pricing': [to('/pricing')], '/zh/pricing': [pricedZh] })
  assert.deepEqual((await loop.run()).problems, ['/pricing：跳转次数过多'])
})

test('每个入口最后必须是自己的语言，同语言的规范化跳转照常允许', async () => {
  const to = (location) => new Response(null, { status: 301, headers: { location } })
  const run = async (answers) =>
    (await site({ '/pricing': [priced], '/zh/pricing': [pricedZh], ...answers }).run()).problems
  assert.deepEqual(
    await run({ '/zh/pricing': [to('/zh/pricing/')], '/zh/pricing/': [pricedZh] }),
    [],
  )
  assert.deepEqual(await run({ '/zh/pricing': [to('/pricing')] }), [
    '/zh/pricing：跳转到了别的语言的页面 /pricing',
  ])
  assert.deepEqual(await run({ '/pricing': [to('/zh/pricing')] }), [
    '/pricing：跳转到了别的语言的页面 /zh/pricing',
  ])
  assert.deepEqual(await run({ '/zh/pricing': [priced] }), [
    '/zh/pricing：页面语言是 en，这个入口应该是 zh',
  ])
})

const previewPage = (body, { lang = 'en', amounts = 'USD 19.00,USD 190.00', rest = '' } = {}) =>
  `<html lang="${lang}"><body><a href="/docs/billing">Docs</a><button>Theme</button>` +
  `<section data-pricing-state="preview" data-pricing-amounts="${amounts}">${body}</section>${rest}</body></html>`

test('预告价格：金额都看得见才通过，出现购买入口、去结账的链接或报价数据都不行', () => {
  const amounts = '<p>$19</p><p>$190 per year</p>'
  assert.deepEqual(inspect(previewPage(amounts), 'en', true), {})
  const problem = (html) => inspect(html, 'en', true).problem ?? '通过了'
  assert.match(problem(previewPage('<p>$19</p>')), /看不到这些预告价格：USD 190\.00/)
  // 标题栏、套餐区外与区内隐藏的文字都不算
  assert.match(
    problem(previewPage('', { rest: amounts }).replace('<body>', '<title>$19 $190</title><body>')),
    /看不到这些预告价格：USD 19\.00、USD 190\.00/,
  )
  assert.match(problem(previewPage(`<div hidden>${amounts}</div>`)), /看不到这些预告价格/)
  assert.match(problem(previewPage(amounts, { amounts: '' })), /没有金额/)
  for (const entry of ['<button>Buy</button>', '<a href="/app">Start</a>', '<form></form>'])
    assert.match(problem(previewPage(`${amounts}${entry}`)), /套餐区里有链接或按钮/, entry)
  assert.match(
    problem(previewPage(`<section>${amounts}</section><button>Buy</button>`)),
    /套餐区里有链接或按钮/,
  )
  for (const href of [
    '/checkout',
    '/zh/app/team/billing?plan=pro',
    '/api/billing/checkout',
    'https://checkout.stripe.com/c/1',
  ])
    assert.match(
      problem(previewPage(amounts, { rest: `<a href="${href}">Buy</a>` })),
      /去结账的链接/,
      href,
    )
  for (const form of [
    '<form action="/checkout"><button>Buy</button></form>',
    '<form action="/search"><button formaction="/zh/app/team/billing">Buy</button></form>',
    '<form><input type="submit" formaction="https://buy.stripe.com/1"></form>',
  ])
    assert.match(problem(previewPage(amounts, { rest: form })), /提交到结账地址/, form)
  // 站内搜索、订阅邮件这类表单不是购买入口
  const search = '<form action="/search"><button>Go</button></form>'
  assert.deepEqual(inspect(previewPage(amounts, { rest: search }), 'en', true), {})
  for (const data of [
    { '@type': 'Product', name: 'Pro' },
    { '@graph': [{ '@type': ['https://schema.org/Offer'], price: '19' }] },
  ])
    assert.match(
      problem(
        previewPage(amounts, {
          rest: `<script type="application/ld+json">${JSON.stringify(data)}</script>`,
        }),
      ),
      /Product \/ Offer/,
    )
})

test('页面与健康接口说的模式不一致就失败，不听页面自己的', async () => {
  const shown = previewPage('<p>$19</p><p>$190</p>')
  assert.match(inspect(shown, 'en').problem, /已经开了收费，页面显示的却是预告价格/)
  assert.match(inspect(priced, 'en', true).problem, /只公开预告价格，页面显示的却是收费/)
  const listed = { pages: [{ path: '/pricing', lang: 'en', preview: true }] }
  const run = (html) =>
    site({ '/api/health': [health({ pricing: listed })], '/pricing': [html] }).run()
  assert.deepEqual(await run(shown), { pages: ['/pricing'], problems: [], preview: true })
  const failed = await run(previewPage('<p>$19</p>'))
  assert.equal(failed.problems.length, 1)
  // 预告价格写在代码里：不去查数据库和支付，改内容后要重新发布
  const text = failureMessage(baseUrl, sha, failed, '42')
  assert.ok(text.includes('预告') && !text.includes('不用重新发布'), text)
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
