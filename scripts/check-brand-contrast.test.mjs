import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkBrandContrast,
  classifySelector,
  formatRatio,
  formatReport,
} from './check-brand-contrast.mjs'

const UI_DIR = fileURLToPath(new URL('../packages/ui', import.meta.url))

/** 临时项目夹具：brand.css、template.config.ts 与可选的 check-ui.allow.local.json；组件包用本仓库的 */
async function fixture(t, brand, { preset, allow, config } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'brand-contrast-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'apps/web/src/styles'), { recursive: true })
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'apps/web/src/styles/brand.css'), brand)
  writeFileSync(
    join(root, 'template.config.ts'),
    config ??
      (preset
        ? `export default {\n  ui: { preset: '${preset}', shape: 'rounded', density: 'default' },\n}\n`
        : 'export default {}\n'),
  )
  if (allow) {
    writeFileSync(join(root, 'scripts/check-ui.allow.local.json'), JSON.stringify(allow))
  }
  const result = await checkBrandContrast(root, { uiDir: UI_DIR })
  return { result, ...formatReport(result) }
}

// product-res 的写法：白底上的 Ant Design 灰色；深色成对给出（:root 的覆盖在深色下同样生效）
const MUTED = `:root {
  --background: #ffffff;
  --muted-foreground: #8c8c8c;
}
.dark {
  --background: var(--surface-1);
  --muted-foreground: #b0b0b0;
}
`

test('模板仓库：空品牌层通过，并输出检查的范围数', () => {
  const run = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./check-brand-contrast.mjs', import.meta.url))],
    {
      encoding: 'utf8',
    },
  )
  assert.equal(run.status, 0, run.stderr)
  assert.match(
    run.stdout,
    /对比度检查通过：预设 \w+，2 个范围（global light、global dark），共 \d+ 组/,
  )
})

test('只有注释的 brand.css 通过', async (t) => {
  const { ok, result } = await fixture(t, '/* 项目品牌层 */\n')
  assert.ok(ok)
  assert.equal(result.preset, 'neutral')
  assert.deepEqual(result.scopes, ['global light', 'global dark'])
  assert.equal(result.failures.length, 0)
})

test(':root 的 --muted-foreground #8c8c8c 失败，报出变量、比值与阈值', async (t) => {
  const { ok, text, result } = await fixture(t, MUTED)
  assert.equal(ok, false)
  assert.match(
    text,
    /global light +muted-foreground \/ background：--muted-foreground 对 --background = 3\.36:1，阈值 4\.5:1/,
  )
  assert.match(text, /muted-foreground \/ muted：--muted-foreground 对 --muted = 3\.05:1/)
  assert.match(text, /占位文字 \/ 悬停的输入框：--muted-foreground 对 --hover = 3\.07:1/)
  assert.match(text, /登记例外：scripts\/check-ui\.allow\.local\.json 的 brandContrast/)
  assert.deepEqual([...new Set(result.violations.map((v) => v.scope))], ['global light'])
})

test('xuanxue 式写法：@media not print 内的 :root.dark[data-site] 对每个具名站点分别报告', async (t) => {
  const { ok, text, result } = await fixture(
    t,
    `:root[data-site] { --font-heading: serif; }
:root[data-site="east"] { --fluid-accent: #0f766e; }
:root[data-site="west"] { --fluid-accent: #6366f1; }
@media not print {
  :root.dark[data-site] {
    --fluid-accent: #f0f0f0;
    --focus-ring: #60a5fa;
  }
}
`,
  )
  assert.equal(ok, false)
  assert.deepEqual(result.scopes, [
    'global light',
    'global dark',
    'site=east light',
    'site=east dark',
    'site=west light',
    'site=west dark',
  ])
  for (const site of ['east', 'west']) {
    assert.match(
      text,
      new RegExp(
        `site=${site} dark +Switch 滑块 / 开启轨道：--switch-thumb-on 对 --fluid-accent = 1\\.13:1，阈值 3:1`,
      ),
    )
  }
  assert.deepEqual(
    [...new Set(result.violations.map((v) => v.scope))],
    ['site=east dark', 'site=west dark'],
  )
})

test('没有具名站点时，:root[data-site] 作为一个匿名站点检查', async (t) => {
  const { result } = await fixture(t, ':root[data-site] { --fluid-accent: #0f766e; }\n')
  assert.deepEqual(result.scopes, ['global light', 'global dark', 'site light', 'site dark'])
})

