// 主题对比度的共享计算：预设测试（test/presets.test.ts）与品牌层检查（scripts/check-brand-contrast.mjs）同源，
// 避免两份逻辑漂移。纯 JS 加 JSDoc，vitest 与 Node 22 都能直接导入；类型声明见 contrast.d.mts。
// 组件改用新的颜色 token 时，同步修改下方 checks 的组合（见 UPSTREAM.md 统一适配规则）。

/** @typedef {Record<string, string>} Vars */
/** @typedef {[number, number, number, number]} Rgba */

/** 解析失败：带上取值所在的变量名，便于报告「无法解析 --x 的取值」 */
export class ColorParseError extends Error {
  /**
   * @param {string} message
   * @param {string | null} variable
   * @param {string | undefined} value
   */
  constructor(message, variable, value) {
    super(message)
    this.name = 'ColorParseError'
    this.variable = variable
    this.value = value
  }
}

/** @param {string} css */
export const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * 取出指定选择器（完全匹配）规则块中的自定义属性
 * @param {string} css
 * @param {string} selector
 * @returns {Vars}
 */
export function block(css, selector) {
  /** @type {Vars} */
  const vars = {}
  for (const match of stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    // 选择器文本可能带着前面的 @import 等语句，只取最后一个分号之后的部分
    const selectors = (match[1] ?? '')
      .split(';')
      .at(-1)
      ?.split(',')
      .map((s) => s.trim())
    if (!selectors?.includes(selector)) continue
    Object.assign(vars, declarations(match[2] ?? ''))
  }
  return vars
}

/**
 * 规则体中的自定义属性（最后一条可以没有分号；忽略 !important）
 * @param {string} body
 * @returns {Vars}
 */
export function declarations(body) {
  /** @type {Vars} */
  const vars = {}
  for (const decl of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)(?:;|$)/g)) {
    vars[/** @type {string} */ (decl[1])] = /** @type {string} */ (decl[2])
      .replace(/!important\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
  }
  return vars
}

/** @param {number} c */
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
/** @param {number} c */
const linearToSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)
/** @param {number} v */
const clamp = (v) => Math.min(1, Math.max(0, v))

/**
 * @param {number} l
 * @param {number} a
 * @param {number} b
 * @returns {[number, number, number]}
 */
function oklabToRgb(l, a, b) {
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return /** @type {[number, number, number]} */ (
    [
      4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
      -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
      -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
    ].map((v) => clamp(linearToSrgb(v)))
  )
}

/**
 * @param {[number, number, number]} rgb
 * @returns {[number, number, number]}
 */
function rgbToOklab([r, g, b]) {
  const [lr, lg, lb] = [r, g, b].map(srgbToLinear)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

/**
 * 按顶层分隔符拆分（括号内的不拆）
 * @param {string} text
 * @param {string} separator 单个字符
 */
export function splitTopLevel(text, separator) {
  const parts = ['']
  let depth = 0
  for (const ch of text) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (ch === separator && depth === 0) parts.push('')
    else parts[parts.length - 1] += ch
  }
  return parts.map((s) => s.trim())
}

/**
 * 颜色函数的参数：现代写法 `a b c / alpha` 与旧写法 `a, b, c[, alpha]`
 * @param {string} args
 * @returns {{ channels: string[], alpha: string | undefined } | null}
 */
function colorArgs(args) {
  const commas = splitTopLevel(args, ',')
  if (commas.length > 1) {
    if (commas.length < 3 || commas.length > 4 || commas.some((c) => !c || /\s/.test(c)))
      return null
    return { channels: commas.slice(0, 3), alpha: commas[3] }
  }
  const [main = '', alpha, ...rest] = args.split('/').map((s) => s.trim())
  if (rest.length > 0 || alpha === '') return null
  const channels = main.split(/\s+/).filter(Boolean)
  return channels.length === 3 ? { channels, alpha } : null
}

/**
 * 数值分量：number、百分比（按 percentScale 换算）、none 视为 0
 * @param {string} token
 * @param {number} percentScale 100% 对应的数值
 */
function numberOf(token, percentScale) {
  if (token === 'none') return 0
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%?)$/i.exec(token)
  if (!m) return Number.NaN
  return m[2] ? (Number(m[1]) / 100) * percentScale : Number(m[1])
}

