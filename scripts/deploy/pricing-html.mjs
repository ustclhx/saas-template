/**
 * 判断一份定价页 HTML 里看不看得到价格（openspec marketing-site「公开定价页」），不联网、不引用别的文件：
 * check-pricing-html.mjs 直接引用；自托管的服务器上没有 Node，发布命令把本文件的内容交给 web 容器运行
 * （deploy/selfhost/health.py，随发布包一起带上），两种部署用的是同一份规则。
 *
 * 边界：只核对本模板自己渲染的定价页，不解析样式表、不执行脚本，也不判断金额摆得对不对。
 * 没写地址的普通按钮点了会做什么，静态 HTML 里看不出来：套餐区里一律不许有，区外不判断。
 * 用样式类藏起来的文字、同一块里不相干的行内文字凑成的金额都认不出来；页面长什么样由构建产物用例与浏览器用例负责。
 */

const TAG = /<(\/?)([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi

/** 开始标签里的属性；没有值的属性为空串 */
const attributes = (source) =>
  new Map(
    [...source.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g)].map(
      ([, name, double, single, bare]) => [name.toLowerCase(), double ?? single ?? bare ?? ''],
    ),
  )

/** 文档里全部同名开始标签的属性 */
const tags = (html, name) =>
  [...html.matchAll(TAG)]
    .filter(([, close, tag]) => !close && tag.toLowerCase() === name)
    .map(([, , , source]) => attributes(source))

const hidden = (found) =>
  found.has('hidden') ||
  found.get('aria-hidden') === 'true' ||
  /(?:^|;)\s*display\s*:\s*none\b/i.test(found.get('style') ?? '')

const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i
/** 逐个标签走过去，`depth` 大于 0 就是在套餐区里（区里还没关上的 section 层数） */
const areaDepth = () => ({
  depth: 0,
  pass(close, name, rest) {
    if (name.toLowerCase() !== 'section') return
    if (this.depth > 0 || (!close && attributes(rest).has('data-pricing-state')))
      this.depth += close ? -1 : 1
  },
})
/** 行内元素：里面的文字与前后同属一块；其他元素都另起一块 */
const INLINE =
  /^(?:a|abbr|b|bdi|bdo|code|data|del|em|font|i|ins|mark|s|small|span|strong|sub|sup|time|u|wbr)$/i
/** 块与块的分隔：不是空白，一笔金额不会跨过它拼起来 */
const BLOCK = '\u0001'

/**
 * 页面上看得见的文字：去掉脚本、样式、标题栏文字、注释与隐藏的节点。行内标签处换行，相邻元素里的数字
 * 不会连成一个；其他标签处用 BLOCK 断开。`inArea` 只取套餐区（带 data-pricing-state 的 section）里的。
 */
function visibleText(html, inArea = false) {
  const source = html
    .replace(/<(script|style|noscript|template|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
  let text = ''
  let end = 0
  /** 正在跳过的隐藏元素与同名嵌套层数 */
  let skipped
  const area = areaDepth()
  const wanted = () => !skipped && (!inArea || area.depth > 0)
  for (const match of source.matchAll(TAG)) {
    const [whole, close, name, rest] = match
    if (wanted()) text += source.slice(end, match.index) + (INLINE.test(name) ? '\n' : BLOCK)
    end = match.index + whole.length
    if (VOID.test(name)) continue
    if (skipped) {
      if (name.toLowerCase() !== skipped.name) continue
      skipped.depth += close ? -1 : 1
      if (skipped.depth === 0) skipped = undefined
    } else if (!close && !(name === 'svg' && rest.endsWith('/')) && hidden(attributes(rest)))
      skipped = { name: name.toLowerCase(), depth: 1 }
    else area.pass(close, name, rest)
  }
  if (wanted()) text += source.slice(end)
  return text
    .replace(/&(?:nbsp|#160|#xa0);/gi, ' ')
    .replace(/&(?:quot|#34|#x22);/gi, '"')
    .replace(/&(?:apos|#39|#x27);/gi, "'")
    .replace(/&amp;/gi, '&')
}

const LD_JSON = /<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/gi

/** 结构化数据里的报价，按商品分组 */
function products(html) {
  const found = []
  const collect = (value, offers) => {
    if (value === null || typeof value !== 'object') return
    if (value['@type'] === 'Product') {
      offers = []
      found.push(offers)
    }
    if (value['@type'] === 'Offer') {
      if (!offers) {
        offers = []
        found.push(offers)
      }
      offers.push({ price: String(value.price), currency: String(value.priceCurrency) })
    }
    for (const item of Object.values(value)) collect(item, offers)
  }
  for (const [, body] of html.matchAll(LD_JSON)) {
    try {
      collect(JSON.parse(body))
    } catch {
      // 读不懂的数据里没有可核对的报价
    }
  }
  return found.filter((offers) => offers.length > 0)
}

/** 结构化数据里的全部报价金额，如 ['19.00', '190.00'] */
export const offerPrices = (html) =>
  products(html).flatMap((offers) => offers.map((offer) => offer.price))

/** 各种数字系统的数字与分隔符都换成 ASCII，去掉双向文字控制符，空白统一：两边同样处理后再比 */
const normalize = (text) =>
  text
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\p{Nd}/gu, (digit) => {
      // 每套数字的十个码位连续，从 0 开始
      let zero = digit.codePointAt(0)
      while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1)) && digit.codePointAt(0) - zero < 9)
        zero -= 1
      return String(digit.codePointAt(0) - zero)
    })
    .replace(/٫/g, '.')
    .replace(/٬/g, ',')
    .replace(/[^\S\n]/g, ' ')

const escapePattern = (text) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')

/**
 * 一笔报价在这种语言里可能的写法，币种与金额连在一起。写法与页面的 formatPrice 同源（Intl.NumberFormat）：
 * 整数金额可以省略小数。数字系统除了该语言默认的，也试拉丁与阿拉伯数字：各运行环境的默认可能不同。
 */
function amountPattern({ price, currency }, lang) {
  const patterns = new Set()
  for (const currencyDisplay of ['symbol', 'code'])
    for (const numberingSystem of [undefined, 'latn', 'arab', 'arabext'])
      for (const digits of /^\d+(?:\.0+)?$/.test(price) ? [0, 2] : [2]) {
        const split = (amount, fraction) =>
          new Intl.NumberFormat(lang, {
            style: 'currency',
            currency,
            currencyDisplay,
            ...(numberingSystem && { numberingSystem }),
            minimumFractionDigits: fraction,
            maximumFractionDigits: fraction,
          }).formatToParts(amount)
        const separators = new Set(
          split(1234567.89, 2)
            .filter(({ type }) => type === 'group' || type === 'decimal')
            .map(({ value }) => escapePattern(normalize(value))),
        )
        const joined = [...separators].join('|') || '(?!)'
        const parts = split(Number(price), digits)
        const isNumber = ({ type }) => ['integer', 'group', 'decimal', 'fraction'].includes(type)
        const body = parts
          .map((part) => {
            const value = normalize(part.value)
            if (isNumber(part)) return escapePattern(value)
            return /^\s*$/.test(value) ? '\\s*' : `\\s*${escapePattern(value.trim())}\\s*`
          })
          .join('')
          .replace(/^(?:\\s\*)+|(?:\\s\*)+$/g, '')
        // 前后不能还连着数字（199、19,500、19.50 里的 19 都不算），也不能连着字母（CA$19 不是 $19）
        patterns.add(
          `(?<![A-Za-z\\d])(?<!\\d(?:${joined}))(?:${body})(?!\\d|(?:${joined})\\d|(?<=[^\\d])[A-Za-z])`,
        )
      }
  return new RegExp([...patterns].join('|'), 'g')
}

/** 每笔金额都要连同币种出现在同一块看得见的文字里；金额相同的几笔，页面上也要出现几次 */
function missingAmounts(html, lang, offers, inArea = false) {
  const text = normalize(visibleText(html, inArea))
  const wanted = new Map()
  for (const offer of offers) {
    const key = `${offer.currency} ${offer.price}`
    wanted.set(key, { offer, count: (wanted.get(key)?.count ?? 0) + 1 })
  }
  const missing = []
  for (const [key, { offer, count }] of wanted) {
    const valid = /^\d+(?:\.\d+)?$/.test(offer.price) && /^[A-Z]{3}$/.test(offer.currency)
    if (!valid) missing.push('金额或币种格式不对的一笔')
    else if ((text.match(amountPattern(offer, lang))?.length ?? 0) < count) missing.push(key)
  }
  return missing
}

/** 去掉脚本、样式与注释：里面的标签不是页面上的 */
const markup = (html) =>
  html
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')

/** 结构化数据里有没有商品或报价，不论写没写金额 */
function hasOfferData(html) {
  const sells = (value) => {
    if (value === null || typeof value !== 'object') return false
    const types = [value['@type']].flat().map((type) => String(type).replace(/^.*[/:]/, ''))
    if (types.some((type) => /^(?:Product|ProductGroup|Offer|AggregateOffer)$/.test(type)))
      return true
    return Object.values(value).some(sells)
  }
  for (const [, body] of html.matchAll(LD_JSON)) {
    try {
      if (sells(JSON.parse(body))) return true
    } catch {
      // 读不懂的数据里没有可认的报价
    }
  }
  return false
}

/** 去结账或账单的地址：站内的结账、账单页（可带语言前缀），或支付平台的收银台域名；文档里讲账单的页面不算 */
const CHECKOUT_PATH =
  /^(?:\/[a-z]{2}(?:-[a-z\d]+)*)?\/(?:checkout|(?:app|account|api)\/(?:[^/]+\/)*(?:checkout|billing))(?:\/|$)/i
const checkoutLink = (href) => {
  if (!URL.canParse(href, 'https://site.invalid')) return false
  const { hostname, pathname } = new URL(href, 'https://site.invalid')
  return /^(?:buy|checkout)\./.test(hostname) || CHECKOUT_PATH.test(pathname)
}

/**
 * 没开收费的页面上不该有的东西：套餐区里的链接、按钮与表单，任何地方去结账的链接、
 * 提交到结账地址的表单与按钮，以及 Product / Offer 结构化数据（写了等于告诉搜索引擎现在能买）。没有就是空数组。
 */
function purchaseSignals(html) {
  const found = new Set()
  const area = areaDepth()
  for (const [, close, tag, rest] of markup(html).matchAll(TAG)) {
    const name = tag.toLowerCase()
    const own = attributes(rest)
    area.pass(close, name, rest)
    if (close) continue
    if (area.depth > 0 && /^(?:a|button|form|input|select)$/.test(name))
      found.add('套餐区里有链接或按钮，没开收费时不能有购买入口')
    if (name === 'a' && checkoutLink(own.get('href') ?? '')) found.add('页面上有去结账的链接')
    const submit = own.get(name === 'form' ? 'action' : 'formaction')
    if (/^(?:form|button|input)$/.test(name) && checkoutLink(submit ?? ''))
      found.add('页面上有提交到结账地址的表单或按钮')
  }
  if (hasOfferData(html)) found.add('结构化数据里有商品或报价（Product / Offer），没开收费时不能写')
  return [...found]
}

/** 预告价格页：`data-pricing-amounts` 列出的金额在套餐区里都看得见，没有任何能买的入口与报价 */
function inspectPreview(html, lang, area) {
  const amounts = (area.get('data-pricing-amounts') ?? '')
    .split(',')
    .filter(Boolean)
    .map((item) => {
      const [currency = '', price = ''] = item.split(' ')
      return { currency, price }
    })
  if (amounts.length === 0) return { problem: '预告价格表里没有金额' }
  const problems = purchaseSignals(html)
  const missing = missingAmounts(html, lang, amounts, true)
  if (missing.length > 0) problems.push(`套餐区里看不到这些预告价格：${missing.join('、')}`)
  return problems.length > 0 ? { problem: problems.join('；') } : {}
}

/**
 * 一份定价页 HTML，`lang` 是这个入口应有的语言，`preview` 是它该不该显示预告价格（都取自健康接口，
 * 不听页面自己说的：收费的站误显示成预告页时，「没有购买入口」反而会通过）。
 * `empty` 正式目录里还没有带价格的公开套餐；`problem` 不通过的原因；两者都没有就是通过。
 */
export function inspectPricingHtml(html, lang, preview = false) {
  const actual = tags(html, 'html')[0]?.get('lang') ?? ''
  if (actual.toLowerCase() !== lang.toLowerCase())
    return { problem: `页面语言是 ${actual || '空的'}，这个入口应该是 ${lang}` }
  const area = tags(markup(html), 'section').find((found) => found.has('data-pricing-state'))
  if (!area) return { problem: '页面里没有套餐区' }
  const previewing = area.get('data-pricing-state') === 'preview'
  if (previewing !== preview)
    return {
      problem: preview
        ? '这个站只公开预告价格，页面显示的却是收费的定价页'
        : '这个站已经开了收费，页面显示的却是预告价格',
    }
  if (preview) return inspectPreview(html, lang, area)
  if (area.get('data-pricing-state') !== 'ready')
    return { problem: '一直读不到正式目录，页面停在加载态' }
  const plans = Number(area.get('data-pricing-plans'))
  const offered = products(html).length
  if (plans === 0)
    return offered === 0
      ? { empty: true }
      : { problem: `页面标明没有带价格的公开套餐，结构化数据里却有 ${offered} 个的报价` }
  if (offered === 0) return { problem: '有带价格的公开套餐，但结构化数据里没有报价' }
  if (offered < plans)
    return { problem: `有 ${plans} 个带价格的公开套餐，结构化数据里只有 ${offered} 个的报价` }
  const missing = missingAmounts(html, lang, products(html).flat())
  return missing.length > 0 ? { problem: `页面文字里看不到这些报价：${missing.join('、')}` } : {}
}
