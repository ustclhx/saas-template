import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { checkWorkspace, importsOf } from './check-deps.mjs'

const { uiOnlyDependencies, forbiddenDependencies } = JSON.parse(
  readFileSync(new URL('./check-deps.rules.json', import.meta.url), 'utf8'),
)
const emptyRules = () => ({
  compositionEntries: [],
  targetFixtures: {},
  uiOnlyDependencies,
  forbiddenDependencies,
})

function workspace(t, files, rules = emptyRules()) {
  const root = mkdtempSync(join(tmpdir(), 'check-deps-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, text] of Object.entries({
    'packages/ui/package.json': manifest('@saas/ui'),
    ...files,
  })) {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof text === 'string' ? text : JSON.stringify(text))
  }
  return () => checkWorkspace(root, rules).violations
}

const manifest = (name, dependencies = {}) => ({ name, dependencies })

const uiDependencies = [
  'radix-ui',
  '@base-ui/react',
  'motion',
  'framer-motion',
  'lucide-react',
  'class-variance-authority',
]

test('renamed scope uses the UI manifest despite earlier unrelated packages', (t) => {
  const check = workspace(t, {
    'packages/aaa/package.json': manifest('@unrelated/aaa'),
    'packages/ui/package.json': manifest('@renamed/ui', { react: '*', 'radix-ui': '*' }),
    'packages/ui/src/project/card.tsx': "import 'react'; import 'motion/react'",
    'apps/web/package.json': manifest('@renamed/web', { '@renamed/ui': '*' }),
    'apps/web/src/page.tsx': "import '@renamed/ui/project'",
    'packages/email/package.json': manifest('@renamed/email', { react: '*' }),
    'packages/email/src/index.tsx': "import '@react-email/render'",
    'packages/platform/package.json': manifest('@renamed/platform', {
      '@renamed/db': '*',
      '@renamed/auth': '*',
    }),
    'packages/shared/package.json': manifest('@renamed/shared', { '@renamed/db': '*' }),
    'packages/config/package.json': manifest('@renamed/config'),
    'packages/config/src/index.ts': "import '@renamed/platform'",
    'apps/web/src/adapter.ts': "import '@renamed/platform/node'",
  })
  const violations = check()
  assert.equal(violations.length, 4)
  for (const text of [
    '@renamed/shared → @renamed/db（packages/shared/package.json dependencies）',
    '@renamed/platform → @renamed/auth（packages/platform/package.json dependencies）',
    '@renamed/config → @renamed/platform（packages/config/src/index.ts:1）',
    'apps/web/src/adapter.ts:1 → @renamed/platform/node',
  ]) {
    assert.ok(
      violations.some((message) => message.includes(text)),
      text,
    )
  }
})

test('renamed UI dependency violations name the canonical UI package in manifests and project source', (t) => {
  const check = workspace(t, {
    'packages/aaa/package.json': manifest('@unrelated/aaa'),
    'packages/ui/package.json': manifest('@renamed/ui'),
    'packages/ui/src/project/card.tsx': "import '@radix-ui/react-dialog'",
    'apps/web/package.json': manifest('@renamed/web', { 'radix-ui': '*' }),
    'apps/web/src/page.tsx': "import 'motion/react'",
  })
  const violations = check()
  assert.equal(violations.length, 3)
  assert.ok(violations.some((message) => message.includes('packages/ui/src/project/card.tsx:1')))
  for (const path of ['apps/web/package.json dependencies', 'apps/web/src/page.tsx:1']) {
    assert.ok(
      violations.some(
        (message) =>
          message.includes(path) && message.includes('UI 底层依赖仅允许 @renamed/ui 使用'),
      ),
    )
  }
})

test('scope discovery fails when the canonical UI manifest is missing or unscoped', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'check-deps-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(() => checkWorkspace(root, emptyRules()), /packages\/ui\/package\.json/)
  const check = workspace(t, {
    'packages/ui/package.json': manifest('ui'),
    'packages/aaa/package.json': manifest('@unrelated/aaa'),
  })
  assert.throws(check, /name 必须为 @scope\/ui，无法确定内部包 scope/)
})

