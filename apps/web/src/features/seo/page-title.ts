// 页面标题加站名：标题已经够长时不加「 | 站名」，免得搜索结果里把正文截掉。
// 长度按搜索结果里的显示宽度估：中文、日文、韩文和全角字符一个算两个，其余一个（与总控台体检同一口径）。

/** 整个标题超过这个显示宽度就不再加站名（谷歌桌面结果约 600 像素，约合 60 个英文字符） */
export const TITLE_WIDTH_LIMIT = 60

const WIDE =
  /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏ꥠ-꥿가-힣豈-﫿︐-︙︰-﹯＀-｠￠-￦\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u

/** 按字形簇计宽：东亚宽字符和表情算 2，其余算 1 */
export function displayWidth(text: string) {
  let width = 0
  for (const { segment } of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text))
    width += EMOJI.test(segment) || WIDE.test(segment) ? 2 : 1
  return width
}

/** 计宽前按体检的规则处理空白：连续空白算一个，首尾空白不算（与总控台体检一致） */
const squeezeSpace = (text: string) => text.replace(/[ \t\n\r\f\v]+/g, ' ').replace(/^ | $/g, '')

/** 「标题 + 分隔符 + 站名」作为一个整体的显示宽度是否超过上限 */
export function fitsWithBrand(fullTitle: string, limit = TITLE_WIDTH_LIMIT) {
  return displayWidth(squeezeSpace(fullTitle)) <= limit
}

/**
 * 「标题 | 站名」放得下就加站名，放不下只用标题；标题本身就是站名时不重复。
 * 项目用别的分隔符（如中日文全角「｜」）或自有拼法时，先按自己的方式拼出完整标题，再用 fitsWithBrand 判断。
 */
export function withBrand(
  title: string,
  brand: string,
  { separator = ' | ', limit = TITLE_WIDTH_LIMIT }: { separator?: string; limit?: number } = {},
) {
  if (!brand || title === brand) return title
  const full = `${title}${separator}${brand}`
  return fitsWithBrand(full, limit) ? full : title
}
