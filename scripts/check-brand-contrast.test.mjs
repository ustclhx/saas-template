import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkBrandContrast, formatReport, scopeOf } from './check-brand-contrast.mjs'

const UI_DIR = fileURLToPath(new URL('../packages/ui', import.meta.url))

/** 临时项目夹具：brand.css、template.config.ts 与可选的 check-ui.allow.local.json；组件包用本仓库的 */
function fixture(t, brand, { preset, allow } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'brand-contrast-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'apps/web/src/styles'), { recursive: true })
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'apps/web/src/styles/brand.css'), brand)
  writeFileSync(
    join(root, 'template.config.ts'),
    preset
      ? `export default {\n  ui: { preset: '${preset}', shape: 'rounded', density: 'default' },\n}\n`
      : 'export default {}\n',
  )
  if (allow) {
    writeFileSync(join(root, 'scripts/check-ui.allow.local.json'), JSON.stringify(allow))
  }
  const result = checkBrandContrast(root, { uiDir: UI_DIR })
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

test('只有注释的 brand.css 通过', (t) => {
  const { ok, result } = fixture(t, '/* 项目品牌层 */\n')
  assert.ok(ok)
  assert.equal(result.preset, 'neutral')
  assert.deepEqual(result.scopes, ['global light', 'global dark'])
  assert.equal(result.failures.length, 0)
})

test(':root 的 --muted-foreground #8c8c8c 失败，报出变量、比值与阈值', (t) => {
  const { ok, text, result } = fixture(t, MUTED)
  assert.equal(ok, false)
  assert.match(
    text,
    /global light +muted-foreground \/ background：--muted-foreground 对 --background = 3\.36:1，阈值 4\.5:1/,
  )
  assert.match(text, /muted-foreground \/ muted：--muted-foreground 对 --muted = 3\.06:1/)
  assert.match(text, /占位文字 \/ 悬停的输入框：--muted-foreground 对 --hover = 3\.08:1/)
  assert.match(text, /登记例外：scripts\/check-ui\.allow\.local\.json 的 brandContrast/)
  assert.deepEqual([...new Set(result.violations.map((v) => v.scope))], ['global light'])
})

test('xuanxue 式写法：@media not print 内的 :root.dark[data-site] 对每个具名站点分别报告', (t) => {
  const { ok, text, result } = fixture(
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
        `site=${site} dark +Switch 滑块 / 开启轨道：--switch-thumb-on 对 --fluid-accent = 1\\.14:1，阈值 3:1`,
      ),
    )
  }
  assert.deepEqual(
    [...new Set(result.violations.map((v) => v.scope))],
    ['site=east dark', 'site=west dark'],
  )
})

test('没有具名站点时，:root[data-site] 作为一个匿名站点检查', (t) => {
  const { result } = fixture(t, ':root[data-site] { --fluid-accent: #0f766e; }\n')
  assert.deepEqual(result.scopes, ['global light', 'global dark', 'site light', 'site dark'])
})

test(':root[data-site="x"].dark 只作用于站点 x 的深色', (t) => {
  const { text, result } = fixture(
    t,
    ':root[data-site="x"].dark { --muted-foreground: #5c5c5c; }\n',
  )
  assert.deepEqual([...new Set(result.violations.map((v) => v.scope))], ['site=x dark'])
  assert.match(
    text,
    /site=x dark +muted-foreground \/ background：--muted-foreground 对 --background = 2\.68:1/,
  )
})

test('选择器归一化与优先级：站点浅色规则在深色下胜过全局 .dark', (t) => {
  assert.deepEqual(scopeOf(':root'), { dark: false, site: undefined, specificity: 1 })
  assert.deepEqual(scopeOf('.dark'), { dark: true, site: undefined, specificity: 1 })
  assert.deepEqual(scopeOf(':root.dark[data-site]'), { dark: true, site: null, specificity: 3 })
  assert.deepEqual(scopeOf(":root[data-site='x'].dark"), { dark: true, site: 'x', specificity: 3 })
  assert.equal(scopeOf('.bg-inverse'), null)
  assert.equal(scopeOf(':root[data-site="x"]:lang(ja)'), null)
  assert.equal(scopeOf(':root [data-surface]'), null)
  // :root[data-site="x"]（0,2,0）优先于 .dark（0,1,0），与源码顺序无关
  const { result } = fixture(
    t,
    ':root[data-site="x"] { --muted-foreground: #5c5c5c; }\n.dark { --muted-foreground: #b0b0b0; }\n',
  )
  assert.ok(result.violations.some((v) => v.scope === 'site=x dark'))
  assert.ok(!result.violations.some((v) => v.scope === 'global dark'))
})

