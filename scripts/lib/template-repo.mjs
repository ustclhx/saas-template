import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** 只存在于模板仓库、不进衍生项目的文件 */
const TEMPLATE_MARKERS = ['scripts/template-release.mjs', '.github/workflows/template-release.yml']

export function isTemplateRepo(root) {
  return TEMPLATE_MARKERS.some((file) => existsSync(join(root, file)))
}

/** 由模板生成的衍生项目。模板仓库即使误提交了 .template-base.json 也按模板处理，只在模板执行的检查不能被绕过。 */
export function isDerived(root) {
  return !isTemplateRepo(root) && existsSync(join(root, '.template-base.json'))
}
