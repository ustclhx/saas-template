import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  adminTokenPrefix,
  generateAdminToken,
  hashAdminToken,
  isAdminTokenFormat,
} from '../../../plugins/admin-mcp/src/token-core.ts'
import { createRedactor } from '../lib/redact.mjs'
import {
  adminProblems,
  adminTokenStep,
  databaseIdentity,
  endpointUrlProblem,
  issueToken,
  keychainNames,
  McpPingError,
  pingMcp,
} from './admin-token.mjs'

describe('token-core 可在 .mjs 中导入', () => {
  it('生成的令牌符合后台校验的格式，哈希为 SHA-256 十六进制', async () => {
    const token = generateAdminToken()
    assert.ok(isAdminTokenFormat(token))
    assert.equal(adminTokenPrefix(token), token.slice(0, 12))
    // 后台 verifyAdminApiToken 用同一个函数计算查询用的哈希；与 Node crypto 的 SHA-256 一致
    assert.equal(await hashAdminToken(token), createHash('sha256').update(token).digest('hex'))
    assert.match(await hashAdminToken(token), /^[0-9a-f]{64}$/)
  })
})

describe('keychainNames', () => {
  it('production 与 staging 条目名', () => {
    assert.deepEqual(keychainNames('xuanxue-saas', 'production'), {
      token: 'growth-admin-mcp-xuanxue-saas',
      database: 'growth-db-xuanxue-saas',
      adminEmail: 'growth-admin-email',
    })
    assert.equal(
      keychainNames('xuanxue-saas', 'staging').token,
      'growth-admin-mcp-xuanxue-saas-staging',
    )
    assert.equal(
      keychainNames('xuanxue-saas', 'staging').database,
      'growth-db-xuanxue-saas-staging',
    )
  })
})

describe('adminProblems', () => {
  const now = new Date('2026-12-02T00:00:00Z')
  const ok = { role: 'user,admin', banned: false, ban_expires: null, email_verified: true }
  it('四个条件', () => {
    assert.deepEqual(adminProblems(ok, now), [])
    assert.deepEqual(adminProblems(undefined, now), ['用户不存在'])
    assert.deepEqual(adminProblems({ ...ok, role: 'user' }, now), ['不是平台管理员'])
    assert.deepEqual(adminProblems({ ...ok, banned: true }, now), ['已被封禁'])
    assert.deepEqual(
      adminProblems({ ...ok, banned: true, ban_expires: new Date('2026-01-01') }, now),
      [],
    )
    assert.deepEqual(adminProblems({ ...ok, email_verified: false }, now), ['邮箱未验证'])
  })
})

describe('pingMcp', () => {
  const respond =
    (status, body, type = 'application/json') =>
    async () =>
      new Response(body, { status, headers: { 'content-type': type } })
  const pong = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: 'pong' }] },
  })

  it('接受 JSON 与 SSE 形式的 pong', async () => {
    await pingMcp(respond(200, pong), 'https://x/api/admin/mcp', 'xat_t')
    await pingMcp(
      respond(200, `event: message\ndata: ${pong}\n\n`, 'text/event-stream'),
      'https://x',
      't',
    )
  })

  it('HTTP 错误只保留状态码，不带令牌或响应体', async () => {
    const token = 'xat_secret_token_value_should_not_leak'
    await assert.rejects(pingMcp(respond(401, `bad ${token}`), 'https://x', token), (error) => {
      assert.ok(error instanceof McpPingError)
      assert.equal(error.status, 401)
      assert.ok(!error.message.includes(token))
      return true
    })
    await assert.rejects(
      pingMcp(respond(200, '{"jsonrpc":"2.0","id":1,"error":{"code":-32601}}'), 'https://x', 't'),
      /-32601/,
    )
    await assert.rejects(
      pingMcp(
        async () => {
          throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' })
        },
        'https://x',
        't',
      ),
      /ECONNREFUSED/,
    )
  })
})