/** 色相：number（度）、deg、rad、grad、turn；none 为 0 */
function hueOf(/** @type {string} */ token) {
  if (token === 'none') return 0
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i.exec(token)
  if (!m) return Number.NaN
  const n = Number(m[1])
  const unit = (m[2] ?? 'deg').toLowerCase()
  return unit === 'rad'
    ? (n * 180) / Math.PI
    : unit === 'grad'
      ? n * 0.9
      : unit === 'turn'
        ? n * 360
        : n
}

/** @param {string | undefined} token */
const alphaOf = (token) => (token === undefined ? 1 : clamp(numberOf(token, 1)))

/**
 * @param {number} h 度
 * @param {number} s 0–1
 * @param {number} l 0–1
 * @returns {[number, number, number]}
 */
function hslToRgb(h, s, l) {
  /** @param {number} n */
  const f = (n) => {
    const k = (n + h / 30) % 12
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))
  }
  return [f(0), f(8), f(4)]
}

/**
 * 解析为 sRGB（0–1）加不透明度。支持：var()（含默认值）、transparent / black / white、#rgb / #rgba / #rrggbb / #rrggbbaa、
 * rgb() / rgba() 与 hsl() / hsla()（现代与逗号写法、百分比、alpha）、oklch() / oklab()（百分比与 alpha）、
 * color-mix(in oklab|srgb, …)。其他写法抛出 ColorParseError，variable 为取值无法解析（或未定义）的那个变量。
 * @param {string} value
 * @param {Vars} vars
 * @param {number} [depth]
 * @param {string | null} [owner] 当前取值所属的变量名
 * @returns {Rgba}
 */
export function parse(value, vars, depth = 0, owner = null) {
  const v = value.trim()
  const fail = () => new ColorParseError(`无法解析的颜色 ${value}`, owner, value)
  if (depth > 20) throw new ColorParseError(`变量循环 ${value}`, owner, value)
  const fn = /^([a-z-]+)\(([\s\S]*)\)$/i.exec(v)
  const name = fn?.[1]?.toLowerCase()
  const args = fn?.[2]?.trim() ?? ''
  if (name === 'var') {
    const [ref = '', ...fallback] = splitTopLevel(args, ',')
    if (!/^--[\w-]+$/.test(ref)) throw fail()
    const next = vars[ref]
    if (next !== undefined) return parse(next, vars, depth + 1, ref)
    if (fallback.length > 0) return parse(fallback.join(','), vars, depth + 1, owner)
    throw new ColorParseError(`未定义的变量 ${ref}`, ref, undefined)
  }
  const lower = v.toLowerCase()
  if (lower === 'transparent') return [0, 0, 0, 0]
  if (lower === 'black') return [0, 0, 0, 1]
  if (lower === 'white') return [1, 1, 1, 1]
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(v)?.[1]
  if (hex) {
    const full = hex.length <= 4 ? [...hex].map((ch) => ch + ch).join('') : hex
    const [r, g, b, a = 255] = /** @type {string[]} */ (full.match(/../g)).map((h) =>
      Number.parseInt(h, 16),
    )
    return [r / 255, g / 255, b / 255, a / 255]
  }
  if (name === 'color-mix') return colorMix(args, vars, depth, owner, fail)
  const parsed = name ? colorArgs(args) : null
  if (!parsed) throw fail()
  const { channels, alpha } = parsed
  /** @type {Rgba | null} */
  let color = null
  if (name === 'rgb' || name === 'rgba') {
    const [r, g, b] = channels.map((c) => clamp(numberOf(c, 255) / 255))
    color = [
      /** @type {number} */ (r),
      /** @type {number} */ (g),
      /** @type {number} */ (b),
      alphaOf(alpha),
    ]
  } else if (name === 'hsl' || name === 'hsla') {
    const h = hueOf(/** @type {string} */ (channels[0]))
    const [s, l] = channels.slice(1).map((c) => clamp(numberOf(c, 100) / 100))
    color = [
      ...hslToRgb(((h % 360) + 360) % 360, /** @type {number} */ (s), /** @type {number} */ (l)),
      alphaOf(alpha),
    ]
  } else if (name === 'oklch') {
    const l = numberOf(/** @type {string} */ (channels[0]), 1)
    const c = numberOf(/** @type {string} */ (channels[1]), 0.4)
    const h = (hueOf(/** @type {string} */ (channels[2])) * Math.PI) / 180
    color = [...oklabToRgb(l, c * Math.cos(h), c * Math.sin(h)), alphaOf(alpha)]
  } else if (name === 'oklab') {
    const l = numberOf(/** @type {string} */ (channels[0]), 1)
    const [a, b] = channels.slice(1).map((c) => numberOf(c, 0.4))
    color = [...oklabToRgb(l, /** @type {number} */ (a), /** @type {number} */ (b)), alphaOf(alpha)]
  }
  if (!color || color.some((n) => Number.isNaN(n))) throw fail()
  return color
}

