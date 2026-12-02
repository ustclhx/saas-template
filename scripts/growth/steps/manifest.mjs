import { relative } from 'node:path'
import { runCommand } from '../lib/exec.mjs'
import {
  buildManifest,
  renderManifestMarkdown,
  SOURCES_DOC,
  writeManifest,
} from '../lib/manifest.mjs'
import { STATUS } from '../lib/steps.mjs'
import { foreignAppUrlNotice } from '../lib/targets.mjs'

/** loadTargets 读取的配置文件（相对仓库根）；它们有未提交改动时，清单里的域名可能只是临时值 */
export const CONFIG_FILES = ['apps/web/wrangler.jsonc', 'template.config.ts']

/**
 * 查询配置文件是否有未提交改动（含未暂存、已暂存、未跟踪）。
 * @returns {Promise<{ known: false } | { known: true, dirty: string[] }>}
 */
export async function dirtyConfigFiles(root, run) {
  const result = await (run ?? runCommand)('git', [
    '-C',
    root,
    'status',
    '--porcelain',
    '--',
    ...CONFIG_FILES,
  ])
  // git 不可用（127）或不在 git 仓库中（128）时无法判断
  if (result.code !== 0) return { known: false }
  const changed = result.stdout
    .split('\n')
    .filter(Boolean)
    // 每行为「XY 路径」，改名时为「XY 旧路径 -> 新路径」
    .flatMap((line) => line.slice(3).split(' -> '))
  return { known: true, dirty: CONFIG_FILES.filter((file) => changed.includes(file)) }
}

/**
 * add-growth-autoprovision 决策 10：汇总前面各步骤的标识，写清单；--apply 时更新 docs/growth-sources.md。
 * --app-url 指向别的项目时（见 lib/targets.mjs foreignAppUrlNotice）只写本机清单，不改该文档。
 * 配置文件在本次运行开始前就有未提交改动时同样只写本机清单：loadTargets 读的是工作区文件，临时改的域名
 * 不能进入公开文档；pvuv --write-config 在本次运行中写入的改动不算（状态由 provision.mjs 在各步骤前取得）。
 */
export const manifestStep = {
  id: 'manifest',
  label: '标识清单',
  scope: 'summary',
  async run(ctx) {
    const manifest = buildManifest({
      project: ctx.project,
      template: ctx.targets.template,
      targets: ctx.targets,
      environments: ctx.environments,
      results: ctx.results,
      now: ctx.now(),
    })
    // --app-url 指向别的项目时，本仓库的数据源文档不是那个项目的：本机清单照写，文档不改
    const foreign = ctx.environments
      .map((name) => foreignAppUrlNotice(ctx.targets.environments?.[name]))
      .find(Boolean)
    let dirty = []
    if (ctx.options.apply && !foreign) {
      // provision.mjs 在各步骤执行前取的状态；缺失时按无法判断处理
      const state = ctx.configBaseline ?? { known: false }
      if (!state.known)
        ctx.log(
          `提示：无法判断 ${CONFIG_FILES.join('、')} 是否有未提交改动（git 不可用或不在 git 仓库中），按原行为改写 ${SOURCES_DOC}`,
        )
      else dirty = state.dirty
    }
    if (dirty.length > 0)
      ctx.log(
        `提示：${dirty.join('、')} 有未提交改动，清单只写到本机，不改 ${SOURCES_DOC}；提交或还原后重跑 --apply`,
      )
    const { files, docUpdated } = writeManifest(manifest, {
      root: ctx.root,
      manifestDir: ctx.options.manifestDir,
      apply: ctx.options.apply && !foreign && dirty.length === 0,
      redact: ctx.redact,
    })
    ctx.log(`\n${renderManifestMarkdown(manifest)}`)
    const shown = (file) => {
      const path = relative(ctx.root, file)
      return path && !path.startsWith('..') ? path : file
    }
    const written = files.map(shown).join('、')
    if (foreign)
      return {
        status: STATUS.ok,
        summary: `已写入 ${written}（--app-url 指向别的项目，不改 ${SOURCES_DOC}）`,
      }
    if (!ctx.options.apply)
      return { status: STATUS.ok, summary: `已写入 ${written}（计划模式不改 ${SOURCES_DOC}）` }
    if (dirty.length > 0)
      return {
        status: STATUS.ok,
        summary: `已写入 ${written}（${dirty.join('、')} 有未提交改动，不改 ${SOURCES_DOC}）`,
      }
    return docUpdated
      ? { status: STATUS.done, summary: `已写入 ${written}；${SOURCES_DOC} 有变化，请提交` }
      : { status: STATUS.ok, summary: `已写入 ${written}；${SOURCES_DOC} 无变化` }
  },
}
