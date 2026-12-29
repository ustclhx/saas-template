// 不引用任何模块：前置 Worker 的项目钩子上报路径时也用它，而 indexnow-key.ts 会带入整个 @saas/config。

/** 长得像密钥、其实是公开固定地址的文件名（8 个字符以上的才会混淆），照原样记录 */
const PUBLIC_NAMES = new Set(['indexnow', 'llms-full', 'security'])

/**
 * 请求日志与错误上报里的路径：形如 `/<密钥>.txt` 的地址（含大小写、百分号编码、语言前缀与尾斜杠变体，
 * 不论是否为当前密钥）一律记作 `/{key}.txt`；公开的固定文件名（`/llms-full.txt`、`/indexnow.txt` 等）与其他路径原样返回。
 */
export function requestLogPath(path: string): string {
  let decoded = path
  try {
    decoded = decodeURIComponent(path)
  } catch {
    // 非法编码按原文判断
  }
  const name = /^(?:\/[^/]+)?\/([a-z0-9-]{8,128})\.txt\/*$/i.exec(decoded)?.[1]
  return name && !PUBLIC_NAMES.has(name.toLowerCase()) ? '/{key}.txt' : path
}
