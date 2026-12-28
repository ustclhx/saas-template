import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PLACEHOLDER_REGION } from '../deploy/placement.mjs'
import {
  FRONT_CONFIG,
  loadTarget,
  MAIN_CONFIG,
  ReleaseBlocked,
  readFront,
} from '../deploy/release-target.mjs'
import { checkFrontWorker, frontWorkerProblems } from './check-front-worker.mjs'
import { checkProductionDomain } from './check-production-domain.mjs'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const VERSION = { binding: 'CF_VERSION_METADATA' }
const EAST = { region: 'aws:us-east-1' }

/** 完整合规的四份配置；`change` 改出一处违规 */
function problems(change = () => {}) {
  const counter = (suffix) => ({
    durable_objects: {
      bindings: [
        {
          name: 'RATE_LIMITER',
          class_name: 'RateLimitCounter',
          script_name: `acme-web-limiter${suffix}`,
        },
      ],
    },
  })
  const mainEnv = (suffix, placement) => ({
    name: `acme-web${suffix}`,
    workers_dev: false,
    preview_urls: false,
    placement,
    ...counter(suffix),
  })
  const limiterEnv = (suffix) => ({ name: `acme-web-limiter${suffix}` })
  const frontEnv = (suffix) => ({
    name: `acme-web-front${suffix}`,
    services: [{ binding: 'MAIN', service: `acme-web${suffix}` }],
    version_metadata: VERSION,
  })
  const configs = {
    main: {
      name: 'acme-web',
      ...counter(''),
      env: {
        staging: mainEnv('-staging', { mode: 'off' }),
        production: mainEnv('-production', EAST),
      },
    },
    front: {
      ...frontEnv(''),
      assets: { binding: 'ASSETS' },
      env: {
        staging: frontEnv('-staging'),
        production: {
          ...frontEnv('-production'),
          routes: [{ pattern: 'app.acme.dev', custom_domain: true }],
          secrets: { required: ['CRAWLER_TOKEN'] },
        },
      },
    },
    limiter: {
      ...limiterEnv(''),
      workers_dev: false,
      preview_urls: false,
      migrations: [{ tag: 'rate-limit-v1', new_sqlite_classes: ['RateLimitCounter'] }],
      env: { staging: limiterEnv('-staging'), production: limiterEnv('-production') },
    },
    jobs: { name: 'acme-jobs', env: { production: { name: 'acme-jobs-production' } } },
  }
  change(configs)
  return checkFrontWorker(configs)
}

