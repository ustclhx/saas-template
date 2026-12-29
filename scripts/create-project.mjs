#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  access,
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { configuredRegion, PLACEHOLDER_REGION } from './deploy/placement.mjs'
import { isPlaceholderId } from './deploy/resources-lib.mjs'
import { isMain } from './lib/is-main.mjs'
import { scopePrefixes } from './lib/scope-prefixes.mjs'
import { loadProjectPlugins, prunePluginBindings } from './plugins/project-plugins.mjs'
import { configCall, staticCollection } from './plugins/static-config.mjs'
import { parseJsonc } from './production/check-wrangler-envs.mjs'
import { SENTRY_RELEASE_SECRETS } from './production/release-policy.mjs'
import { normalizeParams, serializeBaseRecord, sourceState, themeNames } from './template-base.mjs'
import { projectOwnedPaths } from './template-sync/merge.mjs'

const root = resolve(import.meta.dirname, '..')
const wranglerResourceId = /("id"\s*:\s*")([a-f0-9]{32})"/g
const featureNames = ['publicApi', 'blog', 'docs', 'waitlist', 'newsletter', 'guides']
const aiNames = ['text', 'image', 'video']
const mediaProviderNames = ['fal', 'workers-ai', 'replicate']
// 媒体插件密钥按所选服务商裁剪；回调 HMAC 密钥供所有异步服务商共用。
const mediaProviderSecrets = {
  FAL_KEY: ['fal'],
  REPLICATE_API_TOKEN: ['replicate'],
  REPLICATE_WEBHOOK_SECRET: ['replicate'],
  MEDIA_WEBHOOK_SECRET: ['fal', 'replicate'],
}
const excluded = new Set([
  '.git',
  'node_modules',
  '.wrangler',
  'dist',
  '.turbo',
  'coverage',
  '.output',
  '.content-collections',
  'project.inlang',
  'paraglide',
  'admin.inlang',
  'paraglide-admin',
  'playwright-report',
  'test-results',
  'image-artifacts',
  'image-set',
  'release-bundle',
  'feature-artifacts',
  '__pycache__',
  '.DS_Store',
  '.omp',
  '.codex',
  'secrets',
  'certs',
  '.data',
  'job-owners',
])

// 模板自身的开发、运营和验收材料不属于新项目交付内容。
const templateOnly = new Set([
  'docs/08-roadmap.md',
  'docs/requirements/analytics-plausible-geo.md',
  'docs/09-parallel-plan.md',
  'docs/runbooks/hyperdrive-tunnel.md',
  'docs/runbooks/p2-acceptance-paypal.md',
  'docs/runbooks/p2-acceptance-stripe.md',
  'docs/runbooks/p2-offline-acceptance.md',
  'docs/runbooks/staging-acceptance.md',
  'docs/runbooks/selfhost-a-final.md',
  'docs/runbooks/selfhost-a4-billing.md',
  'docs/runbooks/selfhost-a4-storage.md',
  'docs/runbooks/selfhost-a46.md',
  'docs/runbooks/selfhost-a5.md',
  'docs/runbooks/selfhost-a7.md',
  'docs/runbooks/selfhost-c-jobs-wire.md',
  'docs/runbooks/selfhost-c-profile.md',
  'docs/runbooks/selfhost-c-profile-resources.json',
  'docs/runbooks/selfhost-c-storage.md',
  'docs/runbooks/selfhost-c-wire.md',
  'docs/runbooks/selfhost-delivery-handoff.md',
  'orca.yaml',
  '.worktreeinclude',
  '.github/workflows/selfhost-features.yml',
  '.github/workflows/selfhost-release-acceptance.yml',
  'scripts/selfhost-features.mjs',
  'scripts/selfhost-features-routes.mjs',
  'scripts/create-project.test.mjs',
  'scripts/create-project.verify.test.mjs',
  // 这两份验收引用模板自己的 Worker 名称和已固定的 ID。
  'scripts/deploy/resources-lib.test.mjs',
  'scripts/deploy/resources.test.mjs',
  'scripts/template-base.test.mjs',
  'scripts/template-sync.test.mjs',
  'scripts/template-sync/front.test.mjs',
  'scripts/template-sync/infer.test.mjs',
  'scripts/template-sync/migrations.test.mjs',
  'scripts/template-release.mjs',
  'scripts/template-release.test.mjs',
  'scripts/lib/template-identifiers.mjs',
  'scripts/lib/template-identifiers.test.mjs',
  '.github/workflows/template-release.yml',
  '.github/workflows/template-release-checks.yml',
  // 模板发版闸门（读 Nightly 与 Mac 的结果），衍生项目不发模板版本
  'scripts/ci/nightly-gate.mjs',
  'scripts/ci/nightly-gate.test.mjs',
  // 插件地址检查只在模板仓库运行（scripts/check-plugin-paths.mjs），衍生项目用不到它的存量
  'scripts/check-plugin-paths.baseline.json',
])
const templateOnlyDirectories = [
  ['docs', 'runbooks', 'evidence'].join('/'),
  'openspec/changes',
  'docs/design-system/prototypes',
  'scripts/orca',
  'scripts/probes',
]
// 只服务预发的材料：新项目不带预发（openspec drop-derived-staging），只为同步已有带预发项目时（--staging on）保留。
const stagingOnly = new Set([
  '.github/workflows/deploy-staging.yml',
  'docs/runbooks/staging-neon.md',
  'docs/runbooks/p2-staging-preparation.md',
])
const stagingOnlyDirectories = ['scripts/staging', 'apps/web/e2e/staging']
// 自托管不带：Cloudflare 发布与 Neon 备份工作流（避免要求另一目标的凭据），
// 以及前置 Worker 的源码、配置、检查和本机启动脚本（Node 进程自己就是公开入口）。
const cloudflareOnly = [
  '.github/workflows/deploy-staging.yml',
  '.github/workflows/deploy-production.yml',
  '.github/workflows/backup-production.yml',
  'apps/web/wrangler.front.jsonc',
  'apps/web/vitest.front.config.ts',
  'apps/web/src/front',
  'apps/web/test/front',
  'apps/web/test/demo',
  'apps/web/scripts/error-records.d.mts',
  'apps/web/scripts/error-records.mjs',
  'apps/web/scripts/error-records.test.ts',
  'apps/web/scripts/build-front.ts',
  'apps/web/scripts/build-front.test.ts',
  'apps/web/scripts/local-site.ts',
  'apps/web/scripts/local-worker.mjs',
  // check-front-worker.mjs 保留：模板同步工具引用它；自托管的 pnpm check 不运行（withoutFront）
  'scripts/production/check-front-worker.test.mjs',
]
/** 自托管副本的 web 里依赖前置的命令；CI 里调用它们的步骤一并去掉（check:links 要先有运行中的站点） */
const frontScripts = ['preview:front', 'test:front', 'test:demo']
const frontSteps = ['check:links', 'test:front', 'test:demo']
// 业务单测和类型检查直接依赖的本地夹具，保留其传递依赖；远程验收入口不交付。
const acceptanceFixtures = new Set([
  'accounts.ts',
  'diagnostic.ts',
  'fault-definitions.ts',
  'fault-local-media.ts',
  'fault-local-runtime.ts',
  'local-admin.ts',
  'local-media.ts',
  'local-text-model.ts',
  'models.ts',
  'reporter.ts',
  'support.ts',
])

// 生成器维护矩阵只在模板运行，副本的 package.json 删除这两个脚本（见下方 copy）。
const templateOnlyScripts = ['test:create-project', 'test:create-project:verify']

const indentOf = (line) => line.length - line.trimStart().length

// 删除 YAML 中从 start 行开始的整块（列表项或映射键）及紧邻其上的同缩进注释；
// 按缩进判断范围，不依赖 run/if 的书写顺序。
function dropYamlBlock(lines, start) {
  const indent = indentOf(lines[start])
  let end = start + 1
  while (end < lines.length && (!lines[end].trim() || indentOf(lines[end]) > indent)) end++
  // 块末尾的空行属于下一块的分隔，保留
  while (end > start + 1 && !lines[end - 1].trim()) end--
  let begin = start
  while (
    begin > 0 &&
    lines[begin - 1].trimStart().startsWith('#') &&
    indentOf(lines[begin - 1]) === indent
  )
    begin--
  lines.splice(begin, end - begin)
}

// 去掉调用模板专用脚本的步骤；Nightly 整个 create-project-verify job 只跑该脚本，一并去掉。
// 自托管副本再去掉要用前置 Worker 的步骤。
export function projectWorkflow(text, path, options) {
  const lines = text.split('\n')
  const dropped = [...templateOnlyScripts, ...(options?.target === 'selfhost' ? frontSteps : [])]
  const invokes = new RegExp(`\\bpnpm (?:run |--filter \\S+ )?(?:${dropped.join('|')})(?![\\w:-])`)
  if (path === '.github/workflows/nightly.yml') {
    const job = lines.findIndex((line) => /^ {2}create-project-verify:\s*$/.test(line))
    if (job !== -1) dropYamlBlock(lines, job)
  }
  for (;;) {
    const run = lines.findIndex((line) => !line.trimStart().startsWith('#') && invokes.test(line))
    if (run === -1) break
    // 调用和短横线在同一行（「- run: pnpm …」）时当前行就是步骤；否则往上找缩进更浅的「- 」行（多行步骤、带 if 的写法）
    let step = run
    if (!/^\s*- /.test(lines[run]))
      while (
        step >= 0 &&
        !(/^\s*- /.test(lines[step]) && indentOf(lines[step]) < indentOf(lines[run]))
      )
        step--
    if (step < 0) throw new Error(`${path} 第 ${run + 1} 行调用模板专用脚本，但找不到所在步骤`)
    dropYamlBlock(lines, step)
  }
  return lines
    .join('\n')
    .replaceAll(', create-project-verify', '')
    .replaceAll(',create-project-verify', '')
}

export function projectText(text, path, options) {
  if (path === '.gitignore') return text.replaceAll(`/${templateOnlyDirectories[0]}/\n`, '')
  if (/^\.github\/(?:workflows|actions)\/.+\.ya?ml$/.test(path))
    return projectWorkflow(text, path, options)
  if (!path.endsWith('.md')) return text
  if (path === 'docs/create-project.md')
    text = text.replace(
      /(git clone --branch \S+ )https:\/\/github\.com\/\S+/g,
      `$1"$(node -p "require('./.template-base.json').repository")"`,
    )
  text = text.replace(/^\| `pnpm test:create-project(?::verify)?`.*\n/gm, '')
  // 标记必须成对且不嵌套：嵌套时非贪婪匹配会在内层结束处截断，外层剩余内容与孤立结束标记漏进副本
  for (const marker of ['template-only', 'staging-only', 'cloudflare-only']) {
    let depth = 0
    for (const [, kind] of text.matchAll(new RegExp(`<!-- ${marker}:(start|end) -->`, 'g'))) {
      depth += kind === 'start' ? 1 : -1
      if (depth < 0 || depth > 1)
        throw new Error(`${path}：${marker} 标记嵌套或不成对，改成一对不嵌套的 start / end`)
    }
    if (depth !== 0) throw new Error(`${path}：${marker} 标记不成对，补上缺的 start / end`)
  }
  text = text.replace(/<!-- template-only:start -->[\s\S]*?<!-- template-only:end -->\n?/g, '')
  // staging-only 只适用于带预发的项目，cloudflare-only 只适用于部署到 Cloudflare 的项目：
  // 不适用的副本整段删除，适用的只去掉标记
  if (options.staging === 'off')
    text = text.replace(/<!-- staging-only:start -->[\s\S]*?<!-- staging-only:end -->\n?/g, '')
  if (options.target === 'selfhost')
    text = text.replace(
      /<!-- cloudflare-only:start -->[\s\S]*?<!-- cloudflare-only:end -->\n?/g,
      '',
    )
  text = text.replace(/<!-- (?:staging|cloudflare)-only:(?:start|end) -->\n?/g, '')
  // 保留通用操作说明；模板证据只在主仓库可追溯。
  text = text.replace(/私有证据库 `[^`]*`/g, '项目自身的私有验收记录')
  text = text.replace(/\[([^\]\n]*)\]\(([^)\n]+)\)/g, (match, label, href) => {
    if (/^(?:[a-z]+:|#|\/)/i.test(href)) return match
    const target = posix.normalize(posix.join(posix.dirname(path), href.split('#')[0]))
    return omit(target, options) ? `${label}（模板维护资料；请为本项目建立相应记录）` : match
  })
  text = text.replace(
    /；并行(?:开发|修改导航或文案时)读 `docs\/09-parallel-plan\.md` §3\/§6。/g,
    '；并行开发先明确文件所有权与数据库隔离。',
  )
  if (path.endsWith('/SKILL.md')) {
    text = text
      .replace(
        /需完整矩阵时才运行[^。]*，\n其真实副本、CI 环境与清理模式见[^。]*。/g,
        '新增组合通过临时副本的安装、类型检查和单元测试核验。',
      )
      .replace(
        /修改生成器时执行[^\n]*/g,
        '修改生成器时，通过临时副本执行依赖安装、类型检查、单元测试与目标构建。',
      )
  }
  for (const entry of templateOnly) text = text.replaceAll(entry, '项目维护约定')
  text = text.replace(
    /\[([^\]]+)\]\(https:\/\/github\.com\/[^/]+\/[^/]+\/(?:pull|actions\/runs)\/\d+\)/g,
    '$1（模板实现参考）',
  )
  text = text.replace(/`(?:\.\.\/)?scripts\/(?:probes|orca)\/[^`]*`/g, '项目自身的隔离验证')
  return text
}

function omit(path, options) {
  const parts = path.split('/')
  const name = parts.at(-1)
  return (
    (options?.staging === 'off' &&
      (stagingOnly.has(path) ||
        stagingOnlyDirectories.some(
          (directory) => path === directory || path.startsWith(`${directory}/`),
        ))) ||
    parts.some((part) => excluded.has(part)) ||
    path === '.template-base.json' ||
    path === 'docs/growth-sources.md' ||
    /^apps\/(?:web|jobs)\/wrangler\.deploy\.json$/.test(path) ||
    templateOnly.has(path) ||
    templateOnlyDirectories.some(
      (directory) => path === directory || path.startsWith(`${directory}/`),
    ) ||
    (path.startsWith('apps/web/e2e/staging-acceptance/') && !acceptanceFixtures.has(name)) ||
    ((name === '.env' ||
      name.startsWith('.env.') ||
      name === '.dev.vars' ||
      name.startsWith('.dev.vars.')) &&
      !name.endsWith('.example')) ||
    name === 'routeTree.gen.ts' ||
    /^apps\/(?:web|jobs)\/src\/plugins[^/]*\.gen\.ts$/.test(path) ||
    /^apps\/web\/src\/styles\/plugins[^/]*\.gen\.css$/.test(path) ||
    (path.startsWith('deploy/selfhost/') &&
      parts.some((part) =>
        [
          'secrets',
          'certs',
          'ownership',
          '.ownership',
          'owners',
          'backups',
          'backup-data',
          'releases',
          'release-state',
          'state',
          '.state',
        ].includes(part),
      )) ||
    /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?$/.test(name) ||
    /^selfhost-release-.*\.tar\.gz$/.test(name) ||
    /\.(?:tsbuildinfo|pyc|log|pem|key|crt|p12|pfx|p8)$/.test(name)
  )
}

function list(value, allowed, label) {
  const items = value === '' ? [] : value.split(',')
  if (items.some((item) => !allowed.includes(item)) || new Set(items).size !== items.length) {
    throw new Error(`${label} 只接受：${allowed.join(',')}`)
  }
  return items
}

function boolean(value, label) {
  if (value !== 'true' && value !== 'false') throw new Error(`${label} 只接受 true 或 false`)
  return value === 'true'
}

function appValues(source) {
  const app = source.match(/app:\s*\{([^}]+)\}/)?.[1]
  if (!app) throw new Error('template.config.ts 缺少 app 配置')
  return Object.fromEntries(
    ['name', 'url', 'supportEmail'].map((key) => {
      const value = app.match(new RegExp(`${key}['"]?:\\s*['"]([^'"]+)['"]`))?.[1]
      if (!value) throw new Error(`template.config.ts 缺少 app.${key}`)
      return [key, value]
    }),
  )
}