/**
 * color-mix(in oklab|srgb, A [p1], B [p2])：百分比按 CSS 规则归一化，合计不足 100% 时按比例降低不透明度
 * @param {string} args
 * @param {Vars} vars
 * @param {number} depth
 * @param {string | null} owner
 * @param {() => ColorParseError} fail
 * @returns {Rgba}
 */
function colorMix(args, vars, depth, owner, fail) {
  const [space, first, second, ...rest] = splitTopLevel(args, ',')
  const method = /^in\s+(oklab|srgb)$/i.exec(space ?? '')?.[1]?.toLowerCase()
  if (!method || !first || !second || rest.length > 0) throw fail()
  /** @param {string} part */
  const split = (part) => {
    const m = /^([\s\S]+?)\s+([\d.]+)%$/.exec(part) ?? /^([\d.]+)%\s+([\s\S]+)$/.exec(part)
    if (!m) return { color: part, p: undefined }
    return /^[\d.]+$/.test(/** @type {string} */ (m[1]))
      ? { color: /** @type {string} */ (m[2]), p: Number(m[1]) / 100 }
      : { color: /** @type {string} */ (m[1]), p: Number(m[2]) / 100 }
  }
  const a = split(first)
  const b = split(second)
  let p1 = a.p ?? (b.p === undefined ? 0.5 : 1 - b.p)
  let p2 = b.p ?? 1 - p1
  const sum = p1 + p2
  if (sum <= 0) throw fail()
  p1 /= sum
  p2 /= sum
  const mixed = (method === 'srgb' ? mixSrgb : mixOklab)(
    parse(a.color, vars, depth + 1, owner),
    p1,
    parse(b.color, vars, depth + 1, owner),
  )
  return sum < 1 ? [mixed[0], mixed[1], mixed[2], mixed[3] * sum] : mixed
}

/**
 * CSS color-mix(in oklab, A p, B)：按预乘不透明度在 oklab 中插值
 * @param {Rgba} a
 * @param {number} p
 * @param {Rgba} b
 * @returns {Rgba}
 */
export function mixOklab(a, p, b) {
  const alpha = a[3] * p + b[3] * (1 - p)
  if (alpha === 0) return [0, 0, 0, 0]
  const la = rgbToOklab([a[0], a[1], a[2]])
  const lb = rgbToOklab([b[0], b[1], b[2]])
  const lab = /** @type {[number, number, number]} */ (
    [0, 1, 2].map(
      (i) =>
        /** @type {number} */ (la[i] * a[3] * p + /** @type {number} */ (lb[i]) * b[3] * (1 - p)) /
        alpha,
    )
  )
  return [...oklabToRgb(...lab), alpha]
}

/**
 * CSS color-mix(in srgb, A p, B)：按预乘不透明度在 sRGB 中插值（Badge 的淡底）
 * @param {Rgba} a
 * @param {number} p
 * @param {Rgba} b
 * @returns {Rgba}
 */
export function mixSrgb(a, p, b) {
  const alpha = a[3] * p + b[3] * (1 - p)
  if (alpha === 0) return [0, 0, 0, 0]
  return /** @type {Rgba} */ (
    [0, 1, 2]
      .map(
        (i) =>
          /** @type {number} */ (a[i] * a[3] * p + /** @type {number} */ (b[i]) * b[3] * (1 - p)) /
          alpha,
      )
      .concat(alpha)
  )
}