describe('adminTokenStep 不触达数据库的分支', () => {
  const base = {
    project: 'demo',
    options: { apply: false, days: 90 },
    redact: createRedactor(),
    now: Date.now,
    connectDatabase: () => {
      throw new Error('不应连接数据库')
    },
    log: () => {},
  }
  const store = (entries) => ({
    read: async (service) =>
      service in entries
        ? { ok: true, value: entries[service] }
        : { ok: false, reason: 'missing', message: `没有 ${service}` },
    checkWritable: async () => ({ ok: false, code: 'foreign', message: '不是本命令写入的条目' }),
  })
  const twoEnvTargets = {
    adminMcp: { enabled: true, maxTokenDays: 365 },
    environments: {
      production: { appUrl: 'https://example.com' },
      staging: { appUrl: 'https://staging.example.com' },
    },
  }

  it('钥匙串条目不可写时在连接数据库之前阻塞', async () => {
    const result = await adminTokenStep.run(
      {
        ...base,
        environments: ['production'],
        targets: twoEnvTargets,
        keychain: store({
          'growth-db-demo': 'postgres://app:pw@db.example:5432/prod',
          'growth-admin-email': 'a@example.com',
        }),
      },
      'production',
    )
    assert.equal(result.status, 'blocked')
    assert.match(result.missing[0].how, /不是本命令写入的条目/)
  })

  it('输出数据库主机与库名；两个环境指向同一个库时在连接之前阻塞', async () => {
    const logs = []
    const url = 'postgres://app:secret-pw@DB.example:5432/shared'
    const result = await adminTokenStep.run(
      {
        ...base,
        log: (line) => logs.push(line),
        environments: ['production', 'staging'],
        targets: twoEnvTargets,
        keychain: store({
          'growth-db-demo': url,
          'growth-db-demo-staging': `${url}?sslmode=require`,
          'growth-admin-email': 'a@example.com',
        }),
      },
      'staging',
    )
    assert.equal(result.status, 'blocked')
    assert.match(result.summary, /指向同一个库（db\.example:5432\/shared）/)
    assert.match(logs.join('\n'), /\[staging\] admin-token 数据库：db\.example:5432\/shared/)
    assert.ok(!logs.join('\n').includes('secret-pw'))
    assert.equal(databaseIdentity('postgres://u:p@h/db'), 'h:5432/db')
  })

  it('插件未启用时不适用', async () => {
    const result = await adminTokenStep.run(
      { ...base, targets: { adminMcp: { enabled: false }, environments: {} } },
      'production',
    )
    assert.equal(result.status, 'n/a')
  })

  it('缺少凭据时阻塞，列出条目名和环境变量', async () => {
    const keychain = {
      read: async (service, { envVar } = {}) => ({
        ok: false,
        reason: 'missing',
        message: `没有 ${service}${envVar ? ` ${envVar}` : ''}`,
      }),
    }
    const result = await adminTokenStep.run(
      {
        ...base,
        keychain,
        targets: {
          adminMcp: { enabled: true, maxTokenDays: 365 },
          environments: { staging: { appUrl: 'https://staging.example' } },
        },
      },
      'staging',
    )
    assert.equal(result.status, 'blocked')
    assert.deepEqual(
      result.missing.map((item) => item.item),
      ['growth-db-demo-staging', 'growth-admin-email'],
    )
    assert.match(result.missing[0].how, /GROWTH_DATABASE_URL_STAGING/)
  })

  it('缺少 APP_URL 时阻塞', async () => {
    const result = await adminTokenStep.run(
      {
        ...base,
        targets: { adminMcp: { enabled: true }, environments: { production: { appUrl: '' } } },
      },
      'production',
    )
    assert.equal(result.status, 'blocked')
    assert.match(result.missing[0].how, /--app-url/)
  })
})

describe('issueToken', () => {
  const sql = {
    begin: () => {
      throw new Error('不应访问数据库')
    },
  }
  it('有效期必须在 1..min(365, maxTokenDays) 之间，在访问数据库之前校验', async () => {
    for (const days of [0, 31, 1.5])
      await assert.rejects(
        issueToken(sql, { adminId: 'x', days, now: Date.now(), maxTokenDays: 30 }),
        /1 到 30 天/,
      )
    await assert.rejects(
      issueToken(sql, { adminId: 'x', days: 400, now: Date.now() }),
      /1 到 365 天/,
    )
  })
})

describe('防连错与地址校验', () => {
  it('Neon 的 pooled 与直连主机名视为同一个库', () => {
    assert.equal(
      databaseIdentity('postgres://u:p@ep-abc-123-pooler.ap-southeast-1.aws.neon.tech/neondb'),
      databaseIdentity('postgres://u:p@ep-abc-123.ap-southeast-1.aws.neon.tech/neondb'),
    )
  })

  it('令牌只发往 https 地址（本机除外）', () => {
    assert.match(endpointUrlProblem('http://10.0.0.5'), /https/)
    assert.equal(endpointUrlProblem('http://localhost:3000'), undefined)
    assert.equal(endpointUrlProblem('https://example.com'), undefined)
    assert.match(endpointUrlProblem('not a url'), /有效/)
  })

  it('http 的 APP_URL 只让本步骤阻塞，不读凭据', async () => {
    const result = await adminTokenStep.run(
      {
        project: 'demo',
        options: {},
        targets: {
          adminMcp: { enabled: true },
          environments: { staging: { appUrl: 'http://10.0.0.5' } },
        },
        keychain: {
          read: () => {
            throw new Error('不应读取凭据')
          },
        },
      },
      'staging',
    )
    assert.equal(result.status, 'blocked')
    assert.match(result.summary, /https/)
  })
})
