#!/usr/bin/env node
// 去掉全部可选插件跑 web 类型检查与单元测试：核心测试不能依赖某个插件存在
// （插件路由、文案键、栏目 id、插件 id）。生成项目可按需去掉插件，否则只在 Nightly 生成副本时才暴露。
// 临时改写 template.config.ts（plugins: {}，图片与视频随 media 插件一起关），再检查单语言类型，结束后恢复配置、注册文件与文案。
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from '../lib/is-main.mjs'
import { configCall, staticCollection } from '../plugins/static-config.mjs'

const root = join(import.meta.dirname, '../..')
const configPath = join(root, 'template.config.ts')
const web = join(root, 'apps/web')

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

// 复用本轮已生成的路由与内容，只重新编译文案并检查包含核心测试的 src。
function checkSingleLocale(source) {
  const config = configCall(source, 'defineTemplateConfig')
  const i18n = config.members.find(({ key }) => key === 'i18n')
  const enabled =
    i18n && staticCollection(source, i18n.valueStart).members.find(({ key }) => key === 'enabled')
  if (enabled && source.slice(enabled.valueStart, enabled.end) === 'false') return true
  // 配置省略时默认启用多语言，需显式补上开关。
  const start = enabled?.valueStart ?? (i18n?.valueStart ?? config.start) + 1
  const value = enabled ? 'false' : i18n ? 'enabled: false,' : 'i18n: { enabled: false },'
  writeFileSync(
    configPath,
    `${source.slice(0, start)}${value}${source.slice(enabled?.end ?? start)}`,
  )
  console.log('\n只编译默认语言，检查 web 源码和测试')
  return (
    run('node', ['scripts/compile-messages.mjs'], web) &&
    run('pnpm', ['exec', 'tsc', '-p', 'tsconfig.json'], web)
  )
}

if (isMain(import.meta.url)) {
  const original = readFileSync(configPath, 'utf8')
  // Ctrl+C 只结束子进程，本进程照常走到 finally 恢复配置
  process.on('SIGINT', () => {})
  let ok = false
  try {
    const source = withoutPlugins(original)
    writeFileSync(configPath, source)
    ok =
      run('pnpm', ['--filter', '@saas/web', 'typecheck']) &&
      run('pnpm', ['exec', 'vitest', 'run', '--project', 'unit'], web) &&
      checkSingleLocale(source)
  } finally {
    writeFileSync(configPath, original)
    const restored =
      run('node', ['scripts/plugins/generate.mjs']) &&
      run('node', ['scripts/compile-messages.mjs'], web)
    if (!restored) process.exitCode = 1
  }
  if (!ok) {
    console.error(
      '\n去掉全部可选插件后 web 类型检查或单元测试失败：核心测试不要写死插件的路由、文案键、栏目 id 或插件 id。' +
        '\n断言按 webPlugins / templateConfig.plugins 实际启用的插件分支（it.skipIf），夹具用 `as` 按测试数据断言类型。' +
        '\n单语言下 Locale 只有默认值，跨语言测试请使用 features/i18n/test-locales.ts 的 otherLocale 并在缺失时跳过。',
    )
    process.exit(1)
  }
}
