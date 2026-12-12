import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'

const ROOT = resolve(import.meta.dirname, '..')
const read = (path) => readFileSync(join(ROOT, path), 'utf8')
// 项目级技能；OpenSpec 技能保留各 agent 的调用语法差异，不纳入逐字节一致要求
const skillsIn = (dir) =>
  readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('openspec-'))
    .map((entry) => entry.name)
    .sort()
const SKILLS = skillsIn('.agents/skills')
const skill = (name) => read(`.agents/skills/${name}/SKILL.md`)
// 生成副本（有 .template-base.json）不含 template-only 块与模板维护资料
const derived = existsSync(join(ROOT, '.template-base.json'))
// 项目自有的设计目录按需创建，技能照常写完整路径，不做存在性检查
const ON_DEMAND = /^docs\/design\//

test('两处目录的技能集合相同、逐字节一致，且有 name 与 description', () => {
  assert.deepEqual(skillsIn('.claude/skills'), SKILLS)
  assert.ok(SKILLS.includes('ui-design'))
  for (const name of SKILLS) {
    const codex = readFileSync(join(ROOT, '.agents/skills', name, 'SKILL.md'))
    const claude = readFileSync(join(ROOT, '.claude/skills', name, 'SKILL.md'))
    assert.ok(codex.equals(claude), `${name} 两处内容不一致`)
    const front = codex.toString('utf8').match(/^---\n([\s\S]*?)\n---\n/)
    assert.ok(front, `${name} 缺少 frontmatter`)
    assert.match(front[1], new RegExp(`^name: ${name}$`, 'm'))
    assert.match(front[1], /^description: \S/m)
  }
})