/** 每条规则一个反例：[说明, 改法, 期望的报错（须指出环境与字段）]；只能报出这一处 */
const CASES = [
  [
    '主 Worker 有 routes',
    ({ main }) => {
      main.env.production.routes = [{ pattern: 'app.acme.dev', custom_domain: true }]
    },
    /wrangler\.jsonc env\.production 不能有 routes.*wrangler\.front\.jsonc/,
  ],
  [
    '主 Worker 的 routes 写成 null',
    ({ main }) => {
      main.env.production.routes = null
    },
    /env\.production 不能有 routes/,
  ],
  [
    '主 Worker 环境里写了空的 route',
    ({ main }) => {
      main.env.production.route = ''
    },
    /env\.production 不能写 route/,
  ],
  [
    '主 Worker 顶层有 route，环境里的空数组盖不掉',
    ({ main }) => {
      main.route = 'app.acme.dev/*'
      main.env.production.routes = []
    },
    /wrangler\.jsonc 顶层 不能写 route：/,
  ],
  [
    '主 Worker 顶层有空的 routes',
    ({ main }) => {
      main.routes = []
    },
    /wrangler\.jsonc 顶层 不能写 routes：/,
  ],
  [
    '主 Worker 没有关闭 workers.dev',
    ({ main }) => delete main.env.staging.workers_dev,
    /env\.staging 要写明 "workers_dev": false/,
  ],
  [
    '主 Worker 没有关闭预览地址',
    ({ main }) => {
      main.env.production.preview_urls = true
    },
    /env\.production 要写明 "preview_urls": false/,
  ],
  [
    '主 Worker 漏写运行位置',
    ({ main }) => delete main.env.production.placement,
    /env\.production 没有写 placement.*"region".*"mode": "off"/,
  ],
  [
    '运行位置格式不对',
    ({ main }) => {
      main.env.production.placement = { region: 'us-east-1' }
    },
    /env\.production placement 只能写/,
  ],
  [
    '运行位置用了 smart',
    ({ main }) => {
      main.env.production.placement = { mode: 'smart' }
    },
    /env\.production placement 只能写/,
  ],
  [
    '关闭放置时多写字段',
    ({ main }) => {
      main.env.production.placement = { mode: 'off', region: 'aws:us-east-1' }
    },
    /env\.production placement 只能写/,
  ],
  [
    '地区写成 off',
    ({ main }) => {
      main.env.production.placement = { region: 'off' }
    },
    /env\.production placement 只能写/,
  ],
  [
    '运行位置用了接口响应的写法',
    ({ main }) => {
      main.env.production.placement = { target: [EAST] }
    },
    /env\.production placement 只能写/,
  ],
  [
    '运行位置写在顶层',
    ({ main }) => {
      main.placement = EAST
    },
    /wrangler\.jsonc 顶层 不要写 placement/,
  ],
  [
    '放置与登录 Worker 并存',
    ({ main }) => {
      main.env.production.services = [{ binding: 'AUTH_NEAR_DB', service: 'acme-auth' }]
    },
    /env\.production 同时写了 placement 与 AUTH_NEAR_DB/,
  ],
  [
    '前置写了运行位置',
    ({ front }) => {
      front.env.production.placement = { mode: 'off' }
    },
    /wrangler\.front\.jsonc env\.production 不能写 placement/,
  ],
  [
    '前置的运行位置写成 null',
    ({ front }) => {
      front.placement = null
    },
    /wrangler\.front\.jsonc 顶层 不能写 placement/,
  ],
  [
    '前置在 secrets 里写了值',
    ({ front }) => {
      front.env.production.secrets.bindings = { DUMMY_TOKEN: 'fictional' }
    },
    /env\.production 的 secrets 只能写/,
  ],
  [
    '前置的密钥名不是文字',
    ({ front }) => {
      front.env.production.secrets.required = [{ name: 'CRAWLER_TOKEN' }]
    },
    /env\.production 的 secrets 只能写/,
  ],
  [
    '前置绑了数据库',
    ({ front }) => {
      front.env.staging.hyperdrive = [{ binding: 'HYPERDRIVE', id: 'x' }]
    },
    /env\.staging 不能写 hyperdrive/,
  ],
  [
    '前置写了 vars',
    ({ front }) => {
      front.vars = { TOKEN: 'x' }
    },
    /wrangler\.front\.jsonc 顶层 不能写 vars/,
  ],
  [
    '前置绑了别的 Worker',
    ({ front }) => {
      front.env.production.services.push({ binding: 'JOBS', service: 'acme-jobs-production' })
    },
    /env\.production 的 services 应恰好一条.*现在有 2 条（MAIN、JOBS）/,
  ],
  [
    'MAIN 写了两条',
    ({ front }) => {
      front.env.production.services.push({ binding: 'MAIN', service: 'acme-other' })
    },
    /env\.production 的 services 应恰好一条.*现在有 2 条（MAIN、MAIN）/,
  ],
  [
    'MAIN 指定了另一个环境',
    ({ front }) => {
      front.env.production.services[0].environment = 'staging'
    },
    /env\.production 的 MAIN 绑定多写了 environment/,
  ],
  [
    'MAIN 带跨账号授权',
    ({ front }) => {
      front.env.production.services[0].cross_account_grant = 'fictional'
    },
    /env\.production 的 MAIN 绑定多写了 cross_account_grant/,
  ],
  [
    '静态资源绑定改名',
    ({ front }) => {
      front.env.production.assets = { binding: 'FILES' }
    },
    /env\.production 的 assets\.binding 应为 "ASSETS"/,
  ],
  [
    '预发前置指向生产主 Worker',
    ({ front }) => {
      front.env.staging.services[0].service = 'acme-web-production'
    },
    /env\.staging 的 services 应为 .*acme-web-staging.*现在是 MAIN → acme-web-production/,
  ],
  [
    '绑定用了具名入口',
    ({ front }) => {
      front.env.production.services[0].entrypoint = 'Login'
    },
    /env\.production 的 MAIN 绑定多写了 entrypoint/,
  ],
  [
    '前置漏声明版本元数据',
    ({ front }) => delete front.env.production.version_metadata,
    /env\.production 要声明 "version_metadata"/,
  ],
  [
    '预发与生产绑同一个域名，大小写与 www 不同也算',
    ({ front }) => {
      front.env.staging.routes = [
        { pattern: 'staging.acme.dev', custom_domain: true },
        { pattern: 'WWW.app.acme.dev', custom_domain: true },
      ]
    },
    /front\.jsonc env\.staging 与 env\.production 都写了域名 app\.acme\.dev/,
  ],
  [
    '前置少一个环境',
    ({ front }) => delete front.env.staging,
    /wrangler\.front\.jsonc 缺少 env\.staging/,
  ],
  [
    '前置多一个环境',
    ({ main, limiter }) => {
      delete main.env.staging
      delete limiter.env.staging
    },
    /wrangler\.front\.jsonc env\.staging 在 .* 没有对应的环境/,
  ],
  [
    '前置与主 Worker 同名',
    ({ front }) => {
      front.env.production.name = 'acme-web-production'
    },
    /front\.jsonc env\.production 与 .*wrangler\.jsonc env\.production 的 name 都是 acme-web-production/,
  ],
  [
    '前置漏写名称',
    ({ front }) => delete front.env.production.name,
    /front\.jsonc env\.production 没有写 name/,
  ],
  [
    '没有计数 Worker',
    (configs) => {
      configs.limiter = null
    },
    /找不到 apps\/web\/wrangler\.limiter\.jsonc/,
  ],
  [
    '预发主 Worker 用了生产的计数',
    ({ main }) => {
      main.env.staging.durable_objects.bindings[0].script_name = 'acme-web-limiter-production'
    },
    /wrangler\.jsonc env\.staging 的 durable_objects.*"script_name": "acme-web-limiter-staging"/,
  ],
  [
    '计数类放进主 Worker 自己（漏写 script_name）',
    ({ main }) => delete main.env.production.durable_objects.bindings[0].script_name,
    /env\.production 的 durable_objects\.bindings 应恰好有一条/,
  ],
  [
    '主 Worker 漏了计数绑定',
    ({ main }) => delete main.durable_objects,
    /wrangler\.jsonc 顶层 的 durable_objects\.bindings 应恰好有一条/,
  ],
  [
    '计数 Worker 开了公开地址',
    ({ limiter }) => {
      limiter.env.production.workers_dev = true
    },
    /limiter\.jsonc env\.production 要写明 "workers_dev": false/,
  ],
  [
    '计数 Worker 写了运行位置',
    ({ limiter }) => {
      limiter.env.production.placement = EAST
    },
    /limiter\.jsonc env\.production 不能写 placement/,
  ],
  [
    '计数 Worker 少一个环境',
    ({ limiter }) => delete limiter.env.staging,
    /env\.staging 没有对应的计数 Worker/,
  ],
]

