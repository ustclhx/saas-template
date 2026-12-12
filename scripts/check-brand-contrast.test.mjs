import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkBrandContrast,
  classifySelector,
  formatRatio,
  formatReport,
  parseCss,
} from './check-brand-contrast.mjs'

const UI_DIR = fileURLToPath(new URL('../packages/ui', import.meta.url))
const STYLES = 'apps/web/src/styles'
// brand.css 自身失败的范围（仓库相对路径）
const BRAND = `${STYLES}/brand.css`

/** 临时项目夹具：brand.css、template.config.ts 与可选的 check-ui.allow.local.json；组件包用本仓库的 */
async function fixture(t, brand, { preset, allow, config, files = {}, setup } = {}) {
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
  // 其他文件（相对仓库根），用于 @import 夹具
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  setup?.(root)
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
  // 先引导修来源颜色，再说登记例外
  assert.ok(text.indexOf('修正：改来源颜色') < text.indexOf('登记例外：'))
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
// muted-foreground 参与的组合数：页面、muted 底、弹窗两层与悬停输入框 5 组，加上中性状态配色（透明底）在页面、卡片、
// surface-2、surface-3 上静止与悬停 8 组
const BAD_MUTED_VIOLATIONS = 13
const violationKeys = (result) => result.violations.map((v) => `${v.scope} ${v.check}`)

test('@layer 与 @supports 内的 :root 覆盖与直接写在 :root 中一样检查', async (t) => {
  const plain = await fixture(t, `:root { ${BAD_MUTED} }\n`)
  assert.equal(plain.result.violations.length, BAD_MUTED_VIOLATIONS)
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
  assert.equal(html.result.violations.length, BAD_MUTED_VIOLATIONS)
})

test('层叠：未分层规则胜过分层规则，层之间按声明顺序，base 层内预设的优先级更高', async (t) => {
  const good = ':root { --muted-foreground: var(--foreground); }'
  assert.ok((await fixture(t, `${good}\n@layer brand {\n  :root { ${BAD_MUTED} }\n}\n`)).ok)
  assert.ok((await fixture(t, `@layer brand {\n  :root { ${BAD_MUTED} }\n}\n${good}\n`)).ok)
  // 先声明 b、a，a 在后，a 胜出
  const ordered = `@layer b, a;\n@layer a { :root { ${BAD_MUTED} } }\n@layer b { :root { --muted-foreground: var(--foreground); } }\n`
  assert.equal((await fixture(t, ordered)).result.violations.length, BAD_MUTED_VIOLATIONS)
  // 写进 base 层的 :root（0,1,0）不敌 violet 预设的 :root[data-preset]（0,2,0）；未分层时覆盖预设
  const accent = '--fluid-accent: #f0f0f0;'
  assert.ok((await fixture(t, `@layer base { :root { ${accent} } }\n`, { preset: 'violet' })).ok)
  assert.equal((await fixture(t, `:root { ${accent} }\n`, { preset: 'violet' })).ok, false)
  // !important 胜过未分层的普通声明
  const important = `:root { --muted-foreground: var(--foreground); }\n@layer brand { :root { --muted-foreground: #bbbbbb !important; } }\n`
  assert.equal((await fixture(t, important)).result.violations.length, BAD_MUTED_VIOLATIONS)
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
    assert.equal(result.violations[0].scope, BRAND)
    assert.match(text, /无法归入范围 .*（覆盖 --foreground）/)
    assert.match(text, hint)
    assert.match(text, /改写为 :root、\.dark、:root\[data-site="…"\] 等支持的写法，或登记例外/)
  }
  const check = '无法归入范围 :root[data-theme="dark"]'
  // 推荐写仓库相对路径；旧写法 'brand.css' 按同义处理
  for (const scope of [BRAND, 'brand.css']) {
    const allowed = await fixture(t, ':root[data-theme="dark"] { --foreground: #111111; }\n', {
      allow: { brandContrast: [{ scope, check, reason: '旧主题开关，无页面使用' }] },
    })
    assert.ok(allowed.ok, allowed.text)
  }
  const stale = await fixture(t, '', {
    allow: { brandContrast: [{ scope: 'brand.css', check, reason: '旧主题开关，无页面使用' }] },
  })
  assert.match(
    stale.text,
    /brand\.css +无法归入范围 :root\[data-theme="dark"\]：已达标，请删除例外/,
  )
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
    /未检查的局部或条件规则：\.bg-inverse；\.dark \.card；:root:lang\(ja\)；@media \(min-width: 640px\) \[data-surface="marketing"\]；@media print :root\[data-theme="dark"\]\n/,
  )
  // 不带组合符、未在条件 at-rule 中的局部类覆盖了检查用到的变量：给出警告
  assert.match(text, /警告（不影响结果）[\s\S]*\n {2}- \.bg-inverse（--foreground）$/)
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
    assert.equal(result.violations.length, BAD_MUTED_VIOLATIONS, value)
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

// ---- 第 2 轮评审：:is() / :where()、嵌套层顺序、局部主题类 ----

test(':where() / :is() 中的 :root、html 按根元素展开，:where() 的优先级为 0', async (t) => {
  const plain = await fixture(t, `:root { ${BAD_MUTED} }\n`)
  for (const selector of [
    ':where(:root)',
    ':is(:root, html)',
    ':is(html)',
    ':where(:root, html)',
  ]) {
    const { result } = await fixture(t, `${selector} { ${BAD_MUTED} }\n`)
    assert.deepEqual(violationKeys(result), violationKeys(plain.result), selector)
  }
  // :where(:root)（0,0,0）不敌更早的 :root（0,1,0）；:is(:root, html) 取最大值 (0,1,0)，靠源码顺序胜出
  const good = '--muted-foreground: var(--foreground);'
  assert.ok((await fixture(t, `:root { ${good} }\n:where(:root) { ${BAD_MUTED} }\n`)).ok)
  assert.equal(
    (await fixture(t, `:root { ${good} }\n:is(:root, html) { ${BAD_MUTED} }\n`)).result.violations
      .length,
    BAD_MUTED_VIOLATIONS,
  )
  const dark = await fixture(t, ':where(:root).dark { --foreground: #111111; }\n')
  assert.deepEqual([...new Set(dark.result.violations.map((v) => v.scope))], ['global dark'])

  const scope = (dark, site, specificity) => ({ kind: 'scope', dark, site, specificity })
  assert.deepEqual(classifySelector(':where(:root)'), scope(false, undefined, 0))
  assert.deepEqual(classifySelector(':is(:root, html)'), scope(false, undefined, 100))
  assert.deepEqual(classifySelector(':is(:root, .dark)'), scope(false, undefined, 100))
  assert.deepEqual(
    classifySelector(':where(:root)[data-site="x"]:is(.dark)'),
    scope(true, 'x', 200),
  )
  assert.deepEqual(classifySelector(':where(a, button).text-brand-ink'), {
    kind: 'local',
    bare: false,
  })
  assert.equal(classifySelector(':is(:root, .card)').kind, 'unsupported')
  assert.equal(classifySelector(':is(.dark, [data-site="x"])').kind, 'unsupported')
  assert.equal(classifySelector(':where(:root[data-theme="dark"])').kind, 'unsupported')
  const mixed = await fixture(t, `:is(:root, .card) { ${BAD_MUTED} }\n`)
  assert.match(
    mixed.text,
    /无法归入范围 :is\(:root, \.card\)（覆盖 --muted-foreground）：.*同时匹配根元素与其他元素/,
  )
})

// ---- @import 顺着读取 ----

test('同一仓库内的相对导入顺着读取：屏幕生效的覆盖被检查，报告写明来自哪个文件', async (t) => {
  const plain = await fixture(t, `:root { ${BAD_MUTED} }\n`)
  for (const statement of [
    '@import "./theme.css"',
    "@import 'theme.css'",
    '@import url(./theme.css)',
    '@import url("theme.css") screen',
    '@import "./theme.css" not print',
    '@import "./theme.css" supports(display: grid)',
  ]) {
    const { ok, text, result } = await fixture(t, `${statement};\n`, {
      files: { [`${STYLES}/theme.css`]: `:root { ${BAD_MUTED} }\n` },
    })
    assert.equal(ok, false, statement)
    assert.deepEqual(violationKeys(result), violationKeys(plain.result), statement)
    assert.deepEqual(result.imported, [`${STYLES}/theme.css`])
    assert.match(
      text,
      /global light +muted-foreground \/ background：--muted-foreground 对 --background = 1\.83:1，阈值 4\.5:1（--muted-foreground 取自 apps\/web\/src\/styles\/theme\.css）/,
    )
    assert.match(text, /顺着读取的导入文件：apps\/web\/src\/styles\/theme\.css/)
  }
  // 被导入文件中的相对导入按该文件所在目录解析；brand.css 中后写的规则胜过导入的规则
  const nested = await fixture(t, '@import "../features/a/a.css";\n', {
    files: {
      'apps/web/src/features/a/a.css': '@import "./b/b.css";\n',
      'apps/web/src/features/a/b/b.css': `:root { ${BAD_MUTED} }\n`,
    },
  })
  assert.deepEqual(violationKeys(nested.result), violationKeys(plain.result))
  assert.deepEqual(nested.result.imported, [
    'apps/web/src/features/a/a.css',
    'apps/web/src/features/a/b/b.css',
  ])
  const overridden = await fixture(
    t,
    '@import "./theme.css";\n:root { --muted-foreground: var(--foreground); }\n',
    { files: { [`${STYLES}/theme.css`]: `:root { ${BAD_MUTED} }\n` } },
  )
  assert.ok(overridden.ok, overridden.text)
})

test('@import … print 与被导入文件内全为 @media print 时都不报，列入摘要', async (t) => {
  const printOnly = await fixture(t, '@import "./print.css" print;\n', {
    files: {
      [`${STYLES}/print.css`]: `:root { ${BAD_MUTED} }\n.chart { --foreground: #ffffff; }\n`,
    },
  })
  assert.ok(printOnly.ok, printOnly.text)
  assert.deepEqual(printOnly.result.unchecked, [
    `${STYLES}/print.css：@media print :root`,
    `${STYLES}/print.css：@media print .chart`,
  ])
  // xuanxue 的 chart-print.css：文件内只有 @media print
  const chartPrint = await fixture(t, '@import "../features/charts/chart-print.css";\n', {
    files: {
      'apps/web/src/features/charts/chart-print.css': `@media print {\n  .chart-frame { --accent: CanvasText; --on-accent: Canvas; }\n  :root { ${BAD_MUTED} }\n}\n`,
    },
  })
  assert.ok(chartPrint.ok, chartPrint.text)
  assert.match(
    chartPrint.text,
    /未检查的局部或条件规则：apps\/web\/src\/features\/charts\/chart-print\.css：@media print \.chart-frame；/,
  )
})

test('带 layer(...) 的导入按该层参与层叠', async (t) => {
  const bad = { files: { [`${STYLES}/theme.css`]: `:root { ${BAD_MUTED} }\n` } }
  // 写进 base 层：与基线同层，源码顺序在后，覆盖基线
  const base = await fixture(t, '@import "./theme.css" layer(base);\n', bad)
  assert.equal(base.result.violations.length, BAD_MUTED_VIOLATIONS)
  // 未分层的 brand.css 规则胜过分层导入的规则
  assert.ok(
    (
      await fixture(
        t,
        '@import "./theme.css" layer(base);\n:root { --muted-foreground: var(--foreground); }\n',
        bad,
      )
    ).ok,
  )
  // 被导入文件中的子层排在 base 之前：基线胜出
  const sub = await fixture(t, '@import url(theme.css) layer(base);\n', {
    files: { [`${STYLES}/theme.css`]: `@layer x {\n  :root { ${BAD_MUTED} }\n}\n` },
  })
  assert.ok(sub.ok, sub.text)
  // 匿名层排在 tailwind 各层之后，仍覆盖基线
  assert.equal(
    (await fixture(t, '@import "./theme.css" layer;\n', bad)).result.violations.length,
    BAD_MUTED_VIOLATIONS,
  )
  assert.deepEqual(
    parseCss(
      '@import "./theme.css" layer(base);\n',
      ['theme', 'base', 'components', 'utilities'],
      {},
    ).problems.map((p) => p.statement),
    ['@import "./theme.css" layer(base)'],
  )
})

test('导入时的其他条件按 at-rule 规则分类，失败与例外的范围写被导入文件', async (t) => {
  const files = { [`${STYLES}/wide.css`]: `:root { ${BAD_MUTED} }\n` }
  const { ok, text, result } = await fixture(t, '@import "./wide.css" (min-width: 640px);\n', {
    files,
  })
  assert.equal(ok, false)
  assert.deepEqual(violationKeys(result), [
    `${STYLES}/wide.css 无法归入范围 @media (min-width: 640px) :root`,
  ])
  assert.match(text, /媒体查询 \(min-width: 640px\) 只在部分条件下生效/)
  const allowed = await fixture(t, '@import "./wide.css" (min-width: 640px);\n', {
    files,
    allow: {
      brandContrast: [
        {
          scope: `${STYLES}/wide.css`,
          check: '无法归入范围 @media (min-width: 640px) :root',
          reason: '只在宽屏调整',
        },
      ],
    },
  })
  assert.ok(allowed.ok, allowed.text)
})

test('外部地址、绝对路径、越出仓库根、读不到的文件、循环导入与过深的导入都报失败', async (t) => {
  for (const [statement, reason] of [
    ['@import "https://cdn.example.com/theme.css"', /外部地址的导入不会被检查/],
    ['@import url(//cdn.example.com/theme.css)', /外部地址的导入不会被检查/],
    ['@import url(data:text/css,a)', /外部地址的导入不会被检查/],
    ['@import "/styles/theme.css"', /绝对路径的导入不会被检查/],
    ['@import "../../../../../outside.css"', /导入的文件在仓库之外/],
    ['@import "./missing.css"', /读不到导入的文件 apps\/web\/src\/styles\/missing\.css/],
  ]) {
    const { ok, text, result } = await fixture(t, `${statement};\n`)
    assert.equal(ok, false, statement)
    assert.deepEqual(violationKeys(result), [`${BRAND} ${statement}`])
    assert.match(text, reason)
    assert.match(text, /请把覆盖直接写进 brand\.css，或登记例外/)
  }
  const cycle = await fixture(t, '@import "./a.css";\n', {
    files: {
      [`${STYLES}/a.css`]: '@import "./b.css";\n',
      [`${STYLES}/b.css`]: '@import "./a.css";\n',
    },
  })
  assert.deepEqual(violationKeys(cycle.result), [`${STYLES}/b.css @import "./a.css"`])
  assert.match(
    cycle.text,
    /循环导入：apps\/web\/src\/styles\/brand\.css → apps\/web\/src\/styles\/a\.css → apps\/web\/src\/styles\/b\.css → apps\/web\/src\/styles\/a\.css/,
  )
  const self = await fixture(t, '@import "./brand.css";\n')
  assert.match(self.text, /循环导入/)
  /** @type {Record<string, string>} */
  const chain = {}
  for (let i = 1; i <= 8; i++) chain[`${STYLES}/d${i}.css`] = `@import "./d${i + 1}.css";\n`
  const deep = await fixture(t, '@import "./d1.css";\n', { files: chain })
  assert.deepEqual(violationKeys(deep.result), [`${STYLES}/d7.css @import "./d8.css"`])
  assert.match(deep.text, /导入层级超过 8 层/)
  // 写在其他规则之后的 @import 会被浏览器忽略
  const late = await fixture(t, ':root { --x: red; }\n@import "./theme.css";\n', {
    files: { [`${STYLES}/theme.css`]: '' },
  })
  assert.match(late.text, /@import 须写在文件开头、其他规则之前/)
  // 例外按报告中的范围与语句登记
  const allowed = await fixture(t, '@import "https://cdn.example.com/theme.css";\n', {
    allow: {
      brandContrast: [
        {
          scope: BRAND,
          check: '@import "https://cdn.example.com/theme.css"',
          reason: '外部字体样式，不含颜色变量',
        },
      ],
    },
  })
  assert.ok(allowed.ok, allowed.text)
})

test('仓库内的符号链接指向仓库之外时按越界报失败；指向仓库内照常读取', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'brand-contrast-outside-'))
  t.after(() => rmSync(outside, { recursive: true, force: true }))
  writeFileSync(join(outside, 'theme.css'), `:root { ${BAD_MUTED} }\n`)
  const setup = (root) => {
    symlinkSync(join(outside, 'theme.css'), join(root, STYLES, 'link.css'))
    symlinkSync(outside, join(root, STYLES, 'vendor'), 'dir')
    symlinkSync(join(root, STYLES, 'real.css'), join(root, STYLES, 'alias.css'))
  }
  const files = { [`${STYLES}/real.css`]: `:root { ${BAD_MUTED} }\n` }
  for (const [statement, label] of [
    ['@import "./link.css"', 'link.css'],
    ['@import "./vendor/theme.css"', 'vendor/theme.css'],
  ]) {
    const { ok, text, result } = await fixture(t, `${statement};\n`, { files, setup })
    assert.equal(ok, false, statement)
    assert.deepEqual(violationKeys(result), [`${BRAND} ${statement}`])
    assert.match(text, new RegExp(`导入的文件 ${STYLES}/${label} 经符号链接指向仓库之外`))
    assert.deepEqual(result.imported, [])
  }
  const plain = await fixture(t, `:root { ${BAD_MUTED} }\n`)
  const alias = await fixture(t, '@import "./alias.css";\n', { files, setup })
  assert.deepEqual(violationKeys(alias.result), violationKeys(plain.result))
  assert.deepEqual(alias.result.imported, [`${STYLES}/alias.css`])
})

