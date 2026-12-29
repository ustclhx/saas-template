/**
 * 判断一份定价页 HTML 里看不看得到价格（openspec marketing-site「公开定价页」），不联网、不引用别的文件：
 * check-pricing-html.mjs 直接引用；自托管的服务器上没有 Node，发布命令把本文件的内容交给 web 容器运行
 * （deploy/selfhost/health.py，随发布包一起带上），两种部署用的是同一份规则。
 */

const attribute = (tag, name) =>
  new RegExp(`\\s${name}\\s*=\\s*["']?([^"'\\s>]*)`, 'i').exec(tag)?.[1]

const tags = (html, name) => html.match(new RegExp(`<${name}\\b[^>]*>`, 'gi')) ?? []

/** 去掉脚本、样式与注释后的页面文字；标签处断开成行，相邻元素里的数字不会连成一个 */
export const visibleText = (html) =>
  html
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, '\n')
    .replace(/&(?:nbsp|#160|#xa0);/gi, ' ')
    .replace(/&(?:quot|#34|#x22);/gi, '"')
    .replace(/&(?:apos|#39|#x27);/gi, "'")
    .replace(/&amp;/gi, '&')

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
  for (const [, body] of html.matchAll(
    /<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/gi,
  )) {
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

/** 每笔报价都要连同币种出现在页面文字里；金额相同的几笔，页面上也要出现几次 */
function missingOffers(html) {
  const lang = attribute(tags(html, 'html')[0] ?? '', 'lang') || 'en'
  const text = normalize(visibleText(html))
  const wanted = new Map()
  for (const offer of products(html).flat()) {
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

/**
 * 一份定价页 HTML：`empty` 正式目录里还没有带价格的公开套餐；`problem` 看不到价格的原因；两者都没有就是通过。
 */
export function inspectPricingHtml(html) {
  const area = tags(html, 'section').find((tag) => attribute(tag, 'data-pricing-state'))
  if (!area) return { problem: '页面里没有套餐区' }
  if (attribute(area, 'data-pricing-state') !== 'ready')
    return { problem: '一直读不到正式目录，页面停在加载态' }
  const plans = Number(attribute(area, 'data-pricing-plans'))
  if (plans === 0) return { empty: true }
  const offered = products(html).length
  if (offered === 0) return { problem: '有带价格的公开套餐，但结构化数据里没有报价' }
  if (offered < plans)
    return { problem: `有 ${plans} 个带价格的公开套餐，结构化数据里只有 ${offered} 个的报价` }
  const missing = missingOffers(html)
  return missing.length > 0 ? { problem: `页面文字里看不到这些报价：${missing.join('、')}` } : {}
}