test(':root[data-site="x"].dark 只作用于站点 x 的深色', async (t) => {
  const { text, result } = await fixture(
    t,
    ':root[data-site="x"].dark { --muted-foreground: #5c5c5c; }\n',
  )
  assert.deepEqual([...new Set(result.violations.map((v) => v.scope))], ['site=x dark'])
  assert.match(
    text,
    /site=x dark +muted-foreground \/ background：--muted-foreground 对 --background = 2\.68:1/,
  )
})

test('选择器归一化与优先级：站点浅色规则在深色下胜过全局 .dark', async (t) => {
  const scope = (dark, site, specificity) => ({ kind: 'scope', dark, site, specificity })
  assert.deepEqual(classifySelector(':root'), scope(false, undefined, 100))
  assert.deepEqual(classifySelector('html'), scope(false, undefined, 1))
  assert.deepEqual(classifySelector('.dark'), scope(true, undefined, 100))
  assert.deepEqual(classifySelector('html.dark'), scope(true, undefined, 101))
  assert.deepEqual(classifySelector(':root.dark[data-site]'), scope(true, null, 300))
  assert.deepEqual(classifySelector(":root[data-site='x'].dark"), scope(true, 'x', 300))
  assert.equal(classifySelector('.bg-inverse').kind, 'local')
  assert.equal(classifySelector(':where(a, button).text-brand-ink').kind, 'local')
  assert.equal(classifySelector(':root [data-surface]').kind, 'local')
  assert.equal(classifySelector('.dark .card').kind, 'local')
  assert.equal(classifySelector(':root[data-site="x"]:lang(ja)').kind, 'lang')
  assert.equal(classifySelector(':root[data-theme="dark"]').kind, 'unsupported')
  assert.equal(classifySelector('body').kind, 'unsupported')
  assert.equal(classifySelector(':root:not(.dark)').kind, 'unsupported')
  // :root[data-site="x"]（0,2,0）优先于 .dark（0,1,0），与源码顺序无关
  const { result } = await fixture(
    t,
    ':root[data-site="x"] { --muted-foreground: #5c5c5c; }\n.dark { --muted-foreground: #b0b0b0; }\n',
  )
  assert.ok(result.violations.some((v) => v.scope === 'site=x dark'))
  assert.ok(!result.violations.some((v) => v.scope === 'global dark'))
})

test('@media print 内的规则不检查，列入摘要', async (t) => {
  const { ok, text } = await fixture(
    t,
    `@media print {\n  :root { --muted-foreground: #8c8c8c; }\n}\n`,
  )
  assert.ok(ok)
  assert.match(text, /未检查的局部或条件规则：@media print :root/)
})

