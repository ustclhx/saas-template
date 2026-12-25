import assert from 'node:assert/strict'
import test from 'node:test'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { moveToFront } from './front.mjs'

const section = (name, lines = []) =>
  `    "${name}": {\n      "name": "acme-web-${name}",\n${lines.map((line) => `      ${line}\n`).join('')}      "ai": { "binding": "AI" }\n    }`
const main = (environments) =>
  `{\n  // 主 Worker\n  "name": "acme-web",\n  "main": "./src/server.ts",\n  "env": {\n${environments.join(',\n')}\n  }\n}\n`
const PRODUCTION =
  '"routes": [{ "pattern": "configure-production-domain.invalid", "custom_domain": true }],'
const STAGING =
  '"routes": [{ "pattern": "configure-staging-domain.invalid", "custom_domain": true }],'
const base = main([section('staging'), section('production', [PRODUCTION])])
const closed = [
  '"workers_dev": false,',
  '"preview_urls": false,',
  '"placement": { "mode": "off" },',
]
const target = main([section('staging', closed), section('production', closed)])
const frontSection = (name, routes) =>
  `    "${name}": {\n      "name": "acme-web-front-${name}",\n      ${routes}\n      "services": [{ "binding": "MAIN", "service": "acme-web-${name}" }]\n    }`
const front = `{\n  "name": "acme-web-front",\n  "services": [{ "binding": "MAIN", "service": "acme-web" }],\n  "env": {\n${frontSection('staging', STAGING)},\n${frontSection('production', PRODUCTION)}\n  }\n}\n`
const hosts = (text, env) => parseJsonc(text).env[env].routes?.map(({ pattern }) => pattern)

test('域名连同注释从主 Worker 搬到前置，主配置退回模板原来的写法', () => {
  const project = main([
    section('staging', ['"routes": [{ "pattern": "staging.acme.dev", "custom_domain": true }],']),
    section('production', [
      '// 主域与 www',
      '"routes": [',
      '  { "pattern": "acme.dev", "custom_domain": true },',
      '  // www 由前置跳到主域',
      '  { "pattern": "www.acme.dev", "custom_domain": true }',
      '], // 2026 年起',
    ]),
  ])
  const result = moveToFront({ project, base, target, front })
  assert.equal(result.project, base)
  assert.equal(result.target, target)
  assert.deepEqual(hosts(result.front, 'staging'), ['staging.acme.dev'])
  assert.deepEqual(hosts(result.front, 'production'), ['acme.dev', 'www.acme.dev'])
  for (const comment of ['// 主域与 www\n', '// www 由前置跳到主域\n', '], // 2026 年起\n'])
    assert.ok(result.front.includes(comment), comment)
  assert.equal(result.notes.length, 2)
})

test('没有自己域名的环境保留占位并提示；没改过的项目什么都不动', () => {
  const result = moveToFront({ project: base, base, target, front })
  assert.deepEqual([result.project, result.target, result.front], [base, target, front])
  assert.deepEqual(
    result.notes.map((note) => /env\.\w+ 还没有真实域名/.exec(note)?.[0]),
    ['env.staging 还没有真实域名', 'env.production 还没有真实域名'],
  )
})

test('主 Worker 改过名称、写了账号和运行位置时，前置跟着项目，同一项不出现两次', () => {
  const account = 'a'.repeat(32)
  const project = main([
    section('staging'),
    section('production', [
      `"account_id": "${account}",`,
      PRODUCTION.replace('configure-production-domain.invalid', 'acme.dev'),
      '"placement": { "region": "aws:us-east-1" },',
      '"workers_dev": false,',
    ]),
  ])
    .replace('"name": "acme-web",', `"name": "shop",\n  "account_id": "${account}",`)
    .replace('acme-web-production', 'shop-live')
  const result = moveToFront({ project, base, target, front })
  const moved = parseJsonc(result.front)
  assert.equal(moved.account_id, account)
  assert.equal(moved.env.production.account_id, account)
  assert.equal(moved.env.staging.account_id, undefined)
  assert.deepEqual(
    [moved, moved.env.staging, moved.env.production].map(({ services }) => services[0].service),
    ['shop', 'acme-web-staging', 'shop-live'],
  )
  assert.deepEqual(Object.keys(parseJsonc(result.target).env.production), [
    'name',
    'preview_urls',
    'ai',
  ])
  assert.deepEqual(parseJsonc(result.target).env.staging, parseJsonc(target).env.staging)
})

test('项目已有自己的前置配置时保留原内容，只补缺的域名', () => {
  const ownFront = front
    .replace('configure-production-domain.invalid', 'acme.dev')
    .replace('"name": "acme-web-front-production"', '"name": "acme-edge"')
  const project = main([
    section('staging'),
    section('production', [
      '"routes": [{ "pattern": "acme.dev", "custom_domain": true }, { "pattern": "www.acme.dev", "custom_domain": true }],',
    ]),
  ])
  const result = moveToFront({ project, base, target, front, ownFront })
  assert.equal(parseJsonc(result.front).env.production.name, 'acme-edge')
  assert.deepEqual(hosts(result.front, 'production'), ['acme.dev', 'www.acme.dev'])
  assert.equal(result.project, base)
  assert.match(result.notes.at(-1), /项目已有自己的/)
})

test('域名是最后一项、模板原来没有写时也能搬走，配置仍可解析；前置没有的环境留在原处并说明', () => {
  const only = '{ "name": "acme-web", "env": { "production": { "name": "acme-web-production" } } }'
  const project =
    '{ "name": "acme-web", "env": { "production": { "name": "acme-web-production", "routes": ["acme.dev/*"] }, "preview": { "name": "p", "routes": ["p.acme.dev/*"] } } }'
  const result = moveToFront({ project, base: only, target: only, front })
  assert.deepEqual(parseJsonc(result.front).env.production.routes, ['acme.dev/*'])
  assert.deepEqual(parseJsonc(result.project).env.production, { name: 'acme-web-production' })
  assert.deepEqual(parseJsonc(result.project).env.preview.routes, ['p.acme.dev/*'])
  assert.ok(result.notes.some((note) => /没有 env\.preview/.test(note)))
})