test('UI dependencies are restricted in every manifest dependency field for apps and other packages', (t) => {
  const fields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
  const dependencies = Object.fromEntries(uiDependencies.map((dep) => [dep, '*']))
  const allFields = Object.fromEntries(fields.map((field) => [field, dependencies]))
  const check = workspace(t, {
    'apps/web/package.json': { name: '@saas/web', ...allFields },
    'packages/billing/package.json': { name: '@saas/billing', ...allFields },
    'packages/ui/package.json': { name: '@saas/ui', ...allFields },
  })
  const violations = check()
  assert.equal(violations.length, uiDependencies.length * fields.length * 2)
  for (const path of ['apps/web', 'packages/billing']) {
    for (const field of fields) {
      for (const dep of uiDependencies) {
        assert.ok(
          violations.some((message) =>
            message.includes(`→ ${dep}（${path}/package.json ${field}）`),
          ),
        )
      }
    }
  }
})

const uiImports = [
  "// import 'motion'",
  'const example = "require(\'radix-ui\')"',
  "import type { Dialog } from 'radix-ui'",
  "import 'radix-ui'",
  "export { motion } from 'motion/react'",
  "export * from '@base-ui/react/dialog'",
  "import /* comment */ ('framer-motion', { with: { type: 'json' } })",
  'import(`lucide-react`)',
  "require /* comment */ ('class-variance-authority')",
  "import radix = require('radix-ui')",
  "type Icon = import('lucide-react').Icon",
  "import('motion/' + 'react')",
  "import('radix\\x2dui')",
].join('\n')

test('apps and other packages reject UI imports across AST forms and outside src', (t) => {
  const check = workspace(t, {
    'apps/web/package.json': manifest('@saas/web'),
    'apps/web/src/routes/page.tsx': uiImports,
    'apps/web/test/component.test.tsx': "import 'motion/react'",
    'packages/billing/package.json': manifest('@saas/billing'),
    'packages/billing/probe/component.ts': "import '@base-ui/react/dialog'",
  })
  const violations = check()
  assert.equal(violations.length, 13)
  for (let line = 3; line <= 13; line++) {
    assert.ok(
      violations.some((message) => message.includes(`apps/web/src/routes/page.tsx:${line}`)),
    )
  }
  assert.ok(violations.some((message) => message.includes('apps/web/test/component.test.tsx:1')))
  assert.ok(violations.some((message) => message.includes('packages/billing/probe/component.ts:1')))
})

test('UI package including project components may import primitives; similar package names remain allowed', (t) => {
  const check = workspace(t, {
    'packages/ui/package.json': manifest('@saas/ui'),
    'packages/ui/src/components/control.tsx': uiImports,
    'packages/ui/src/project/index.ts': uiImports,
    'apps/web/package.json': manifest('@saas/web', {
      'motion-utils': '*',
      'radix-ui-extra': '*',
      '@base-ui-extra/react': '*',
      '@saas/ui': '*',
    }),
    'apps/web/src/index.ts':
      "import '@saas/ui'; import { Plus } from '@saas/ui/icons'; import 'motion-utils'; import 'radix-ui-extra'",
  })
  assert.deepEqual(check(), [])
})

test('split Radix dependencies and subpath imports are forbidden even in UI', (t) => {
  const files = {}
  for (const [path, name] of [
    ['.', 'saas-template'],
    ['apps/web', '@saas/web'],
    ['packages/ui', '@saas/ui'],
    ['packages/billing', '@saas/billing'],
  ]) {
    files[`${path}/package.json`] = manifest(name, { '@radix-ui/react-dialog': '*' })
    files[`${path}/src/index.ts`] = "import '@radix-ui/react-dialog/internal'"
  }
  const violations = workspace(t, files)()
  // 根源码不在 workspace 扫描范围，但根 manifest 仍应失败。
  assert.equal(violations.length, 7)
  assert.ok(violations.every((message) => message.includes('禁止拆分 Radix 子包')))
})

test('existing React rules still exempt apps and package test fixtures', (t) => {
  const check = workspace(t, {
    'apps/web/package.json': manifest('@saas/web', { react: '*', '@saas/ui': '*' }),
    'apps/web/src/index.tsx': "import 'react'; import '@saas/ui'",
    'packages/billing/package.json': manifest('@saas/billing'),
    'packages/billing/test/component.test.tsx': "import 'react'; import '@saas/ui'",
    'packages/billing/src/index.ts': "import 'react'",
    'packages/email/package.json': manifest('@saas/email', {
      react: '*',
      '@react-email/render': '*',
    }),
    'packages/email/src/index.tsx': "import 'react'; import '@react-email/render'",
  })
  const violations = check()
  assert.equal(violations.length, 1)
  assert.match(violations[0], /packages\/billing\/src\/index.ts:1/)
})