test('合规配置通过，占位的运行位置在合并前放行', () => {
  assert.deepEqual(problems(), [])
  assert.deepEqual(
    problems(({ main }) => {
      main.env.production.routes = []
      main.env.production.placement = { region: PLACEHOLDER_REGION }
    }),
    [],
  )
})

for (const [name, change, expected] of CASES)
  test(`报出：${name}`, () => {
    const found = problems(change)
    assert.equal(found.length, 1, found.join('\n'))
    assert.match(found[0], expected)
  })

test('报出：没有前置；此时写了运行位置另报一条', () => {
  const missing = (placement) =>
    problems((configs) => {
      configs.front = null
      configs.main.env.production.placement = placement
    })
  assert.equal(missing({ mode: 'off' }).length, 1)
  assert.match(missing({ mode: 'off' })[0], /找不到 apps\/web\/wrangler\.front\.jsonc/)
  assert.match(missing(EAST).join('\n'), /env\.production 写了 placement 却没有前置/)
})

test('仓库自己的配置通过', () => {
  assert.deepEqual(frontWorkerProblems(repoRoot), [])
})

const domain = (pattern) => ({ pattern, custom_domain: true })
const APP = domain('app.acme.dev')
/** [说明, 顶层的路由字段, 生产段的路由字段, 前置结构是否放行, 旧结构是否放行] */
const ROUTES = [
  ['一个域名', {}, { routes: [APP] }, true, true],
  ['主域与 www', {}, { routes: [APP, domain('www.app.acme.dev')] }, true, true],
  ['多个自有域名', {}, { routes: [domain('beta.acme.dev'), APP] }, true, true],
  ['从顶层继承', { routes: [APP] }, {}, true, true],
  ['空数组清掉顶层', { routes: [APP] }, { routes: [] }, false, false],
  ['没有路由', {}, {}, false, false],
  ['缺主域', {}, { routes: [domain('beta.acme.dev')] }, false, false],
  ['主域没有设为自定义域名', {}, { routes: [{ pattern: 'app.acme.dev' }] }, false, false],
  ['另有普通路由', {}, { routes: [APP, 'www.acme.dev/*'] }, false, true],
  ['另有单数 route', { route: 'www.acme.dev/*' }, { routes: [APP] }, false, true],
  ['空的 route 不起作用', { route: 'www.acme.dev/*' }, { route: '', routes: [APP] }, false, true],
  ['域名多写字段', {}, { routes: [{ ...APP, enabled: false }] }, false, true],
  ['大写', {}, { routes: [domain('App.acme.dev')] }, false, false],
  ['末尾点', {}, { routes: [domain('app.acme.dev.')] }, false, false],
  ['带路径', {}, { routes: [APP, domain('beta.acme.dev/x')] }, false, false],
  ['占位值', {}, { routes: [APP, domain('configure.invalid')] }, false, false],
]

