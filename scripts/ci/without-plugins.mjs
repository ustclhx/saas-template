#!/usr/bin/env node
// 去掉全部可选插件跑 web 类型检查与单元测试：核心测试不能依赖某个插件存在
// （插件路由、文案键、栏目 id、插件 id）。生成项目可按需去掉插件，否则只在 Nightly 生成副本时才暴露。
// 临时改写 template.config.ts（plugins: {}，图片与视频随 media 插件一起关），结束后恢复并重新生成注册文件。
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from '../lib/is-main.mjs'
import { configCall, staticCollection } from '../plugins/static-config.mjs'

const root = join(import.meta.dirname, '../..')
const configPath = join(root, 'template.config.ts')

/** plugins 置空；ai.image / ai.video 依赖 media 插件，一并关闭 */
export function withoutPlugins(source) {
  const members = configCall(source, 'defineTemplateConfig').members
  const edits = []
  const plugins = members.find(({ key }) => key === 'plugins')
  if (plugins) edits.push({ start: plugins.valueStart, end: plugins.end, value: '{}' })
  const ai = members.find(({ key }) => key === 'ai')
  if (ai)
    for (const field of staticCollection(source, ai.valueStart).members)
      if (field.key === 'image' || field.key === 'video')
        edits.push({ start: field.valueStart, end: field.end, value: 'false' })
  return edits
    .sort((a, b) => b.start - a.start)
    .reduce(
      (text, { start, end, value }) => `${text.slice(0, start)}${value}${text.slice(end)}`,
      source,
    )
}

function run(command, args, cwd = root) {
  console.log(`\n$ ${[command, ...args].join(' ')}`)
  return spawnSync(command, args, { cwd, stdio: 'inherit' }).status === 0
}

if (isMain(import.meta.url)) {
  const original = readFileSync(configPath, 'utf8')
  // Ctrl+C 只结束子进程，本进程照常走到 finally 恢复配置
  process.on('SIGINT', () => {})
  let ok = false
  try {
    writeFileSync(configPath, withoutPlugins(original))
    ok =
      run('pnpm', ['--filter', '@saas/web', 'typecheck']) &&
      run('pnpm', ['exec', 'vitest', 'run', '--project', 'unit'], join(root, 'apps/web'))
  } finally {
    writeFileSync(configPath, original)
    run('node', ['scripts/plugins/generate.mjs'])
  }
  if (!ok) {
    console.error(
      '\n去掉全部可选插件后 web 类型检查或单元测试失败：核心测试不要写死插件的路由、文案键、栏目 id 或插件 id。' +
        '\n断言按 webPlugins / templateConfig.plugins 实际启用的插件分支（it.skipIf），夹具用 `as` 按测试数据断言类型。',
    )
    process.exit(1)
  }
}