/**
 * 半透明前景叠在不透明底色上
 * @param {Rgba} top
 * @param {Rgba} bottom
 * @returns {Rgba}
 */
export function over(top, bottom) {
  const a = top[3]
  return /** @type {Rgba} */ (
    [0, 1, 2]
      .map((i) => /** @type {number} */ (top[i]) * a + /** @type {number} */ (bottom[i]) * (1 - a))
      .concat(1)
  )
}

/**
 * @param {Rgba} c
 * @param {number} a
 * @returns {Rgba}
 */
const alpha = (c, a) => [c[0], c[1], c[2], c[3] * a]
/** @param {Rgba} c */
const luminance = (c) =>
  0.2126 * srgbToLinear(c[0]) + 0.7152 * srgbToLinear(c[1]) + 0.0722 * srgbToLinear(c[2])

/**
 * WCAG 对比度；底色先叠在页面背景上，前景再叠在底色上
 * @param {Rgba} fg
 * @param {Rgba} bg
 * @param {Rgba} [backdrop] 页面背景，缺省为白色
 */
export function contrast(fg, bg, backdrop = [1, 1, 1, 1]) {
  // 半透明底色叠在页面背景（backdrop）上，页面背景本身再叠在白色上
  const base = over(bg, over(backdrop, [1, 1, 1, 1]))
  const [hi, lo] = [luminance(over(fg, base)), luminance(base)].sort((x, y) => y - x)
  return /** @type {number} */ (hi + 0.05) / /** @type {number} */ (lo + 0.05)
}

/**
 * 从 badge.tsx 源码读取 badgeColors（Node 无法直接导入 .tsx，检查脚本用它）
 * @param {string} source
 * @returns {Record<string, string>}
 */
export function badgeColorsFromSource(source) {
  const body = /const badgeColors = \{([^}]*)\}/.exec(source)?.[1]
  if (!body) throw new Error('badge.tsx 中找不到 badgeColors')
  return Object.fromEntries(
    [...body.matchAll(/([\w-]+)\s*:\s*'([^']+)'/g)].map((m) => [
      /** @type {string} */ (m[1]),
      /** @type {string} */ (m[2]),
    ]),
  )
}

/**
 * @typedef {object} StatusTone
 * @property {string} fg 文字色变量
 * @property {string | null} bg 淡底色变量；透明底为 null
 * @property {number} light 浅色下淡底的不透明度（0–1）
 * @property {number} dark 深色下淡底的不透明度（0–1）
 * @property {boolean} hover 是否会叠在悬停底色上（hoverStatusTones）
 */

/**
 * 从 lib/status-tone.ts 源码读取状态配色并解析成「文字色 + 浅色 / 深色淡底」。
 * 每项只接受 `bg-<色>[/<透明度>] text-<色> [dark:bg-<色>/<透明度>]`，文字不带透明度；其余写法报错，防止配色绕过检查。
 * @param {string} source
 * @returns {Record<string, StatusTone>}
 */