test('AST covers import/export/require/type and dynamic syntax without matching comments or strings', () => {
  const source = [
    "// import 'cloudflare:fake'",
    'const example = "require(\'cloudflare:fake\')"',
    "import type { Env } from 'cloudflare:workers'",
    "import 'cloudflare:workers'",
    "export { env } from 'cloudflare:workers'",
    "export * from 'cloudflare:workers'",
    "import /* comment */ ( /* comment */ 'cloudflare:workers', { with: { type: 'json' } })",
    'import(`cloudflare:workers`)',
    "require /* comment */ ('cloudflare:workers')",
    "import workers = require('cloudflare:workers')",
    "type Step = import('cloudflare:workers').WorkflowStep",
    "import('cloudflare:' + 'workers')",
    "import('cloudflare\\x3aworkers')",
  ].join('\n')
  const imports = importsOf(source)
  assert.equal(imports.length, 11)
  assert.ok(imports.every(({ specifier }) => specifier === 'cloudflare:workers'))
  assert.equal(imports[0].line, 3)
})

test('apps routes/features and packages reject Cloudflare imports, even outside src', (t) => {
  const check = workspace(t, {
    'apps/web/package.json': manifest('@saas/web'),
    'apps/web/src/routes/api.ts': "export * from 'cloudflare:workers'",
    'apps/web/src/features/auth.ts': "import /* comment */ ('cloudflare:workflows')",
    'apps/web/test/unregistered.test.ts': "import 'cloudflare:test'",
    'packages/auth/package.json': manifest('@saas/auth'),
    'packages/auth/src/auth.ts': "require('cloudflare:workers')",
    'packages/auth/probe/new.ts': "import 'cloudflare:workers'",
  })
  const violations = check()
  assert.equal(violations.length, 5)
  for (const file of [
    'routes/api.ts',
    'features/auth.ts',
    'unregistered.test.ts',
    'src/auth.ts',
    'probe/new.ts',
  ]) {
    assert.ok(violations.some((message) => message.includes(`${file}:1`)))
  }
})

test('only platform Cloudflare adapters, exact composition entries and exact target fixtures are exempt', (t) => {
  const rules = emptyRules()
  rules.compositionEntries = ['apps/web/src/server.ts']
  rules.targetFixtures = {
    'packages/platform/test/cloudflare.test.ts': ['cloudflare:test', 'cloudflare:workers'],
  }
  const check = workspace(
    t,
    {
      'apps/web/package.json': manifest('@saas/web'),
      'apps/web/src/server.ts': "import 'cloudflare:workers'",
      'packages/platform/package.json': manifest('@saas/platform'),
      'packages/platform/src/cloudflare/index.ts':
        "import 'cloudflare:workers'; import 'cloudflare:workflows'",
      'packages/platform/test/cloudflare.test.ts':
        "import 'cloudflare:test'; import type { WorkflowStep } from 'cloudflare:workers'",
      'packages/platform/src/node/index.ts': "import 'cloudflare:workers'",
      'packages/platform/src/index.ts': "export * from 'cloudflare:workers'",
      'packages/platform/src/cloudflare/test.ts': "import 'cloudflare:test'",
      'apps/web/src/server.node.ts': "import 'cloudflare:workers'",
      'apps/web/src/server-helper.ts': "import 'cloudflare:workers'",
    },
    rules,
  )
  assert.equal(check().length, 5)
})

test('former transition entries cannot exempt business imports', (t) => {
  const file = 'apps/web/src/routes/old.ts'
  const rules = { ...emptyRules(), transition: { [file]: { 'cloudflare:workers': 1 } } }
  const check = workspace(
    t,
    {
      'apps/web/package.json': manifest('@saas/web'),
      [file]: "import 'cloudflare:workers'",
    },
    rules,
  )
  assert.equal(check().length, 1)
  assert.match(check()[0], /仅允许平台 Cloudflare 适配器/)
})

