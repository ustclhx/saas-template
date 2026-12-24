import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { PLACEHOLDER_REGION } from '../deploy/placement.mjs'
import { FRONT_CONFIG, loadTarget, MAIN_CONFIG, readFront } from '../deploy/release-target.mjs'
import { checkFrontWorker, frontWorkerProblems } from './check-front-worker.mjs'
import { checkProductionDomain } from './check-production-domain.mjs'
import { parseJsonc } from './check-wrangler-envs.mjs'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const VERSION = { binding: 'CF_VERSION_METADATA' }
const EAST = { region: 'aws:us-east-1' }

/** 完整合规的三份配置；`change` 改出一处违规 */
function problems(change = () => {}) {
  const mainEnv = (suffix, placement) => ({
    name: `acme-web${suffix}`,
    workers_dev: false,
    preview_urls: false,
    placement,
  })
  const frontEnv = (suffix) => ({
    name: `acme-web-front${suffix}`,
    services: [{ binding: 'MAIN', service: `acme-web${suffix}` }],
    version_metadata: VERSION,
  })
  const configs = {
    main: {
      name: 'acme-web',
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
    /wrangler\.jsonc env\.production 不能有 route 或 routes.*wrangler\.front\.jsonc/,
  ],
  [
    '主 Worker 从顶层继承 route',
    ({ main }) => {
      main.route = 'app.acme.dev/*'
      delete main.env.staging
    },
    /env\.production 不能有 route/,
    ({ front }) => delete front.env.staging,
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
    /env\.production 的 services 只能有 MAIN，去掉 JOBS/,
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
    /env\.staging 的 MAIN 绑定应指向同一环境的主 Worker acme-web-staging/,
  ],
  [
    '绑定用了具名入口',
    ({ front }) => {
      front.env.production.services[0].entrypoint = 'Login'
    },
    /env\.production 的 MAIN 绑定应指向.*不写 entrypoint/,
  ],
  [
    '前置漏声明版本元数据',
    ({ front }) => delete front.env.production.version_metadata,
    /env\.production 要声明 "version_metadata"/,
  ],
  [
    '前置少一个环境',
    ({ front }) => delete front.env.staging,
    /wrangler\.front\.jsonc 缺少 env\.staging/,
  ],
  [
    '前置多一个环境',
    ({ main }) => delete main.env.staging,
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
]

test('合规配置通过，占位的运行位置在合并前放行', () => {
  assert.deepEqual(problems(), [])
  assert.deepEqual(
    problems(({ main }) => {
      main.env.production.placement = { region: PLACEHOLDER_REGION }
    }),
    [],
  )
})

for (const [name, change, expected, also = () => {}] of CASES)
  test(`报出：${name}`, () => {
    const found = problems((configs) => {
      change(configs)
      also(configs)
    })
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

test('仓库自己的三份配置通过', () => {
  assert.deepEqual(frontWorkerProblems(repoRoot), [])
})

test('生产域名：新结构从前置读，不带前置的旧提交从 web 读；发布脚本与域名检查读到同一个', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'front-domain-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'apps/web'), { recursive: true })
  cpSync(join(repoRoot, FRONT_CONFIG), join(root, FRONT_CONFIG))
  const main = parseJsonc(readFileSync(join(repoRoot, MAIN_CONFIG), 'utf8'))
  const deployConfig = join(root, 'apps/web/wrangler.deploy.json')
  writeFileSync(deployConfig, JSON.stringify(main))
  const front = readFront(root, 'production')
  const [host] = front.domains
  assert.ok(host)
  const url = `https://${host}`
  const domainText = (options) =>
    checkProductionDomain({ wrangler: main, productionUrl: url, ...options }).join('\n')

  const target = loadTarget({ root, environment: 'production', url })
  assert.equal(target.structure, 'front')
  assert.deepEqual(target.domains, [host])
  assert.doesNotMatch(domainText({ front }), /没有 routes/)

  // 旧结构：没有前置文件，域名写在 web 里
  rmSync(join(root, FRONT_CONFIG))
  assert.equal(readFront(root, 'production'), null)
  assert.match(domainText({ front: null }), /apps\/web\/wrangler\.jsonc 生产段没有 routes/)
  main.env.production.routes = front.declared
  writeFileSync(deployConfig, JSON.stringify(main))
  const legacy = loadTarget({ root, environment: 'production', url, toolsRoot: repoRoot })
  assert.equal(legacy.structure, 'legacy')
  assert.deepEqual(legacy.domains, [host])
  assert.doesNotMatch(domainText({ front: null }), /没有 routes/)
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
  assert.match(run().stderr, /apps\/web\/wrangler\.jsonc 生产段没有 routes/)
  write(FRONT_CONFIG, { name: 'acme-web-front-production', routes })
  assert.equal(run().status, 0, run().stderr)
  // 有前置配置时不回头用 web 的 routes
  write(MAIN_CONFIG, { vars: { APP_URL: url }, routes })
  write(FRONT_CONFIG, { name: 'acme-web-front-production' })
  assert.equal(run().status, 1)
  assert.match(run().stderr, /wrangler\.front\.jsonc 生产段没有 routes/)
})
