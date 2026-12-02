import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { STATUS, STATUS_LABELS } from './steps.mjs'

/**
 * add-growth-autoprovision 决策 10：标识清单。只含标识（端点、钥匙串条目名、site id、资源名、令牌前缀），
 * 不含密钥与个人信息。每次运行写到已忽略的 --manifest-dir；--apply 时另外更新仓库中的
 * 数据源文档 docs/growth-sources.md（随 PR 提交，增长官按它取数）。
 */

export const SOURCES_DOC = 'docs/growth-sources.md'
const JSON_START = '<!-- growth-sources:json -->'
const JSON_END = '<!-- /growth-sources:json -->'

export class ManifestLeakError extends Error {
  constructor(paths) {
    super(`清单中出现了本次运行读到的密钥（位置 ${paths.join(', ')}），已停止写入`)
    this.name = 'ManifestLeakError'
  }
}

function merge(target, source) {
  for (const [key, value] of Object.entries(source ?? {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && target[key])
      merge(target[key], value)
    else target[key] = value
  }
  return target
}

export function buildManifest({ project, template, targets, environments, results, now }) {
  const envs = {}
  for (const name of environments)
    envs[name] = { appUrl: targets.environments[name]?.appUrl || null }
  for (const result of results.values())
    for (const [name, data] of Object.entries(result.manifest ?? {}))
      if (envs[name]) merge(envs[name], data)
  const steps = {}
  for (const result of results.values()) {
    if (result.id === 'manifest') continue
    steps[result.id] =
      result.status === STATUS.ok || result.status === STATUS.done
        ? result.status
        : `${result.status}: ${result.summary}`
  }
  return {
    project,
    generatedAt: new Date(now).toISOString(),
    template: template ?? null,
    environments: envs,
    steps,
  }
}

function cell(value) {
  if (value === undefined || value === null || value === '') return '—'
  if (Array.isArray(value))
    return value.length ? value.map((item) => `\`${item}\``).join('<br>') : '—'
  if (typeof value === 'object')
    return (
      Object.entries(value)
        .map(([key, item]) => `\`${key}\` → \`${item}\``)
        .join('<br>') || '—'
    )
  return `\`${value}\``
}

const SOURCE_ROWS = [
  [
    '管理员 MCP',
    (env) =>
      env.adminMcp && {
        端点: env.adminMcp.endpoint,
        钥匙串: env.adminMcp.keychain,
        前缀: env.adminMcp.tokenPrefix,
        到期: env.adminMcp.expiresAt,
      },
  ],
  ['Plausible', (env) => env.plausible && { 实例: env.plausible.host, ...env.plausible.sites }],
  ['pvuv', (env) => env.pvuv && { ...env.pvuv.sites, 钥匙串: env.pvuv.keychain }],
  [
    'Google Search Console',
    (env) =>
      env.gsc && {
        资源: env.gsc.resources?.join(', '),
        站点地图: env.gsc.sitemaps?.join(', '),
        钥匙串: env.gsc.keychain,
      },
  ],
  [
    'Bing Webmaster',
    (env) => env.bing && { 站点: env.bing.sites?.join(', '), 钥匙串: env.bing.keychain },
  ],
]

/** 终端与文档共用的 Markdown 正文。 */
export function renderManifestMarkdown(manifest) {
  const lines = [`# ${manifest.project} 增长数据源`, '']
  lines.push(
    `生成时间：${manifest.generatedAt}${manifest.template ? `；模板版本：${manifest.template}` : ''}`,
    '',
  )
  for (const [name, env] of Object.entries(manifest.environments)) {
    lines.push(`## ${name}`, '', `站点：${cell(env.appUrl)}`, '', '| 数据源 | 标识 |', '|---|---|')
    for (const [label, pick] of SOURCE_ROWS) lines.push(`| ${label} | ${cell(pick(env))} |`)
    lines.push('')
  }
  lines.push('## 步骤状态', '', '| 步骤 | 状态 |', '|---|---|')
  for (const [id, status] of Object.entries(manifest.steps)) {
    const [code, ...rest] = status.split(': ')
    lines.push(
      `| ${id} | ${STATUS_LABELS[code] ?? code}${rest.length ? `：${rest.join(': ')}` : ''} |`,
    )
  }
  return `${lines.join('\n')}\n`
}

/** 仓库文档：说明 + 表格 + 机器可读的 JSON 块。 */
export function renderSourcesDoc(manifest) {
  return [
    '<!-- 由 pnpm growth:provision --apply 生成，请勿手工修改；见 docs/runbooks/growth-provision.md。 -->',
    renderManifestMarkdown(manifest),
    '## 机器可读',
    '',
    '增长官按下面的 JSON 取数；内容只有标识，不含密钥。',
    '',
    JSON_START,
    '```json',
    JSON.stringify(manifest, null, 2),
    '```',
    JSON_END,
    '',
  ].join('\n')
}

/** 读取文档中的 JSON 块；不存在或无法解析时返回 null。 */
export function readSourcesDoc(text) {
  const start = text.indexOf(JSON_START)
  const end = text.indexOf(JSON_END)
  if (start < 0 || end < start) return null
  const body = text
    .slice(start + JSON_START.length, end)
    .replace(/^\s*```json\s*/, '')
    .replace(/\s*```\s*$/, '')
  try {
    return JSON.parse(body)
  } catch {
    return null
  }
}

const withoutTime = ({ generatedAt, ...rest }) => JSON.stringify(rest)

/**
 * 写清单。leak 检查在任何写入之前进行。
 * @returns {{ files: string[], docUpdated: boolean }}
 */
export function writeManifest(manifest, { root, manifestDir, apply, redact }) {
  const leaks = redact?.findLeaks(manifest) ?? []
  if (leaks.length > 0) throw new ManifestLeakError(leaks)
  const files = []
  mkdirSync(manifestDir, { recursive: true })
  const jsonPath = join(manifestDir, `${manifest.project}.json`)
  const mdPath = join(manifestDir, `${manifest.project}.md`)
  writeFileSync(jsonPath, `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(mdPath, renderManifestMarkdown(manifest))
  files.push(jsonPath, mdPath)
  let docUpdated = false
  if (apply) {
    const docPath = join(root, SOURCES_DOC)
    let previous = null
    try {
      previous = readSourcesDoc(readFileSync(docPath, 'utf8'))
    } catch {}
    // 只运行了部分步骤或部分环境时，保留文档中其他数据源的标识
    const next = previous
      ? {
          ...manifest,
          environments: merge(structuredClone(previous.environments ?? {}), manifest.environments),
          steps: { ...previous.steps, ...manifest.steps },
        }
      : manifest
    // 只有标识变化时才改写，避免每次运行仅因时间戳不同产生提交
    if (!previous || withoutTime(previous) !== withoutTime(next)) {
      mkdirSync(dirname(docPath), { recursive: true })
      writeFileSync(docPath, renderSourcesDoc(next))
      docUpdated = true
    }
    files.push(docPath)
  }
  return { files, docUpdated }
}