test('platform depends only on shared/config/db; config/db cannot reverse that direction; business packages may depend on each other', (t) => {
  const check = workspace(t, {
    'packages/platform/package.json': manifest('@saas/platform', {
      '@saas/shared': '*',
      '@saas/config': '*',
      '@saas/db': '*',
    }),
    'packages/platform/src/index.ts': "import '@saas/auth'",
    'packages/config/package.json': manifest('@saas/config', { '@saas/platform': '*' }),
    'packages/db/package.json': manifest('@saas/db'),
    'packages/db/src/client.ts': "import '@saas/platform'",
    'packages/ai/package.json': manifest('@saas/ai', {
      '@saas/credits': '*',
      '@saas/platform': '*',
    }),
    'packages/credits/package.json': manifest('@saas/credits', { '@saas/billing': '*' }),
  })
  assert.equal(check().length, 3)
})

test('target adapters are restricted for named and relative imports, with exact target entries and fixtures allowed', (t) => {
  const rules = emptyRules()
  rules.compositionEntries = ['apps/web/src/server.ts']
  rules.targetFixtures = { 'apps/web/test/cloudflare.test.ts': ['cloudflare:workers'] }
  rules.targetAdapterFixtures = {
    'packages/platform/test/cloudflare.test.ts': ['cloudflare'],
    'packages/platform/test/node.test.ts': ['node'],
  }
  const check = workspace(
    t,
    {
      'apps/web/package.json': manifest('@saas/web'),
      'apps/web/src/server.ts':
        "import '@saas/platform/cloudflare'; import '@saas/platform/cloudflare/request-metadata'",
      'apps/web/src/routes/neutral.ts': "import '@saas/platform'",
      'apps/web/src/routes/adapter.ts':
        "import '@saas/platform/cloudflare'; import '@saas/platform/node'; import '../../../../packages/platform/src/cloudflare/index.ts'",
      'apps/web/src/routes/subpath.ts': "import '@saas/platform/cloudflare/request-metadata'",
      'apps/web/test/cloudflare.test.ts': "import '@saas/platform/cloudflare'",
      'apps/web/test/unknown.test.ts': "import '@saas/platform/cloudflare'",
      'apps/web/src/server.node.ts': "import '@saas/platform/node'",
      'packages/platform/package.json': manifest('@saas/platform'),
      'packages/platform/src/cloudflare/index.ts': "export * from './runtime'",
      'packages/platform/src/cloudflare/runtime.ts': "import '@saas/platform/cloudflare'",
      'packages/platform/src/node/index.ts': "import '@saas/platform/node'",
      'packages/platform/src/index.ts':
        "export * from './cloudflare/index'; export * from './node/index'",
      'packages/platform/test/cloudflare.test.ts': "import '../src/cloudflare/index'",
      'packages/platform/test/node.test.ts': "import '../src/node/index'",
    },
    rules,
  )
  const violations = check()
  assert.equal(violations.length, 8)
  assert.ok(violations.every((message) => message.includes('业务仅可依赖 platform 中立入口')))
})