export function statusTonesFromSource(source) {
  const body = /export const statusTone = \{([\s\S]*?)\n\}/.exec(source)?.[1]
  if (!body) throw new Error('status-tone.ts 中找不到 statusTone')
  /** @type {Record<string, StatusTone>} */
  const tones = {}
  for (const m of body.matchAll(/^\s*([\w-]+)\s*:\s*'([^']+)'/gm)) {
    const [, name, classes] = /** @type {[string, string, string]} */ (/** @type {unknown} */ (m))
    /** @type {Partial<Record<'fg' | 'bg' | 'darkBg', [string | null, number]>>} */
    const parts = {}
    for (const cls of classes.split(/\s+/)) {
      // 描边不参与文字对比度（文字本身传达状态）
      if (cls === 'inset-ring' || cls === 'inset-ring-border') continue
      if (cls === 'bg-transparent') {
        parts.bg = [null, 0]
        continue
      }
      const hit = /^(dark:bg|bg|text)-([a-z][\w-]*?)(?:\/(\d+))?$/.exec(cls)
      if (!hit)
        throw new Error(
          `statusTone.${name} 的类名 ${cls} 无法检查对比度：只允许 bg-、text-、dark:bg-、bg-transparent 与 inset-ring 描边`,
        )
      const key = hit[1] === 'text' ? 'fg' : hit[1] === 'bg' ? 'bg' : 'darkBg'
      // 文字透明度会让对比度低于按不透明文字算出的值；状态文字一律用不透明的文字色
      if (key === 'fg' && hit[3] !== undefined) {
        throw new Error(`statusTone.${name} 的文字类 ${cls} 不能带透明度，改用不透明的文字色`)
      }
      parts[key] = [`--${hit[2]}`, hit[3] === undefined ? 1 : Number(hit[3]) / 100]
    }
    if (!parts.fg || !parts.bg) throw new Error(`statusTone.${name} 需要同时有 bg- 与 text-`)
    if (parts.bg[0] === null && parts.darkBg) {
      throw new Error(`statusTone.${name} 为透明底时不能再写 dark:bg-`)
    }
    if (parts.darkBg && parts.darkBg[0] !== parts.bg[0]) {
      throw new Error(`statusTone.${name} 的 dark:bg- 须与 bg- 同色，只改透明度`)
    }
    tones[name] = {
      fg: /** @type {string} */ (parts.fg[0]),
      bg: parts.bg[0],
      light: parts.bg[1],
      dark: (parts.darkBg ?? parts.bg)[1],
      hover: false,
    }
  }
  if (Object.keys(tones).length === 0) throw new Error('statusTone 为空')
  const hoverList = /export const hoverStatusTones = \[([^\]]*)\]/.exec(source)?.[1]
  if (hoverList === undefined) throw new Error('status-tone.ts 中找不到 hoverStatusTones')
  for (const [, name] of hoverList.matchAll(/'([\w-]+)'/g)) {
    const tone = tones[/** @type {string} */ (name)]
    if (!tone) throw new Error(`hoverStatusTones 中的 ${name} 不在 statusTone 里`)
    tone.hover = true
  }
  return tones
}

/**
 * @typedef {object} Check
 * @property {string} name 组合名
 * @property {string} fgVar 前景变量
 * @property {string} bgVar 背景变量
 * @property {number} min 阈值
 * @property {number} [ratio] 对比度；解析失败时缺省
 * @property {ColorParseError} [error] 解析失败的原因
 */

/**
 * 需要满足对比度的组合；与 Button、Alert、Dialog 等组件实际使用的类名对应。
 * 每组带上两侧的变量名；某组取值无法解析时，该组带 error 而不是整体抛出。
 * @param {Vars} vars
 * @param {'light' | 'dark'} mode
 * @param {Record<string, string>} badgeColors badge.tsx 的 badgeColors
 * @param {Record<string, StatusTone>} statusTones lib/status-tone.ts 的状态配色
 * @returns {Check[]}
 */
