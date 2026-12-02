import { relative } from 'node:path'
import {
  buildManifest,
  renderManifestMarkdown,
  SOURCES_DOC,
  writeManifest,
} from '../lib/manifest.mjs'
import { STATUS } from '../lib/steps.mjs'

/** add-growth-autoprovision 决策 10：汇总前面各步骤的标识，写清单；--apply 时更新 docs/growth-sources.md。 */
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
    const { files, docUpdated } = writeManifest(manifest, {
      root: ctx.root,
      manifestDir: ctx.options.manifestDir,
      apply: ctx.options.apply,
      redact: ctx.redact,
    })
    ctx.log(`\n${renderManifestMarkdown(manifest)}`)
    const shown = (file) => {
      const path = relative(ctx.root, file)
      return path && !path.startsWith('..') ? path : file
    }
    const written = files.map(shown).join('、')
    if (!ctx.options.apply)
      return { status: STATUS.ok, summary: `已写入 ${written}（计划模式不改 ${SOURCES_DOC}）` }
    return docUpdated
      ? { status: STATUS.done, summary: `已写入 ${written}；${SOURCES_DOC} 有变化，请提交` }
      : { status: STATUS.ok, summary: `已写入 ${written}；${SOURCES_DOC} 无变化` }
  },
}