test('src files kept in self-hosted projects cannot import the front Worker directory, even for types', (t) => {
  const check = workspace(t, {
    'apps/web/package.json': manifest('@saas/web'),
    'apps/web/src/server.ts': "import { parse } from './front/version.ts'",
    'apps/web/src/server/health.ts': "import type { Version } from '../front/version.ts'",
    'apps/web/src/server/runtime.ts': "type Version = import('../front/version.ts').Version",
    'apps/web/src/routes/alias.ts': "import type { Version } from '@web/front/version.ts'",
    'apps/web/src/routes/parent.ts': "import type { Version } from '@web/../src/front/version.ts'",
    'apps/web/src/routes/slash.ts': "import type { Version } from '@web//front/version.ts'",
    'plugins/demo/package.json': manifest('@saas/plugin-demo'),
    'plugins/demo/src/web/index.ts': "import type { Version } from '@web/front/version.ts'",
    'apps/web/src/routes/kept.ts': "import '@web/front/../server/ok.ts'; import '@web/frontier.ts'",
    'apps/web/src/server/ok.ts': "import './front-version.ts'",
    'apps/web/src/front/index.ts':
      "import './version.ts'; import '@web/front/version.ts'; import '../server/ok.ts'",
    'apps/web/scripts/build-front.ts': "import '../src/front/index.ts'",
  })
  const violations = check()
  assert.equal(violations.length, 7, violations.join('\n'))
  for (const message of violations)
    assert.match(message, /自托管会裁掉它；.*放到 apps\/web\/src\/server\//)
})

test('relative cross-package imports enforce foundation layers and packages cannot reference apps', (t) => {
  const check = workspace(t, {
    'apps/web/package.json': manifest('@saas/web'),
    'apps/web/src/index.ts': '',
    'packages/platform/package.json': manifest('@saas/platform'),
    'packages/platform/src/index.ts': "import '../../db/src/client'",
    'packages/config/package.json': manifest('@saas/config'),
    'packages/config/src/index.ts': "import '../../platform/src/index.ts'",
    'packages/db/package.json': manifest('@saas/db'),
    'packages/db/src/client.ts':
      "import '../../platform/src/index.ts'; import '../../config/src/index'",
    'packages/ai/package.json': manifest('@saas/ai'),
    'packages/ai/src/index.ts':
      "import '../../platform/src/index.ts'; import '../../../apps/web/src/index'",
  })
  const violations = check()
  assert.equal(violations.length, 3)
  assert.ok(violations.some((message) => message.includes('@saas/config → @saas/platform')))
  assert.ok(violations.some((message) => message.includes('@saas/db → @saas/platform')))
  assert.ok(violations.some((message) => message.includes('packages 不得引用 apps')))
})

test('evals is only allowed as a root dependency, never in app or package manifests and sources', (t) => {
  const check = workspace(t, {
    'package.json': { name: 'root', devDependencies: { '@saas/evals': 'workspace:*' } },
    'packages/evals/package.json': manifest('@saas/evals', { '@saas/ai': '*' }),
    'packages/evals/src/cli.ts': "import '@saas/ai'; import './run.ts'",
    'packages/ai/package.json': manifest('@saas/ai'),
    'apps/web/package.json': {
      name: '@saas/web',
      devDependencies: { '@saas/evals': 'workspace:*' },
    },
    'apps/jobs/package.json': manifest('@saas/jobs'),
    'apps/jobs/src/index.ts': "import { defineSuite } from '@saas/evals'",
    'packages/ai/test/helper.ts': "import '../../evals/src/suite.ts'",
  })
  const violations = check()
  assert.equal(violations.length, 3, violations.join('\n'))
  for (const text of [
    '@saas/web → @saas/evals（apps/web/package.json devDependencies）',
    '@saas/jobs → @saas/evals（apps/jobs/src/index.ts:1）',
    '@saas/ai → @saas/evals（packages/ai/test/helper.ts:1）',
  ])
    assert.ok(
      violations.some((message) => message.includes(text)),
      text,
    )
})

test('core plugin imports require generated files except in app integration tests', (t) => {
  const dep = '@renamed/plugin-media'
  const violations = workspace(
    t,
    {
      'packages/ui/package.json': manifest('@renamed/ui'),
      'packages/billing/package.json': manifest('@renamed/billing'),
      'apps/web/package.json': manifest('@renamed/web', { [dep]: 'workspace:*' }),
      'apps/jobs/package.json': manifest('@renamed/jobs', { [dep]: 'workspace:*' }),
      'plugins/media/package.json': manifest(dep),
      'apps/web/src/index.ts': `import '${dep}/web'`,
      'apps/web/src/route.ts': "export * from '../../../plugins/media/routes/images.ts'",
      'apps/web/src/plugins.gen.ts': "export * from '../../../plugins/media/routes/images.ts'",
      'apps/jobs/src/index.ts': `type Jobs = import('${dep}/jobs').Jobs`,
      'apps/jobs/src/plugins.gen.ts': `export * from '${dep}/jobs'`,
      'packages/billing/src/plugin.ts': "require('../../../plugins/media/src/service.ts')",
      'scripts/config.mjs': "import('../plugins/media/plugin.ts')",
      'scripts/config.test.mjs': "import('../plugins/media/plugin.ts')",
      'apps/web/test/media.ts': `import '${dep}/web'`,
      'apps/jobs/test/media.ts': "import '../../../plugins/media/src/jobs/jobs.ts'",
      'apps/web/e2e/media.ts': "import '../../../plugins/media/routes/images.ts'",
      'scripts/growth/allowed.mjs':
        "import '../../plugins/media/src/core.ts'\nimport '../../plugins/media/src/other.ts'",
    },
    {
      ...emptyRules(),
      pluginScriptImports: {
        'scripts/growth/allowed.mjs': ['../../plugins/media/src/core.ts'],
        // 值不是数组时不放行（字符串的 includes 是子串匹配）
        'scripts/config.mjs': "import('../plugins/media/plugin.ts')",
      },
    },
  )()
  assert.deepEqual(violations.map((message) => message.split(' → ')[0]).sort(), [
    'apps/jobs/src/index.ts:1',
    'apps/web/src/index.ts:1',
    'apps/web/src/route.ts:1',
    'packages/billing/src/plugin.ts:1',
    'scripts/config.mjs:1',
    'scripts/config.test.mjs:1',
    'scripts/growth/allowed.mjs:2',
  ])
})

test('plugin dependencies use manifest ids for both workspace packages and relative imports', (t) => {
  const violations = workspace(t, {
    'packages/ui/package.json': manifest('@renamed/ui'),
    'plugins/example/package.json': manifest('@renamed/plugin-example', {
      '@renamed/plugin-media': 'workspace:*',
      '@renamed/plugin-agents': 'workspace:*',
    }),
    'plugins/example/plugin.ts': `
      const plugins = ['media'] as const
      const requires = { plugins }
      export default definePlugin({ requires })
    `,
    'plugins/example/src/index.ts': [
      "import '@renamed/plugin-example/self'",
      "import '@renamed/plugin-media/web'",
      "require('../../media/src/service.ts')",
      "export * from '../../agents/src/service.ts'",
      "import '@renamed/plugin-agents/web'",
    ].join('\n'),
    'plugins/media/package.json': manifest('@renamed/plugin-media'),
    'plugins/agents/package.json': manifest('@renamed/plugin-agents'),
  })()
  assert.equal(violations.length, 3)
  assert.ok(violations.every((message) => message.endsWith('须在 requires.plugins 声明 agents')))
  assert.match(violations[0], /plugins\/example\/package\.json dependencies/)
  assert.match(violations[1], /plugins\/example\/src\/index\.ts:4.*\.\.\/\.\.\/agents/)
  assert.match(violations[2], /plugins\/example\/src\/index\.ts:5.*@renamed\/plugin-agents/)
})

test('Cloudflare-only modules stay in plugin worker and jobs entries and their dedicated directories', (t) => {
  const violations = workspace(t, {
    'plugins/example/package.json': manifest('@saas/plugin-example', {
      agents: '*',
      '@cloudflare/ai-chat': '*',
      '@sentry/cloudflare': '*',
    }),
    'plugins/example/plugin.ts': `export default definePlugin({ entries: {
      worker: 'src/web/worker.ts', jobs: 'src/jobs/index.ts', jobsNode: 'src/node/jobs.ts',
    } })`,
    'plugins/example/src/web/worker.ts':
      "import '@cloudflare/ai-chat'; import '@saas/platform/cloudflare'",
    'plugins/example/src/worker/agent.ts': "require('agents/agent')",
    'plugins/example/src/jobs/index.ts':
      "export * from 'cloudflare:workflows'\nimport 'cloudflare:test'",
    'plugins/example/src/jobs/workflow.ts':
      "import '@sentry/cloudflare'; import 'cloudflare:workers'",
    'plugins/example/src/jobs-extra/jobs.ts': "import 'cloudflare:workers'",
    'plugins/example/src/shared/worker.ts': "type Agent = import('agents').Agent",
    'plugins/example/src/web/other-worker.ts': "import '@cloudflare/ai-chat'",
    'plugins/example/src/web/page.tsx':
      "import { useAgent } from 'agents/react'\nimport { useAgentChat } from '@cloudflare/ai-chat/react'",
    'plugins/example/src/node/jobs.ts':
      "import '@saas/platform/node'; import 'cloudflare:workers'; import '../jobs/node-helper.ts'",
    'plugins/example/src/jobs/node-helper.ts': "import 'agents'",
    'plugins/example/src/node/jobs/worker.ts': "import '@saas/platform/cloudflare'",
  })()
  assert.deepEqual(violations.map((message) => message.split(' → ')[0]).sort(), [
    'plugins/example/src/jobs-extra/jobs.ts:1',
    'plugins/example/src/jobs/index.ts:2',
    'plugins/example/src/jobs/node-helper.ts:1',
    'plugins/example/src/node/jobs.ts:1',
    'plugins/example/src/node/jobs/worker.ts:1',
    'plugins/example/src/shared/worker.ts:1',
    'plugins/example/src/web/other-worker.ts:1',
  ])
})

test('@web is allowed in web-only plugin modules and rejected throughout the jobs import graph', (t) => {
  const alias = "import type { Web } from '@web/server/runtime.ts'"
  const violations = workspace(t, {
    'plugins/example/package.json': manifest('@saas/plugin-example', {
      '@saas/plugin-companion': 'workspace:*',
    }),
    'plugins/example/plugin.ts': `
      const entries = {
        worker: 'src/worker/worker.ts', webNode: 'src/node/web.ts', web: 'src/web/index.ts',
        jobs: 'src/jobs/jobs.ts', jobsNode: 'src/node/jobs.ts',
      } as const
      const plugin = definePlugin({ requires: { plugins: ['companion'] }, entries })
      export default plugin
    `,
    'plugins/example/routes/page.ts': alias,
    'plugins/example/src/web/index.ts': `${alias}\nimport '../shared/web-only'`,
    'plugins/example/src/worker/worker.ts': `${alias}\nimport './helper.ts'`,
    'plugins/example/src/worker/helper.ts': alias,
    'plugins/example/src/node/web.ts': alias,
    'plugins/example/src/shared/web-only.ts': `${alias}\nimport '../web/index'`,
    'plugins/example/src/shared/unreachable.ts': alias,
    'plugins/example/src/jobs/jobs.ts': "export * from '../shared/jobs-bridge.js'",
    'plugins/example/src/shared/jobs-bridge.ts': "type Shared = import('../web/shared').Shared",
    'plugins/example/src/web/shared/index.ts': alias,
    'plugins/example/src/node/jobs.ts': `${alias}\nrequire('@saas/plugin-companion/bridge')`,
    'plugins/companion/package.json': {
      ...manifest('@saas/plugin-companion'),
      exports: { './*': { import: './src/web/*.ts' } },
    },
    'plugins/companion/src/web/bridge.ts': alias,
  })()
  assert.deepEqual(violations.map((message) => message.split(' → ')[0]).sort(), [
    'plugins/companion/src/web/bridge.ts:1',
    'plugins/example/src/node/jobs.ts:1',
    'plugins/example/src/shared/unreachable.ts:1',
    'plugins/example/src/web/shared/index.ts:1',
  ])
  assert.ok(violations.every((message) => message.includes('@web/* 仅允许插件 web 构建入口使用')))
})

test('a non-static jobs entry fails dependency validation instead of skipping its graph', (t) => {
  const violations = workspace(t, {
    'plugins/example/package.json': manifest('@saas/plugin-example'),
    'plugins/example/plugin.ts': `
      const entries = { jobs: makeJobsPath() }
      export default definePlugin({ entries })
    `,
  })()
  assert.deepEqual(violations, ['plugins/example/plugin.ts：无法静态读取 entries.jobs'])
})

test('plugin imports cannot bypass the web alias by reaching the web app directly', (t) => {
  const violations = workspace(t, {
    'apps/web/package.json': manifest('@saas/web'),
    'plugins/example/package.json': manifest('@saas/plugin-example'),
    'plugins/example/src/jobs/jobs.ts': "import '../../../../apps/web/src/server/runtime.ts'",
    'plugins/example/src/web/page.ts': "import '@saas/web/server/runtime'",
  })()
  assert.equal(violations.length, 2)
  assert.ok(violations.every((message) => message.includes('须通过 @web/* 导入 web 核心模块')))
})

test('只含类型的导入与转发标为 typeOnly；import { type X } 保留为副作用导入，照常算', () => {
  const source = [
    "import type { A } from './a'",
    "import { type B } from './b'",
    "import { type C, type D } from './c'",
    "export type { E } from './e'",
    "export { type F } from './f'",
    "type G = import('./g').G",
    "import { type H, h } from './h'",
    "import I, { type J } from './i'",
    "import {} from './k'",
    "import * as L from './l'",
    "export { type M, m } from './m'",
    "export * from './n'",
    "import './o'",
  ].join('\n')
  assert.deepEqual(
    importsOf(source).map(({ specifier, typeOnly }) => `${specifier}:${typeOnly}`),
    [
      './a:true',
      // verbatimModuleSyntax 下保留为副作用导入
      './b:false',
      './c:false',
      './e:true',
      './f:true',
      './g:true',
      './h:false',
      './i:false',
      './k:false',
      './l:false',
      './m:false',
      './n:false',
      './o:false',
    ],
  )
})