test('无法解析的颜色报出变量名与取值', async (t) => {
  const { ok, text } = await fixture(
    t,
    ':root {\n  --brand-x: light-dark(#fff, #000);\n  --primary: var(--brand-x);\n}\n',
  )
  assert.equal(ok, false)
  assert.match(text, /global light +无法解析 --brand-x 的取值「light-dark\(#fff, #000\)」/)
  assert.match(text, /global dark +无法解析 --brand-x 的取值/)
})

test('登记的例外放行，* 匹配所有范围，并输出例外数量', async (t) => {
  // 两个站点的深色都有「Switch 滑块 / 开启轨道」与「焦点环 / 主按钮」不达标
  const brand = `:root[data-site="east"] { --fluid-accent: #0f766e; }
:root[data-site="west"] { --fluid-accent: #6366f1; }
:root.dark[data-site] { --fluid-accent: #f0f0f0; --focus-ring: #60a5fa; }
`
  const failing = (await fixture(t, brand)).result.failures
  assert.equal(failing.length, 4)
  const reason = '待使用者决定是否修色（同步 vX 时登记）'
  const brandContrast = [
    { scope: '*', check: 'Switch 滑块 / 开启轨道', reason },
    { scope: 'site=east dark', check: '焦点环 / 主按钮', reason },
  ]
  const partial = await fixture(t, brand, { allow: { brandContrast } })
  assert.equal(partial.ok, false)
  assert.deepEqual(
    partial.result.violations.map((v) => `${v.scope} ${v.check}`),
    ['site=west dark 焦点环 / 主按钮'],
  )
  brandContrast.push({ scope: 'site=west dark', check: '焦点环 / 主按钮', reason })
  const { ok, text, result } = await fixture(t, brand, { allow: { brandContrast } })
  assert.ok(ok, text)
  assert.equal(result.allowed, 4)
  assert.match(text, /已登记例外 3 条（放行 4 处）/)
})

test('不再匹配任何失败的例外报错，提示删除', async (t) => {
  const { ok, text } = await fixture(t, '', {
    allow: {
      brandContrast: [{ scope: 'global light', check: '焦点环 / 主按钮', reason: '已修色' }],
    },
  })
  assert.equal(ok, false)
  assert.match(text, /global light +焦点环 \/ 主按钮：已达标，请删除例外/)
})

test('例外必须写原因', async (t) => {
  await assert.rejects(
    () => fixture(t, '', { allow: { brandContrast: [{ scope: '*', check: '主按钮文字' }] } }),
    /非空 reason/,
  )
})

test("ui.preset: 'violet' 时按预设合并", async (t) => {
  // 白色开启态滑块：neutral 深色的强调色上达标，violet 深色的浅紫强调色上不足 3:1
  const brand = '.dark { --switch-thumb-on: #ffffff; }\n'
  assert.ok((await fixture(t, brand)).ok)
  const { ok, text, result } = await fixture(t, brand, { preset: 'violet' })
  assert.equal(result.preset, 'violet')
  assert.equal(ok, false)
  assert.match(
    text,
    /global dark +Switch 滑块 \/ 开启轨道：--switch-thumb-on 对 --fluid-accent = 2\.72:1，阈值 3:1/,
  )
  assert.ok((await fixture(t, '', { preset: 'violet' })).ok)
})

// ---- 浏览器中同样生效的写法（评审 M1）----

const BAD_MUTED = '--muted-foreground: #bbbbbb;'
const violationKeys = (result) => result.violations.map((v) => `${v.scope} ${v.check}`)

test('@layer 与 @supports 内的 :root 覆盖与直接写在 :root 中一样检查', async (t) => {
  const plain = await fixture(t, `:root { ${BAD_MUTED} }\n`)
  assert.equal(plain.result.violations.length, 5)
  for (const brand of [
    `@layer base {\n  :root { ${BAD_MUTED} }\n}\n`,
    `@layer brand {\n  :root { ${BAD_MUTED} }\n}\n`,
    `@supports (color: oklch(0 0 0)) {\n  :root { ${BAD_MUTED} }\n}\n`,
    `@media screen {\n  @supports (color: red) {\n    :root { ${BAD_MUTED} }\n  }\n}\n`,
  ]) {
    const { result } = await fixture(t, brand)
    assert.deepEqual(violationKeys(result), violationKeys(plain.result), brand)
  }
})

test('html 与 :root 等价：html.dark 归入全局深色', async (t) => {
  const { result } = await fixture(t, 'html.dark { --foreground: #111111; }\n')
  assert.ok(result.violations.length > 0)
  assert.deepEqual([...new Set(result.violations.map((v) => v.scope))], ['global dark'])
  assert.ok(violationKeys(result).includes('global dark 正文 foreground / background'))
  const html = await fixture(t, `html { ${BAD_MUTED} }\n`)
  assert.equal(html.result.violations.length, 5)
})

test('层叠：未分层规则胜过分层规则，层之间按声明顺序，base 层内预设的优先级更高', async (t) => {
  const good = ':root { --muted-foreground: var(--foreground); }'
  assert.ok((await fixture(t, `${good}\n@layer brand {\n  :root { ${BAD_MUTED} }\n}\n`)).ok)
  assert.ok((await fixture(t, `@layer brand {\n  :root { ${BAD_MUTED} }\n}\n${good}\n`)).ok)
  // 先声明 b、a，a 在后，a 胜出
  const ordered = `@layer b, a;\n@layer a { :root { ${BAD_MUTED} } }\n@layer b { :root { --muted-foreground: var(--foreground); } }\n`
  assert.equal((await fixture(t, ordered)).result.violations.length, 5)
  // 写进 base 层的 :root（0,1,0）不敌 violet 预设的 :root[data-preset]（0,2,0）；未分层时覆盖预设
  const accent = '--fluid-accent: #f0f0f0;'
  assert.ok((await fixture(t, `@layer base { :root { ${accent} } }\n`, { preset: 'violet' })).ok)
  assert.equal((await fixture(t, `:root { ${accent} }\n`, { preset: 'violet' })).ok, false)
  // !important 胜过未分层的普通声明
  const important = `:root { --muted-foreground: var(--foreground); }\n@layer brand { :root { --muted-foreground: #bbbbbb !important; } }\n`
  assert.equal((await fixture(t, important)).result.violations.length, 5)
})

test('无法归入范围的根元素覆盖检查失败，提示改写或登记例外', async (t) => {
  for (const [brand, hint] of [
    [
      ':root[data-theme="dark"] { --foreground: #111111; }\n',
      /根元素上的条件 \[data-theme="dark"\]/,
    ],
    [
      '@media (prefers-color-scheme: dark) {\n  :root { --foreground: #111111; }\n}\n',
      /不要用 prefers-color-scheme/,
    ],
    ['@media (min-width: 640px) {\n  :root { --foreground: #111111; }\n}\n', /只在部分条件下生效/],
    ['body { --foreground: #111111; }\n', /根元素上的条件/],
    [':root { .dark & { --foreground: #111111; } }\n', /CSS 嵌套规则/],
  ]) {
    const { ok, text, result } = await fixture(t, brand)
    assert.equal(ok, false, brand)
    assert.equal(result.violations.length, 1, text)
    assert.equal(result.violations[0].scope, 'brand.css')
    assert.match(text, /无法归入范围 .*（覆盖 --foreground）/)
    assert.match(text, hint)
    assert.match(text, /改写为 :root、\.dark、:root\[data-site="…"\] 等支持的写法，或登记例外/)
  }
  const check = '无法归入范围 :root[data-theme="dark"]'
  const allowed = await fixture(t, ':root[data-theme="dark"] { --foreground: #111111; }\n', {
    allow: { brandContrast: [{ scope: 'brand.css', check, reason: '旧主题开关，无页面使用' }] },
  })
  assert.ok(allowed.ok, allowed.text)
})

test('局部与条件规则（局部选择器、:lang()、@media print）只列入摘要', async (t) => {
  const { ok, text } = await fixture(
    t,
    `.bg-inverse { --foreground: #111111; }
.dark .card { --foreground: #111111; }
:root:lang(ja) { --foreground: #111111; }
@media (min-width: 640px) { [data-surface="marketing"] { --foreground: #111111; } }
@media print { :root[data-theme="dark"] { --foreground: #111111; } }
.font-heading { font-family: serif; }
`,
  )
  assert.ok(ok, text)
  assert.match(
    text,
    /未检查的局部或条件规则：\.bg-inverse；\.dark \.card；:root:lang\(ja\)；@media \(min-width: 640px\) \[data-surface="marketing"\]；@media print :root\[data-theme="dark"\]$/,
  )
})

// ---- 颜色写法与半透明底色（评审 S1、S2）----

test('brand.css 中的多种颜色写法按值检查', async (t) => {
  // 都等价于 #bbbbbb：与直接写 hex 报出同样的 5 处
  for (const value of [
    '#bbb',
    '#bbbf',
    '#bbbbbbff',
    'rgba(187, 187, 187, 1)',
    'rgb(187 187 187 / 100%)',
    'hsl(0 0% 73.33%)',
    'hsla(0, 0%, 73.33%, 1)',
    'var(--brand-undefined, #bbbbbb)',
  ]) {
    const { result } = await fixture(t, `:root { --muted-foreground: ${value}; }\n`)
    assert.equal(result.violations.length, 5, value)
  }
  const oklch = await fixture(t, ':root { --muted-foreground: oklch(80% 0 0 / 1); }\n')
  assert.ok(oklch.result.violations.length > 0)
  const unknown = await fixture(t, ':root { --muted-foreground: rgb(var(--r) 0 0); }\n')
  assert.match(unknown.text, /无法解析 --muted-foreground 的取值「rgb\(var\(--r\) 0 0\)」/)
})

test('半透明卡片叠在该范围的页面背景上（深色玻璃态不误报）', async (t) => {
  const { ok, text } = await fixture(
    t,
    `.dark {
  --card: rgb(255 255 255 / 0.04);
  --popover: rgba(255, 255, 255, 0.06);
}
`,
  )
  assert.ok(ok, text)
})

// ---- 例外的 floor 与输出（评审 S3）----

const TWO_SITES = `:root[data-site="east"] { --fluid-accent: #0f766e; }
:root[data-site="west"] { --fluid-accent: #6366f1; }
:root.dark[data-site] { --fluid-accent: #f0f0f0; --focus-ring: #60a5fa; }
`

test('例外的 floor：当前比值低于登记时的比值仍失败；通过时列出每条例外的当前比值', async (t) => {
  const reason = '待使用者决定是否修色'
  const allow = (floor) => ({
    brandContrast: [
      { scope: '*', check: 'Switch 滑块 / 开启轨道', reason, floor },
      { scope: 'site=east dark', check: '焦点环 / 主按钮', reason, floor: 2.33 },
      { scope: 'site=west dark', check: '焦点环 / 主按钮', reason },
    ],
  })
  const below = await fixture(t, TWO_SITES, { allow: allow(1.2) })
  assert.equal(below.ok, false)
  assert.deepEqual(violationKeys(below.result), [
    'site=east dark Switch 滑块 / 开启轨道',
    'site=west dark Switch 滑块 / 开启轨道',
  ])
  assert.match(below.text, /= 1\.13:1，阈值 3:1，低于例外登记的 floor 1\.2:1/)
  const { ok, text } = await fixture(t, TWO_SITES, { allow: allow(1.13) })
  assert.ok(ok, text)
  assert.match(text, /已登记的例外与当前比值：/)
  assert.match(
    text,
    /\* +Switch 滑块 \/ 开启轨道：site=east dark 1\.13:1、site=west dark 1\.13:1（floor 1\.13:1）/,
  )
  assert.match(text, /site=east dark +焦点环 \/ 主按钮：site=east dark 2\.33:1（floor 2\.33:1）/)
  assert.match(text, /site=west dark +焦点环 \/ 主按钮：site=west dark 2\.33:1（未登记 floor）/)
})

test('「无法解析」的例外须写具体范围；floor 须为正数', async (t) => {
  const brand = ':root { --primary: light-dark(#fff, #000); }\n'
  await assert.rejects(
    () =>
      fixture(t, brand, {
        allow: { brandContrast: [{ scope: '*', check: '无法解析 --primary', reason: 'x' }] },
      }),
    /须写具体范围/,
  )
  const scoped = await fixture(t, brand, {
    allow: {
      brandContrast: ['global light', 'global dark'].map((scope) => ({
        scope,
        check: '无法解析 --primary',
        reason: '浏览器支持 light-dark()，检查器暂不支持',
      })),
    },
  })
  assert.ok(scoped.ok, scoped.text)
  assert.match(scoped.text, /global light +无法解析 --primary：global light —（未登记 floor）/)
  await assert.rejects(
    () =>
      fixture(t, '', {
        allow: { brandContrast: [{ scope: '*', check: '主按钮文字', reason: 'x', floor: '1.2' }] },
      }),
    /floor 必须是正数/,
  )
})

test('比值截断到两位小数显示', () => {
  assert.equal(formatRatio(2.9999), '2.99')
  assert.equal(formatRatio(3), '3.00')
  assert.equal(formatRatio(4.4999), '4.49')
})

// ---- 预设读取（评审 S4）----

test('直接读取配置对象：preset 前有嵌套对象时仍取到 preset，非法值报错', async (t) => {
  const nested = await fixture(t, '', {
    config:
      "export default {\n  ui: { theme: { radius: 'md' }, preset: 'violet', shape: 'rounded' },\n}\n",
  })
  assert.equal(nested.result.preset, 'violet')
  assert.equal(
    (await fixture(t, '', { config: 'export default { app: {} }\n' })).result.preset,
    'neutral',
  )
  await assert.rejects(
    () => fixture(t, '', { config: "export default { ui: { preset: 'purple' } }\n" }),
    /ui\.preset 必须是 neutral \| blue \| violet \| green，当前为 "purple"/,
  )
  await assert.rejects(
    () => fixture(t, '', { config: 'export default { ui: { preset: \n' }),
    /无法读取 template\.config\.ts/,
  )
})
