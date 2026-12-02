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
 * 解析为 sRGB（0–1）加不透明度；支持 var()、#hex、rgb()、oklch()、color-mix(in oklab|srgb, …)。
 * 失败时抛出 ColorParseError，variable 为取值无法解析（或未定义）的那个变量。
 * @param {string} value
 * @param {Vars} vars
 * @param {number} [depth]
 * @param {string | null} [owner] 当前取值所属的变量名
 * @returns {Rgba}
 */
export function parse(value, vars, depth = 0, owner = null) {
  const v = value.trim()
  if (depth > 20) throw new ColorParseError(`变量循环 ${value}`, owner, value)
  const ref = /^var\((--[\w-]+)\)$/.exec(v)
  if (ref) {
    const name = /** @type {string} */ (ref[1])
    const next = vars[name]
    if (next === undefined) throw new ColorParseError(`未定义的变量 ${name}`, name, undefined)
    return parse(next, vars, depth + 1, name)
  }
  if (v === 'transparent') return [0, 0, 0, 0]
  if (v === 'black') return [0, 0, 0, 1]
  if (v === 'white') return [1, 1, 1, 1]
  const hex = /^#([0-9a-f]{6})$/i.exec(v)
  if (hex) {
    const n = Number.parseInt(/** @type {string} */ (hex[1]), 16)
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1]
  }
  const rgb = /^rgb\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+))?\s*\)$/.exec(v)
  if (rgb) {
    const [r, g, b] = [rgb[1], rgb[2], rgb[3]].map((c) => Number(c) / 255)
    return [
      /** @type {number} */ (r),
      /** @type {number} */ (g),
      /** @type {number} */ (b),
      rgb[4] === undefined ? 1 : Number(rgb[4]),
    ]
  }
  const oklch = /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(v)
  if (oklch) {
    const [l, c, h] = [Number(oklch[1]), Number(oklch[2]), (Number(oklch[3]) * Math.PI) / 180]
    return [...oklabToRgb(l, c * Math.cos(h), c * Math.sin(h)), 1]
  }
  const mix = /^color-mix\(in (oklab|srgb),\s*(.+?)\s+([\d.]+)%,\s*(.+)\)$/.exec(v)
  if (mix)
    return (mix[1] === 'srgb' ? mixSrgb : mixOklab)(
      parse(/** @type {string} */ (mix[2]), vars, depth + 1, owner),
      Number(mix[3]) / 100,
      parse(/** @type {string} */ (mix[4]), vars, depth + 1, owner),
    )
  throw new ColorParseError(`无法解析的颜色 ${value}`, owner, value)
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
 * WCAG 对比度；底色先叠在白色上，前景再叠在底色上
 * @param {Rgba} fg
 * @param {Rgba} bg
 */
export function contrast(fg, bg) {
  const base = over(bg, [1, 1, 1, 1])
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
 * @returns {Check[]}
 */
export function checks(vars, mode, badgeColors) {
  /** @param {string} name */
  const c = (name) => parse(`var(${name})`, vars)
  /** @param {Rgba} top */
  const onPage = (top) => over(top, c('--background'))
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
      return { name, fgVar, bgVar, min, ratio: contrast(fg(), bg()) }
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
        () => over(c('--control-border'), c(surface)),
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
  ]
}