export function checks(vars, mode, badgeColors, statusTones) {
  /** @param {string} name */
  const c = (name) => parse(`var(${name})`, vars)
  /** @param {Rgba} top */
  // 页面背景本身半透明时先叠在白色上；半透明的面（卡片、弹窗）也先叠在页面上，再作为下层使用
  const onPage = (top) => over(top, over(c('--background'), [1, 1, 1, 1]))
  // Button destructive：浅色 /10、悬停 /15；深色 /15、悬停 /20
  const [rest, hover] = mode === 'light' ? [0.1, 0.15] : [0.15, 0.2]
  /**
   * @param {string} name
   * @param {number} min
   * @param {string} fgVar
   * @param {string} bgVar
   * @param {() => Rgba} fg
   * @param {() => Rgba} bg
   * @returns {Check}
   */
  const check = (name, min, fgVar, bgVar, fg, bg) => {
    try {
      return { name, fgVar, bgVar, min, ratio: contrast(fg(), bg(), c('--background')) }
    } catch (error) {
      if (!(error instanceof ColorParseError)) throw error
      return { name, fgVar, bgVar, min, error }
    }
  }
  /**
   * 两侧都是变量本身（或底色叠在页面上）时的简写
   * @param {string} name
   * @param {string} fgVar
   * @param {string} bgVar
   * @param {{ onPage?: boolean }} [opts]
   */
  const pair = (name, fgVar, bgVar, opts = {}) =>
    /** @type {const} */ ([
      name,
      fgVar,
      bgVar,
      () => c(fgVar),
      () => (opts.onPage ? onPage(c(bgVar)) : c(bgVar)),
    ])
  /** @param {[string, string, string, () => Rgba, () => Rgba]} args */
  const text = ([name, fgVar, bgVar, fg, bg]) => check(name, 4.5, fgVar, bgVar, fg, bg)
  /** @param {[string, string, string, () => Rgba, () => Rgba]} args */
  const ui = ([name, fgVar, bgVar, fg, bg]) => check(name, 3, fgVar, bgVar, fg, bg)
  const surfaces = /** @type {const} */ (['--background', '--card', '--surface-5'])
  return [
    text(pair('正文 foreground / background', '--foreground', '--background')),
    text(pair('card-foreground / card', '--card-foreground', '--card')),
    text(pair('popover-foreground / popover', '--popover-foreground', '--popover')),
    text(pair('muted-foreground / background', '--muted-foreground', '--background')),
    text(pair('muted-foreground / muted', '--muted-foreground', '--muted', { onPage: true })),
    text(pair('弹窗内 muted-foreground / surface-5', '--muted-foreground', '--surface-5')),
    text(pair('弹窗内 muted-foreground / surface-7', '--muted-foreground', '--surface-7')),
    text(pair('主按钮文字', '--primary-foreground', '--primary')),
    text([
      '主按钮悬停',
      '--primary-foreground',
      '--primary',
      () => c('--primary-foreground'),
      () => mixOklab(c('--primary'), 0.88, [0, 0, 0, 1]),
    ]),
    text([
      '主按钮按下',
      '--primary-foreground',
      '--primary',
      () => c('--primary-foreground'),
      () => mixOklab(c('--primary'), 0.78, [0, 0, 0, 1]),
    ]),
    text(pair('secondary 按钮', '--secondary-foreground', '--tint', { onPage: true })),
    text(pair('ghost 按钮悬停', '--foreground', '--hover', { onPage: true })),
    text(pair('灰色实心 Badge', '--foreground', '--neutral-fill', { onPage: true })),
    text(pair('destructive 文字 / background', '--destructive', '--background')),
    text([
      'destructive 按钮',
      '--destructive',
      `--destructive 的 ${rest * 100}% 淡底`,
      () => c('--destructive'),
      () => onPage(alpha(c('--destructive'), rest)),
    ]),
    text([
      'destructive 按钮悬停',
      '--destructive',
      `--destructive 的 ${hover * 100}% 淡底`,
      () => c('--destructive'),
      () => onPage(alpha(c('--destructive'), hover)),
    ]),
    text([
      'Alert text-destructive/90 / card',
      '--destructive',
      '--card',
      () => alpha(c('--destructive'), 0.9),
      () => c('--card'),
    ]),
    ui(pair('焦点环 / background', '--focus-ring', '--background')),
    ui(pair('焦点环 / 主按钮', '--focus-ring', '--primary')),
    // Button link 变体：强调色作文字，页面与卡片上 ≥ 4.5:1
    text(pair('link 文字 / background', '--primary-text', '--background')),
    text(pair('link 文字 / card', '--primary-text', '--card')),
    // Input / Textarea：悬停底色上的占位文字
    text(pair('占位文字 / 悬停的输入框', '--muted-foreground', '--hover', { onPage: true })),
    // 输入框错误态边框 aria-invalid:border-destructive（页面与弹窗上；上游 /50 只有约 2.5:1）
    ui(pair('错误边框 / background', '--destructive', '--background')),
    ui(pair('错误边框 / surface-5', '--destructive', '--surface-5')),
    // Tooltip：反色气泡
    text(pair('Tooltip background / foreground', '--background', '--foreground')),
    // Checkbox 未选中的方框、Switch 关闭态轨道：页面、卡片与弹窗（surface-5）上都要 ≥ 3:1
    ...surfaces.map((surface) =>
      ui(pair(`control-border / ${surface}`, '--control-border', surface)),
    ),
    // 悬停时复选框所在行 / 开关行的底色
    ui(pair('control-border / 悬停底色', '--control-border', '--hover', { onPage: true })),
    // Switch：开启态轨道与页面、白色滑块与两种轨道（关闭轨道半透明，分别叠在页面、卡片、弹窗上）
    ui(pair('Switch 开启轨道 / background', '--fluid-accent', '--background')),
    ...surfaces.map((surface) =>
      ui([
        `Switch 滑块 / 关闭轨道 on ${surface}`,
        '--switch-thumb-off',
        '--control-border',
        () => c('--switch-thumb-off'),
        () => over(c('--control-border'), onPage(c(surface))),
      ]),
    ),
    ui(pair('Switch 滑块 / 开启轨道', '--switch-thumb-on', '--fluid-accent')),
    // Badge solid：正文色文字在「色值 15% + 页面背景」的淡底上；
    // 灰色实心 Badge 用 --neutral-fill，已由上面「灰色实心 Badge」一组覆盖
    ...Object.entries(badgeColors)
      .filter(([name]) => name !== 'gray')
      .map(([name, value]) =>
        text([
          `Badge ${name}`,
          '--foreground',
          /^var\((--[\w-]+)\)$/.exec(value)?.[1] ?? value,
          () => c('--foreground'),
          () => parse(`color-mix(in srgb, ${value} 15%, var(--background))`, vars),
        ]),
      ),
    // 状态徽标与提示条（工具调用、对话结束状态、Agent 审批等）：小字在自身淡底上，淡底叠在徽标实际所在的表面上——
    // 页面、卡片、应用对话区（--surface-2，chat-page 在应用框架内）与嵌入对话侧栏（--surface-3，EmbeddedChat）；
    // hoverStatusTones 中的项（可展开的工具卡片头部）悬停时在徽标下多叠一层 --hover，同样要达标
    ...Object.entries(statusTones).flatMap(([name, tone]) => {
      const opacity = tone[mode]
      return /** @type {const} */ ([
        '--background',
        '--card',
        '--surface-2',
        '--surface-3',
      ]).flatMap((surface) =>
        (tone.hover ? [false, true] : [false]).map((hovered) =>
          text([
            `状态配色 ${name} / ${surface}${hovered ? ' 悬停' : ''}`,
            tone.fg,
            `${tone.bg === null ? '透明底' : `${tone.bg} 的 ${Math.round(opacity * 100)}% 淡底`}${hovered ? ' + --hover' : ''}`,
            () => c(tone.fg),
            () => {
              const ground = onPage(c(surface))
              const under = hovered ? over(c('--hover'), ground) : ground
              return tone.bg === null ? under : over(alpha(c(tone.bg), opacity), under)
            },
          ]),
        ),
      )
    }),
    // 成功色作文字（Alert success、后台「已配置」等）用 --success-text；--success 只作图标（≥ 3:1）
    text(pair('success-text / background', '--success-text', '--background')),
    text(pair('Alert success / card', '--success-text', '--card')),
    ui(pair('成功图标 / background', '--success', '--background')),
    ui(pair('成功图标 / card', '--success', '--card')),
    // 图表色（@saas/ui/charts）：系列色与走势线是图上唯一的数据标识，对卡片 ≥ 3:1；
    // 留存表每档格子里的文字对格子底色 ≥ 4.5:1（各档文字色见 globals.css 的 --chart-ramp-text-N）
    ...['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-spark'].map((name) =>
      ui(pair(`图表 ${name} / card`, name, '--card')),
    ),
    ...[1, 2, 3, 4, 5, 6].map((step) =>
      text(pair(`留存格 ${step} 文字`, `--chart-ramp-text-${step}`, `--chart-ramp-${step}`)),
    ),
    // 危险色文字在浅红底上（Studio 积分不足提示：桌面在页面上，手机在吸底的卡片上；浅红底半透明时两者不同）
    text(
      pair('destructive / destructive-light', '--destructive', '--destructive-light', {
        onPage: true,
      }),
    ),
    text([
      'destructive / destructive-light on card',
      '--destructive',
      '--destructive-light',
      () => c('--destructive'),
      () => over(c('--destructive-light'), onPage(c('--card'))),
    ]),
  ]
}
