import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * 当前模块是否作为入口被 `node <脚本>` 直接运行（而不是被 import）。
 *
 * 各脚本统一用它判断入口，原因：
 * - import.meta.url 是百分号编码的 URL，直接拼 `file://${argv[1]}` 或比较 URL 的 pathname，
 *   在路径含空格、中文时永远不相等；
 * - Node 默认按真实路径加载入口，import.meta.url 已解析掉符号链接，而 argv[1] 保留调用时的写法。
 *   macOS 的临时目录（/var → /private/var）在符号链接下，在临时副本里运行时不解析就会判为「未直接运行」；
 *   脚本自身所在目录是符号链接时也一样，所以两边都取真实路径再比较；
 * - 判断失败的检查脚本会什么都不做、以 0 退出，静默通过比报错更危险。
 *
 * @param {string} importMetaUrl 调用方的 import.meta.url
 * @param {string | undefined} [argv1] 默认 process.argv[1]；缺失或文件不存在时返回 false
 */
export function isMain(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1 || !existsSync(argv1)) return false
  try {
    const entry = pathToFileURL(realpathSync(argv1)).href
    const self = pathToFileURL(realpathSync(fileURLToPath(importMetaUrl))).href
    return entry === self
  } catch {
    return false
  }
}