function selectPlugins(manifests, ids, deployment, features) {
  const selected = new Map(
    manifests.filter(({ id }) => ids.includes(id)).map((plugin) => [plugin.id, plugin]),
  )
  const skipped = []
  const remove = (id, reason) => {
    selected.delete(id)
    skipped.push({ id, reason })
  }
  for (const [id, plugin] of selected) {
    const missing = (plugin.requires?.features ?? []).filter(
      (feature) => features[feature] !== true,
    )
    if (!plugin.targets.includes(deployment)) {
      remove(id, `仅支持 ${plugin.targets.join(' / ')}`)
    } else if (missing.length) {
      remove(id, `需要启用 ${missing.join('、')}`)
    }
  }
  // 一个插件停用后，它的依赖者也必须停用，与清单或配置中的顺序无关。
  let changed
  do {
    changed = false
    for (const [id, plugin] of selected) {
      const missing = (plugin.requires?.plugins ?? []).filter((required) => !selected.has(required))
      if (missing.length) {
        remove(id, `需要插件 ${missing.join('、')}`)
        changed = true
      }
    }
  } while (changed)
  return { selected: [...selected.values()], skipped }
}

export function projectOptions(input, manifests = [], templatePlugins = []) {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(input.name ?? '') || input.name.length > 40) {
    throw new Error('名称必须为小写字母开头的 kebab-case，最多 40 字符')
  }
  const url = new URL(input.domain.includes('://') ? input.domain : `https://${input.domain}`)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !url.hostname.includes('.')
  ) {
    throw new Error('域名必须为 HTTPS 主机名，不含端口、路径或凭据')
  }
  if (!['en', 'zh'].includes(input.locale ?? 'en')) throw new Error('语言只接受 en 或 zh')
  const theme = input.theme ?? 'neutral'
  if (!themeNames.includes(theme)) throw new Error(`--theme 只接受：${themeNames.join(', ')}`)
  const supportEmail = input['support-email'] ?? `support@${url.hostname}`
  if (!/^[\w.+-]+@[a-z0-9.-]+\.[a-z]+$/i.test(supportEmail)) throw new Error('支持邮箱格式无效')
  const target = input.target ?? 'cloudflare'
  if (!['cloudflare', 'selfhost'].includes(target)) {
    throw new Error(
      '--target 只接受 cloudflare 或 selfhost；旧输出路径参数已迁移，请使用 --output <path>',
    )
  }
  const imageNamespace = input['image-namespace'] ?? `ghcr.io/configure-owner/${input.name}`
  if (
    !/^ghcr\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(imageNamespace)
  ) {
    throw new Error(
      '--image-namespace 必须匹配当前发布 CI：ghcr.io/<owner>/<project>（小写，不含标签或凭据）',
    )
  }
  const billingEnabled = boolean(input['billing-enabled'] ?? 'true', 'billing-enabled')
  const creditsEnabled = boolean(input['credits-enabled'] ?? 'true', 'credits-enabled')
  const ai = list(input.ai ?? (billingEnabled ? aiNames.join(',') : ''), aiNames, 'ai')
  // 新项目不带预发；on 只供 template-sync 重新生成已有带预发的项目（drop-derived-staging D2）
  const staging = input.staging ?? 'off'
  if (staging !== 'on' && staging !== 'off') throw new Error('--staging 只接受 on 或 off')
  const analytics = input.analytics ?? 'plausible'
  if (analytics !== 'plausible' && analytics !== 'off')
    throw new Error('--analytics 只接受 plausible（新词站默认）或 off（长期词站可选关闭）')
  const plausibleHost = input['plausible-host'] ?? ''
  if (
    plausibleHost &&
    (!URL.canParse(plausibleHost) || new URL(plausibleHost).protocol !== 'https:')
  )
    throw new Error('--plausible-host 必须是自建 Plausible 实例的 HTTPS 地址')
  const plausibleDomain = input['plausible-domain'] ?? input.name
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(plausibleDomain))
    throw new Error('--plausible-domain 只接受小写字母、数字、点与连字符')
  if (billingEnabled && !creditsEnabled) throw new Error('启用 billing 必须启用 credits')
  if (!billingEnabled && ai.length)
    throw new Error('关闭 billing 时不能启用 AI（当前额度依赖套餐）')
  const features = list(input.features ?? 'blog', featureNames, 'features')
  const marketing = boolean(input.marketing ?? 'true', 'marketing')
  const i18n = boolean(input.i18n ?? 'true', 'i18n')
  const pluginFeatures = {
    billing: billingEnabled,
    credits: creditsEnabled,
    marketing,
    i18n,
    'ai.text': ai.includes('text'),
    'ai.image': ai.includes('image'),
    'ai.video': ai.includes('video'),
    publicApi: features.includes('publicApi'),
  }
  const available = manifests.map(({ id }) => id)
  const includeMedia =
    available.includes('media') && (pluginFeatures['ai.image'] || pluginFeatures['ai.video'])
  const implicitMedia = includeMedia ? ['media'] : []
  const templateDefaults = templatePlugins.filter((id) => id !== 'media')
  const deployment = target === 'selfhost' ? 'node' : 'cloudflare'
  const defaults = selectPlugins(
    manifests,
    [...templateDefaults, ...implicitMedia],
    deployment,
    pluginFeatures,
  )
  let selection = defaults
  const requested = input.plugins === undefined ? [] : list(input.plugins, available, 'plugins')
  if (input.plugins !== undefined) {
    for (const plugin of manifests) {
      if (requested.includes(plugin.id) && !plugin.targets.includes(deployment)) {
        throw new Error(
          `插件 ${plugin.id} 只支持 ${plugin.targets.join(' / ')}，不能用于 ${target}`,
        )
      }
    }
    selection = selectPlugins(
      manifests,
      [...requested, ...implicitMedia],
      deployment,
      pluginFeatures,
    )
  }
  if (includeMedia && !selection.selected.some(({ id }) => id === 'media')) {
    const { reason } = selection.skipped.find(({ id }) => id === 'media')
    throw new Error(`media ${reason}，请关闭图片和视频 AI`)
  }
  // 启用原因与上面的选择同源，预览直接展示，不另行推断。
  const chosen = input.plugins === undefined ? templateDefaults : requested
  const enabledPlugins = selection.selected.map(({ id }) => ({
    id,
    reason: chosen.includes(id)
      ? input.plugins === undefined
        ? '模板默认启用'
        : '--plugins 指定'
      : '启用了图片或视频 AI，自动加入',
  }))
  return {
    name: input.name,
    url: url.origin,
    supportEmail,
    locale: input.locale ?? 'en',
    theme,
    ai,
    manifests,
    selectedPlugins: selection.selected,
    enabledPlugins,
    skippedPlugins: selection.skipped,
    plugins: selection.selected.map(({ id }) => id).sort(),
    defaultPlugins: defaults.selected.map(({ id }) => id).sort(),
    mediaProviders: list(
      input['media-providers'] ?? 'fal,workers-ai',
      mediaProviderNames,
      'media-providers',
    ),
    features,
    billing: list(input.billing ?? 'stripe,paypal', ['stripe', 'paypal'], 'billing'),
    oauth: list(input.oauth ?? 'google,github', ['google', 'github'], 'oauth'),
    turnstile: boolean(input.turnstile ?? 'true', 'turnstile'),
    multiTenant: boolean(input['multi-tenant'] ?? 'false', 'multi-tenant'),
    billingEnabled,
    creditsEnabled,
    marketing,
    i18n,
    analytics,
    staging,
    plausibleDomain,
    plausibleHost: plausibleHost ? new URL(plausibleHost).origin : '',
    target,
    imageNamespace,
    output: resolve(input.output ?? join('..', input.name)),
  }
}

/**
 * 写着来源项目自己事实的项目自有文件（价格、页面文字）：生成时整份换成这里的空白内容，不继承。不在来源文件上删改，
 * 项目可能把内容写成导出上方的常量。内容与模板自带的文件相同，由 create-project.test.mjs 核对。
 */
const BLANK_PROJECT_FILES = {
  'apps/web/scripts/geo-facts.project.mjs': `/**
 * 上线检查（check-geo.mjs）要在页面源码里找到的文字：产品定位、关键数字、对比表里的要点、每个套餐的价格。
 * 键是页面路径（非默认语言带前缀），值是必须原样出现的文字，空格多少与大小写不计，例如：
 *
 *   '/': ['Resize images in your browser', 'up to 50 MB per file'],
 *   '/pricing': ['Pro', '$19', '2,000 credits'],
 *   '/zh': ['在浏览器里直接改图片尺寸'],
 *
 * 一个部署服务多个站点时，用 template.config.ts 的 seo.linking.sites 里的域名（或 previewHost）分开登记，
 * 每个站点一份；没有单独登记的站点用上面这种直接按路径写的：
 *
 *   'example.cn': { '/': ['在浏览器里直接改图片尺寸'] },
 *
 * 本文件归项目所有，template-sync 不覆盖。留空时上线检查不通过：没有登记就等于没有核对。
 * @type {import('./check-geo.mjs').GeoFacts}
 */
export const PROJECT_GEO_FACTS = {}
`,
  'apps/web/src/features/marketing/pricing-preview.project.ts': `import type { PricingPreview } from './pricing-preview.ts'

/**
 * 预告价格表的内容：没开收费（\`billing.enabled: false\`）又打开 \`marketing.pricingPreview\` 时，由 /pricing 显示。
 * 写本产品自己打算收的价格，每张卡一项；金额是整数的最小货币单位（1900 即 $19），0 表示免费。例如：
 *
 *   {
 *     currency: 'usd',
 *     plans: [
 *       {
 *         name: { en: 'Pro', zh: '专业版' },
 *         highlighted: true,
 *         price: { month: 1900, year: 19000 },
 *         items: [{ en: '500 exports a month', zh: '每月导出 500 次' }],
 *       },
 *       { name: { en: 'Lifetime', zh: '买断版' }, price: { once: 9900 }, items: [{ en: 'All features', zh: '全部功能' }] },
 *     ],
 *   }
 *
 * 只有定价页加载它，不进首页。打开开关却没填、缺语言或金额不对时，构建会停下并指出是哪一项。
 * 本文件归项目所有，template-sync 不覆盖；从本项目再生成新项目时清空。
 */
export const PROJECT_PRICING_PREVIEW: PricingPreview | null = null
`,
}

function templatePluginField(source) {
  return configCall(source, 'defineTemplateConfig').members.find(({ key }) => key === 'plugins')
}

function pluginConfig(source, options, original, originalField) {
  const config = configCall(source, 'defineTemplateConfig')
  const plugins = config.members.find(({ key }) => key === 'plugins')
  if (!plugins && !options.manifests.length) return source
  const defaults = originalField ? staticCollection(original, originalField.valueStart).members : []
  const sections = options.plugins.map((id) => {
    const field = defaults.find(({ key }) => key === id)
    let section = field ? original.slice(field.valueStart, field.end) : '{}'
    if (id === 'media') {
      const providers = staticCollection(section, 0).members.find(({ key }) => key === 'providers')
      const value = JSON.stringify(options.mediaProviders)
      section = providers
        ? `${section.slice(0, providers.valueStart)}${value}${section.slice(providers.end)}`
        : `{ providers: ${value}, ${section.slice(1)}`
    }
    return `${JSON.stringify(id)}: ${section}`
  })
  const value = sections.length ? `{ ${sections.join(', ')} }` : '{}'
  return plugins
    ? `${source.slice(0, plugins.valueStart)}${value}${source.slice(plugins.end)}`
    : `${source
        .slice(0, config.end - 1)
        .trimEnd()
        .replace(/,?$/, ',')}\n  plugins: ${value},\n${source.slice(config.end - 1)}`
}