test('@media print 内的规则不检查，列入摘要', (t) => {
  const { ok, text } = fixture(t, `@media print {\n  :root { --muted-foreground: #8c8c8c; }\n}\n`)
  assert.ok(ok)
  assert.match(text, /未检查的局部或非屏幕规则：@media print :root/)
})

test('无法解析的颜色报出变量名与取值', (t) => {
  const { ok, text } = fixture(
    t,
    ':root {\n  --brand-x: light-dark(#fff, #000);\n  --primary: var(--brand-x);\n}\n',
  )
  assert.equal(ok, false)
  assert.match(text, /global light +无法解析 --brand-x 的取值「light-dark\(#fff, #000\)」/)
  assert.match(text, /global dark +无法解析 --brand-x 的取值/)
})

test('登记的例外放行，* 匹配所有范围，并输出例外数量', (t) => {
  // 两个站点的深色都有「Switch 滑块 / 开启轨道」与「焦点环 / 主按钮」不达标
  const brand = `:root[data-site="east"] { --fluid-accent: #0f766e; }
:root[data-site="west"] { --fluid-accent: #6366f1; }
:root.dark[data-site] { --fluid-accent: #f0f0f0; --focus-ring: #60a5fa; }
`
  const failing = fixture(t, brand).result.failures
  assert.equal(failing.length, 4)
  const reason = '待使用者决定是否修色（同步 vX 时登记）'
  const brandContrast = [
    { scope: '*', check: 'Switch 滑块 / 开启轨道', reason },
    { scope: 'site=east dark', check: '焦点环 / 主按钮', reason },
  ]
  const partial = fixture(t, brand, { allow: { brandContrast } })
  assert.equal(partial.ok, false)
  assert.deepEqual(
    partial.result.violations.map((v) => `${v.scope} ${v.check}`),
    ['site=west dark 焦点环 / 主按钮'],
  )
  brandContrast.push({ scope: 'site=west dark', check: '焦点环 / 主按钮', reason })
  const { ok, text, result } = fixture(t, brand, { allow: { brandContrast } })
  assert.ok(ok, text)
  assert.equal(result.allowed, 4)
  assert.match(text, /已登记例外 3 条（放行 4 处）/)
})

test('不再匹配任何失败的例外报错，提示删除', (t) => {
  const { ok, text } = fixture(t, '', {
    allow: {
      brandContrast: [{ scope: 'global light', check: '焦点环 / 主按钮', reason: '已修色' }],
    },
  })
  assert.equal(ok, false)
  assert.match(text, /global light +焦点环 \/ 主按钮：已达标，请删除例外/)
})

test('例外必须写原因', (t) => {
  assert.throws(
    () => fixture(t, '', { allow: { brandContrast: [{ scope: '*', check: '主按钮文字' }] } }),
    /非空 reason/,
  )
})

test("ui.preset: 'violet' 时按预设合并", (t) => {
  // 白色开启态滑块：neutral 深色的强调色上达标，violet 深色的浅紫强调色上不足 3:1
  const brand = '.dark { --switch-thumb-on: #ffffff; }\n'
  assert.ok(fixture(t, brand).ok)
  const { ok, text, result } = fixture(t, brand, { preset: 'violet' })
  assert.equal(result.preset, 'violet')
  assert.equal(ok, false)
  assert.match(
    text,
    /global dark +Switch 滑块 \/ 开启轨道：--switch-thumb-on 对 --fluid-accent = 2\.72:1，阈值 3:1/,
  )
  assert.ok(fixture(t, '', { preset: 'violet' }).ok)
})
