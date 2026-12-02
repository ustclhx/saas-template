// 按 src/lib/type-scale.ts 的 typeStyles 重写同文件 <generated:type-classes> 区块。
// 上游 Fluid 的同名生成脚本没有随源码分发，模板按其输出格式自带一份；新增或修改字号角色时只改 typeStyles，
// 再运行 `node packages/ui/scripts/generate-type-scale.mjs`（加 --check 只校验不写入）。
// 读取 .ts 依赖 Node 22.18 起默认开启的类型擦除。
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const TYPE_SCALE_FILE = resolve(import.meta.dirname, '../src/lib/type-scale.ts')
const START = '// <generated:type-classes>\n'
const END = '\n// </generated:type-classes>'
const LINE_WIDTH = 100

function key(role) {
  return /^[A-Za-z_$][\w$]*$/.test(role) ? role : `'${role}'`
}

// 与 Biome 格式化结果一致：单行超过行宽时把值换到下一行。
function entry(role, value) {
  const line = `    ${key(role)}: '${value}',`
  return line.length <= LINE_WIDTH ? line : `    ${key(role)}:\n      '${value}',`
}

/** 每个角色在每档的类名：CSS 变量取值，px 作回退。 */
export function renderTypeClasses(typeStyles) {
  const lines = ['const typeClasses = {']
  for (const variant of ['default', 'compact']) {
    const suffix = variant === 'default' ? '' : '-compact'
    lines.push(`  ${variant}: {`)
    for (const [role, steps] of Object.entries(typeStyles)) {
      const { size, leading } = steps[variant]
      lines.push(
        entry(
          role,
          `text-[length:var(--fs-${role}${suffix},${size}px)] leading-[var(--lh-${role}${suffix},${leading}px)]`,
        ),
      )
    }
    lines.push('  },')
  }
  lines.push('} as const satisfies Record<TypeScaleVariant, Record<TypeScaleRole, string>>', '')
  return lines.join('\n')
}

/** 返回替换生成区块后的文件内容。 */
export function withGeneratedBlock(source, typeStyles) {
  const start = source.indexOf(START)
  const end = source.indexOf(END)
  if (start < 0 || end < start) throw new Error('type-scale.ts 缺少 <generated:type-classes> 标记')
  return `${source.slice(0, start + START.length)}${renderTypeClasses(typeStyles)}${source.slice(end)}`
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { typeStyles } = await import(pathToFileURL(TYPE_SCALE_FILE).href)
  const source = readFileSync(TYPE_SCALE_FILE, 'utf8')
  const next = withGeneratedBlock(source, typeStyles)
  if (process.argv.includes('--check')) {
    if (next !== source) {
      console.error('type-scale.ts 的 typeClasses 与 typeStyles 不一致，请运行本脚本重新生成')
      process.exitCode = 1
    }
  } else if (next !== source) {
    writeFileSync(TYPE_SCALE_FILE, next)
    console.log('已重写 type-scale.ts 的 typeClasses')
  } else {
    console.log('typeClasses 已是最新')
  }
}
