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
    wrangler: { env: { production: { routes: list, vars: { APP_URL: app } } } },
    productionUrl: url,
  }).join('\n')

test('主域一致时通过；裸域加 www 跳转（任一为主域）也通过；地址末尾的 / 与域名末尾的点按规范处理', () => {
  assert.equal(check(), '')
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
      app: 'https://www.acme.dev/',
      url: 'https://www.acme.dev',
    }),
    '',
  )
  assert.equal(
    check({ routes: routes('acme.dev.'), app: 'https://acme.dev', url: 'https://acme.dev.' }),
    '',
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
    app: 'https://app.invalid.',
    url: 'https://app.invalid.',
  })
  assert.match(dotted, /APP_URL：主机 app\.invalid 是占位值/)
  assert.match(dotted, /PRODUCTION_URL：主机 app\.invalid 是占位值/)
  assert.match(dotted, /routes 里的 app\.invalid 是占位值/)
})

test('地址必须是 https 站点根地址', () => {
  assert.match(check({ url: 'ftp://app.acme.dev' }), /PRODUCTION_URL：必须使用 https/)
  assert.match(
    check({ url: 'https://app.acme.dev/billing?x=1' }),
    /PRODUCTION_URL：必须是站点根地址/,
  )
  assert.match(check({ app: 'http://app.acme.dev' }), /APP_URL：必须使用 https/)
  assert.match(check({ url: '' }), /PRODUCTION_URL：不是有效地址/)
})

test('routes：缺主域、主域未设 custom_domain、无关域名、缺 routes 都报出；主机不一致报出', () => {
  assert.match(check({ routes: routes('www.app.acme.dev') }), /缺少生产主域 app\.acme\.dev/)
  assert.match(
    check({ routes: [{ pattern: 'app.acme.dev', custom_domain: false }] }),
    /要设 "custom_domain": true/,
  )
  assert.match(check({ routes: routes('app.acme.dev', 'other.dev') }), /other\.dev 既不是生产主域/)
  assert.match(check({ routes: [] }), /没有 routes/)
  assert.match(
    check({ url: 'https://acme.dev' }),
    /PRODUCTION_URL 主机 acme\.dev 与 .* app\.acme\.dev 不一致/,
  )
})

// 不在测试里读仓库自己的生产配置：生成的新项目保留占位值到上线前，同一组测试会在它们的 pnpm check 里跑。
