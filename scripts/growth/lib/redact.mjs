/**
 * add-growth-autoprovision 决策 3：输出与清单统一经过 redact 层。它记住本次运行读到或生成的全部密钥值，
 * 输出前逐一替换；URL 编码后的形式一并替换，避免出现在带查询参数的错误信息里。
 */

export const REDACTED = '[已隐藏]'
/** 太短的值替换后会误伤正常文字，也不可能是有效密钥。 */
const MIN_SECRET_LENGTH = 6

export function createRedactor() {
  const secrets = new Set()

  function add(value) {
    if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) return value
    secrets.add(value)
    const encoded = encodeURIComponent(value)
    if (encoded !== value) secrets.add(encoded)
    return value
  }

  function apply(text) {
    let out = String(text)
    // 长的先替换，避免某个密钥是另一个的子串时只替换一半
    for (const secret of [...secrets].sort((a, b) => b.length - a.length))
      out = out.split(secret).join(REDACTED)
    return out
  }

  /** 递归检查对象中的字符串是否含已登记的密钥，返回命中路径（不返回值本身）。 */
  function findLeaks(value, path = '$') {
    if (typeof value === 'string')
      return [...secrets].some((secret) => value.includes(secret)) ? [path] : []
    if (Array.isArray(value)) return value.flatMap((item, i) => findLeaks(item, `${path}[${i}]`))
    if (value && typeof value === 'object')
      return Object.entries(value).flatMap(([key, item]) => [
        ...findLeaks(key, `${path}.<key>`),
        ...findLeaks(item, `${path}.${key}`),
      ])
    return []
  }

  return {
    add,
    apply,
    findLeaks,
    get size() {
      return secrets.size
    },
  }
}
