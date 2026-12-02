import { relative } from 'node:path'
import {
  buildManifest,
  renderManifestMarkdown,
  SOURCES_DOC,
  writeManifest,
} from '../lib/manifest.mjs'
import { STATUS } from '../lib/steps.mjs'
import { foreignAppUrlNotice } from '../lib/targets.mjs'

/**
 * add-growth-autoprovision 决策 10：汇总前面各步骤的标识，写清单；--apply 时更新 docs/growth-sources.md。
 * --app-url 指向别的项目时（见 lib/targets.mjs foreignAppUrlNotice）只写本机清单，不改该文档。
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
    const { files, docUpdated } = writeManifest(manifest, {
      root: ctx.root,
      manifestDir: ctx.options.manifestDir,
      apply: ctx.options.apply && !foreign,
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
    return docUpdated
      ? { status: STATUS.done, summary: `已写入 ${written}；${SOURCES_DOC} 有变化，请提交` }
      : { status: STATUS.ok, summary: `已写入 ${written}；${SOURCES_DOC} 无变化` }
  },
}