for (const [name, top, production, front, legacy] of ROUTES)
  test(`生产域名检查与发布脚本结论相同：${name}`, (t) => {
    const url = 'https://app.acme.dev'
    for (const expected of [{ front }, { legacy }]) {
      const root = mkdtempSync(join(tmpdir(), 'front-domain-'))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      mkdirSync(join(root, 'apps/web'), { recursive: true })
      const write = (path, value) => writeFileSync(join(root, path), JSON.stringify(value))
      const base = { name: 'acme-web-production', vars: { APP_URL: url } }
      const isFront = 'front' in expected
      const main = isFront
        ? { env: { production: { ...base, workers_dev: false, preview_urls: false } } }
        : { ...top, env: { production: { ...base, ...production } } }
      write('apps/web/wrangler.deploy.json', main)
      if (isFront)
        write(FRONT_CONFIG, {
          ...top,
          env: {
            production: {
              name: 'acme-web-front-production',
              services: [{ binding: 'MAIN', service: base.name }],
              ...production,
            },
          },
        })
      const check = checkProductionDomain({
        wrangler: main,
        front: readFront(root, 'production'),
        productionUrl: url,
      })
      let release = []
      try {
        const target = loadTarget({ root, environment: 'production', url })
        assert.equal(target.structure, isFront ? 'front' : 'legacy')
      } catch (error) {
        assert.ok(error instanceof ReleaseBlocked, error.stack)
        release = error.problems
      }
      assert.deepEqual(check, release)
      assert.equal(check.length === 0, isFront ? front : legacy, check.join('\n'))
    }
  })

test('域名检查命令按 --root 指向的提交选读哪一份：有前置读前置，旧提交读 web', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'front-domain-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'apps/web'), { recursive: true })
  const url = 'https://app.acme.dev'
  const routes = [{ pattern: 'app.acme.dev', custom_domain: true }]
  const write = (path, production) =>
    writeFileSync(join(root, path), JSON.stringify({ env: { production } }))
  const run = () =>
    spawnSync(
      process.execPath,
      [join(repoRoot, 'scripts/production/check-production-domain.mjs'), '--root', root],
      { encoding: 'utf8', env: { ...process.env, PRODUCTION_URL: url } },
    )
  // 旧提交：没有前置配置
  write(MAIN_CONFIG, { vars: { APP_URL: url }, routes })
  assert.equal(run().status, 0, run().stderr)
  // 新结构：域名只在前置
  write(MAIN_CONFIG, { vars: { APP_URL: url } })
  assert.match(run().stderr, /apps\/web\/wrangler\.jsonc env\.production 的 routes 没有公开域名/)
  write(FRONT_CONFIG, { name: 'acme-web-front-production', routes })
  assert.equal(run().status, 0, run().stderr)
  // 有前置配置时不回头用 web 的 routes
  write(MAIN_CONFIG, { vars: { APP_URL: url }, routes })
  write(FRONT_CONFIG, { name: 'acme-web-front-production' })
  assert.equal(run().status, 1)
  assert.match(run().stderr, /wrangler\.front\.jsonc env\.production 的 routes 没有公开域名/)
})
