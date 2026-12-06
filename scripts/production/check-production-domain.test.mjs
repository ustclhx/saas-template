import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkProductionDomain } from './check-production-domain.mjs'

const config = (pattern, appUrl = 'https://app.acme.dev') => ({
  env: {
    production: {
      routes: pattern === null ? [] : [{ pattern, custom_domain: true }],
      vars: { APP_URL: appUrl },
    },
  },
})

test('生产域名与 APP_URL、PRODUCTION_URL 一致时通过', () => {
  assert.deepEqual(
    checkProductionDomain({
      wrangler: config('app.acme.dev'),
      productionUrl: 'https://app.acme.dev',
    }),
    [],
  )
})

test('生成器留下的占位值、缺 routes、彼此不一致都报出', () => {
  const problems = (pattern, productionUrl, appUrl) =>
    checkProductionDomain({ wrangler: config(pattern, appUrl), productionUrl }).join('\n')
  assert.match(
    problems('configure-production-domain.invalid', 'https://app.acme.dev'),
    /configure-production-domain\.invalid 是占位值/,
  )
  assert.match(
    problems('app.acme.dev', 'https://configure-production-url.invalid'),
    /PRODUCTION_URL.*占位值/,
  )
  assert.match(problems('acme.example', 'https://acme.example', 'https://acme.example'), /占位值/)
  assert.match(problems(null, 'https://app.acme.dev'), /没有 routes/)
  assert.match(
    problems('www.acme.dev', 'https://app.acme.dev'),
    /www\.acme\.dev 与 APP_URL 的主机 app\.acme\.dev 不一致/,
  )
  assert.match(
    problems('app.acme.dev', 'https://acme.dev'),
    /PRODUCTION_URL 主机 acme\.dev 与 APP_URL/,
  )
  assert.match(problems('app.acme.dev', undefined), /PRODUCTION_URL 不是有效地址/)
})

// 不在测试里读仓库自己的生产配置：生成的新项目保留占位值到上线前，同一组测试会在它们的 pnpm check 里跑。