test('被导入文件超过 1 MB 报失败，范围为发起导入的文件', async (t) => {
  const big = `/*${' '.repeat(1024 * 1024)}*/\n`
  const { ok, text, result } = await fixture(t, '@import "./a.css";\n', {
    files: {
      [`${STYLES}/a.css`]: '@import "./big.css";\n',
      [`${STYLES}/big.css`]: big,
    },
  })
  assert.equal(ok, false)
  assert.deepEqual(violationKeys(result), [`${STYLES}/a.css @import "./big.css"`])
  assert.match(text, /导入的文件 apps\/web\/src\/styles\/big\.css 超过 1 MB（1048581 字节）/)
  // 恰好 1 MB 仍读取
  const exact = await fixture(t, '@import "./edge.css";\n', {
    files: { [`${STYLES}/edge.css`]: `/*${' '.repeat(1024 * 1024 - 5)}*/\n` },
  })
  assert.ok(exact.ok, exact.text)
})

test('嵌套层：子层排在父层自身声明之前，base 内的子层排在 base 之前', async (t) => {
  assert.deepEqual(
    parseCss('@layer p { :root { --a: red; } @layer c { :root { --a: blue; } } }', [
      'theme',
      'base',
      'components',
      'utilities',
    ]).layers,
    ['theme', 'base', 'components', 'utilities', 'p.c', 'p'],
  )
  assert.deepEqual(
    parseCss('@layer base { @layer x { :root { --a: red; } } }', [
      'theme',
      'base',
      'components',
      'utilities',
    ]).layers,
    ['theme', 'base.x', 'base', 'components', 'utilities'],
  )
  assert.deepEqual(parseCss('@layer a.b, c; @layer a { }').layers, ['a.b', 'a', 'c'])
  // 评审实测：父层自身的 A（#333）胜过子层 p.c 的 B（#bbb）；深色下 #333 不达标
  const { result, text } = await fixture(
    t,
    '@layer p {\n  :root { --muted-foreground: #333333; }\n  @layer c {\n    :root { --muted-foreground: #bbbbbb; }\n  }\n}\n',
  )
  assert.deepEqual([...new Set(result.violations.map((v) => v.scope))], ['global dark'])
  assert.match(
    text,
    /global dark +muted-foreground \/ background：--muted-foreground 对 --background = 1\.41:1/,
  )
  // base 内的子层排在 base 之前：基线 :root 的值胜出；直接写进 base 层则覆盖基线
  assert.ok(
    (await fixture(t, `@layer base {\n  @layer x {\n    :root { ${BAD_MUTED} }\n  }\n}\n`)).ok,
  )
  assert.equal(
    (await fixture(t, `@layer base {\n  :root { ${BAD_MUTED} }\n}\n`)).result.violations.length,
    BAD_MUTED_VIOLATIONS,
  )
})