function templateConfig(source, options) {
  const plugins = templatePluginField(source)
  const core = plugins
    ? `${source.slice(0, plugins.valueStart)}{}${source.slice(plugins.end)}`
    : source
  let result = core.replace(
    /app:\s*\{[^}]+\}/,
    `app: ${JSON.stringify({
      name: options.name,
      url: options.url,
      supportEmail: options.supportEmail,
      // 官方主页属于各项目自己：从衍生项目生成时不继承，由新项目自己填
      sameAs: [],
    })}`,
  )
  result = result
    .replace(/defaultLocale:\s*['"][^'"]+['"]/, `defaultLocale: '${options.locale}'`)
    .replace(/multiTenant:\s*(?:true|false)/, `multiTenant: ${options.multiTenant}`)
    .replace(/oauth:\s*\[[^\]]*\]/, `oauth: ${JSON.stringify(options.oauth)}`)
    .replace(/turnstile:\s*(?:true|false)/, `turnstile: ${options.turnstile}`)
    .replace(
      /(billing:\s*\{[^{}]*?providers:)\s*\[[^\]]*\]/,
      `$1 ${JSON.stringify(options.billing)}`,
    )
  // 从迁移前的源树生成时，仍沿用该源配置的媒体服务商字段。
  if (!options.manifests.some(({ id }) => id === 'media')) {
    result = result.replace(
      /mediaProviders:\s*\[[^\]]*\]/,
      `mediaProviders: ${JSON.stringify(options.mediaProviders)}`,
    )
  }
  if (/ui:\s*\{/.test(result)) {
    result = result.replace(/(ui:\s*\{)([^}]*)(\})/, (_match, start, fields, end) => {
      const preset = `preset: '${options.theme}'`
      const configured = /preset:\s*['"][^'"]+['"]/.test(fields)
        ? fields.replace(/preset:\s*['"][^'"]+['"]/, preset)
        : fields.trim()
          ? ` ${preset},${fields}`
          : ` ${preset} `
      return `${start}${configured}${end}`
    })
  } else {
    result = result.replace(
      /(defineTemplateConfig\(\{)/,
      `$1\n  ui: { preset: '${options.theme}' },`,
    )
  }
  for (const [section, enabled] of [
    ['billing', options.billingEnabled],
    ['credits', options.creditsEnabled],
    ['marketing', options.marketing],
    ['i18n', options.i18n],
  ]) {
    const pattern = new RegExp(`(${section}:\\s*\\{)(\\s*enabled:\\s*(?:true|false),?)?`)
    if (pattern.test(result)) result = result.replace(pattern, `$1 enabled: ${enabled},`)
    else
      result = result.replace(
        /(defineTemplateConfig\(\{)/,
        `$1\n  ${section}: { enabled: ${enabled} },`,
      )
  }
  // 预告价格的内容不继承，开关跟着关：留着会与默认打开的计费冲突。只认直接写的 true，注释里的示例一起改掉也没有影响；
  // 用变量或展开打开的，新项目启动时会由配置校验报出与计费冲突
  result = result.replace(/(\bpricingPreview\b['"]?\s*:\s*)true\b/g, '$1false')
  const billingField = configCall(result, 'defineTemplateConfig').members.find(
    ({ key }) => key === 'billing',
  )
  const billing = staticCollection(result, billingField.valueStart)
  const appId = billing.members.find(({ key }) => key === 'appId')
  // 保留短名，长名带上完整名称的哈希，避免公共前缀直接产生相同付款标识。
  const name = options.name
  const billingAppId =
    name.length <= 16
      ? `'${name.padEnd(2, '0')}'`
      : `'${name.slice(0, 11)}-${createHash('sha256').update(name).digest('hex').slice(0, 4)}'`
  const afterEnabled = billing.members[0].end
  result = appId
    ? `${result.slice(0, appId.valueStart)}${billingAppId}${result.slice(appId.end)}`
    : `${result.slice(0, afterEnabled)}, appId: ${billingAppId}${result.slice(afterEnabled)}`
  result = result.replace(
    /(text:\s*\{\s*enabled:)\s*(?:true|false)/,
    `$1 ${options.ai.includes('text')}`,
  )
  for (const name of ['image', 'video']) {
    result = result.replace(
      new RegExp(`${name}:\\s*(?:true|false)`),
      `${name}: ${options.ai.includes(name)}`,
    )
  }
  const site = options.analytics === 'plausible'
  result = result.replace(
    /features:\s*\{[^}]*\}/,
    `features: ${JSON.stringify({
      analytics: site ? 'plausible' : false,
      ...Object.fromEntries(featureNames.map((name) => [name, options.features.includes(name)])),
    })}`,
  )
  const analytics = `analytics: ${JSON.stringify({
    // selfhost 预渲染读这里；Cloudflare 以各环境 wrangler vars 为准。
    plausibleDomain: site && options.target === 'selfhost' ? options.plausibleDomain : '',
    plausibleHost: site && options.target === 'selfhost' ? options.plausibleHost : '',
    // 多站映射属于衍生项目自己的域名，生成器不继承也不提供参数，需要时手工配置。
    plausibleSites: '',
  })}`
  // 衍生项目也可作为生成源；已有分析配置需替换，不能重复插入顶层属性。
  result = /analytics:\s*\{/.test(result)
    ? result.replace(/analytics:\s*\{[^}]*\}/, analytics)
    : result.replace(/(features:\s*\{[^}]*\})/, `$1,\n  ${analytics}`)
  return pluginConfig(result, options, source, plugins)
}

function stagingUrl(options) {
  return `https://staging.${new URL(options.url).hostname}`
}

/** wrangler 配置的 env.staging；没有预发时为 undefined */
function stagingMember(source) {
  const env = staticCollection(source).members.find(({ key }) => key === 'env')
  return (
    env && staticCollection(source, env.valueStart).members.find(({ key }) => key === 'staging')
  )
}

/** 预发的域名占位与生产的分开写：两个环境绑同一个域名会互相抢走 */
function withStagingDomainPlaceholder(source) {
  const staging = stagingMember(source)
  if (!staging) return source
  return (
    source.slice(0, staging.valueStart) +
    source
      .slice(staging.valueStart, staging.end)
      .replaceAll('configure-production-domain.invalid', 'configure-staging-domain.invalid') +
    source.slice(staging.end)
  )
}

/** 删除 wrangler 配置的 env.staging 段及其上方紧邻的注释（新项目不带预发）。 */
export function withoutStagingEnv(source) {
  return withoutMember(source, stagingMember(source))
}

/** 删除配置里的一个成员及其上方紧邻的注释；成员不存在时原样返回。 */
function withoutMember(source, member) {
  if (!member) return source
  const lineStart = source.lastIndexOf('\n', member.start) + 1
  let end = member.comma === undefined ? member.end : member.comma + 1
  // 单行配置（成员前后同一行还有别的内容）：只删这一段与紧跟的空白
  if (source.slice(lineStart, member.start).trim()) {
    while (source[end] === ' ') end++
    return source.slice(0, member.start) + source.slice(end)
  }
  let start = lineStart
  for (;;) {
    if (start === 0) break
    const previous = source.lastIndexOf('\n', start - 2) + 1
    if (!source.slice(previous, start).trimStart().startsWith('//')) break
    start = previous
  }
  const lineEnd = source.indexOf('\n', end)
  if (lineEnd !== -1 && !source.slice(end, lineEnd).trim()) end = lineEnd + 1
  return source.slice(0, start) + source.slice(end)
}

/** 根与应用脚本里只服务预发的命令 */
function withoutStagingScripts(manifest) {
  delete manifest.scripts?.['staging:check-secrets']
  if (manifest.scripts?.check)
    manifest.scripts.check = manifest.scripts.check.replace(
      / scripts\/staging\/staging\.test\.mjs/,
      '',
    )
}

/** 命令串里的一段不在时报错，不留下调用已裁掉脚本的命令 */
function withoutCommand(script, command, file) {
  if (!script?.includes(command)) return script
  const result = script.replace(` && ${command}`, '')
  if (result.includes(command))
    throw new Error(`${file} 里 ${command} 的位置变了，请同步更新生成器的自托管裁剪`)
  return result
}

/** 自托管副本去掉前置 Worker：命令与体积上限（源码、配置见 cloudflareOnly） */
function withoutFront(text, path) {
  const json = JSON.parse(text)
  if (path === 'scripts/worker-budget.json') delete json.front
  else if (!json.scripts) return text
  else if (path === 'package.json')
    json.scripts.check = withoutCommand(
      json.scripts.check,
      'node scripts/production/check-front-worker.mjs',
      path,
    )
  else {
    json.scripts.build = withoutCommand(
      json.scripts.build,
      'node --experimental-strip-types scripts/build-front.ts',
      path,
    )
    for (const script of frontScripts) delete json.scripts[script]
  }
  return `${JSON.stringify(json, null, 2)}\n`
}

/** Playwright 去掉预发冒烟项目：远程只剩 PRODUCTION_URL 的只读冒烟。 */
export function playwrightWithoutStaging(text) {
  const result = text
    .replace(/^const stagingURL = process\.env\.STAGING_URL\n/m, '')
    .replace('const remoteURL = stagingURL || productionURL', 'const remoteURL = productionURL')
    .replace('，不能误伤 e2e/staging/smoke.spec.ts。', '。')
    .replace("    '**/staging/**',\n", '')
    .replace(
      /projects: stagingURL\n\s*\? \[[\s\S]*?\]\n\s*: productionURL/,
      'projects: productionURL',
    )
  if (result.includes('stagingURL'))
    throw new Error('apps/web/playwright.config.ts 仍引用 stagingURL；请同步更新生成器的预发裁剪')
  return result
}

/**
 * 去掉来源的 Cloudflare 账号（wrangler 会优先用配置里的 account_id，不论写在哪一层），
 * 主 Worker 的放置地区改回占位值：它跟着数据库走，新项目的数据库还没定。不放置（mode: off）照旧。
 */
function withoutSourceAccount(source, app) {
  const edits = []
  const visit = (start) => {
    const { members } = staticCollection(source, start)
    for (const [index, { key, start: from, valueStart, end, comma }] of members.entries()) {
      if (key === 'account_id') {
        const last = comma === undefined
        const after = last ? end : comma + 1
        // 同一行后面的注释常写着账号名，一起去掉
        const note = /^[ \t]*\/\/[^\n]*/.exec(source.slice(after))?.[0] ?? ''
        edits.push([last && index ? members[index - 1].end : from, after + note.length, ''])
      } else if (key === 'placement') {
        const placement = parseJsonc(source.slice(valueStart, end))
        if (app === 'web' && configuredRegion(placement) !== 'off')
          edits.push([valueStart, end, JSON.stringify({ region: PLACEHOLDER_REGION })])
      } else if ('{['.includes(source[valueStart])) visit(valueStart)
    }
  }
  visit()
  for (const [start, end, value] of edits.reverse())
    source = source.slice(0, start) + value + source.slice(end)
  return source
}

const workerNames = { jobs: 'jobs', web: 'web', front: 'web-front', limiter: 'web-limiter' }
/** 模板自带的绑定对应的资源名；来源项目改过名称也按绑定重建 */
const boundNames = {
  EMAIL_QUEUE: 'email',
  EVENTS_QUEUE: 'events',
  EVENTS_DLQ: 'events-dlq',
  FILES: 'files',
  AI_MEDIA_WORKFLOW: 'ai-media',
}
/** 指向线上资源的名称与 ID 字段；KV 与 Hyperdrive 的 `id` 另行编号（numberResourceIds） */
const resourceNameKeys = new Set([
  'script_name',
  'service',
  'queue',
  'dead_letter_queue',
  'bucket_name',
  'preview_bucket_name',
  'database_name',
  'index_name',
  'dataset',
  'namespace',
  'pipeline',
])
const resourceIdKeys = new Set([
  'preview_id',
  'database_id',
  'preview_database_id',
  'certificate_id',
  'store_id',
  'service_id',
  'tunnel_id',
  'network_id',
])

/**
 * 来源各环境的 Worker、队列名 → 新名称。消费者、死信队列与跨 Worker 引用只写名称不写绑定，靠它对应。
 * 键为「环境 名称」；`queues` 与 `buckets` 另供源码里写死的名称使用，不分环境。
 */
function sourceResources(configs, options) {
  const names = new Map()
  const queues = new Map()
  const buckets = new Map()
  for (const [app, config] of Object.entries(configs))
    for (const [env, section] of [['', config], ...Object.entries(config.env ?? {})]) {
      const suffix = env && `-${env}`
      const rename = (base) => `${options.name}-${base}${suffix}`
      if (section.name) names.set(`${env} ${section.name}`, rename(workerNames[app]))
      for (const { binding, queue } of section.queues?.producers ?? [])
        if (Object.hasOwn(boundNames, binding)) {
          names.set(`${env} ${queue}`, rename(boundNames[binding]))
          queues.set(queue, rename(boundNames[binding]))
        }
      for (const { binding, bucket_name: bucket } of section.r2_buckets ?? [])
        if (Object.hasOwn(boundNames, binding)) buckets.set(bucket, rename(boundNames[binding]))
    }
  return { names, queues, buckets }
}

/**
 * 按结构重建一份 wrangler 配置里指向线上的内容：Worker 与各类资源的名称、资源 ID、域名、统计归属。
 * 认不出的名称一律加上新项目名前缀，不会指到来源项目的资源。
 */
function rebuildResources(source, options, app, { names }) {
  const edits = []
  const site = options.analytics === 'plausible'
  const vars = (env) => ({
    // 一站一 site：生产用项目名，staging 用 -staging 后缀；其余环境与未启用时留空即不注入。
    PLAUSIBLE_DOMAIN:
      { staging: `${options.plausibleDomain}-staging`, production: options.plausibleDomain }[env] ??
      '',
    PLAUSIBLE_HOST: env ? options.plausibleHost : '',
    ...(site ? {} : { PLAUSIBLE_DOMAIN: '', PLAUSIBLE_HOST: '' }),
    // 下面几项都带着来源项目的归属：留着会把新站的流量与报错记到来源项目名下。
    PLAUSIBLE_SITES: '',
    PVUV_SITE: '',
    PVUV_SITES: '',
    SENTRY_DSN: '',
    INDEXNOW_KEY: '',
  })
  const visit = (start, env, field) => {
    const { members } = staticCollection(source, start)
    const binding = members.find(({ key }) => key === 'binding')
    const bound = binding && boundNames[parseJsonc(source.slice(binding.valueStart, binding.end))]
    const suffix = env && `-${env}`
    for (const { key, valueStart, end } of members) {
      const set = (value) => edits.push([valueStart, end, JSON.stringify(value)])
      if (field === 'section' && key === 'routes') {
        // 多个域名也只留一条占位：填几个由新项目决定
        if (staticCollection(source, valueStart).members.length)
          set([{ pattern: 'configure-production-domain.invalid', custom_domain: true }])
      } else if (field === 'section' && key === 'route') set('configure-production-domain.invalid')
      else if (field === 'section' && key === 'env')
        for (const child of staticCollection(source, valueStart).members)
          visit(child.valueStart, child.key, 'section')
      else if ('{['.includes(source[valueStart]))
        visit(valueStart, env, field === 'section' || key !== undefined ? key : field)
      else if (field === 'vars') {
        const value = vars(env)[key]
        if (value !== undefined) set(value)
        else if (key === 'R2_FILES_BUCKET') set(`${options.name}-files${suffix}`)
      } else if (resourceIdKeys.has(key)) set('0'.repeat(32))
      else if (source[valueStart] === '"') {
        const value = parseJsonc(source.slice(valueStart, end))
        if (field === 'section' && key === 'name')
          set(`${options.name}-${workerNames[app]}${suffix}`)
        else if (resourceNameKeys.has(key) || (field === 'workflows' && key === 'name')) {
          // 前置的 MAIN 只能是同环境的主 Worker，不看来源写的是什么
          if (app === 'front' && key === 'service') set(`${options.name}-web${suffix}`)
          else if (bound && ['name', 'queue', 'bucket_name', 'preview_bucket_name'].includes(key))
            set(`${options.name}-${bound}${suffix}`)
          else if (names.has(`${env} ${value}`)) set(names.get(`${env} ${value}`))
          else if (!value.startsWith(`${options.name}-`)) set(`${options.name}-${value}`)
        }
      }
    }
  }
  visit(staticCollection(source).start, '', 'section')
  for (const [start, end, value] of edits.reverse())
    source = source.slice(0, start) + value + source.slice(end)
  return source
}

// 仅在配置语义位置改资源名；资源 ID 清空，避免新项目复用来源的 staging / production。
function wranglerConfig(source, options, app, resources) {
  let result = rebuildResources(withoutSourceAccount(source, app), options, app, resources)
    .replace(wranglerResourceId, `$1${'0'.repeat(32)}"`)
    .replace(/("APP_URL"\s*:\s*")https:[^"]+"/g, `$1${options.url}"`)
    // staging 绝不能沿用生产域名：sitemap / canonical / 埋点都由它决定，部署前改成实际 staging 地址。
    .replace(/("staging"\s*:\s*\{[\s\S]*?"APP_URL"\s*:\s*")[^"]+"/, `$1${stagingUrl(options)}"`)
    // 真实 Turnstile 站点 key 不能被新项目复用；部署前按新项目配置（测试 key 1x… 保留）
    .replace(/("TURNSTILE_SITE_KEY"\s*:\s*")0x[^"]*"/g, '$1"')
    .replace(/("(?:AI_GATEWAY_ACCOUNT_ID|AI_GATEWAY_ID|R2_ACCOUNT_ID)"\s*:\s*")[^"]*"/g, '$1"')
  result = withStagingDomainPlaceholder(result)
  const retained = options.selectedPlugins.flatMap((manifest) =>
    pluginBindings(options, manifest, app),
  )
  const disabled = options.manifests
    .flatMap((manifest) => manifest.bindings?.[app] ?? [])
    .filter(
      (binding) =>
        !retained.some(({ kind, name }) => binding.kind === kind && binding.name === name),
    )
  result = prunePluginBindings(result, disabled, retained)
  if (app === 'web' && !options.turnstile) {
    result = result.replace(/,?\s*"TURNSTILE_SITE_KEY"\s*:\s*"[^"]*"/g, '')
  }
  return result
}

function pluginBindings(options, manifest, app) {
  return (manifest.bindings?.[app] ?? []).filter(
    ({ kind, optional }) =>
      manifest.id !== 'media' ||
      kind !== 'ai' ||
      !optional ||
      options.mediaProviders.includes('workers-ai'),
  )
}

function pluginChecklist(options) {
  return options.selectedPlugins.map((manifest) => ({
    id: manifest.id,
    bindings:
      options.target === 'selfhost'
        ? []
        : ['web', 'jobs'].flatMap((app) =>
            pluginBindings(options, manifest, app).map(
              ({ name, kind, optional }) =>
                `\`${app}\` 的 \`${name}\`（${kind}${optional ? '，可选' : ''}）`,
            ),
          ),
    secrets: (manifest.secrets ?? []).filter(
      (name) =>
        manifest.id !== 'media' ||
        !mediaProviderSecrets[name] ||
        mediaProviderSecrets[name].some((provider) => options.mediaProviders.includes(provider)),
    ),
  }))
}

/** Resend 密钥只属于 resend 通道；log 与 cloudflare 通道不需要 */
const RESEND_KEY_NOTE = '仅 jobs，只在 EMAIL_TRANSPORT=resend 时需要；log 与 cloudflare 通道不需要'

function selfhostChecklist(options) {
  const resources = [
    `OCI namespace：${options.imageNamespace}；替换 configure-owner 为自己的 registry owner，发布项目自身镜像`,
    'Linux / Docker Engine / Compose v2；只拉取同一个完整 SHA 的镜像与 release bundle，不在服务器构建',
    'Postgres 17 TLS 与 app / migrator / readonly；Valkey；专用 ingress，默认 Caddy 或现有代理',
    '受限 secrets/ 与 certs/；非 root 服务 UID 可读，数据服务不开放宿主端口',
    '邮件：默认 EMAIL_TRANSPORT=log；生产按 Node 邮件适配器配置 SMTP 或 Resend',
    '外部应用 S3/R2：需要文件存储或清理能力时叠加 compose.s3.yaml，核对 release bundle 已装配 S3 env / _FILE 与受限应用身份；缺失则停在配置缺口',
    '备份：主 S3 与独立凭据恢复副本目标（允许不同供应商/账号）；同一 R2 账号方案使用独立桶与桶级独立 token，记录失去供应商独立性及账号级共同故障风险；核验副本 token 无主桶权限、WAL/base/dump、保留策略与新空卷恢复演练',
    '副本健康：BACKUP_REPLICA_MAX_AGE_SECONDS 必须大于 BACKUP_REPLICA_INTERVAL_SECONDS，至少为间隔 3 倍，并覆盖完整同步、verify/锁等待与余量；默认 300/3600 秒，检查主机显式旧值，健康预算不等于 RPO',
    'ownership 持久卷、唯一 executor ID、容器重建与宿主重启退出证据；未签收前禁止声明恢复验收成功',
    '发布后有界检查 /api/health 与 jobs 的完整 SHA 和成功 heartbeat；回滚须确认 schema/持久任务兼容',
  ]
  if (options.billingEnabled)
    resources.push('数据库：迁移后运行 pnpm billing:seed；AI 模型与套餐授权在后台配置')
  const secrets = [
    'BETTER_AUTH_SECRET',
    'BOOTSTRAP_ADMIN_EMAILS',
    'DATABASE_URL',
    'MIGRATION_DATABASE_URL',
    'VALKEY_URL',
  ]
  const vars = [
    'APP_URL',
    'APP_VERSION',
    'EMAIL_TRANSPORT',
    'EMAIL_FROM',
    'EMAIL_REPLY_TO',
    'SENTRY_ENVIRONMENT',
  ]
  if (options.analytics === 'plausible') {
    resources.push(...plausibleChecklist(options))
    vars.push('PLAUSIBLE_DOMAIN', 'PLAUSIBLE_HOST')
  }
  for (const provider of options.oauth) {
    resources.push(`${provider} OAuth 应用：登记新域名的回调 URL`)
    vars.push(`${provider.toUpperCase()}_CLIENT_ID`)
    secrets.push(`${provider.toUpperCase()}_CLIENT_SECRET`)
  }
  if (options.turnstile) {
    resources.push('Turnstile 站点')
    vars.push('TURNSTILE_SITE_KEY')
    secrets.push('TURNSTILE_SECRET_KEY')
  }
  for (const provider of options.billingEnabled ? options.billing : []) {
    resources.push(`${provider} 账号与 Webhook（先测试 / 沙箱）`)
    secrets.push(
      ...(provider === 'stripe'
        ? ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']
        : ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID']),
    )
  }
  if (options.billingEnabled) vars.push('PAYMENT_MODE')
  if (options.ai.includes('text')) {
    resources.push('文本服务商：按 Node Provider 配置密钥与后台模型价格')
    secrets.push('OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'DEEPSEEK_API_KEY')
  }
  if (options.selectedPlugins.some(({ id }) => id === 'media')) {
    resources.push('S3 兼容私有文件桶：endpoint / region / bucket / path-style / CA 与应用受限身份')
    vars.push('S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_FORCE_PATH_STYLE')
    secrets.push('S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY')
    if (options.mediaProviders.includes('workers-ai'))
      resources.push(
        'workers-ai 为 Cloudflare Provider；selfhost 请在插件媒体配置中选择 Node 已支持的 Provider',
      )
  }
  return { resources, secrets, vars, ciSecrets: [] }
}

function plausibleChecklist(options) {
  const host =
    options.plausibleHost ||
    '（未填写：在 web / jobs 的 wrangler vars 或 selfhost .env 配置 PLAUSIBLE_HOST 后才启用）'
  return [
    `为 Plausible 配置自建实例 ${host}，生产 site 为 ${options.plausibleDomain}${options.staging === 'on' ? `，staging 为 ${options.plausibleDomain}-staging` : ''}。首次部署后接入，手工步骤见 [Plausible 新站开通](docs/analytics.md#新站开通)`,
    'Plausible 开关：长期词站把 template.config.ts 的 features.analytics 改为 false（或生成时 --analytics off）；发布门禁 scripts/deploy/check-site-isolation.mjs 会校验脚本 site 与本环境一致',
    'GEO 链接统一带 utm_source=chatgpt 等 UTM：AI 助手流量常无 referrer，不能只靠来源页判断',
  ]
}

function growthChecklist(options) {
  const command =
    options.target === 'selfhost'
      ? `pnpm growth:provision --env production --app-url ${options.url}`
      : 'pnpm growth:provision'
  const sitemap = `${options.url}/sitemap.xml`
  const credentials = [
    ...(options.selectedPlugins.some(({ id }) => id === 'admin-mcp')
      ? [
          `- 管理员 MCP 需要数据库 app 角色的非 pooled TLS 直连串，放入 \`growth-db-${options.name}\`${options.staging === 'on' ? `（staging 为 \`growth-db-${options.name}-staging\`）` : ''}，引导管理员邮箱放 \`growth-admin-email\`。命令生成的只读令牌进入 \`growth-admin-mcp-${options.name}\`${options.staging === 'on' ? `（staging 为 \`growth-admin-mcp-${options.name}-staging\`）` : ''}。`,
        ]
      : []),
    ...(options.analytics === 'plausible'
      ? ['- 准备 Plausible 实例的 SSH 访问，把属主邮箱放入 `growth-plausible-owner-email`。']
      : []),
    '- 将可建站的 pvuv 全站点令牌放入 `pvuv-provision-token`。',
    '- 将 Google 桌面 OAuth 客户端 JSON 放入 `growth-google-oauth-client`，运行 `pnpm growth:provision login google` 生成 `growth-google-refresh-token`。External 应用须发布为 In production，否则刷新令牌 7 天后过期。',
    '- 将 Cloudflare 通用 API 令牌放入 `cloudflare-api-token`，目标 zone 需要 Zone Read 与 DNS Edit。',
    '- 将 Bing Webmaster API key 放入 `bing-webmaster-api-key`。',
  ]
  return `## 首次部署后的增长接入

在本机项目根目录先运行 \`${command}\` 查看计划。核对目标和动作后，运行 \`${command} --apply\`。${options.staging === 'on' ? '只部署了 staging 时，请在两条命令中选择 `--env staging`，自托管还需把 `--app-url` 改为对应地址。' : ''}下列项目专用条目以 \`${options.name}\` 为例，运行前核对命令显示的项目名。项目名以显式设置或 git origin 的仓库名优先。

${credentials.join('\n')}

完成后审阅并提交 \`docs/growth-sources.md\`。凭据的环境变量覆盖与官方出处见 [接入手册](docs/runbooks/growth-provision.md#钥匙串与环境变量)。

自动接入不可用时，可按以下步骤手工处理。

- 在 Google Search Console 为本站注册域名添加网域资源，按提示添加 DNS TXT 验证所有权，再在「站点地图」提交 \`${sitemap}\`。 [手工验证](https://support.google.com/webmasters/answer/9008080?hl=en) · [站点地图](https://support.google.com/webmasters/answer/7451001?hl=en)（2026-12-02 核对）
- 在 Bing Webmaster 从 GSC 导入已验证站点，或手工添加 \`${options.url}\` 并按提示验证。在 Sitemaps 确认已导入或提交 \`${sitemap}\`。 [添加与验证](https://www.bing.com/webmasters/help/add-and-verify-site-12184f8b)（2026-12-02 核对）
- 统计服务的后台操作见 [手工兜底](docs/runbooks/growth-provision.md#步骤与手工兜底)。

IndexNow 可选。先为 web 配置 \`INDEXNOW_KEY\`（8–128 位字母、数字或连字符，不能是 indexnow、llms-full、security）。Cloudflare 的生产发布流程也需要同值的 CI secret。用增长命令补交时，将该值提供给本机进程。 [IndexNow 文档](https://www.indexnow.org/documentation)（2026-12-23 核对）
`
}

export function setupChecklist(options) {
  const checklist =
    options.target === 'selfhost' ? selfhostChecklist(options) : cloudflareChecklist(options)
  if (options.marketing)
    checklist.resources.push(
      '法律页（apps/web/content/legal/）使用默认内容，发布前请按本站实际情况核对正文与更新日期（必要时请法律专业人士审阅），并确保 app.supportEmail 为可收信的真实地址（会直接显示在法律页中）。',
    )
  return { ...checklist, plugins: pluginChecklist(options) }
}

/** 已启用的第三方登录在 Worker 上的密钥名称，与发布前核对的（scripts/deploy/oauth-secrets.mjs）相同 */
const oauthSecretNames = (options) =>
  options.oauth.flatMap((provider) =>
    ['CLIENT_ID', 'CLIENT_SECRET'].map((key) => `${provider.toUpperCase()}_${key}`),
  )

function cloudflareChecklist(options) {
  const suffix = options.staging === 'on' ? 'staging' : 'production'
  const automaticResources = [
    `KV：按绑定名查找或创建，例如 \`CACHE\` 对应 \`${options.name}-cache-${suffix}\``,
    `R2：查找或创建 \`FILES\` 绑定的私有桶，例如 \`${options.name}-files-${suffix}\``,
    'Queues：按配置名称查找或创建邮件、事件与死信队列',
    'R2_ACCOUNT_ID 与 AI_GATEWAY_ACCOUNT_ID 为空时由 CLOUDFLARE_ACCOUNT_ID 补齐',
  ]
  const resources = [
    'Postgres（app / migrator / readonly 账号；Neon TLS 直连或自建库的 Tunnel / Workers VPC）',
    ...(options.billingEnabled
      ? [
          '数据库：迁移后运行 pnpm billing:seed；首次 free.models=[]，模型授权在后台套餐页面配置，重跑保留已有 models',
        ]
      : []),
    `Workers：${options.name}-web、${options.name}-web-front（前置，公开域名在它上面）、${options.name}-web-limiter（登录与 AI 等限流的计数，没有公开入口）、${options.name}-jobs（${options.staging === 'on' ? 'staging 使用 -staging 后缀，' : ''}production 使用 -production 后缀）`,
    'Hyperdrive：提供数据库 app 账号连接串，为 HYPERDRIVE（关缓存）和 HYPERDRIVE_CACHED（开缓存）准备计划列出的配置',
    '邮件：本地 EMAIL_TRANSPORT=log 不需要凭据；线上二选一——cloudflare（wrangler email sending enable <域名>，不需要密钥，发给任意收件人需 Workers Paid，newsletter 不能走）或 resend（验证发件域名，配 RESEND_API_KEY）',
    '域名 / DNS 与 Cloudflare 部署账号。核对 apps/web/wrangler.jsonc 的 APP_URL、apps/web/wrangler.front.jsonc 的 routes 和 CI 的 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID',
    `主 Worker 的放置地区：把 apps/web/wrangler.jsonc 生产段 placement 的 ${PLACEHOLDER_REGION} 改成离数据库最近的地区，按 scripts/deploy/placement-regions.json 的实测结果填；表里没有数据库所在地区时，先按 docs/07-infrastructure.md「主 Worker 的运行位置」实测；不填时发布会在迁移前停下`,
    'Sentry：为 web / jobs 配置 DSN；CI 上传 source map 并使用部署提交 SHA 作为 release',
  ]
  if (options.analytics === 'plausible') resources.push(...plausibleChecklist(options))
  const secrets = ['BETTER_AUTH_SECRET', 'BOOTSTRAP_ADMIN_EMAILS', 'RESEND_API_KEY', 'SENTRY_DSN']
  const vars = [
    'APP_URL',
    'EMAIL_TRANSPORT',
    'EMAIL_FROM',
    'EMAIL_REPLY_TO',
    'SENTRY_ENVIRONMENT',
    ...(options.billingEnabled ? ['PAYMENT_MODE'] : []),
    'APP_VERSION',
  ]
  const ciSecrets = [
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    options.staging === 'on'
      ? 'STAGING_MIGRATION_DATABASE_URL'
      : 'PRODUCTION_MIGRATION_DATABASE_URL',
    // 正式发布的 Sentry 门禁（release-policy checkSentry）在 GitHub production environment 里读这四项；
    // 带预发的项目这一节写 staging environment，只需上传用的三项
    ...SENTRY_RELEASE_SECRETS.filter((name) => options.staging !== 'on' || name !== 'SENTRY_DSN'),
  ]
  for (const provider of options.oauth) {
    resources.push(`${provider} OAuth 应用：登记新域名的回调 URL`)
  }
  secrets.push(...oauthSecretNames(options))
  if (options.turnstile) {
    resources.push('Turnstile 站点与 TURNSTILE_SITE_KEY')
    secrets.push('TURNSTILE_SECRET_KEY')
    vars.push('TURNSTILE_SITE_KEY')
  }
  for (const provider of options.billingEnabled ? options.billing : []) {
    resources.push(`${provider} 账号与 Webhook（先测试 / 沙箱）`)
    secrets.push(
      ...(provider === 'stripe'
        ? ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']
        : ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID']),
    )
  }
  if (options.ai.includes('text')) {
    // 服务商密钥默认存于 AI Gateway BYOK；放 Worker 的 OPENAI/ANTHROPIC/GOOGLE/DEEPSEEK_API_KEY 为可选。
    resources.push(
      'AI Gateway 与 AI_GATEWAY_ID（开启鉴权，在 Provider Keys 保存所用文本服务商的密钥）；后台登记模型与价格',
    )
    secrets.push('AI_GATEWAY_TOKEN')
    vars.push('AI_GATEWAY_ACCOUNT_ID', 'AI_GATEWAY_ID')
  }
  if (options.selectedPlugins.some(({ id }) => id === 'media')) {
    resources.push(
      `Workflow：${options.name}-ai-media（定义在 jobs，web 的 script_name 指向 jobs）`,
      'R2：配置 FILES 桶 CORS 与仅授权该桶的 S3 令牌；R2_FILES_BUCKET 必须与绑定桶名一致',
    )
    secrets.push('R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY')
    if (options.mediaProviders.includes('fal')) resources.push('fal.ai 账号与回调地址')
    if (options.mediaProviders.includes('replicate'))
      resources.push('Replicate 账号、API token 与默认 webhook 签名密钥')
    if (options.mediaProviders.includes('workers-ai')) {
      resources.push(
        `Workers AI：web 与 jobs 的 AI 绑定（${options.staging === 'on' ? '含 staging' : '含 production'}），无需服务商密钥`,
      )
    }
    vars.push('R2_ACCOUNT_ID', 'R2_FILES_BUCKET')
  }
  return { automaticResources, resources, secrets, vars, ciSecrets }
}

async function replacements(source, packageName, options, app) {
  const pairs = [
    [packageName, options.name],
    [app.name, options.name],
    [app.url, options.url],
    [app.supportEmail, options.supportEmail],
    ['SaaS Template', options.name],
    ['SaaS template', options.name],
  ]
  for (const folder of ['apps', 'packages']) {
    for (const name of (await readdir(join(source, folder))).sort()) {
      const file = join(source, folder, name, 'package.json')
      try {
        const pkg = JSON.parse(await readFile(file, 'utf8'))
        if (pkg.name.startsWith('@'))
          pairs.push([`${pkg.name.split('/')[0]}/`, `@${options.name}/`])
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }
  // 数据库 / Orca 命名与隔离检查必须同步改名。
  const scope = pairs.find(([from]) => from.startsWith('@'))?.[0].slice(1, -1)
  if (scope) {
    const targets = scopePrefixes(options.name)
    scopePrefixes(scope).forEach((prefix, i) => {
      pairs.push([prefix.join(''), targets[i].join('')])
    })
  }
  const map = new Map(pairs.filter(([from]) => from))
  const pattern = [...map.keys()]
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  return (value) => value.replace(new RegExp(pattern, 'g'), (match) => map.get(match))
}

// 优先用模板已安装且版本一致的 Biome；没有时只经 pnpm 获取模板锁定的版本。
async function biomeCommand(source, version) {
  const installed = join(source, 'node_modules/@biomejs/biome')
  const installedManifest = join(installed, 'package.json')
  const pinnedInstalled =
    existsSync(installedManifest) &&
    JSON.parse(await readFile(installedManifest, 'utf8')).version === version
  return pinnedInstalled
    ? [process.execPath, join(installed, 'bin/biome')]
    : ['pnpm', `--package=@biomejs/biome@${version}`, 'dlx', 'biome']
}

// 计划中的生成文件按与整理副本相同的 Biome 规则在内存中格式化（经标准输入输出，不写文件）。
async function formatInMemory(source, version, path, text) {
  const [command, ...prefix] = await biomeCommand(source, version)
  const config = ['biome.json', 'biome.jsonc'].find((name) => existsSync(join(source, name)))
  const result = spawnSync(
    command,
    [
      ...prefix,
      'check',
      '--write',
      '--linter-enabled=false',
      ...(config ? ['--config-path', join(source, config)] : []),
      `--stdin-file-path=${path}`,
    ],
    { cwd: source, encoding: 'utf8', input: text },
  )
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(
      `${path} Biome 格式化失败（${result.status}）\n${result.stdout}${result.stderr}`,
    )
  return result.stdout
}

// 把全零或旧顺序编号的资源占位 ID 按出现顺序重新编号；已配置的真实资源 ID 保留。
function numberResourceIds(text) {
  let resourceIndex = 0
  return text.replace(wranglerResourceId, (match, prefix, id) => {
    const placeholder = (resourceIndex++).toString(16).padStart(32, '0')
    return isPlaceholderId(id) ? `${prefix}${placeholder}"` : match
  })
}

async function formatProject(target, source, reference, version, frozen) {
  const config = ['biome.json', 'biome.jsonc'].find((path) => existsSync(join(reference, path)))
  const settings = config ? parseJsonc(await readFile(join(reference, config), 'utf8')) : {}
  // Biome 即使关闭 lint 也会加载插件，历史副本可能没有目标版本的插件文件。
  delete settings.plugins
  if (settings.vcs?.useIgnoreFile) {
    const vcsRoot = resolve(target, settings.vcs.root ?? '.')
    // 没有 ignore 文件的历史快照仍能使用目标的格式规则。
    settings.vcs.useIgnoreFile = existsSync(join(vcsRoot, '.gitignore'))
  }
  if (Array.isArray(settings.extends) && reference !== target) {
    settings.extends = settings.extends.map((path) =>
      path.startsWith('.') ? `./${relative(target, resolve(reference, path))}` : path,
    )
  }
  // 模板组件和锁文件按字节校验，排除格式化和 import 排序。
  const temporaryConfig = join(target, '.biome-create-project.json')
  await writeFile(
    temporaryConfig,
    JSON.stringify({
      ...settings,
      overrides: [
        ...(settings.overrides ?? []),
        {
          includes: ['packages/ui/src/components/**', 'packages/ui/components.lock.json'],
          formatter: { enabled: false },
          assist: { enabled: false },
        },
        // 计划中已定稿的生成文件原样落盘，不做二次改写。
        ...(frozen.length
          ? [{ includes: frozen, formatter: { enabled: false }, assist: { enabled: false } }]
          : []),
      ],
    }),
    { flag: 'wx' },
  )
  try {
    // 同步从 git archive 生成参照副本，此时只下载模板锁定的 Biome。
    const [command, ...prefix] = await biomeCommand(source, version)
    // scope 的字母顺序也可能改变，使用同一次 Biome 调用整理 import。
    const result = spawnSync(
      command,
      [
        ...prefix,
        'check',
        '--write',
        '--linter-enabled=false',
        '--config-path',
        temporaryConfig,
        '.',
      ],
      { cwd: target, encoding: 'utf8' },
    )
    if (result.error) throw result.error
    if (result.status !== 0) {
      throw new Error(`副本 Biome 格式化失败（${result.status}）\n${result.stdout}${result.stderr}`)
    }
  } finally {
    await rm(temporaryConfig)
  }
}

/** 对已经生成的副本整理占位 ID、格式与 import，可以用同一参照重复执行。 */
/**
 * frozen 为计划中已定稿的相对路径：不重新编号、不格式化，保证落盘与计划逐字节一致。
 */
export async function postprocessProject(
  target,
  { source = root, reference = target, frozen = [] } = {},
) {
  // Biome 的 Git ignore 匹配要求配置和工作目录使用同一种真实路径。
  target = await realpath(target)
  reference = await realpath(reference)
  for (const app of ['web', 'jobs']) {
    const relativePath = `apps/${app}/wrangler.jsonc`
    if (frozen.includes(relativePath)) continue
    const path = join(target, relativePath)
    if (!existsSync(path) || (await realpath(path)) !== path || !(await lstat(path)).isFile())
      continue
    const text = await readFile(path, 'utf8')
    // 兼容旧副本的全零 ID 与顺序编号。推断时要保留已配置的真实资源。
    const numbered = numberResourceIds(text)
    if (numbered !== text) await writeFile(path, numbered)
  }
  const manifest = JSON.parse(await readFile(join(reference, 'package.json'), 'utf8'))
  const version = manifest.devDependencies?.['@biomejs/biome']
  if (version) await formatProject(target, source, reference, version, frozen)
}

// 目标目录可能尚不存在：解析最近的已存在上级的真实路径，再拼回其余部分，预览时不建任何目录。
async function resolveTarget(sourcePath, output) {
  const conflicts = []
  const inside = (path) => {
    const rel = relative(sourcePath, path)
    return !rel || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }
  const insideMessage = '目标不能位于模板目录内'
  if (inside(output))
    return { target: output, conflicts: [{ code: 'inside-template', message: insideMessage }] }
  // 上溯与解析中的任何文件系统错误（中间是普通文件、失效或循环链接、无权限等）都转成结构化冲突，
  // 预览照常输出 JSON 并以非零退出，生成按同一冲突拒绝；非文件系统错误照常抛出。
  let ancestor = dirname(output)
  try {
    for (;;) {
      try {
        await lstat(ancestor)
        break
      } catch (error) {
        // 不存在的层级继续向上；ENOTDIR 表示更上面某级是普通文件，上溯到它后按「不是目录」报冲突。
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
        ancestor = dirname(ancestor)
      }
    }
    // realpath 已存在的上级，避免通过符号链接把输出放回源树中。
    const real = await realpath(ancestor)
    const target = join(real, relative(ancestor, output))
    if (!(await lstat(real)).isDirectory()) {
      conflicts.push({ code: 'parent-not-directory', message: `输出路径的上级 ${real} 不是目录` })
    } else if (inside(target)) {
      conflicts.push({ code: 'inside-template', message: insideMessage })
    } else {
      try {
        await lstat(target)
        conflicts.push({ code: 'target-exists', message: `目标已存在，请使用新的目录：${target}` })
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    return { target, conflicts }
  } catch (error) {
    if (typeof error?.code !== 'string' || typeof error.syscall !== 'string') throw error
    const message = `输出路径的上级 ${ancestor} 不可用（${error.code}）：不存在、是失效或循环的符号链接，或无权访问`
    return { target: output, conflicts: [{ code: 'parent-not-directory', message }] }
  }
}

// 生产段的有效绑定：绑定类键不从顶层继承，assets 未在环境段声明时继承顶层（Wrangler 环境规则）。
function wranglerAppBindings(config) {
  const env = config.env?.production ?? config
  const assets = env.assets ?? config.assets
  const groups = {
    ai: env.ai ? [env.ai] : [],
    assets: assets?.binding ? [assets] : [],
    durable_object: env.durable_objects?.bindings,
    hyperdrive: env.hyperdrive,
    kv: env.kv_namespaces,
    queue: env.queues?.producers,
    r2: env.r2_buckets,
    send_email: env.send_email,
    service: env.services,
    workflow: env.workflows,
  }
  return Object.entries(groups).flatMap(([kind, items = []]) =>
    items.map((item) => ({ kind, name: item.binding ?? item.name })),
  )
}

// 项目要配置的密钥名：PROJECT_SETUP.md、根目录 .dev.vars.example 与预览都用这一份，核心密钥在前，插件密钥随后。
function setupSecretNames(checklist) {
  return [
    ...new Set([...checklist.secrets, ...checklist.plugins.flatMap(({ secrets }) => secrets)]),
  ]
}

// 生成器对源树中每一项的处理：跳过、作为目录递归、作为普通文件复制。复制与计划共用，
// 保证计划只为确实会落盘的文件定稿（符号链接、排除路径与目标不需要的工作流都不复制）。
function copyKind(path, stat, options) {
  if (omit(path, options)) return 'skip'
  if (options.target === 'selfhost' && cloudflareOnly.includes(path)) return 'skip'
  // 不跟随链接，防止源目录外的密钥或共享缓存进入副本。
  if (stat.isSymbolicLink()) return 'skip'
  if (stat.isDirectory()) return 'directory'
  if (stat.isFile()) return 'file'
  return 'skip'
}

// 沿路径逐级按 copyKind 判断，与复制时的逐层递归一致：任一级被跳过或不是目录，文件就不会落盘。
async function copiedAsFile(sourcePath, path, options) {
  const parts = path.split('/')
  for (let index = 1; index <= parts.length; index++) {
    const current = parts.slice(0, index).join('/')
    let stat
    try {
      stat = await lstat(join(sourcePath, current))
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
      throw error
    }
    const kind = copyKind(current, stat, options)
    if (kind !== (index === parts.length ? 'file' : 'directory')) return false
  }
  return true
}

function planNextSteps(options, target) {
  return [
    `以相同参数去掉 --plan 和 --json 执行，生成到 ${target}`,
    '生成后自动格式化，并在副本中运行 pnpm install --frozen-lockfile、pnpm typecheck、pnpm test（--skip-check 只跳过这三步）',
    ...(options.marketing
      ? [
          '在副本根目录运行 pnpm dev:demo，不建数据库、不填密钥先看公开页（用了 --skip-check 时先 pnpm install --frozen-lockfile）',
        ]
      : []),
    '阅读副本的 PROJECT_SETUP.md，按清单准备资源、密钥与变量；本地开发复制 apps/web/.dev.vars.example 为 apps/web/.dev.vars 再填写',
    options.target === 'selfhost'
      ? `复制 deploy/selfhost/.env.example，配置镜像 namespace ${options.imageNamespace}、域名、TLS 与受限 secret 文件`
      : `在副本根目录运行 pnpm deploy:resources --env ${options.staging === 'on' ? 'staging' : 'production'}，查看部署资源计划与缺项`,
    options.billingEnabled
      ? '迁移后运行 pnpm billing:seed，再在后台配置模型与套餐授权'
      : '应用现有数据库迁移；支付模块关闭',
    '把副本根的 .template-base.json 随首个提交一起提交，之后用 template-sync 采纳模板更新',
  ]
}

/**
 * 解析参数并算出生成计划，不写任何文件。预览直接输出它，生成只消费它，二者不会分叉。
 */
export async function planProject(input, source = root) {
  const sourcePath = await realpath(source)
  const config = await readFile(join(sourcePath, 'template.config.ts'), 'utf8')
  const pluginField = templatePluginField(config)
  const defaults = pluginField
    ? staticCollection(config, pluginField.valueStart).members.map(({ key }) => key)
    : []
  const options = projectOptions(input, await loadProjectPlugins(sourcePath), defaults)
  const { target, conflicts } = await resolveTarget(sourcePath, options.output)
  const checklist = setupChecklist(options)
  const manifest = JSON.parse(await readFile(join(sourcePath, 'package.json'), 'utf8'))
  const replace = await replacements(sourcePath, manifest.name, options, appValues(config))
  // 最终 wrangler 配置在计划里生成一次：预览读它的有效绑定，生成原样写入。
  // 定稿顺序与整理副本一致：改名与裁剪、资源占位 ID 编号，最后按副本的 Biome 规则格式化。
  const biomeVersion = manifest.devDependencies?.['@biomejs/biome']
  const wrangler = {}
  const files = {}
  // 前置（wrangler.front.jsonc）、计数（wrangler.limiter.jsonc）与主 Worker 一起改名、改绑定目标、换掉域名并去掉预发，才对得上。
  const sources = []
  for (const [app, path] of [
    ['jobs', 'apps/jobs/wrangler.jsonc'],
    ['web', 'apps/web/wrangler.jsonc'],
    ['front', 'apps/web/wrangler.front.jsonc'],
    ['limiter', 'apps/web/wrangler.limiter.jsonc'],
  ]) {
    if (!(await copiedAsFile(sourcePath, path, options))) continue
    const text = replace(projectText(await readFile(join(sourcePath, path), 'utf8'), path, options))
    sources.push([app, path, options.staging === 'off' ? withoutStagingEnv(text) : text])
  }
  const resources = sourceResources(
    Object.fromEntries(sources.map(([app, , text]) => [app, parseJsonc(text)])),
    options,
  )
  for (const [app, path, source] of sources) {
    const configured = wranglerConfig(source, options, app, resources)
    let text = numberResourceIds(configured)
    if (biomeVersion) text = await formatInMemory(sourcePath, biomeVersion, path, text)
    wrangler[app] = text
    files[replace(path)] = text
  }
  const apps = Object.fromEntries(
    ['web', 'jobs'].map((app) => [
      app,
      {
        bindings:
          options.target === 'cloudflare' && wrangler[app]
            ? wranglerAppBindings(parseJsonc(wrangler[app]))
            : [],
      },
    ]),
  )
  return {
    sourcePath,
    config,
    options,
    target,
    conflicts,
    checklist,
    replace,
    wrangler,
    resources,
    files,
    apps,
    params: normalizeParams(options),
  }
}

/** 预览输出：只含名称与选择，不含任何密钥值。 */
export function describePlan(plan) {
  const { options, checklist } = plan
  return {
    ok: plan.conflicts.length === 0,
    target: plan.target,
    name: options.name,
    url: options.url,
    deployment: options.target,
    params: plan.params,
    plugins: { enabled: options.enabledPlugins, skipped: options.skippedPlugins },
    apps: plan.apps,
    secrets: setupSecretNames(checklist),
    vars: checklist.vars,
    ciSecrets: checklist.ciSecrets,
    conflicts: plan.conflicts,
    nextSteps: planNextSteps(options, plan.target),
  }
}

function planText(summary) {
  const lines = [
    `目标目录：${summary.target}`,
    `项目：${summary.name}（${summary.url}，部署到 ${summary.deployment}）`,
    `启用插件：${summary.plugins.enabled.map(({ id, reason }) => `${id}（${reason}）`).join('、') || '无'}`,
  ]
  if (summary.plugins.skipped.length)
    lines.push(
      `跳过插件：${summary.plugins.skipped.map(({ id, reason }) => `${id}（${reason}）`).join('、')}`,
    )
  for (const [app, { bindings }] of Object.entries(summary.apps)) {
    if (bindings.length)
      lines.push(
        `${app} 绑定：${bindings.map(({ kind, name }) => `${name}（${kind}）`).join('、')}`,
      )
  }
  lines.push(`密钥名（同 PROJECT_SETUP.md）：${summary.secrets.join('、') || '无'}`)
  if (summary.conflicts.length)
    lines.push('冲突：', ...summary.conflicts.map(({ message }) => `- ${message}`))
  lines.push('后续步骤：', ...summary.nextSteps.map((step, index) => `${index + 1}. ${step}`))
  return lines.join('\n')
}

export async function createProject(input, source = root) {
  return executePlan(await planProject(input, source))
}

async function executePlan(plan) {
  if (plan.conflicts.length)
    throw new Error(plan.conflicts.map(({ message }) => message).join('；'))
  const { sourcePath, options, target, checklist, replace, resources } = plan
  // 来源改过队列或桶的名称时，源码里写死的同名字符串一起换
  const renameLiterals = (text, names) =>
    text.replace(/(['"`])([\w.-]+)\1/g, (match, quote, value) =>
      names.has(value) ? `${quote}${names.get(value)}${quote}` : match,
    )
  // 来源状态只在真正生成时读取：预览不运行 git，不会在来源仓库留下任何东西。
  const state = sourceState(sourcePath)
  await mkdir(dirname(target), { recursive: true })
  await mkdir(target)
  await chmod(target, 0o755)
  async function copy(folder = '') {
    for (const name of (await readdir(join(sourcePath, folder))).sort()) {
      const path = folder ? `${folder}/${name}` : name
      const from = join(sourcePath, path)
      const to = join(target, replace(path))
      const stat = await lstat(from)
      const kind = copyKind(path, stat, options)
      if (kind === 'skip') continue
      if (kind === 'directory') {
        await mkdir(to, { recursive: true })
        await chmod(to, 0o755)
        await copy(path)
      } else if (Object.hasOwn(plan.files, replace(path))) {
        // 计划中已定稿的生成文件原样写入，执行阶段不再改写。
        await writeFile(to, plan.files[replace(path)])
        await chmod(to, stat.mode & 0o111 ? 0o755 : 0o644)
      } else {
        const buffer = await readFile(from)
        let content = buffer
        let decoded = null
        if (!buffer.includes(0)) {
          try {
            decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
          } catch {
            // 无效 UTF-8 为二进制，原样复制。
          }
        }
        // 模板组件与指纹清单必须可原样移植；需要改名的内容会破坏副本或使清单过期。
        const templateUi =
          path.startsWith('packages/ui/src/components/') ||
          path === 'packages/ui/components.lock.json'
        if (decoded !== null && templateUi && replace(decoded) !== decoded) {
          throw new Error(
            `${path} 包含需要项目改名的模板标识；请先移除模板组件或指纹清单中的项目耦合`,
          )
        }
        if (decoded !== null && projectOwnedPaths.has(path)) {
          // 项目扩展只改名，跳过下方模板专属的内容处理。
          content = Buffer.from(BLANK_PROJECT_FILES[path] ?? replace(decoded))
        } else if (decoded !== null && !templateUi) {
          // 先替换源标识，再插入新名称，避免新名称含旧 scope 前缀时被二次替换。
          let text = replace(projectText(decoded, path, options))
          if (path === 'package.json') {
            const manifest = JSON.parse(text)
            // 生成器维护矩阵只在模板运行；副本仍可用 create-project 再生成。
            for (const script of templateOnlyScripts) delete manifest.scripts?.[script]
            if (options.staging === 'off') withoutStagingScripts(manifest)
            text = `${JSON.stringify(manifest, null, 2)}\n`
          }
          if (options.staging === 'off' && path === 'apps/jobs/package.json') {
            const manifest = JSON.parse(text)
            delete manifest.scripts?.['deploy:staging']
            text = `${JSON.stringify(manifest, null, 2)}\n`
          }
          if (
            options.target === 'selfhost' &&
            ['package.json', 'apps/web/package.json', 'scripts/worker-budget.json'].includes(path)
          )
            text = withoutFront(text, path)
          if (options.staging === 'off' && path === 'apps/web/playwright.config.ts')
            text = playwrightWithoutStaging(text)
          if (path === 'pnpm-lock.yaml') text = sortLockfileImporters(text)
          if (path === 'template.config.ts') text = templateConfig(text, options)
          // 消费者与测试 fixture 使用同一组队列名，避免改 manifest 后消息全部进入未知队列分支。
          if (
            [
              'apps/jobs/src/index.ts',
              'apps/jobs/src/handlers.ts',
              'apps/jobs/src/queues/events-dead-letter.ts',
              'apps/jobs/src/node/runtime.ts',
              'apps/web/src/node/runtime.ts',
            ].includes(path) ||
            /^apps\/jobs\/test\/.*\.ts$/.test(path)
          ) {
            text = renameLiterals(text, resources.queues).replace(
              /(['"])(email|events(?:-dlq)?)(-staging|-production)?\1/g,
              (_match, quote, queue, suffix = '') =>
                `${quote}${options.name}-${queue}${suffix}${quote}`,
            )
            // 生命周期测试记录的队列名也必须与实际 Node 注册一致。
            if (/^apps\/jobs\/test\//.test(path))
              text = text.replace(
                /(['"]queue\.register:)(email|events)(['"])/g,
                `$1${options.name}-$2$3`,
              )
          }
          // runbook 中创建/删除队列的命令要与改名后的 Wrangler 队列一致，否则照做会建出无人消费的队列。
          if (/^docs\/.*\.md$/.test(path)) {
            text = text.replace(
              /(queues (?:create|delete) )(email|events(?:-dlq)?)(-staging|-production)?\b/g,
              (_match, command, queue, suffix = '') =>
                `${command}${options.name}-${queue}${suffix}`,
            )
          }
          // 文件桶签名白名单与绑定桶名一致：新项目的 FILES 桶已改名为 <name>-files*，否则上传签名一律 503
          if (
            path === 'packages/storage/src/cloudflare/presign.ts' ||
            path === 'packages/storage/test/presign.unit.test.ts'
          ) {
            text = renameLiterals(text, resources.buckets).replace(
              /(?<=['"`/])files(-staging|-production)?(?=['"`/])/g,
              (_match, suffix = '') => `${options.name}-files${suffix}`,
            )
          }
          if (path === '.github/workflows/deploy-production.yml') {
            text = text.replace(
              /(PRODUCTION_URL:\s*)https:\/\/\S+/g,
              '$1https://configure-production-url.invalid',
            )
          }
          if (path === '.github/workflows/deploy-staging.yml') {
            text = text.replace(
              /(STAGING_URL:\s*)https:\/\/\S+/g,
              '$1https://configure-staging-url.invalid',
            )
          }
          if (path === 'scripts/deploy/files-cors.json') {
            // 来源仓库可能同时允许几个地址，副本只允许自己的
            text = text.replace(/("origins"\s*:\s*)\[[^\]]*\]/g, `$1["${options.url}"]`)
          }
          if (!options.billingEnabled && path === '.env.example') {
            text = text.replace(/^(?:STRIPE_[A-Z_]+|PAYPAL_[A-Z_]+|PAYMENT_MODE)=.*\n?/gm, '')
          }
          // 统计、报错与收录密钥都带着来源项目的归属，新项目一律留空
          if (path === 'deploy/selfhost/.env.example')
            text = text.replace(
              /^((?:PLAUSIBLE_(?:DOMAIN|HOST|SITES)|PVUV_SITES?|INDEXNOW_KEY|SENTRY_DSN)=).*$/gm,
              '$1',
            )
          if (options.target === 'selfhost' && path === 'deploy/selfhost/.env.example') {
            text = text.replace(
              /^IMAGE_NAMESPACE=.*$/m,
              `IMAGE_NAMESPACE=${options.imageNamespace}`,
            )
            if (!/^IMAGE_NAMESPACE=/m.test(text))
              text = `IMAGE_NAMESPACE=${options.imageNamespace}\n${text}`
            text = text
              .replace(
                /^([A-Z_]+)_IMAGE=.*$/gm,
                (_match, service) =>
                  `${service}_IMAGE=${options.imageNamespace}/${service.toLowerCase().replaceAll('_', '-')}:<full-40-character-sha>`,
              )
              .replace(
                /^COMPOSE_PROJECT_NAME=.*$/m,
                `COMPOSE_PROJECT_NAME=${options.name}-selfhost`,
              )
              .replace(/^APP_DOMAIN=.*$/m, `APP_DOMAIN=${new URL(options.url).hostname}`)
              .replace(/^APP_URL=.*$/m, `APP_URL=${options.url}`)
              .replace(/^ACME_EMAIL=.*$/m, `ACME_EMAIL=${options.supportEmail}`)
            for (const provider of ['google', 'github']) {
              if (!options.oauth.includes(provider))
                text = text.replace(
                  new RegExp(`^${provider.toUpperCase()}_CLIENT_ID=.*\\n?`, 'm'),
                  '',
                )
            }
            if (!options.turnstile) text = text.replace(/^TURNSTILE_SITE_KEY=.*\n?/m, '')
            if (!options.billingEnabled)
              text = text.replace(/^# billing 开启时 PAYMENT_MODE.*\nPAYMENT_MODE=.*\n?/m, '')
          }
          if (options.target === 'selfhost' && path === 'deploy/selfhost/compose.yaml') {
            if (!options.billingEnabled) text = text.replace(/^ {2}PAYMENT_MODE:.*\n?/m, '')
            for (const provider of ['google', 'github', 'turnstile']) {
              if (provider === 'turnstile' ? options.turnstile : options.oauth.includes(provider))
                continue
              const secret =
                provider === 'turnstile' ? 'turnstile_secret' : `${provider}_client_secret`
              text = text
                .replace(new RegExp(`^  ${provider.toUpperCase()}_[A-Z_]+:.*\\n?`, 'gm'), '')
                .replace(new RegExp(`^  - ${secret}\\n?`, 'gm'), '')
                .replace(new RegExp(`^  ${secret}:.*\\n?`, 'gm'), '')
            }
          }
          if (path === '.github/workflows/selfhost-publish.yml') {
            // 只设置手动输入默认值，保留 trust/publish 共用的 inputs.namespace 表达式。
            text = text.replace(
              /( {6}namespace:\n)((?: {8}[^\n]*\n)+)/,
              (_match, prefix, fields) =>
                `${prefix}${fields.replace(/^ {8}default:.*\n/gm, '')}        default: ${options.imageNamespace}\n`,
            )
          }
          content = Buffer.from(text)
        }
        await writeFile(to, content)
        // Git 只记录可执行位，统一其余权限，避免源检出的 umask 影响生成结果。
        await chmod(to, stat.mode & 0o111 ? 0o755 : 0o644)
      }
    }
  }
  await copy()
  async function writeGenerated(path, content) {
    const file = join(target, path)
    await mkdir(dirname(file), { recursive: true })
    await chmod(dirname(file), 0o755)
    await writeFile(file, content)
    await chmod(file, 0o644)
  }
  await writeGenerated(
    'scripts/check-ui.allow.local.json',
    `${JSON.stringify({ exceptions: {}, pendingReplacement: {} }, null, 2)}\n`,
  )
  await writeGenerated(
    'docs/design/README.md',
    `# 项目设计记录\n\n此目录归项目所有。模板设计规范见 \`docs/design-system.md\`。\n\n- \`visual-system.md\`：项目视觉方向、品牌 token 与多站点规则。\n- \`references/\`：采用的参考网站说明、截图与素材来源。\n- \`prototypes/\`：已确认、可离线打开的设计稿副本；\`prototypes/README.md\` 为原型索引，每页一行（页面/路由、画布链接、确认日期、确认者与依据、副本文件、所属 change），需求的 OpenSpec 设计文档只引用索引行。流程见 \`ui-design\` 技能与 \`docs/design-system.md\` §8.2。\n- \`forks.md\`：复制到 \`packages/ui/src/project/\` 的模板组件、来源版本与定制原因。\n\n品牌 token 写入 \`apps/web/src/styles/brand.css\`，项目组件经 \`@${options.name}/ui/project\` 导出；复制的模板组件仍受 UI 规范检查；如需保留上游的 \`arbitrary-class\`、颜色字面量等写法，须在 \`scripts/check-ui.allow.local.json\` 按文件登记所需规则与原因，不能只登记 \`forks.md\`。\n`,
  )
  // 原型索引：new-page / ui-design 技能按它判断设计关卡，生成时就要存在（空表）
  await writeGenerated(
    'docs/design/prototypes/README.md',
    `# 项目设计稿索引\n\n已确认的设计稿副本与索引（流程见 \`ui-design\` 技能与 \`docs/design-system.md\` §8.2）。\n关卡检查：页面在下表中有一行，且「副本文件」（相对本目录）存在。确认者见 §8.2：视觉方向、首页与核心流程的整体改版由使用者本人在会话中确认，写「使用者：原话」；其余由设计师按设计规范确认，写「设计师：依据」；项目没有设计师时全部由使用者确认。\n\n| 页面 / 路由 | 画布链接 | 确认日期 | 确认者与依据 | 副本文件 | 所属 change |\n|---|---|---|---|---|---|\n`,
  )
  const journal = JSON.parse(
    await readFile(join(target, 'packages/db/migrations/meta/_journal.json'), 'utf8'),
  )
  await writeGenerated(
    '.template-base.json',
    serializeBaseRecord({
      schemaVersion: 1,
      ...state,
      params: plan.params,
      migrations: journal.entries.map((entry) => entry.tag),
    }),
  )
  const vars = [...new Set([...checklist.vars, ...setupSecretNames(checklist)])]
    .map(
      (key) =>
        `${key === 'RESEND_API_KEY' ? `# ${RESEND_KEY_NOTE}\n` : ''}${key}=${key === 'APP_URL' ? options.url : key === 'PAYMENT_MODE' ? 'test' : ''}`,
    )
    .join('\n')
  // 根目录只写本项目要配的密钥与变量清单；apps/web/.dev.vars.example 保留模板内容（含本地假值与说明）。
  // 不能用这份空值清单覆盖它们：复制成 .dev.vars 后空值会盖掉 wrangler.jsonc 的 vars，本地开发与浏览器测试启动即失败。
  const example = `# 本项目需要配置的密钥与变量清单（值为空，APP_URL 为公开默认值）。\n# 本地开发复制 apps/web/.dev.vars.example 为 .dev.vars，不要直接复制本文件。\n${vars}\n`
  await writeGenerated('.dev.vars.example', example)
  const stagingOn = options.staging === 'on'
  // 创建资源前会核对第三方登录的密钥名称（scripts/deploy/oauth-secrets.mjs），所以写在创建那一步之前
  const oauthFirst = options.oauth.length
    ? `先录入已启用的第三方登录密钥，再创建资源：在 apps/web 目录逐个运行 \`pnpm exec wrangler secret put <名称> --env ${stagingOn ? 'staging' : 'production'}\`，名称为 ${oauthSecretNames(options).join('、')}。主 Worker 还不存在时命令会问要不要建一个空的，答是。顺序反了，下面带 \`--apply\` 的创建会停下，什么都不建。\n\n`
    : ''
  const cloudflareResources = checklist.automaticResources
    ? `## 基础设施与账号

### 自动解析

${checklist.automaticResources.map((item) => `- ${item}`).join('\n')}

在项目根目录运行只读计划：

    pnpm deploy:resources --env ${stagingOn ? 'staging' : 'production'}

${oauthFirst}在当前进程环境提供 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID。plan 列出资源来源和缺项，资源齐全时生成部署配置。${stagingOn ? '保留 wrangler.jsonc 中的占位 ID，staging 发布流水线会创建缺失的 KV、R2 桶和队列。' : '保留 wrangler.jsonc 中的占位 ID。生产发布流水线只查找不创建：首次正式发布前，在本机用有写权限的令牌运行 `pnpm deploy:resources --env production --apply --allow-production` 创建缺失的 KV、R2 桶和队列。'}

### 需要提供

${checklist.resources.map((item) => `- [ ] ${item}`).join('\n')}`
    : ''
  // 密钥段与预览、根目录 .dev.vars.example 同由 setupSecretNames 产出（含插件密钥）。
  const secretPlugins = (name) =>
    checklist.plugins.filter(({ secrets }) => secrets.includes(name)).map(({ id }) => id)
  const secretSection = setupSecretNames(checklist)
    .map((name) =>
      name === 'BOOTSTRAP_ADMIN_EMAILS'
        ? '- BOOTSTRAP_ADMIN_EMAILS（可选，仅 web：逗号分隔邮箱名单；已验证且未封禁才提升，空值禁用）'
        : name === 'RESEND_API_KEY'
          ? `- RESEND_API_KEY（${RESEND_KEY_NOTE}）`
          : secretPlugins(name).length
            ? `- ${name}（${secretPlugins(name).join('、')} 插件）`
            : `- ${name}`,
    )
    .join('\n')
  // 新项目不带预发（drop-derived-staging）；stagingOn 只在为已有带预发项目重新生成时为真
  let report = `# ${options.name} 初始化清单\n\n${cloudflareResources}\n\n## Worker Secrets\n\n${secretSection}\n\n## 非敏感 Worker Vars\n\n${checklist.vars.map((s) => `- ${s}`).join('\n')}\n\n## GitHub ${stagingOn ? 'staging' : 'production'} environment Secrets（不写入 Worker）\n\n${checklist.ciSecrets.map((s) => `- ${s}`).join('\n')}\n\n部署资源与令牌权限见 docs/create-project.md 的 Cloudflare 部署章节。\n${stagingOn ? '将 .github/workflows/deploy-staging.yml 的 STAGING_URL 占位值改为实际可访问的 staging URL，核对该环境的 APP_URL，并把 apps/web/wrangler.front.jsonc 预发段 routes 的 configure-staging-domain.invalid 改为同一个域名。\n' : '本项目没有预发环境：上线前在本地演示里检查（docs/runbooks/launch-gate.md §0），首次正式发布在仓库变量 RELEASE_PHASE 为测试阶段时进行，按「正式环境首次上线核对」逐条核对后再切上线阶段。\n'}上线前定好生产主域：核对 apps/web/wrangler.jsonc 生产段 vars.APP_URL 是 https://<生产主域>（生成时按 --domain 写入，主域不同就改）；把 apps/web/wrangler.front.jsonc 生产段 routes 的 configure-production-domain.invalid 改为生产主域并保留 custom_domain: true（裸域、www 或其他自有域名可以各加一条；apps/web/wrangler.jsonc 不写 routes）；把 .github/workflows/deploy-production.yml 的 PRODUCTION_URL 改为同一个 https://<生产主域>。两处地址都逐字写成 https://<小写主机名>，不带末尾斜杠、端口、路径、问号、井号或末尾点。生产发布第一步会检查，不合格会在迁移前失败并给出应写成的样子。\nSENTRY_DSN 分别写入 web 与 jobs secrets${stagingOn ? '' : '，并写入 GitHub production environment（发布门禁检查）'}；SENTRY_ENVIRONMENT 设为 ${stagingOn ? 'staging、' : ''}production 或临时验收专用 smoke。\nAPP_VERSION 使用同一个完整提交 SHA，CI 已负责注入。${stagingOn ? '预发可以先不接 Sentry：GitHub staging environment 的 SENTRY_AUTH_TOKEN、SENTRY_ORG、SENTRY_PROJECT 三项都不配时部署跳过 source map 上传并告警；接入时三项一并配置（只配一部分会报错）。' : ''}生产 live 阶段仍按发布门禁要求配齐${stagingOn ? '' : '。首发在 testing 阶段时：上传用的 SENTRY_AUTH_TOKEN、SENTRY_ORG、SENTRY_PROJECT 三项都不配会告警并跳过源码映射上传，配齐后在 testing 阶段重发一次 Sentry 才显示源码堆栈；三项只配一部分时上传步骤报错、发布失败；三项齐全只缺 GitHub 的 SENTRY_DSN 时照常上传，前置检查告警，切 live 前补上即可'}；手动部署按 docs/runbooks/sentry.md 操作。\n复制 apps/web/.dev.vars.example 为 apps/web/.dev.vars 后填写，本地密钥不提交；线上 secrets 需分别写入 Worker。\n自检只运行单元测试，集成测试需独立数据库与迁移配置；${stagingOn ? '上线前另做 staging 验收。' : '上线前在本地演示里验收，首次正式发布后按 docs/runbooks/launch-gate.md「正式环境首次上线核对」逐条核对。'}\n\n## 首次运行\n\n1. 迁移后运行 pnpm billing:seed，首次 free 的 models=[]。\n2. 为 web 配置可选 Worker secret BOOTSTRAP_ADMIN_EMAILS（本地填 apps/web/.dev.vars，逗号分隔、忽略大小写与两侧空白），名单内账号必须先验证邮箱且未封禁。\n3. 用名单账号登录；Google OAuth 返回已验证邮箱可直接提升，邮箱密码账号在账号设置验证后提升，已有账号重新登录也会检查。\n4. 在 /admin/models 创建模型，再到 /admin/billing/plans 为有效套餐（新用户通常为 free）多选模型 key 或 * 并保存；仅建模型或发积分仍不足以授权。\n5. models 在下一次请求生效；历史 key 会警告并保留，其他权益及价格不改。重跑 seed 保留已有 models，其他示例配置仍按 seed 更新。\n\n移除名单不会自动撤销既有管理员；需要撤权时先移除名单，再由运维显式修改数据库中的平台角色（当前后台不提供角色修改入口），否则下次登录会再次提升。\n线上通过 wrangler secret put BOOTSTRAP_ADMIN_EMAILS --env ${stagingOn ? 'staging' : 'production'} 在 web Worker 配置；本地 .dev.vars 不上传。部署流水线不写入或替换此 secret；不要在模板、PR 或日志中保存真实邮箱。\n`
  if (!options.billingEnabled) {
    report = report
      .replace(
        /1\. 迁移后运行 pnpm billing:seed[^\n]*\n/,
        '1. 应用现有数据库迁移；支付模块关闭。\n',
      )
      .replace(/4\. 在 \/admin\/models[^\n]*\n5\. models[^\n]*\n/, '')
  }
  if (options.target === 'selfhost') {
    const required = [
      'deploy/selfhost/compose.yaml',
      '.github/workflows/selfhost-images.yml',
      '.github/workflows/selfhost-publish.yml',
      'deploy/selfhost/images/catalog.json',
      'deploy/selfhost/deploy.sh',
      'deploy/selfhost/deploy.py',
      'deploy/selfhost/health.py',
      'deploy/selfhost/init-server.sh',
      'deploy/selfhost/init-server.py',
      'deploy/selfhost/init-firewall.sh',
      'deploy/selfhost/compose.proxy.yaml',
      'deploy/selfhost/compose.s3.yaml',
      'deploy/selfhost/release/bundle.py',
      'deploy/selfhost/OPERATIONS.md',
      'deploy/selfhost/restore.sh',
      'deploy/selfhost/restore-drill.sh',
    ]
    const missing = []
    for (const path of required) {
      try {
        await access(join(target, path))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        missing.push(path)
      }
    }
    report = `# ${options.name} selfhost 初始化清单\n\n## 启用功能\n\n- billing=${options.billingEnabled} / credits=${options.creditsEnabled} / marketing=${options.marketing} / i18n=${options.i18n}（默认语言 ${options.locale}）\n- AI：${options.ai.join(',') || '关闭'}\n\n## 运维与资源\n\n${checklist.resources.map((item) => `- [ ] ${item}`).join('\n')}\n\n## 应用配置键（非敏感）\n\n${checklist.vars.map((key) => `- ${key}`).join('\n')}\n\n## 密钥（使用受限文件与对应 _FILE；值保持为空）\n\n${secretSection}\n\n## Compose secret 文件\n\n${['postgres_password', 'app_db_password', 'migrator_db_password', 'readonly_db_password', 'app_database_url', 'migrator_database_url', 'valkey_password', 'valkey_url', 'auth_secret', ...options.oauth.map((provider) => `${provider}_client_secret`), ...(options.turnstile ? ['turnstile_secret'] : [])].map((key) => `- secrets/${key}`).join('\n')}\n\n复制 deploy/selfhost/.env.example 后配置 namespace、同 SHA 镜像、域名、TLS 与受限 secret 文件；参考 deploy/selfhost/README.md 和 secrets.example。\n发布 CI 以 namespace 输入装配 IMAGE_NAMESPACE：\n\n    gh workflow run selfhost-publish.yml --ref main -f sha=<full-40-character-main-sha> -f namespace=${options.imageNamespace}\n\n生成副本的功能配置必须重新构建镜像。PR 不获得 registry 写入或服务器 secret，正式发布使用受信提交和完整集合 gate。\n${options.billingEnabled ? '迁移后运行 pnpm billing:seed，并配置模型与套餐授权。' : '应用现有数据库迁移；支付模块关闭。'}\nBOOTSTRAP_ADMIN_EMAILS 可选，仅 web，写在 .env（没有对应的 _FILE）；已验证且未封禁账号才提升；移除名单不会自动撤销管理员。\n自检仅验证单元测试；上线前独立完成 Compose、登录/空间、heartbeat、SHA 与恢复验收。\n\n## 交付材料状态\n\n部署/回滚：deploy/selfhost/deploy.sh；初始化：deploy/selfhost/init-server.sh；bundle：deploy/selfhost/release/bundle.py；外部代理：deploy/selfhost/compose.proxy.yaml。检查同 SHA 发布集合包含所需运行材料；有缺失时先补齐并重新发布。首次发布前核对镜像、部署与备份恢复验收。\n\n${missing.length ? missing.map((path) => `- 待交付：${path}`).join('\n') : '生成副本已继承现有发布/Compose 材料；仍需实际发布与部署验收。'}\n`
  }
  // 写在最前面：看公开页不需要后面的任何一步
  if (options.marketing)
    report = report.replace(
      '\n\n',
      '\n\n## 第一步：先看公开页\n\n不建数据库、不填密钥，在项目根目录运行（用了 --skip-check 时先 pnpm install --frozen-lockfile）：\n\n    pnpm dev:demo\n\n终端会打印本地地址。登录和提交表单要接好数据库才能用。看构建后的样子用 pnpm preview:demo。\n\n',
    )
  const entryChecklist = `## 页面与语言\n\n- ${options.marketing ? '营销页面已启用，/ 为营销首页。' : '营销页面关闭，/ 重定向至 /app，作为应用入口；营销路由不可用。'}\n- ${options.i18n ? `多语言已启用，默认语言 ${options.locale}；其他语言使用语言前缀。` : `仅编译所选默认语言 ${options.locale}；页面路径无语言前缀，其他语言前缀返回 404；不显示语言控件，忽略账号语言、cookie 与 Accept-Language。`}\n`
  report += `\n${entryChecklist}`
  if (checklist.plugins.length) {
    report += '\n## 插件配置\n'
    for (const { id, bindings, secrets } of checklist.plugins) {
      const items = bindings.map((binding) => `- [ ] 配置绑定 ${binding}`)
      // 插件密钥已列入上方密钥清单，这里只指明出处，不再重复列名。
      if (secrets.length) items.push(`- [ ] 配置上方密钥清单中标注 ${id} 插件的密钥`)
      report += `\n### ${id}\n\n${items.length ? items.join('\n') : '启用此插件。'}\n`
    }
  }
  if (options.marketing) report += `\n${growthChecklist(options)}`
  await writeGenerated('PROJECT_SETUP.md', report)
  await postprocessProject(target, { source: sourcePath, frozen: Object.keys(plan.files) })
  for (const { id, reason } of options.skippedPlugins) console.warn(`已跳过插件 ${id}，${reason}`)
  return { target, options, checklist, report, plan }
}

/**
 * 改名后重新排序锁文件各工作区包的依赖条目。包名改名会改变排序（如 `@saas/*` 改成 `@memewhirl/*` 后应排在
 * `@modelcontextprotocol/*` 之前），只改名不排序时副本的 `pnpm dedupe --check` 报「锁文件会被改写」。
 * pnpm 按包名的字符码顺序排列，这里只调整 importers 段内依赖小节的顺序，解析结果不变。
 */
export function sortLockfileImporters(text) {
  const lines = text.split('\n')
  const out = []
  let inImporters = false
  let section = null
  const flush = () => {
    if (!section) return
    section.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    for (const entry of section) out.push(...entry.lines)
    section = null
  }
  for (const line of lines) {
    if (/^\S/.test(line)) {
      flush()
      inImporters = line === 'importers:'
      out.push(line)
      continue
    }
    if (inImporters && section && /^ {6}\S/.test(line)) {
      section.push({ key: line.trim().replace(/:$/, '').replace(/^'|'$/g, ''), lines: [line] })
      continue
    }
    if (inImporters && section && /^ {8}/.test(line)) {
      section.at(-1)?.lines.push(line)
      continue
    }
    flush()
    out.push(line)
    if (inImporters && /^ {4}(dependencies|devDependencies|optionalDependencies):$/.test(line))
      section = []
  }
  flush()
  return out.join('\n')
}

export function verifyProject(
  target,
  { nodeBuild = false, cloudflareBuild = false, webBuild = false, database = false } = {},
) {
  // 清除调用者的数据库真值，CI 模式关闭本地库 fallback；不对模板数据库执行测试。
  const env = { ...process.env, CI: 'true', TURBO_ENV_MODE: 'loose', TURBO_TELEMETRY_DISABLED: '1' }
  // 矩阵由 node --test 启动，副本中的各级测试需要自己的运行器。
  delete env.NODE_TEST_CONTEXT
  // database 为 true 时（建项目验证矩阵在 CI 提供了测试库）另用连接串跑副本 web 包的测试（含媒体等集成测试）。
  // 只跑 web：计费等包的集成测试要求库名与项目名对应（<项目>_ci / <项目>_wt_*），验证矩阵没有这样的库。
  const databaseEnv = { ...env }
  for (const key of Object.keys(env)) {
    if (/DATABASE_URL|HYPERDRIVE_LOCAL_CONNECTION_STRING/.test(key)) delete env[key]
  }
  // 副本没有 Git 提交，Node 构建需要显式完整 SHA，且不上传 source map 到调用者的 Sentry。
  const build = nodeBuild || cloudflareBuild || webBuild
  if (build) {
    env.APP_VERSION = '0123456789abcdef0123456789abcdef01234567'
    delete env.SENTRY_AUTH_TOKEN
    delete env.SENTRY_ORG
    delete env.SENTRY_PROJECT
    delete env.SENTRY_RELEASE
  }
  // 完整矩阵逐包执行测试，避免多个 Node 构建探针争抢 CPU；保持用例断言与时限不变。
  const commands = [
    ['install', '--frozen-lockfile'],
    // 与生成项目 CI 的锁文件检查一致：改名后锁文件不能需要改写
    ['dedupe', '--check'],
    // web 生产构建只依赖安装，直接验证无预渲染产物的全关副本。
    ...(webBuild ? [['--dir', 'apps/web', 'build']] : []),
    ...(build ? [['check']] : []),
    ['typecheck'],
    build ? ['test', '--concurrency=1'] : ['test'],
  ]
  if (cloudflareBuild) commands.push(['build'])
  if (nodeBuild) commands.push(['build:node'])
  const run = (args, runEnv) => {
    const result = spawnSync('pnpm', args, { cwd: target, env: runEnv, stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`副本 pnpm ${args.join(' ')} 失败（${result.status}）`)
  }
  for (const args of commands) run(args, env)
  if (database) {
    // web 与 jobs 都连隔离库跑完整测试；缺连接串时两包的 vitest 会静默跳过集成测试，这里直接报错
    for (const key of [
      'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE',
      'MIGRATION_DATABASE_URL',
    ])
      if (!databaseEnv[key]) throw new Error(`带测试库的验证缺少 ${key}`)
    for (const app of ['web', 'jobs']) run(['--dir', `apps/${app}`, 'test'], databaseEnv)
  }
}

const help = `用法：pnpm create-project [参数]\n无参数时交互输入；非交互必须提供 --name 与 --domain。\n  --name acme --domain acme.example --target cloudflare|selfhost --output /tmp/acme\n  --image-namespace ghcr.io/owner/acme（selfhost，默认 ghcr.io/configure-owner/acme）\n  --locale en|zh --support-email support@acme.example\n  --theme ${themeNames.join('|')}（默认 neutral）\n  --analytics plausible|off（默认 plausible；长期词站可 off）--plausible-domain acme --plausible-host https://plausible.example\n  --ai text,image,video --features blog,docs,waitlist,newsletter,publicApi\n  --plugins studio,agents（省略时按目标和依赖筛选模板默认插件；图片或视频自动启用 media）\n  --media-providers fal,workers-ai,replicate（默认 fal,workers-ai）\n  --billing stripe,paypal --billing-enabled true|false --credits-enabled true|false\n  --marketing true|false --i18n true|false --oauth google,github\n  --turnstile true|false --multi-tenant true|false\n  新项目不带预发（staging），上线前在本地演示里检查；--staging on 只供同步已有带预发的项目使用\n旧 --target <path> 已迁移至 --output <path>；部署目标默认 cloudflare。\n列表参数传空字符串可关闭全部。启用计费时默认全开 AI，关闭计费时默认关闭 AI。\n默认 billing / oauth 列表全开，features=blog。\n生成后使用 Biome 格式化并整理 import。默认安装依赖并运行 typecheck 与单元测试；--skip-check 只跳过安装与自检。\n  --plan 只预览：不建目录、不写文件，列出目标目录、启用与跳过的插件及原因、各应用的绑定与密钥名和后续步骤；目标已存在或冲突时以非零状态退出\n  --json 与 --plan 一起使用，输出 JSON；须同时提供 --name 与 --domain，不进入交互\n  --help 显示帮助\n`

export async function main() {
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries(
        [
          'name',
          'domain',
          'target',
          'output',
          'image-namespace',
          'billing-enabled',
          'credits-enabled',
          'marketing',
          'i18n',
          'locale',
          'theme',
          'support-email',
          'ai',
          'plugins',
          'media-providers',
          'features',
          'billing',
          'oauth',
          'turnstile',
          'multi-tenant',
          'analytics',
          'plausible-domain',
          'plausible-host',
          'staging',
        ].map((name) => [name, { type: 'string' }]),
      ),
      help: { type: 'boolean' },
      plan: { type: 'boolean' },
      json: { type: 'boolean' },
      'skip-check': { type: 'boolean' },
    },
  })
  if (values.help) return console.log(help)
  if (values.json && !values.plan) throw new Error('--json 只能与 --plan 一起使用')
  // JSON 输出给程序读取，stdout 只能有 JSON：不进入交互提问。
  if (values.json && (!values.name || !values.domain))
    throw new Error('--plan --json 必须提供 --name 与 --domain，不进入交互')
  if (!values.name || !values.domain) {
    if (!process.stdin.isTTY) throw new Error('非交互模式必须提供 --name 与 --domain')
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      const manifests = await loadProjectPlugins(root)
      for (const [key, label, fallback] of [
        ['name', '项目名称（kebab-case）', ''],
        ['domain', '域名', ''],
        ['target', '部署目标（cloudflare/selfhost）', 'cloudflare'],
        ['output', '输出目录', values.name ?? ''],
        ['image-namespace', '镜像 namespace（ghcr.io/owner/project）', ''],
        ['billing-enabled', '启用支付模块', 'true'],
        ['credits-enabled', '启用积分模块', 'true'],
        ['marketing', '启用营销页面', 'true'],
        ['i18n', '启用多语言', 'true'],
        ['locale', '默认语言', 'en'],
        ['theme', `主题预设（${themeNames.join('/')}）`, 'neutral'],
        ['ai', 'AI 功能（逗号列表，- 关闭全部）', aiNames.join(',')],
        ['plugins', '插件（留空使用模板默认值，- 仅保留自动启用的 media）', ''],
        ['media-providers', '媒体服务商（逗号列表，- 关闭全部）', 'fal,workers-ai'],
        ['features', '可选功能（逗号列表，- 关闭全部）', 'blog'],
        ['billing', '支付（逗号列表，- 关闭全部）', 'stripe,paypal'],
        ['oauth', 'OAuth（逗号列表，- 关闭全部）', 'google,github'],
        ['turnstile', 'Turnstile', 'true'],
        ['multi-tenant', '多租户', 'false'],
        ['analytics', '产品分析（plausible 新词站默认 / off 长期词站可关）', 'plausible'],
      ]) {
        if (values[key] !== undefined) continue
        if (key === 'image-namespace' && values.target !== 'selfhost') continue
        if (key === 'ai' && values['billing-enabled'] === 'false') continue
        const available =
          key === 'plugins'
            ? manifests
                .filter(({ targets }) =>
                  targets.includes(values.target === 'selfhost' ? 'node' : 'cloudflare'),
                )
                .map(({ id }) => id)
            : []
        if (key === 'plugins' && !available.length) continue
        const suggestion =
          key === 'output'
            ? join('..', values.name)
            : key === 'image-namespace'
              ? `ghcr.io/configure-owner/${values.name}`
              : fallback
        const answer = (
          await rl.question(
            `${label}${available.length ? `，可选 ${available.join('/')}` : ''}${suggestion ? ` [${suggestion}]` : ''}：`,
          )
        ).trim()
        if (key !== 'plugins' || answer) values[key] = answer === '-' ? '' : answer || suggestion
      }
    } finally {
      rl.close()
    }
  }
  if (values.plan) {
    const summary = describePlan(await planProject(values))
    console.log(values.json ? JSON.stringify(summary, null, 2) : planText(summary))
    if (!summary.ok) process.exitCode = 1
    return
  }
  const result = await createProject(values)
  console.log(`已生成：${result.target}\n${result.report}`)
  if (!values['skip-check']) verifyProject(result.target)
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    console.error(`创建失败：${error.message}`)
    process.exitCode = 1
  })
}
