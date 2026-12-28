/**
 * 前置的服务绑定只有一种写法：恰好一条 { "binding": "MAIN", "service": "<同环境主 Worker>" }。
 * 多写的字段（具名入口、环境、跨账号授权等）会让前置绑到别处，所以按字段名逐个核对，不只比较 service。
 * 合并检查、前置构建与发布核对共用；单独成文件，构建只需引用它。返回问题文字，null 表示通过。
 */
export function mainBindingProblem(services, mainName) {
  const expected = `{ "binding": "MAIN", "service": "${mainName ?? '<主 Worker 名>'}" }`
  const list = Array.isArray(services) ? services : []
  if (list.length !== 1)
    return `的 services 应恰好一条 ${expected}，现在有 ${list.length} 条${list.length ? `（${list.map((item) => item?.binding).join('、')}）` : ''}`
  const [binding] = list
  const extra = Object.keys(binding).filter((key) => !['binding', 'service'].includes(key))
  if (extra.length) return `的 MAIN 绑定多写了 ${extra.join('、')}，只能是 ${expected}`
  if (!mainName || binding.binding !== 'MAIN' || binding.service !== mainName)
    return `的 services 应为 ${expected}，指向同一环境的主 Worker，现在是 ${binding.binding} → ${binding.service}`
  return null
}
