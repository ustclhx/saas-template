import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkProductionDomain } from './check-production-domain.mjs'

const routes = (...items) =>
  items.map((item) => (typeof item === 'string' ? { pattern: item, custom_domain: true } : item))
const check = ({
  routes: list = routes('app.acme.dev'),
  app = 'https://app.acme.dev',
  url = 'https://app.acme.dev',
} = {}) =>
  checkProductionDomain({
    wrangler: { env: { production: { vars: { APP_URL: app } } } },
    front: { declared: list },
    productionUrl: url,
  }).join('\n')

test('主域一致时通过；裸域加 www 跳转（任一为主域）、另有自有域名也通过', () => {
  assert.equal(check(), '')
  assert.equal(check({ routes: routes('app.acme.dev', 'other.dev') }), '')
  assert.equal(
    check({
      routes: routes('acme.dev', 'www.acme.dev'),
      app: 'https://acme.dev',
      url: 'https://acme.dev',
    }),
    '',
  )
  assert.equal(
    check({
      routes: routes('www.acme.dev', 'acme.dev'),
      app: 'https://www.acme.dev',
      url: 'https://www.acme.dev',
    }),
    '',
  )
})

test('地址必须逐字是 https://<小写主机名>：末尾斜杠、空查询、空片段、端口、末尾点、大写都报出并给出应写成的样子', () => {
  for (const url of [
    'https://app.acme.dev/',
    'https://app.acme.dev?',
    'https://app.acme.dev#',
    'https://app.acme.dev:443',
    'https://app.acme.dev:8443',
    'https://app.acme.dev.',
    'https://App.Acme.dev',
  ])
    assert.match(check({ url }), /PRODUCTION_URL：要逐字写成 https:\/\/app\.acme\.dev（/, url)
  assert.match(
    check({ app: 'https://app.acme.dev/' }),
    /APP_URL：要逐字写成 https:\/\/app\.acme\.dev（/,
  )
  assert.match(
    check({ routes: routes('app.acme.dev.') }),
    /routes 里的 app\.acme\.dev\. 要写成小写主机名/,
  )
  assert.match(
    check({ routes: routes('App.acme.dev') }),
    /routes 里的 App\.acme\.dev 要写成小写主机名/,
  )
})

test('占位值（含末尾带点的写法）报出', () => {
  assert.match(
    check({ routes: routes('configure-production-domain.invalid') }),
    /configure-production-domain\.invalid 是占位值/,
  )
  assert.match(
    check({ url: 'https://configure-production-url.invalid' }),
    /PRODUCTION_URL：主机 configure-production-url\.invalid 是占位值/,
  )
  const dotted = check({
    routes: routes('app.invalid.'),
    app: 'https://app.invalid',
    url: 'https://app.invalid',
  })
  assert.match(dotted, /APP_URL：主机 app\.invalid 是占位值/)
  assert.match(dotted, /PRODUCTION_URL：主机 app\.invalid 是占位值/)
  assert.match(dotted, /routes 里的 app\.invalid 是占位值/)
  assert.match(check({ url: 'https://app.invalid.' }), /要逐字写成 https:\/\/app\.invalid（/)
})

test('非 https、带路径查询、缺地址都报出', () => {
  assert.match(
    check({ url: 'ftp://app.acme.dev' }),
    /PRODUCTION_URL：要逐字写成 https:\/\/app\.acme\.dev（/,
  )
  assert.match(check({ url: 'https://app.acme.dev/billing?x=1' }), /PRODUCTION_URL：要逐字写成/)
  assert.match(
    check({ app: 'http://app.acme.dev' }),
    /APP_URL：要逐字写成 https:\/\/app\.acme\.dev（/,
  )
  assert.match(check({ url: '' }), /PRODUCTION_URL：不是有效地址/)
})

test('routes：缺主域、主域未设 custom_domain、缺 routes 都报出；主机不一致报出（逐条规则见 check-front-worker.test.mjs）', () => {
  assert.match(check({ routes: routes('www.app.acme.dev') }), /没有公开域名 app\.acme\.dev/)
  assert.match(
    check({ routes: [{ pattern: 'app.acme.dev', custom_domain: false }] }),
    /每条只能写 pattern 与 "custom_domain": true/,
  )
  assert.match(check({ routes: [] }), /没有公开域名 app\.acme\.dev：加上/)
  assert.match(
    check({ url: 'https://acme.dev' }),
    /PRODUCTION_URL 主机 acme\.dev 与 .* app\.acme\.dev 不一致/,
  )
})

test('有前置配置时只看前置的 routes，报错指向前置文件', () => {
  const wrangler = {
    env: { production: { routes: routes('old.dev'), vars: { APP_URL: 'https://app.acme.dev' } } },
  }
  const withFront = (...items) =>
    checkProductionDomain({
      wrangler,
      front: { declared: routes(...items) },
      productionUrl: 'https://app.acme.dev',
    }).join('\n')
  assert.equal(withFront('app.acme.dev'), '')
  assert.match(withFront(), /wrangler\.front\.jsonc env\.production 的 routes 没有公开域名/)
  assert.match(
    withFront('configure-production-domain.invalid'),
    /wrangler\.front\.jsonc env\.production 的 routes 里的 .* 是占位值/,
  )
})

// 不在测试里读仓库自己的生产配置：生成的新项目保留占位值到上线前，同一组测试会在它们的 pnpm check 里跑。