test('技能引用的文档与相对链接在仓库中存在', () => {
  for (const name of SKILLS) {
    const text = skill(name)
    for (const [path] of text.matchAll(/(?<![\w/.-])docs\/[\w./-]+\.md/g)) {
      if (ON_DEMAND.test(path)) continue
      if (derived && path.startsWith('docs/design-system/')) continue
      assert.ok(existsSync(join(ROOT, path)), `${name} 引用不存在的文档：${path}`)
    }
    const dir = join(ROOT, '.agents/skills', name)
    for (const [, link] of text.matchAll(/\]\((\.{1,2}\/[^)#\s]+)/g)) {
      assert.ok(existsSync(resolve(dir, link)), `${name} 链接不存在：${link}`)
    }
  }
})

test('维护说明的一致性核对命令覆盖全部技能', { skip: derived }, () => {
  const doc = read('docs/create-project.md')
  const loop = doc.match(/for skill in ([^;]+); do/)
  assert.ok(loop, 'docs/create-project.md 缺少核对命令')
  assert.deepEqual(loop[1].trim().split(/\s+/).sort(), SKILLS)
  for (const name of SKILLS) assert.match(doc, new RegExp(`\\[${name}\\]\\(`))
})

test('页面技能第 1 步检查原型索引，缺失时转入 ui-design', () => {
  for (const name of ['new-page', 'new-static-page', 'ui-design']) {
    const first = skill(name).split(/\n## 2\./)[0]
    assert.match(first, /\n## 1\. (检查设计稿|判断是否需要设计稿)/, `${name} 第 1 步标题`)
    assert.match(first, /docs\/design\/prototypes\/README\.md/, `${name} 缺少项目原型索引`)
    assert.match(first, /docs\/design-system\/prototypes\/README\.md/, `${name} 缺少模板原型索引`)
    assert.match(
      first,
      /`docs\/design-system\.md` §8\.2[^\n]*同名 PNG[^\n]*仅 Artifact 导出适用两个导出入口都失败时的 `PNG\.md` 未导出记录[^\n]*本地样张没有导出失败的豁免[^\n]*存量豁免/,
      `${name} 缺少 PNG 关卡引用或 Artifact 豁免边界`,
    )
    if (name !== 'ui-design') assert.match(first, /转入 `ui-design`/)
  }
})

test('add-ui-design-system 已归档，文档与技能不再写「将由 tasks N.M」', () => {
  if (derived) return
  const sources = [
    'docs/design-system.md',
    ...SKILLS.map((name) => `.agents/skills/${name}/SKILL.md`),
  ]
  for (const path of sources) {
    assert.doesNotMatch(read(path), /将由 tasks [\d.]/, `${path} 仍引用未来任务，请改为现成路径`)
  }
})

test('设计规范文档以仓库为唯一来源、不登记 Artifact 链接，相对链接存在', () => {
  const doc = read('docs/design-system.md')
  assert.match(doc, /唯一规范来源是本仓库/)
  // Artifact 按账号私有，规范文档不登记镜像链接（原型索引中的画布链接只是确认记录）
  assert.doesNotMatch(doc, /claude\.ai\/artifact\//)
  for (const [, link] of doc.matchAll(/\]\((\.{1,2}\/[^)#\s]+)/g)) {
    assert.ok(existsSync(resolve(ROOT, 'docs', link)), `docs/design-system.md 链接不存在：${link}`)
  }
})

test('设计关卡：确认者分使用者与设计师，真机验收不是前置条件', () => {
  const doc = read('docs/design-system.md')
  const gate = doc.slice(doc.indexOf('\n## 8. 设计关卡'), doc.indexOf('\n## 9. '))
  const design = skill('ui-design')
  for (const [name, text] of [
    ['docs/design-system.md §8', gate],
    ['ui-design', design],
  ]) {
    // 使用者 2026-12-02 决定：三类由使用者确认，其余由设计师确认
    for (const term of ['视觉方向', '首页的整体改版', '核心流程', '设计师', '确认者与依据'])
      assert.ok(text.includes(term), `${name} 缺少「${term}」`)
    assert.doesNotMatch(text, /使用者确认原话 \|/, `${name} 仍使用旧的索引表头`)
    assert.match(text, /真机验收只在使用者要抽查时做/, `${name} 缺少真机验收规则`)
  }
  // 核心流程清单只在规范中定义，技能引用
  for (const flow of ['注册与登录', '生成', '付费墙', '结账'])
    assert.ok(gate.includes(flow), `设计规范核心流程缺少「${flow}」`)
  for (const dir of ['.agents/skills', '.claude/skills']) {
    for (const name of ['new-page', 'new-static-page']) {
      const text = read(`${dir}/${name}/SKILL.md`)
      assert.match(
        text,
        /出稿资格按 `docs\/design-system\.md` §8\.2 判定[^\n]*承担设计师职责[^\n]*§8\.2 出稿（含本地样张）[^\n]*不承担设计师职责[^\n]*转交设计师[^\n]*没有设计师时停止并报告/,
        `${dir}/${name} 缺按 §8.2 职责判定的出稿资格说明`,
      )
      assert.doesNotMatch(
        text,
        /Codex、子代理、并行 worker/,
        `${dir}/${name} 不应再按身份名单列出不能出稿`,
      )
    }
  }
})

test('设计关卡覆盖深色异常态、平板宽度、多语言溢出与 PNG 副本', () => {
  const [, matrix, copy, acceptance] = skill('ui-design').split(/\n## (?:[456]\. |常见故障)/)
  assert.match(matrix, /深色异常态/)
  assert.match(matrix, /768 宽/)
  assert.match(matrix, /溢出验收语言/)
  assert.match(matrix, /每一块都做成单独画板，各有一张 PNG。tweak 切换只用于矩阵之外/)
  assert.match(copy, /每块画板[^\n]*原尺寸 PNG/)
  assert.match(copy, /#play-<画板名>[\s\S]*`Export`[\s\S]*PNG 1×/)
  assert.match(copy, /原型视图找不到 `Export`[^\n]*回到画布视图[^\n]*\n[^\n]*Export artboard/)
  assert.match(
    copy,
    /仅 Artifact 导出适用：两个入口都尝试后仍失败[^\n]*`PNG\.md`[^\n]*「未导出」和失败原因/,
  )
  assert.match(copy, /本地样张[^\n]*没有导出失败的 `PNG\.md` 豁免/)
  assert.match(copy, /把副本目录路径与各画板 PNG 发给使用者查看/)
  assert.doesNotMatch(copy, /All artboards/)
  for (const dir of ['.agents/skills', '.claude/skills']) {
    const uiDesign = read(`${dir}/ui-design/SKILL.md`)
    assert.match(
      uiDesign,
      /出稿资格按职责区分[\s\S]*承担设计师职责[\s\S]*本地样张出稿/,
      `${dir}/ui-design 缺少按职责区分出稿资格`,
    )
    assert.match(
      uiDesign,
      /两种交付方式[\s\S]*claude\.ai Design Artifact[\s\S]*本地样张/,
      `${dir}/ui-design 缺少本地样张交付方式`,
    )
    assert.match(
      uiDesign,
      /用浏览器[^\n]*按画板尺寸截/,
      `${dir}/ui-design 缺少本地样张浏览器截图说明`,
    )
  }
  assert.match(
    acceptance,
    /^# 仅当副本里有 768 宽画板时执行\n[^\n]*playwright screenshot[^\n]*--viewport-size=768,1024[^\n]*--color-scheme=light/m,
  )
  assert.match(
    acceptance,
    /playwright screenshot[^\n]*--viewport-size=390,844[^\n]*<溢出验收语言的页面地址>/,
  )

  const doc = read('docs/design-system.md')
  const [, gate] = doc.split(/\n### 8\.[23] /)
  assert.match(gate, /每一块都做成单独画板，各有一张 PNG。\s*tweak 切换只用于矩阵之外/)
  assert.match(
    gate,
    /两种交付方式[\s\S]*claude\.ai Design Artifact[\s\S]*本地样张[^\n]*不能创建 Artifact[^\n]*`<画板>\.html`[^\n]*浏览器按画板尺寸截图[^\n]*副本目录路径与 PNG 发给确认者查看/,
  )
  assert.match(
    gate,
    /出稿资格按职责区分[^\n]*承担设计师职责[^\n]*不能创建 Artifact[^\n]*本地样张出稿[\s\S]*不能出稿的 agent[^\n]*不承担设计师职责/,
  )
  assert.doesNotMatch(gate, /即不能创建 Artifact 或不承担设计师职责/)
  assert.match(gate, /^- \*\*关卡检查\*\*[^\n]*\.dc\.html[^\n]*本地样张[^\n]*\.html[^\n]*同名 PNG/m)
  assert.match(
    gate,
    /`PNG\.md` 的两个导出入口豁免\*\*只适用于 Artifact 导出\*\*[^\n]*两个入口都尝试后仍未取得 PNG[^\n]*`PNG\.md`[^\n]*实际失败原因[\s\S]*本地样张[^\n]*没有导出失败的豁免/,
  )
  assert.match(gate, /2026-12-02 之前登记的行豁免 PNG/)
  assert.match(doc, /^\| 表头、徽标、标签页[^\n]*区分相邻条目[^\n]*标签栏横向滚动/m)
  if (!derived) {
    const index = read('docs/design-system/prototypes/README.md')
    assert.match(
      index,
      /\[设计规范 §8\.2\][^\n]*同名 PNG。\n仅 Artifact 导出适用两个导出入口都失败时的 `PNG\.md` 未导出记录[^\n]*本地样张没有导出失败的豁免[^\n]*存量豁免/,
    )
  }
})
