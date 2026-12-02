import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkWorkspace } from './check-deps.mjs'
import {
  checkUi,
  findingsOf,
  isTemplateRepo,
  prunePending,
  snapshotBaseline,
  writePending,
} from './check-ui.mjs'
import { componentHashes, componentLockViolations, writeComponentLock } from './ui-lock.mjs'

const generatorSkip = existsSync(new URL('../.template-base.json', import.meta.url))
  ? '当前仓库存在 .template-base.json，衍生项目跳过生成器集成用例'
  : existsSync(new URL('./create-project.mjs', import.meta.url))
    ? false
    : '衍生项目已移除 scripts/create-project.mjs，跳过生成器集成用例'
const { createProject } = generatorSkip ? {} : await import('./create-project.mjs')

function addLocalAllowance(root, group, file, entry) {
  const path = join(root, 'scripts/check-ui.allow.local.json')
  const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  config[group] ??= {}
  config[group][file] ??= []
  config[group][file].push(entry)
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`)
}

// 存量基线上限快照（文件 → 规则 → 原值 → 数量），由评审核对。基线只能是它的子集且数量不超过它：
// 收紧基线不用改这里；新增条目或增大数量（包括总数不变的换条目、同文件内挪数量）都必须同时改这里，
// 并经使用者同意（docs/design-system.md §9.4）。
const PENDING_BASELINE_LIMITS = {
  'apps/web/src/features/auth/auth-layout.tsx': {
    'arbitrary-class': { 'focus-visible:ring-[3px]': 1 },
  },
  'apps/web/src/features/auth/turnstile.tsx': { 'arbitrary-class': { 'min-h-[65px]': 1 } },
  'apps/web/src/features/marketing/docs-layout.tsx': {
    'arbitrary-class': { 'md:grid-cols-[14rem_1fr]': 1 },
  },
  'plugins/media/src/web/ai-media/tasks-page.tsx': {
    'arbitrary-class': { 'grid-cols-[auto_1fr]': 1, 'max-h-[32rem]': 2 },
  },
  'plugins/studio/src/web/admin-studio-skeleton.tsx': {
    'arbitrary-class': { 'grid-cols-[auto_1fr]': 1 },
  },
}

function baselineBeyondLimits(files, limits = PENDING_BASELINE_LIMITS) {
  const beyond = []
  for (const [file, rules] of Object.entries(files)) {
    for (const [rule, values] of Object.entries(rules)) {
      for (const [value, count] of Object.entries(values)) {
        const limit = limits[file]?.[rule]?.[value] ?? 0
        if (count > limit) beyond.push(`${file} [${rule}] ${value}: ${count} > ${limit}`)
      }
    }
  }
  return beyond
}

function totalsOf(files) {
  const totals = {}
  for (const rules of Object.values(files)) {
    for (const [rule, values] of Object.entries(rules)) {
      for (const count of Object.values(values)) totals[rule] = (totals[rule] ?? 0) + count
    }
  }
  return totals
}

function readJsonFile(root, file) {
  return JSON.parse(readFileSync(join(root, file), 'utf8'))
}

// 夹具默认把待替换登记冻结为基线，模拟已按规则生成过基线的模板仓库。
function baselineOfAllow(allow) {
  const files = {}
  for (const [file, entries] of Object.entries(allow.pendingReplacement ?? {})) {
    for (const { rule, value, count } of entries) {
      files[file] ??= {}
      files[file][rule] ??= {}
      files[file][rule][value] = (files[file][rule][value] ?? 0) + count
    }
  }
  return { files }
}

function scanViolations(result) {
  return result.violations.filter(({ rule }) => !rule.startsWith('pending-'))
}

function workspace(t, files = {}, allow = {}, baseline = baselineOfAllow(allow)) {
  const root = mkdtempSync(join(tmpdir(), 'check-ui-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (file, contents) => {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents))
  }
  write('scripts/check-ui.allow.json', allow)
  write('scripts/check-ui.pending-baseline.json', baseline)
  write('packages/ui/components.lock.json', {})
  write('packages/ui/src/project/.gitkeep', '')
  write(
    'packages/ui/src/project/index.ts',
    '// 项目自有组件入口。模板仅初始化此文件，后续组件与导出由衍生项目维护。\nexport {}\n',
  )
  for (const [file, contents] of Object.entries(files)) write(file, contents)
  writeComponentLock(root)
  return { root, check: () => checkUi(root), write }
}

test('hex, rgb/rgba, hsl/hsla and oklch colors fail in attributes, styles and templates', () => {
  const findings = findingsOf(
    [
      'const view = <svg fill="#fff" stroke={"#12345678"} />',
      'const style = { color: "rgb(0 0 0)", background: "rgba(0, 0, 0, .5)" }',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 保留待解析源码中的模板插值。
      'const gradient = `linear-gradient(hsl(0 0% 0%), ${angle}, oklch(.5 .2 20))`',
      'const extra = "hsla(0, 0%, 0%, .5) #abcd #112233"',
    ].join('\n'),
  )
  assert.equal(findings.length, 9)
  assert.ok(findings.every(({ rule }) => rule === 'color-literal'))
  assert.equal(findings[0].line, 1)
  assert.equal(findings[2].line, 2)
})

test('arbitrary class values fail in plain, conditional, cn and template className expressions', () => {
  const findings = findingsOf(
    [
      'const a = <div className="w-[13px] hover:text-[#fff]" />',
      'const b = <div className={cn("md:max-w-[40rem]", active && "rounded-[3px]")} />',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 保留待解析源码中的模板插值。
      'const c = <div className={`p-[3px] ${active ? "h-[30px]" : "h-8"}`} />',
      'const d = <div className={cn({ "[mask-type:luminance]": active })} />',
    ].join('\n'),
  )
  assert.equal(findings.filter(({ rule }) => rule === 'arbitrary-class').length, 7)
  assert.equal(findings.filter(({ rule }) => rule === 'color-literal').length, 1)
})

test('native selects and browser dialogs fail and report positions', () => {
  const findings = findingsOf(
    [
      'const a = <><select /><select><option>A</option></select><Select /></>',
      'confirm("delete?"); alert("failed"); window.confirm("delete?"); window.alert("failed")',
      'globalThis.confirm("delete?"); self.alert("failed"); window["confirm"]("delete?")',
    ].join('\n'),
  )
  assert.equal(findings.filter(({ rule }) => rule === 'native-select').length, 2)
  assert.deepEqual(
    findings.filter(({ rule }) => rule === 'browser-dialog').map(({ value }) => value),
    [
      'confirm',
      'alert',
      'window.confirm',
      'window.alert',
      'globalThis.confirm',
      'self.alert',
      'window.confirm',
    ],
  )
  assert.ok(findings.every(({ line, column }) => line > 0 && column > 0))
})

test('className follows local style constants once, respecting scopes and cycles', () => {
  const findings = findingsOf(
    [
      'const style = "w-[13px]"; const alias = style;',
      'const a = <><div className={alias} /><div className={style} /></>;',
      'function panel() { const style = "h-[14px]"; return <div className={style} /> }',
      'const cycle = cycle; const b = <div className={cycle} />;',
    ].join('\n'),
  )
  assert.deepEqual(
    findings.map(({ value }) => value),
    ['w-[13px]', 'h-[14px]'],
  )
  assert.equal(findings[0].line, 1)
})

test('tokens, bracket variants, comments and local business functions pass', () => {
  assert.deepEqual(
    findingsOf(
      [
        '// confirm("delete"); <select /> #fff',
        '/* <div className="w-[13px]" /> */',
        'const example = "confirm(\'test\') <select> w-[13px]"',
        'const a = <div className="bg-primary text-muted-foreground aria-[current=page]:font-medium [&_form]:gap-4" />',
        'function billing() { function confirm() {} confirm() }',
        'function notice(alert: () => void) { alert() }',
        'const window = { confirm() {} }; window.confirm()',
        'function custom(globalThis: { alert(): void }, self: { confirm(): void }) { globalThis.alert(); self.confirm() }',
      ].join('\n'),
    ),
    [],
  )
  // 同名局部函数不能豁免其他作用域中的全局调用。
  assert.equal(
    findingsOf('function billing() { function confirm() {} confirm() } confirm()').length,
    1,
  )
})

test('apps src and plugin src/routes TSX files are checked, excluding tests, generated files and packages', (t) => {
  const { check } = workspace(t, {
    'apps/web/src/route.tsx': '<select />',
    'apps/other/src/feature/panel.tsx': 'alert("bad")',
    'plugins/media/src/web/page.tsx': '<select />',
    'plugins/studio/routes/admin/studio.tsx': '<select />',
    'plugins/media/test/page.tsx': '<select />',
    'plugins/media/src/page.test.tsx': '<select />',
    'plugins/media/scripts/page.tsx': '<select />',
    'apps/web/src/page.test.tsx': '<select />',
    'apps/web/src/page.spec.tsx': '<select />',
    'apps/web/src/__tests__/page.tsx': '<select />',
    'apps/web/src/generated/page.tsx': '<select />',
    'apps/web/src/__generated__/page.tsx': '<select />',
    'apps/web/src/page.gen.tsx': '<select />',
    'apps/web/src/page.generated.tsx': '<select />',
    'apps/web/src/paraglide/page.tsx': '<select />',
    'apps/web/test/page.tsx': '<select />',
    'apps/web/src/og-card.ts': 'const color = "#fff"',
    'packages/ui/src/components/select.tsx': '<select />',
  })
  const result = check()
  assert.equal(result.files, 4)
  assert.equal(result.violations.length, 4)
  assert.deepEqual(result.violations.map(({ file }) => file).sort(), [
    'apps/other/src/feature/panel.tsx',
    'apps/web/src/route.tsx',
    'plugins/media/src/web/page.tsx',
    'plugins/studio/routes/admin/studio.tsx',
  ])
})

test('plugin pages with hard-coded colors fail and report the plugin file and line', (t) => {
  const { check } = workspace(t, {
    'plugins/studio/src/web/gallery.tsx': 'const a = 1\nconst view = <svg fill="#fff" />',
  })
  const [violation] = check().violations
  assert.deepEqual(
    { file: violation.file, line: violation.line, rule: violation.rule },
    { file: 'plugins/studio/src/web/gallery.tsx', line: 2, rule: 'color-literal' },
  )
})

test('formal exceptions and optional project exceptions allow only the registered file and rule', (t) => {
  const file = 'apps/web/src/icon.tsx'
  const other = 'apps/web/src/other.tsx'
  const { root, check, write } = workspace(
    t,
    {
      [file]: '<svg fill="#fff" />',
      'apps/web/src/page.tsx': '<select />',
      [other]: '<svg fill="#fff"><select /></svg>',
    },
    {
      exceptions: { [file]: [{ rule: 'color-literal', reason: '第三方品牌色' }] },
    },
  )
  assert.equal(check().violations.length, 3)
  addLocalAllowance(root, 'exceptions', other, {
    rule: 'native-select',
    reason: '项目插画示例控件',
  })
  assert.equal(check().violations.length, 2)
  addLocalAllowance(root, 'exceptions', other, {
    rule: 'color-literal',
    reason: '项目插画固定色',
  })
  assert.equal(check().violations.length, 1)
  write(file, '<svg fill="#fff"><select /></svg>')
  assert.equal(check().violations.length, 2)
})

test('each violation category can be allowed by an explicit file and reason', (t) => {
  const cases = {
    'color-literal': '<div style={{ color: "#fff" }} />',
    'arbitrary-class': '<div className="w-[13px]" />',
    'native-select': '<select />',
    'browser-dialog': 'window.confirm("delete?")',
  }
  const files = {}
  const exceptions = {}
  for (const [rule, source] of Object.entries(cases)) {
    const file = `apps/web/src/${rule}.tsx`
    files[file] = source
    exceptions[file] = [{ rule, reason: '此夹具验证逐文件例外' }]
  }
  const { check, write } = workspace(t, files, { exceptions })
  assert.equal(check().violations.length, 0)
  write(
    'apps/web/src/unregistered.tsx',
    Object.values(cases)
      .map((source) => `${source};`)
      .join('\n'),
  )
  assert.equal(check().violations.length, 4)
})

test('pending replacement permits only registered values and counts, including from local config', (t) => {
  const file = 'apps/web/src/page.tsx'
  const { root, check, write } = workspace(
    t,
    { [file]: '<select />' },
    {
      pendingReplacement: {
        [file]: [{ rule: 'native-select', value: '<select>', count: 1, reason: '第 5 组迁移' }],
      },
    },
  )
  assert.equal(check().violations.length, 0)
  write(file, '<><select /><select /><div className="w-[13px]" /></>')
  assert.equal(check().violations.length, 2)
  addLocalAllowance(root, 'pendingReplacement', file, {
    rule: 'arbitrary-class',
    value: 'w-[13px]',
    count: 1,
    reason: '项目迁移',
  })
  assert.equal(scanViolations(check()).length, 1)
  write(file, '<div className="w-[14px]" />')
  assert.equal(scanViolations(check()).length, 1)
})

test('template repo rejects stale pending counts and missing files with a prune hint', (t) => {
  const file = 'apps/web/src/page.tsx'
  const gone = 'apps/web/src/features/old/page.tsx'
  const { check, write } = workspace(
    t,
    { [file]: '<><select /><select /></>' },
    {
      pendingReplacement: {
        [file]: [{ rule: 'native-select', value: '<select>', count: 2, reason: '存量' }],
        [gone]: [{ rule: 'arbitrary-class', value: 'w-[13px]', count: 1, reason: '存量' }],
      },
    },
  )
  let result = check()
  assert.deepEqual(
    result.violations.map(({ file, rule }) => ({ file, rule })),
    [{ file: gone, rule: 'pending-stale' }],
  )
  assert.match(result.violations[0].value, /文件不存在.*--prune-pending/)
  write(file, '<select />')
  result = check()
  assert.equal(result.violations.length, 2)
  assert.match(result.violations[0].value, /已替换 1 处（登记 2 处）.*--prune-pending/)
})

test('derived projects only warn about stale template entries but reject stale project entries', (t) => {
  const file = 'apps/web/src/page.tsx'
  const { root, check, write } = workspace(
    t,
    { [file]: '<div />' },
    {
      pendingReplacement: {
        [file]: [{ rule: 'native-select', value: '<select>', count: 1, reason: '模板存量' }],
      },
    },
  )
  write('.template-base.json', { version: '0.12.0' })
  let result = check()
  assert.deepEqual(result.violations, [])
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0].value, /check-ui\.allow\.json .*已替换 1 处/)
  addLocalAllowance(root, 'pendingReplacement', file, {
    rule: 'arbitrary-class',
    value: 'w-[13px]',
    count: 1,
    reason: '项目存量',
  })
  result = check()
  assert.equal(result.warnings.length, 1)
  assert.deepEqual(
    result.violations.map(({ rule, value }) => ({
      rule,
      local: value.startsWith('check-ui.allow.local.json'),
    })),
    [{ rule: 'pending-stale', local: true }],
  )
})

test('pending registrations beyond the frozen baseline fail in the template repo only', (t) => {
  const file = 'apps/web/src/page.tsx'
  const other = 'apps/web/src/other.tsx'
  const entry = { rule: 'native-select', value: '<select>', count: 1, reason: '存量' }
  const { root, check, write } = workspace(
    t,
    { [file]: '<><select /><select /></>', [other]: '<select />' },
    { pendingReplacement: { [file]: [entry] } },
  )
  assert.equal(check().violations.length, 2)
  // 新文件登记与扩大数量都超出基线
  write('scripts/check-ui.allow.json', {
    pendingReplacement: { [file]: [{ ...entry, count: 2 }], [other]: [entry] },
  })
  const violations = check().violations
  assert.deepEqual(
    violations.map(({ file, rule }) => ({ file, rule })),
    [
      { file, rule: 'pending-baseline' },
      { file: other, rule: 'pending-baseline' },
    ],
  )
  assert.match(violations[0].value, /登记 2 处，超出存量基线 1 处/)
  write('.template-base.json', {})
  assert.deepEqual(check().violations, [])
  // 回到模板仓库：基线多于登记时要求收紧基线
  unlinkSync(join(root, '.template-base.json'))
  write('scripts/check-ui.allow.json', {})
  assert.deepEqual(
    check().violations.map(({ rule, value }) => [rule, /基线 1 处.*--prune-pending/.test(value)]),
    [
      ['native-select', false],
      ['native-select', false],
      ['native-select', false],
      ['pending-stale', true],
    ],
  )
})

test('prune-pending tightens counts, drops stale entries, sorts files and tightens the baseline', (t) => {
  const page = 'apps/web/src/page.tsx'
  const allow = {
    description: '说明保留',
    exceptions: { 'apps/web/src/icon.tsx': [{ rule: 'color-literal', reason: '品牌色' }] },
    pendingReplacement: {
      'apps/web/src/z.tsx': [{ rule: 'native-select', value: '<select>', count: 1, reason: 'z' }],
      [page]: [
        { rule: 'native-select', value: '<select>', count: 3, reason: '下拉' },
        { rule: 'arbitrary-class', value: 'w-[13px]', count: 1, reason: '宽度' },
      ],
      'apps/web/src/gone.tsx': [
        { rule: 'native-select', value: '<select>', count: 1, reason: '删' },
      ],
      'apps/web/src/b.tsx': [{ rule: 'native-select', value: '<select>', count: 1, reason: 'b' }],
    },
  }
  const { root, check } = workspace(
    t,
    {
      [page]: '<><select /><div className="w-[14px]" /></>',
      'apps/web/src/z.tsx': '<select />',
      'apps/web/src/b.tsx': '<select />',
      'apps/web/src/icon.tsx': '<svg fill="#fff" />',
    },
    allow,
  )
  assert.deepEqual(prunePending(root), ['check-ui.allow.json', 'check-ui.pending-baseline.json'])
  const pruned = readJsonFile(root, 'scripts/check-ui.allow.json')
  assert.deepEqual(Object.keys(pruned), ['description', 'exceptions', 'pendingReplacement'])
  assert.deepEqual(pruned.exceptions, allow.exceptions)
  assert.deepEqual(pruned.pendingReplacement, {
    'apps/web/src/b.tsx': allow.pendingReplacement['apps/web/src/b.tsx'],
    [page]: [{ rule: 'native-select', value: '<select>', count: 1, reason: '下拉' }],
    'apps/web/src/z.tsx': allow.pendingReplacement['apps/web/src/z.tsx'],
  })
  assert.deepEqual(Object.keys(pruned.pendingReplacement), [
    'apps/web/src/b.tsx',
    page,
    'apps/web/src/z.tsx',
  ])
  assert.deepEqual(readJsonFile(root, 'scripts/check-ui.pending-baseline.json').files, {
    'apps/web/src/b.tsx': { 'native-select': { '<select>': 1 } },
    [page]: { 'native-select': { '<select>': 1 } },
    'apps/web/src/z.tsx': { 'native-select': { '<select>': 1 } },
  })
  assert.deepEqual(
    check().violations.map(({ rule, value }) => [rule, value]),
    [['arbitrary-class', 'w-[14px]']],
  )
  const before = readFileSync(join(root, 'scripts/check-ui.allow.json'), 'utf8')
  assert.deepEqual(prunePending(root), [])
  assert.equal(readFileSync(join(root, 'scripts/check-ui.allow.json'), 'utf8'), before)
})

test('prune-pending in derived projects only rewrites the project list', (t) => {
  const file = 'apps/web/src/page.tsx'
  const allow = {
    pendingReplacement: {
      [file]: [{ rule: 'native-select', value: '<select>', count: 2, reason: '模板存量' }],
    },
  }
  const { root, write } = workspace(t, { [file]: '<select />' }, allow)
  write('.template-base.json', {})
  addLocalAllowance(root, 'pendingReplacement', 'apps/web/src/gone.tsx', {
    rule: 'native-select',
    value: '<select>',
    count: 1,
    reason: '项目存量',
  })
  assert.deepEqual(prunePending(root), ['check-ui.allow.local.json'])
  assert.deepEqual(readJsonFile(root, 'scripts/check-ui.allow.json'), allow)
  assert.deepEqual(readJsonFile(root, 'scripts/check-ui.allow.local.json').pendingReplacement, {})
})

test('snapshot-baseline freezes current findings of a rule and registers them as pending', (t) => {
  const { root, check, write } = workspace(
    t,
    {
      'apps/web/src/page.tsx': '<><select /><select /><div className="w-[13px]" /></>',
      'plugins/media/src/web/b.tsx': '<select />',
      'apps/web/src/icon.tsx': '<select />',
    },
    {
      exceptions: { 'apps/web/src/icon.tsx': [{ rule: 'native-select', reason: '示例控件' }] },
      pendingReplacement: {
        'apps/web/src/gone.tsx': [
          { rule: 'native-select', value: '<select>', count: 1, reason: '已删除文件的旧登记' },
        ],
      },
    },
    {},
  )
  assert.equal(snapshotBaseline(['native-select'], root), 3)
  assert.deepEqual(readJsonFile(root, 'scripts/check-ui.pending-baseline.json').files, {
    'apps/web/src/page.tsx': { 'native-select': { '<select>': 2 } },
    'plugins/media/src/web/b.tsx': { 'native-select': { '<select>': 1 } },
  })
  const pending = readJsonFile(root, 'scripts/check-ui.allow.json').pendingReplacement
  assert.equal(pending['apps/web/src/page.tsx'][0].count, 2)
  assert.match(pending['apps/web/src/page.tsx'][0].reason, /native-select/)
  // 失效的旧登记不进基线，按提示 prune 后通过
  assert.deepEqual(
    check().violations.map(({ rule }) => rule),
    ['arbitrary-class', 'pending-stale', 'pending-baseline'],
  )
  prunePending(root)
  assert.deepEqual(
    check().violations.map(({ rule }) => rule),
    ['arbitrary-class'],
  )
  write('.template-base.json', {})
  assert.throws(() => snapshotBaseline(['native-select'], root), /只在模板仓库/)
  assert.throws(() => snapshotBaseline(['unknown'], root), /未知规则/)
})

test('write-pending registers a derived project backlog and is refused in the template repo', (t) => {
  const file = 'apps/web/src/page.tsx'
  const { root, check, write } = workspace(t, {
    [file]: '<><select /><select /><div className="w-[13px]" /></>',
    'apps/web/src/dialog.tsx': 'window.confirm("x")',
  })
  const since = {
    'native-select': '0.12.0',
    'arbitrary-class': '0.12.0',
    'browser-dialog': '0.12.0',
  }
  assert.throws(
    () => writePending(['native-select'], root, { since }),
    /只在衍生项目.*--snapshot-baseline/,
  )
  assert.equal(existsSync(join(root, 'scripts/check-ui.allow.local.json')), false)
  // 同步完成、基准已到引入版本后，以及从未登记引入版本的旧规则，都不能再批量登记
  write('.template-base.json', { version: '0.12.0' })
  assert.throws(() => writePending(['native-select'], root, { since }), /不是本次同步新引入的规则/)
  assert.throws(() => writePending(['color-literal'], root, { since }), /早于基准记录/)
  assert.throws(() => writePending(['native-select'], root), /不是本次同步新引入的规则/)
  write('.template-base.json', { version: '0.12.0-rc.1' })
  assert.throws(
    () => writePending(['native-select'], root, { since: { 'native-select': '0.11.9' } }),
    /当前基准 0\.12\.0-rc\.1/,
  )
  write('.template-base.json', { version: '0.11.1' })
  assert.throws(
    () => writePending(['native-select', 'color-literal'], root, { since }),
    /color-literal/,
  )
  assert.equal(existsSync(join(root, 'scripts/check-ui.allow.local.json')), false)
  addLocalAllowance(root, 'exceptions', 'apps/web/src/other.tsx', {
    rule: 'color-literal',
    reason: '项目插画',
  })
  assert.equal(writePending(['native-select', 'arbitrary-class'], root, { since }), 3)
  const local = readJsonFile(root, 'scripts/check-ui.allow.local.json')
  assert.deepEqual(local.exceptions['apps/web/src/other.tsx'].length, 1)
  assert.deepEqual(
    local.pendingReplacement[file].map(({ rule, value, count }) => [rule, value, count]),
    [
      ['native-select', '<select>', 2],
      ['arbitrary-class', 'w-[13px]', 1],
    ],
  )
  assert.match(
    local.pendingReplacement[file][0].reason,
    /模板 0\.11\.1 之后新规则的存量，同步时登记/,
  )
  assert.deepEqual(
    check().violations.map(({ rule }) => rule),
    ['browser-dialog'],
  )
  assert.equal(writePending(['browser-dialog'], root, { since }), 1)
  assert.deepEqual(check().violations, [])
  assert.equal(writePending(['browser-dialog'], root, { since }), 0)
})

test('the frozen pending baseline stays within the reviewed limits snapshot', () => {
  const { files } = JSON.parse(
    readFileSync(new URL('./check-ui.pending-baseline.json', import.meta.url), 'utf8'),
  )
  assert.deepEqual(baselineBeyondLimits(files), [])
})

test('baseline limits reject swapped entries and moved counts even when totals are unchanged', () => {
  const limits = PENDING_BASELINE_LIMITS
  const turnstile = 'apps/web/src/features/auth/turnstile.tsx'
  const docs = 'apps/web/src/features/marketing/docs-layout.tsx'
  const media = 'plugins/media/src/web/ai-media/tasks-page.tsx'
  // 修掉 turnstile 的一处，同时在 docs-layout 新增一处，总数仍相同
  const swapped = structuredClone(limits)
  delete swapped[turnstile]
  swapped[docs]['arbitrary-class']['p-[13px]'] = 1
  assert.deepEqual(totalsOf(swapped), totalsOf(limits))
  assert.deepEqual(baselineBeyondLimits(swapped), [`${docs} [arbitrary-class] p-[13px]: 1 > 0`])
  // 同一文件把已修值的数量挪给另一个值
  const moved = structuredClone(limits)
  moved[media]['arbitrary-class'] = { 'grid-cols-[auto_1fr]': 2, 'max-h-[32rem]': 1 }
  assert.deepEqual(totalsOf(moved), totalsOf(limits))
  assert.deepEqual(baselineBeyondLimits(moved), [
    `${media} [arbitrary-class] grid-cols-[auto_1fr]: 2 > 1`,
  ])
  // 收紧（删条目、减数量）不需要改快照
  const tightened = structuredClone(limits)
  delete tightened[turnstile]
  tightened[media]['arbitrary-class']['max-h-[32rem]'] = 1
  assert.deepEqual(baselineBeyondLimits(tightened), [])
})

test('a committed .template-base.json in the template repo fails and keeps baseline checks', (t) => {
  const file = 'apps/web/src/page.tsx'
  const { root, check, write } = workspace(
    t,
    { [file]: '<select />', 'scripts/template-release.mjs': '' },
    {
      pendingReplacement: {
        [file]: [{ rule: 'native-select', value: '<select>', count: 1, reason: '存量' }],
      },
    },
    { files: {} },
  )
  // 改名或 fork 的模板：包名不同，仍按模板仓库的文件标记识别
  write('package.json', { name: 'renamed-fork', private: true })
  assert.equal(isTemplateRepo(root), true)
  assert.deepEqual(
    check().violations.map(({ rule }) => rule),
    ['pending-baseline'],
  )
  write('.template-base.json', { version: '0.11.1' })
  assert.deepEqual(
    check().violations.map(({ file, rule }) => [file, rule]),
    [
      [file, 'pending-baseline'],
      ['.template-base.json', 'template-base'],
    ],
  )
  assert.throws(
    () => writePending(['native-select'], root, { since: { 'native-select': '9.0.0' } }),
    /只在衍生项目/,
  )
  // 仍按模板仓库运行：snapshot 可用，登记进基线后只剩 .template-base.json 本身的报错
  assert.equal(snapshotBaseline(['native-select'], root), 0)
  assert.deepEqual(
    check().violations.map(({ rule }) => rule),
    ['template-base'],
  )
  // 另一个标记同样有效
  unlinkSync(join(root, 'scripts/template-release.mjs'))
  assert.equal(isTemplateRepo(root), false)
  write('.github/workflows/template-release.yml', 'name: release')
  assert.equal(isTemplateRepo(root), true)
})

test('this checkout is recognized as the template exactly when it has no base record', {
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: 仅控制独立测试子进程，不参与 Turbo 任务缓存。
  skip: process.env.CHECK_UI_GENERATOR_REGRESSION_CHILD
    ? '子进程只复制了部分脚本，不是完整的模板或衍生项目'
    : false,
}, () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  assert.equal(isTemplateRepo(root), !existsSync(join(root, '.template-base.json')))
})

test('exception registrations require a reason and pending registrations require a value and count', (t) => {
  const { check, write } = workspace(t)
  for (const entry of [
    { rule: 'color-literal', reason: '' },
    { rule: 'unknown', reason: '说明' },
  ]) {
    write('scripts/check-ui.allow.json', { exceptions: { 'apps/web/src/icon.tsx': [entry] } })
    assert.throws(check, /有效规则、原因/)
  }
  write('scripts/check-ui.allow.json', {
    pendingReplacement: { 'apps/web/src/icon.tsx': [{ rule: 'color-literal', reason: '待替换' }] },
  })
  assert.throws(check, /待替换值\/数量/)
})

test('template component edits, additions, deletions and missing locks require regeneration', (t) => {
  const file = 'packages/ui/src/components/button.tsx'
  const { root, check, write } = workspace(t, { [file]: 'export const Button = () => <button />' })
  assert.equal(check().violations.length, 0)
  const original = readFileSync(join(root, 'packages/ui/components.lock.json'), 'utf8')
  writeComponentLock(root)
  assert.equal(readFileSync(join(root, 'packages/ui/components.lock.json'), 'utf8'), original)
  assert.match(componentHashes(root)['src/components/button.tsx'], /^[a-f0-9]{64}$/)
  write(file, 'export const Button = () => <button className="rounded" />')
  write('packages/ui/src/components/nested/card.tsx', 'export const Card = () => <article />')
  let violations = check().violations
  assert.equal(violations.length, 2)
  assert.ok(violations.every(({ value }) => value.includes('pnpm ui:lock')))
  writeComponentLock(root)
  assert.equal(check().violations.length, 0)
  unlinkSync(join(root, file))
  violations = check().violations
  assert.equal(violations[0].file, file)
  unlinkSync(join(root, 'packages/ui/components.lock.json'))
  assert.ok(check().violations.some(({ file }) => file.endsWith('components.lock.json')))
})

test('component fingerprints in Git include only tracked files, relative to the requested root', (t) => {
  const { root: repository, write } = workspace(t)
  const root = join(repository, 'nested-project')
  const prefix = 'nested-project/packages/ui/src/components/'
  write(`${prefix}z.tsx`, 'export const Z = () => <div />')
  write(`${prefix}nested/a.ts`, 'export const a = 1')
  write(`${prefix}notes.md`, 'Tracked component documentation')
  write('packages/ui/src/components/outside.tsx', 'export const Outside = () => <div />')
  execFileSync('git', ['init', '--quiet'], { cwd: repository })
  execFileSync('git', ['add', '--', prefix, 'packages/ui/src/components'], { cwd: repository })
  writeComponentLock(root)
  const before = componentHashes(root)
  assert.deepEqual(Object.keys(before), [
    'src/components/nested/a.ts',
    'src/components/notes.md',
    'src/components/z.tsx',
  ])
  write(`${prefix}.DS_Store`, 'Finder metadata')
  write(`${prefix}untracked.tsx`, 'export const Untracked = () => <div />')
  assert.deepEqual(componentHashes(root), before)
  assert.deepEqual(componentLockViolations(root), [])
  execFileSync('git', ['add', '--', `${prefix}untracked.tsx`], { cwd: repository })
  assert.equal(componentLockViolations(root)[0].file, 'packages/ui/src/components/untracked.tsx')
  write(`${prefix}z.tsx`, 'export const Z = () => <article />')
  assert.notEqual(componentHashes(root)['src/components/z.tsx'], before['src/components/z.tsx'])
  unlinkSync(join(root, 'packages/ui/src/components/nested/a.ts'))
  assert.equal(Object.hasOwn(componentHashes(root), 'src/components/nested/a.ts'), false)
})

test('non-Git component fingerprints ignore dot files and non-source files', (t) => {
  const { root, check, write } = workspace(t, {
    'packages/ui/src/components/z.tsx': 'export const Z = () => <div />',
    'packages/ui/src/components/nested/a.ts': 'export const a = 1',
    'packages/ui/src/components/nested/b.css': '.panel {}',
  })
  const before = componentHashes(root)
  write('packages/ui/src/components/.DS_Store', 'Finder metadata')
  write('packages/ui/src/components/.cache/generated.tsx', 'export {}')
  write('packages/ui/src/components/nested/.hidden.ts', 'export {}')
  write('packages/ui/src/components/notes.md', 'Not component source')
  assert.deepEqual(componentHashes(root), before)
  assert.deepEqual(Object.keys(before), [
    'src/components/nested/a.ts',
    'src/components/nested/b.css',
    'src/components/z.tsx',
  ])
  assert.deepEqual(check().violations, [])
})

test('template project directory keeps only fixed placeholders and derived projects may customize it', (t) => {
  const { root, check, write } = workspace(t)
  assert.deepEqual(check().violations, [])
  write('packages/ui/src/project/card.tsx', 'export const ProjectCard = () => <article />')
  write('packages/ui/src/project/nested/readme.md', 'Project component notes')
  write('packages/ui/src/project/index.ts', "export { ProjectCard } from './card.tsx'\n")
  const violations = check().violations
  assert.deepEqual(
    violations.map(({ file, rule }) => ({ file, rule })),
    [
      { file: 'packages/ui/src/project/card.tsx', rule: 'project-directory' },
      { file: 'packages/ui/src/project/index.ts', rule: 'project-directory' },
      { file: 'packages/ui/src/project/nested', rule: 'project-directory' },
    ],
  )
  write('.template-base.json', {})
  assert.deepEqual(check().violations, [])
  unlinkSync(join(root, '.template-base.json'))
  rmSync(join(root, 'packages/ui/src/project'), { recursive: true })
  assert.deepEqual(
    check().violations.map(({ file }) => file),
    ['packages/ui/src/project/.gitkeep', 'packages/ui/src/project/index.ts'],
  )
})

test('derived projects reject changed template components with ordered customization guidance', (t) => {
  const file = 'packages/ui/src/components/button.tsx'
  const { root, check, write } = workspace(t, { [file]: 'export const Button = () => <button />' })
  write('.template-base.json', {})
  assert.equal(check().violations.length, 0)
  write(file, 'export const Button = () => <button className="rounded" />')
  addLocalAllowance(root, 'exceptions', file, {
    rule: 'color-literal',
    reason: '项目例外不能绕过组件指纹',
  })
  const [violation] = check().violations
  assert.equal(violation.file, file)
  assert.match(violation.value, /token → ui 配置 → project 包装 → 复制到 project/)
  assert.match(violation.value, /docs\/design\/forks\.md/)
  assert.match(violation.value, /scripts\/check-ui\.allow\.local\.json 按文件登记规则与原因/)
  assert.match(violation.value, /arbitrary-class/)
  assert.doesNotMatch(violation.value, /pnpm ui:lock/)
  assert.throws(() => writeComponentLock(root), /由模板维护/)
})

test('generated projects can export and use project components under UI and dependency checks', {
  skip: generatorSkip,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-project-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { target } = await createProject({
    name: 'renamed-ui-check',
    domain: 'project.example',
    output: join(dir, 'project'),
  })
  const manifest = JSON.parse(readFileSync(join(target, 'packages/ui/package.json'), 'utf8'))
  const uiPackage = manifest.name
  assert.equal(manifest.exports['./project'], './src/project/index.ts')
  const component = join(target, 'packages/ui/src/project/project-card.tsx')
  const source =
    'import { Card } from \'../components/card.tsx\'\nexport function ProjectCard() { return <Card className="bg-primary">Project</Card> }\n'
  writeFileSync(component, source)
  writeFileSync(
    join(target, 'packages/ui/src/project/index.ts'),
    "export { ProjectCard } from './project-card.tsx'\n",
  )
  mkdirSync(join(target, 'apps/web/src/components'), { recursive: true })
  writeFileSync(
    join(target, 'apps/web/src/components/project-example.tsx'),
    `import { ProjectCard } from '${uiPackage}/project'\nexport const Example = () => <ProjectCard />\n`,
  )
  // 生成的衍生项目不带模板标记文件，按衍生模式检查
  assert.equal(isTemplateRepo(target), false)
  assert.deepEqual(checkUi(target).violations, [])
  assert.deepEqual(checkWorkspace(target).violations, [])
  writeFileSync(component, `${source}\nexport const Illustration = () => <svg fill="#fff" />\n`)
  assert.equal(checkUi(target).violations[0].file, 'packages/ui/src/project/project-card.tsx')
  addLocalAllowance(target, 'exceptions', 'packages/ui/src/project/project-card.tsx', {
    rule: 'color-literal',
    reason: '项目插画固定颜色',
  })
  assert.deepEqual(checkUi(target).violations, [])
  writeFileSync(component, `${source}\nimport '${uiPackage.split('/')[0]}/platform/node'\n`)
  assert.ok(
    checkWorkspace(target).violations.some((message) =>
      message.includes('packages/ui/src/project/project-card.tsx'),
    ),
  )
})

test('UI checks still run in projects without an available generator', {
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: 仅控制独立测试子进程，不参与 Turbo 任务缓存。
  skip: process.env.CHECK_UI_GENERATOR_REGRESSION_CHILD
    ? '子进程只验证生成器集成用例的跳过条件，避免递归启动回归测试'
    : false,
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'check-ui-without-generator-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  for (const file of [
    'check-ui.test.mjs',
    'check-ui.mjs',
    'check-deps.mjs',
    'ui-lock.mjs',
    'check-ui.pending-baseline.json',
  ]) {
    copyFileSync(new URL(file, import.meta.url), join(root, 'scripts', file))
  }
  symlinkSync(
    fileURLToPath(new URL('../node_modules', import.meta.url)),
    join(root, 'node_modules'),
    'dir',
  )
  const env = { ...process.env, CHECK_UI_GENERATOR_REGRESSION_CHILD: '1' }
  // 子进程必须启动独立测试运行器，不能继承父进程的测试协议。
  delete env.NODE_TEST_CONTEXT
  function assertGeneratorSkipped(reason) {
    const result = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=tap', 'scripts/check-ui.test.mjs'],
      {
        cwd: root,
        encoding: 'utf8',
        env,
      },
    )
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /# pass 26\b/)
    assert.match(result.stdout, /# fail 0\b/)
    assert.match(result.stdout, /# skipped 3\b/)
    assert.ok(
      result.stdout.includes(
        `generated projects can export and use project components under UI and dependency checks # SKIP ${reason}`,
      ),
      result.stdout,
    )
  }
  assertGeneratorSkipped('衍生项目已移除 scripts/create-project.mjs')
  writeFileSync(join(root, '.template-base.json'), '{}')
  writeFileSync(
    join(root, 'scripts/create-project.mjs'),
    'throw new Error("衍生项目不应导入生成器")',
  )
  assertGeneratorSkipped('当前仓库存在 .template-base.json，衍生项目跳过生成器集成用例')
})