test('不带 :root 的类或属性选择器覆盖检查用到的颜色变量时给出警告，不让命令失败', async (t) => {
  const { ok, text, result } = await fixture(
    t,
    `[data-theme="dark"] { --foreground: #111111; --background: #000000; }
.theme-warm { --primary: #c2410c; --brand-only: red; }
.dark .card { --foreground: #111111; }
.chart { --chart-label: red; }
@media (min-width: 640px) { .wide { --foreground: #111111; } }
`,
  )
  assert.ok(ok, text)
  assert.deepEqual(result.warnings, [
    { selector: '[data-theme="dark"]', names: ['--foreground', '--background'] },
    { selector: '.theme-warm', names: ['--primary'] },
  ])
  assert.match(
    text,
    /警告（不影响结果）：以下局部规则覆盖了对比度检查用到的颜色变量，但没有被检查[\s\S]*\n {2}- \[data-theme="dark"\]（--foreground、--background）\n {2}- \.theme-warm（--primary）$/,
  )
  // 模板仓库与空品牌层没有警告
  assert.deepEqual((await fixture(t, '')).result.warnings, [])
})

// admin-charts-console 2.1：图表系列色对卡片 ≥ 3:1、留存格文字对格子 ≥ 4.5:1
test('留存格文字色改错、系列色对卡片不足 3:1 时失败', async (t) => {
  const { result } = await fixture(
    t,
    ':root { --chart-ramp-text-5: #171717; --chart-3: #8fd9d0; }\n.dark { --chart-2: #6b3a1f; --chart-4: #4d2247; }\n',
  )
  const keys = violationKeys(result)
  assert.ok(keys.includes('global light 留存格 5 文字'), keys.join('\n'))
  assert.ok(keys.includes('global dark 留存格 5 文字'), keys.join('\n'))
  assert.ok(keys.includes('global dark 图表 --chart-2 / card'), keys.join('\n'))
  assert.ok(!keys.includes('global light 图表 --chart-2 / card'), keys.join('\n'))
  assert.ok(keys.includes('global light 图表 --chart-3 / card'), keys.join('\n'))
  assert.ok(!keys.includes('global dark 图表 --chart-3 / card'), keys.join('\n'))
  assert.ok(keys.includes('global dark 图表 --chart-4 / card'), keys.join('\n'))
  assert.ok(!keys.includes('global light 图表 --chart-4 / card'), keys.join('\n'))
})

// 评审第 2 轮：徽标实际所在的表面与 Studio 提示的卡片叠色
test('状态徽标按实际所在表面检查：嵌入对话侧栏（--surface-3）深色改色后悬停徽标不达标', async (t) => {
  const { result } = await fixture(t, '.dark { --surface-3: #333333; --card: #252525; }\n')
  const keys = violationKeys(result)
  assert.ok(keys.includes('global dark 状态配色 accent / --surface-3 悬停'), keys.join('\n'))
  assert.ok(keys.includes('global dark 状态配色 danger / --surface-3 悬停'), keys.join('\n'))
})

test('浅红底半透明时按卡片叠色检查 Studio 积分不足提示', async (t) => {
  const { result } = await fixture(t, '.dark { --destructive-light: rgb(255 255 255 / 20%); }\n')
  assert.ok(
    violationKeys(result).includes('global dark destructive / destructive-light on card'),
    violationKeys(result).join('\n'),
  )
})
