import assert from 'node:assert/strict'
import test from 'node:test'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { moveProblems, moveToFront } from './front.mjs'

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
  const limiter =
    '{\n  "name": "acme-web-limiter",\n  "env": {\n    "staging": {\n      "name": "acme-web-limiter-staging"\n    },\n    "production": {\n      "name": "acme-web-limiter-production"\n    }\n  }\n}\n'
  const result = moveToFront({ project, base, target, front, limiter })
  assert.deepEqual(parseJsonc(result.limiter), {
    name: 'acme-web-limiter',
    account_id: account,
    env: {
      staging: { name: 'acme-web-limiter-staging' },
      production: { name: 'acme-web-limiter-production', account_id: account },
    },
  })
  const moved = parseJsonc(result.front)
  assert.equal(moved.account_id, account)
  assert.equal(moved.env.production.account_id, account)
  assert.equal(moved.env.staging.account_id, undefined)
  assert.deepEqual(
    [moved, moved.env.staging, moved.env.production].map(({ services }) => services[0].service),
    ['shop', 'acme-web-staging', 'shop-live'],
  )
  // 项目的值写进目标一侧，项目一侧退回基准：三方合并后各出现一次
  const { name, account_id, placement } = parseJsonc(result.target).env.production
  assert.deepEqual(
    [name, account_id, placement],
    ['shop-live', account, { region: 'aws:us-east-1' }],
  )
  assert.deepEqual(parseJsonc(result.project).env, parseJsonc(base).env)
  assert.deepEqual(parseJsonc(result.target).env.staging, parseJsonc(target).env.staging)
})

test('域名与环境开头同一行、行尾带注释时，后面的内容不会被吞进注释', () => {
  const project = base.replace(
    /"production": \{\n\s*"name": "acme-web-production",\n\s*"routes"[^\n]*/,
    '"production": { "name": "acme-web-production", "routes": [{ "pattern": "acme.dev", "custom_domain": true }], // 正式',
  )
  assert.notEqual(project, base)
  const oneLine = front.replace(
    /"production": \{\n\s*("name"[^\n]*)\n\s*("routes"[^\n]*)\n\s*/,
    '"production": { $1 $2 ',
  )
  for (const template of [front, oneLine]) {
    const result = moveToFront({ project, base, target, front: template })
    const { services, routes } = parseJsonc(result.front).env.production
    assert.deepEqual(services, [{ binding: 'MAIN', service: 'acme-web-production' }])
    assert.deepEqual(routes, [{ pattern: 'acme.dev', custom_domain: true }])
    assert.deepEqual(parseJsonc(result.project), parseJsonc(base))
  }
})

test('有 AUTH_NEAR_DB、没写运行位置：说明冲突来自模板的地区占位，照提示写 off 后能搬', () => {
  const services = '"services": [{ "binding": "AUTH_NEAR_DB", "service": "acme-auth" }],'
  const region = main([
    section('staging', closed),
    section('production', [
      ...closed.slice(0, 2),
      '"placement": { "region": "configure:database-region" },',
    ]),
  ])
  const move = (lines) =>
    moveToFront({
      project: main([section('staging', [services]), section('production', [...lines, services])]),
      base,
      target: region,
      front,
    })
  assert.throws(
    () => move([]),
    ({ message }) => {
      assert.match(message, /env\.production .*模板会在这里补上数据库地区的占位值/)
      assert.match(message, /写 "placement": \{ "mode": "off" \}，保留现有服务绑定，提交后重跑/)
      assert.doesNotMatch(message, /env\.staging|去掉|删/)
      return true
    },
  )
  const result = move(['"placement": { "mode": "off" },'])
  assert.deepEqual(parseJsonc(result.target).env.production.placement, { mode: 'off' })
  assert.match(result.project, /AUTH_NEAR_DB/)
})

test('核对搬迁结果：域名不符、少了模板的键、主 Worker 残留入口或绑错都报出来', () => {
  const before = parseJsonc(
    main([
      section('production', [
        PRODUCTION.replace('configure-production-domain.invalid', 'acme.dev'),
      ]),
    ]),
  )
  const counter = (name) => ({
    bindings: [{ name: 'RATE_LIMITER', class_name: 'RateLimitCounter', script_name: name }],
  })
  const limiter = {
    name: 'l',
    workers_dev: false,
    preview_urls: false,
    env: { production: { name: 'l-production' } },
  }
  const template = {
    name: 'f',
    assets: { binding: 'ASSETS' },
    services: [{ binding: 'MAIN', service: 'acme-web' }],
    version_metadata: { binding: 'CF_VERSION_METADATA' },
  }
  template.env = {
    production: {
      ...template,
      name: 'f-production',
      services: [{ binding: 'MAIN', service: 'acme-web-production' }],
      routes: [{ pattern: 'acme.dev', custom_domain: true }],
    },
  }
  const moved = parseJsonc(main([section('production', closed)]))
  moved.durable_objects = counter('l')
  moved.env.production.durable_objects = counter('l-production')
  const problems = (change) => {
    const value = structuredClone({ before, template, limiter, main: moved })
    value.front = structuredClone(template)
    change(value)
    return moveProblems(value)
  }
  assert.deepEqual(
    problems(() => {}),
    [],
  )
  for (const [change, reason] of [
    [({ front }) => (front.env.production.routes = []), /域名应为 acme\.dev，搬完是 （没有）/],
    [({ front }) => delete front.env.production.version_metadata, /少了 version_metadata/],
    [({ front }) => (front.env.production.services[0].service = 'x'), /services 应为/],
    [({ main }) => (main.env.production.routes = before.env.production.routes), /不能有 routes/],
    [({ main }) => (main.env.production.workers_dev = true), /"workers_dev": false/],
    [({ main }) => (main.env.production.durable_objects = counter('x')), /RATE_LIMITER/],
  ])
    assert.match(problems(change).join('\n'), reason)
})
