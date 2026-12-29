// 从页面文字里认出金额：定价页构建检查（check-pricing-html.mjs）与上线检查（check-geo.mjs）共用。
// 只认常见写法，不追求认全各语言。

/**
 * 与英文单词、人名或常见缩写同形的币种代码（TOP 10、ALL 50 states、PHP 8）：带两位小数才算金额。
 * 旁边有货币符号的由符号那一支拦下。
 */
export const AMBIGUOUS_CODES =
  'ALL AMD ANG ARS BAM BOB CAD COP CUP DOP ERN GEL GIP INR LAK MAD MOP MRU NAD PEN PHP RON RSD RUB SAR SDG SHP SOS SSP STD STN TOP TRY XPF YER ZAR'.split(
    ' ',
  )
const CODES = [...Intl.supportedValuesOf('currency'), 'RMB']
  .filter((code) => !AMBIGUOUS_CODES.includes(code))
  .join('|')
const AMBIGUOUS = `(?:${AMBIGUOUS_CODES.join('|')})`
const DECIMAL = '\\d[\\d.,]*[.,]\\d{2}(?!\\d)'
const PREFIX = `\\p{Sc}|(?<!\\p{L})(?:${CODES}|kr\\.?|Rp|Rs\\.?|Fr\\.?)`
const SUFFIX = `\\p{Sc}|元|円|원|(?:${CODES}|kr|zł|Kč|Ft|lei|лв)(?!\\p{L})`
const VISIBLE_AMOUNT = new RegExp(
  `(?:${PREFIX})\\s*\\d[\\d.,]*|\\d(?:[\\d.,\\s]*\\d)?\\s*(?:${SUFFIX})` +
    `|(?<!\\p{L})${AMBIGUOUS}\\s*${DECIMAL}|(?<![\\d.,])${DECIMAL}\\s*${AMBIGUOUS}(?!\\p{L})`,
  'u',
)

const ENTITIES = { nbsp: ' ', amp: '&', dollar: '$', euro: '€', pound: '£', yen: '¥', cent: '¢' }
export const decodeEntities = (text) =>
  text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, decimal, hex, name) => {
    const code = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : undefined
    if (code !== undefined) return code <= 0x10ffff ? String.fromCodePoint(code) : whole
    return ENTITIES[name.toLowerCase()] ?? whole
  })

/** 文字里第一处金额；没有返回 undefined */
export const findVisibleAmount = (text) => VISIBLE_AMOUNT.exec(text)?.[0].trim()
