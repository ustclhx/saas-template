import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { newId } from '../../../packages/shared/src/id.ts'
import { DAY_MS, hashAdminToken } from '../../../plugins/admin-mcp/src/token-core.ts'
import { createRedactor } from '../lib/redact.mjs'
import { runSteps } from '../lib/steps.mjs'
import { run } from '../provision.mjs'
import { adminTokenStep, connectDatabase, keychainNames, TOKEN_NAME } from './admin-token.mjs'

/**
 * add-growth-autoprovision 任务 1.3：admin-token 对本地隔离测试库的集成测试。
 * 连接串与 Vitest 集成测试相同（CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE 为 app 角色，
 * MIGRATION_DATABASE_URL 为 migrator 角色）；未配置时整组跳过，与「CI 不推导本地测试连接串」的约定一致。
 * MCP 端点是假的：按数据库中的令牌状态返回 pong 或 401，可切换为固定失败。
 */

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
// biome-ignore lint/suspicious/noUndeclaredEnvVars: pnpm test:growth:db 直接运行，不经过 Turbo。
const appUrl = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
// biome-ignore lint/suspicious/noUndeclaredEnvVars: 同上。
const migratorUrl = process.env.MIGRATION_DATABASE_URL
const skip =
  !appUrl || !migratorUrl ? '未配置测试数据库连接串（见 docs/02-project-structure.md §5）' : false

const project = `it-${newId().slice(-8)}`
const names = keychainNames(project, 'production')
const endpoint = 'https://growth-it.example/api/admin/mcp'
let sql
let manifestDir
const seeded = []

/**
 * 假钥匙串。failWrites：'before' 写入前失败（未改动）；'verify' 已写入但读回失败（已改动）；
 * failRestore：恢复原值（再次写入或删除）也失败；unwritable：预检报「不是本命令写入的条目」。
 */
function fakeKeychain(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    store,
    failWrites: false,
    failRestore: false,
    unwritable: false,
    readError: false,
    unknownExists: false,
    removed: 0,
    writes: 0,
    async read(service) {
      if (this.readError && service === names.token)
        return {
          ok: false,
          reason: 'error',
          message: `读取钥匙串条目 ${service} 失败（security 退出码 36）`,
        }
      return store.has(service)
        ? { ok: true, value: store.get(service), source: 'keychain' }
        : { ok: false, reason: 'missing', message: `没有 ${service}` }
    },
    async checkWritable(service) {
      return this.unwritable
        ? { ok: false, code: 'foreign', message: `钥匙串条目 ${service} 不是本命令写入的` }
        : { ok: true, exists: this.unknownExists ? undefined : store.has(service) }
    },
    async write(service, value) {
      this.writes += 1
      if (this.writes > 1 && this.failRestore) throw new Error('模拟恢复失败')
      if (this.failWrites === 'before' && this.writes === 1) throw new Error('模拟写入失败')
      store.set(service, value)
      if (this.failWrites === 'verify' && this.writes === 1)
        throw Object.assign(new Error('模拟读回不一致'), { code: 'verify-failed', changed: true })
    },
    async remove(service) {
      this.removed += 1
      if (this.failRestore) throw new Error('模拟删除失败')
      store.delete(service)
    },
  }
}

/** 假 MCP：令牌在库中有效时返回 pong；mode=fail 时返回 500。 */
function fakeMcp() {
  const state = { mode: 'db', calls: 0 }
  state.fetch = async (url, init) => {
    state.calls += 1
    assert.equal(url, endpoint)
    if (state.mode === 'fail') return new Response('boom', { status: 500 })
    const token = init.headers.Authorization.replace('Bearer ', '')
    const [row] = await sql`
      select 1 from admin_api_token
      where token_hash = ${await hashAdminToken(token)} and revoked_at is null and expires_at > now()`
    if (!row) return new Response('unauthorized', { status: 401 })
    return Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'pong' }] },
    })
  }
  return state
}

async function seedUser(overrides = {}) {
  const id = newId()
  const email = `${id}@growth-it.example`
  await sql`
    insert into "user" (id, name, email, email_verified, role, banned)
    values (${id}, 'growth it', ${email}, ${overrides.emailVerified ?? true}, ${overrides.role ?? 'admin'}, false)`
  seeded.push(id)
  return { id, email }
}

function makeCtx({
  admin,
  keychain,
  mcp,
  apply = false,
  rotate = false,
  now = Date.now,
  tokenOps,
}) {
  keychain.store.set(names.database, appUrl)
  keychain.store.set(names.adminEmail, admin.email)
  return {
    root: ROOT,
    project,
    targets: {
      adminMcp: { enabled: true, maxTokenDays: 365 },
      environments: { production: { appUrl: 'https://growth-it.example' } },
    },
    options: { apply, rotate, days: 90 },
    environments: ['production'],
    keychain,
    redact: createRedactor(),
    log: () => {},
    fetch: mcp.fetch,
    now,
    connectDatabase,
    tokenOps,
  }
}

async function runStep(ctx) {
  const results = await runSteps([adminTokenStep], ['admin-token'], ctx)
  return results.get('admin-token')
}

const tokensOf = (adminId) => sql`
  select id, prefix, token_hash, scopes, expires_at, revoked_at from admin_api_token
  where user_id = ${adminId} and name = ${TOKEN_NAME} order by created_at`

const auditsOf = (adminId) => sql`
  select action, target_id, meta from audit_log
  where actor_user_id = ${adminId} and target_type = 'admin_api_token' order by created_at, id`

describe('admin-token 集成', { skip }, () => {
  before(async () => {
    const { assertIsolatedTestDatabase } = await import('../../../packages/db/test-database.ts')
    assertIsolatedTestDatabase({ app: appUrl, migrator: migratorUrl }, 'growth admin-token')
    await (await import('../../../packages/db/test/global-setup.ts')).default()
    sql = connectDatabase(appUrl)
    manifestDir = mkdtempSync(join(tmpdir(), 'growth-it-'))
  })

  after(async () => {
    // 审计只追加，app 角色不能删除；用 migrator 清理本组写入的审计，再删用户（令牌级联删除）
    if (sql && seeded.length) {
      const migrator = connectDatabase(migratorUrl)
      try {
        await migrator`delete from audit_log where actor_user_id in ${migrator(seeded)}`
      } finally {
        await migrator.end({ timeout: 5 })
      }
      await sql`delete from "user" where id in ${sql(seeded)}`
    }
    await sql?.end({ timeout: 5 })
    if (manifestDir) rmSync(manifestDir, { recursive: true, force: true })
  })

  it('首次签发、重复运行无动作、--rotate 轮换', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()

    const plan = await runStep(makeCtx({ admin, keychain, mcp }))
    assert.equal(plan.status, 'planned')
    assert.equal((await tokensOf(admin.id)).length, 0, '计划模式不写令牌表')
    assert.equal((await auditsOf(admin.id)).length, 0, '计划模式不写审计')

    const done = await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    assert.equal(done.status, 'done', done.summary)
    const token = keychain.store.get(names.token)
    const [row] = await tokensOf(admin.id)
    assert.equal(row.token_hash, await hashAdminToken(token))
    assert.deepEqual(row.scopes, ['admin:read'])
    assert.ok(Math.abs(row.expires_at.getTime() - (Date.now() + 90 * DAY_MS)) < 60_000)
    assert.equal(done.manifest.production.adminMcp.tokenPrefix, row.prefix)
    assert.equal(done.manifest.production.adminMcp.keychain, `growth-admin-mcp-${project}`)

    const [audit] = await auditsOf(admin.id)
    assert.equal(audit.action, 'admin.api_token.create')
    assert.equal(audit.target_id, row.id)
    assert.deepEqual(audit.meta, {
      name: TOKEN_NAME,
      prefix: row.prefix,
      scopes: ['admin:read'],
      expiresAt: row.expires_at.toISOString(),
      via: 'cli',
    })
    const metaText = JSON.stringify(audit.meta)
    assert.ok(
      !metaText.includes(token) && !metaText.includes(row.token_hash),
      '审计不含令牌值与哈希',
    )
    assert.ok(!JSON.stringify(done).includes(token), '结果中不含令牌')

    const again = await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    assert.equal(again.status, 'ok', again.summary)
    assert.equal((await tokensOf(admin.id)).length, 1)

    const rotated = await runStep(makeCtx({ admin, keychain, mcp, apply: true, rotate: true }))
    assert.equal(rotated.status, 'done', rotated.summary)
    const after = await tokensOf(admin.id)
    assert.equal(after.length, 2)
    assert.ok(after[0].revoked_at, '旧令牌已吊销')
    assert.equal(after[1].revoked_at, null)
    assert.notEqual(keychain.store.get(names.token), token)
    const audits = await auditsOf(admin.id)
    assert.deepEqual(
      audits.map((item) => item.action),
      ['admin.api_token.create', 'admin.api_token.create', 'admin.api_token.revoke'],
    )
    assert.deepEqual(audits[2].meta, { via: 'cli' })
  })

  it('距到期不足 14 天时计划轮换', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    const later = Date.now() + 80 * DAY_MS
    const plan = await runStep(makeCtx({ admin, keychain, mcp, now: () => later }))
    assert.equal(plan.status, 'planned')
    assert.match(plan.summary, /不足 14 天/)
  })

  it('ping 失败时回滚新令牌，旧令牌与钥匙串不变', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    const oldToken = keychain.store.get(names.token)

    mcp.mode = 'fail'
    const result = await runStep(makeCtx({ admin, keychain, mcp, apply: true, rotate: true }))
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /已吊销新令牌/)
    assert.equal(keychain.store.get(names.token), oldToken)
    const rows = await tokensOf(admin.id)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].revoked_at, null, '旧令牌仍有效')
    assert.ok(rows[1].revoked_at, '新令牌已回滚')
    const audits = await auditsOf(admin.id)
    assert.deepEqual(audits.at(-1).meta, { via: 'cli', reason: 'rollback' })
  })

  it('钥匙串写入失败时回滚新令牌', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    keychain.failWrites = 'before'
    const result = await runStep(makeCtx({ admin, keychain, mcp: fakeMcp(), apply: true }))
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /写入钥匙串失败/)
    const rows = await tokensOf(admin.id)
    assert.equal(rows.length, 1)
    assert.ok(rows[0].revoked_at)
    assert.equal(keychain.store.has(names.token), false)
  })

  it('非管理员或邮箱未验证时阻塞，不写库', async () => {
    for (const overrides of [{ role: 'user' }, { emailVerified: false }]) {
      const admin = await seedUser(overrides)
      const result = await runStep(
        makeCtx({ admin, keychain: fakeKeychain(), mcp: fakeMcp(), apply: true }),
      )
      assert.equal(result.status, 'blocked')
      assert.equal((await tokensOf(admin.id)).length, 0)
    }
  })

  it('--days 超过 maxTokenDays 时报参数错误', async () => {
    const err = []
    const code = await run(['--env', 'production', '--days', '31', '--manifest-dir', manifestDir], {
      root: ROOT,
      targets: {
        template: null,
        adminMcp: { enabled: true, maxTokenDays: 30 },
        environments: { production: { appUrl: 'https://growth-it.example' } },
      },
      env: { GROWTH_PROJECT: project },
      keychain: fakeKeychain(),
      stdout: () => {},
      stderr: (text) => err.push(text),
    })
    assert.equal(code, 2)
    assert.match(err.join('\n'), /不能超过 30/)
  })

  it('钥匙串已写入但读回失败：吊销新令牌并写回原值', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    const oldToken = keychain.store.get(names.token)
    keychain.writes = 0
    keychain.failWrites = 'verify'
    const result = await runStep(makeCtx({ admin, keychain, mcp, apply: true, rotate: true }))
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /钥匙串已恢复原值/)
    assert.equal(keychain.store.get(names.token), oldToken)
    const rows = await tokensOf(admin.id)
    assert.equal(rows[0].revoked_at, null, '旧令牌仍有效')
    assert.ok(rows[1].revoked_at, '新令牌已吊销')
  })

  it('读回失败且恢复也失败：摘要说明钥匙串已变并给出原令牌前缀', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    const oldPrefix = keychain.store.get(names.token).slice(0, 12)
    keychain.writes = 0
    keychain.failWrites = 'verify'
    keychain.failRestore = true
    const result = await runStep(makeCtx({ admin, keychain, mcp, apply: true, rotate: true }))
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /已被改动且无法恢复/)
    assert.ok(result.summary.includes(oldPrefix))
  })

  it('首次签发时读回失败：删除写入的条目', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    keychain.failWrites = 'verify'
    const result = await runStep(makeCtx({ admin, keychain, mcp: fakeMcp(), apply: true }))
    assert.equal(result.status, 'failed')
    assert.equal(keychain.store.has(names.token), false)
  })

  it('钥匙串条目不可写时在签发前阻塞（计划与执行模式都不写库）', async () => {
    const admin = await seedUser()
    for (const apply of [false, true]) {
      const keychain = fakeKeychain()
      keychain.unwritable = true
      const result = await runStep(makeCtx({ admin, keychain, mcp: fakeMcp(), apply }))
      assert.equal(result.status, 'blocked')
      assert.match(result.missing[0].how, /不是本命令写入的/)
    }
    assert.equal((await tokensOf(admin.id)).length, 0)
    assert.equal((await auditsOf(admin.id)).length, 0)
  })

  it('钥匙串中的令牌属于其他管理员：签发新令牌后吊销它', async () => {
    const other = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin: other, keychain, mcp, apply: true }))
    const [otherToken] = await tokensOf(other.id)

    const admin = await seedUser()
    const plan = await runStep(makeCtx({ admin, keychain, mcp }))
    assert.equal(plan.status, 'planned')
    assert.ok(plan.actions.some((action) => action.includes(otherToken.prefix)))

    const done = await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    assert.equal(done.status, 'done', done.summary)
    const [after] = await tokensOf(other.id)
    assert.ok(after.revoked_at, '其他管理员的旧令牌已吊销')
    const audit = (await auditsOf(admin.id)).find((item) => item.target_id === otherToken.id)
    assert.deepEqual(audit.meta, { via: 'cli', reason: 'replaced-in-keychain' })
  })

  it('吊销其他管理员的旧令牌失败时提示去后台吊销该前缀', async () => {
    const other = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin: other, keychain, mcp, apply: true }))
    const [otherToken] = await tokensOf(other.id)
    const admin = await seedUser()
    const result = await runStep(
      makeCtx({
        admin,
        keychain,
        mcp,
        apply: true,
        tokenOps: {
          revokeReplacedToken: async () => {
            throw new Error('模拟失败')
          },
        },
      }),
    )
    assert.equal(result.status, 'failed')
    assert.ok(result.summary.includes(`请在后台吊销前缀 ${otherToken.prefix}`))
  })

  it('吊销旧令牌失败：新令牌已可用，报 failed，再次运行补吊销', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    let calls = 0
    const failing = {
      revokeTokens: async (...args) => {
        calls += 1
        throw new Error(`模拟失败 ${calls} ${args.length}`)
      },
    }
    const result = await runStep(
      makeCtx({ admin, keychain, mcp, apply: true, rotate: true, tokenOps: failing }),
    )
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /已可用并写入钥匙串/)
    assert.equal((await tokensOf(admin.id)).filter((row) => !row.revoked_at).length, 2)

    const again = await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    assert.equal(again.status, 'done', again.summary)
    assert.match(again.summary, /残留的旧令牌/)
    assert.equal((await tokensOf(admin.id)).filter((row) => !row.revoked_at).length, 1)
  })

  it('回滚时吊销新令牌也失败：提示去后台吊销', async () => {
    const admin = await seedUser()
    const mcp = fakeMcp()
    mcp.mode = 'fail'
    const result = await runStep(
      makeCtx({
        admin,
        keychain: fakeKeychain(),
        mcp,
        apply: true,
        tokenOps: {
          revokeTokens: async () => {
            throw new Error('模拟失败')
          },
        },
      }),
    )
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /回滚吊销失败，请在后台/)
  })

  it('现有令牌被端点 401 拒绝时轮换', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    const oldToken = keychain.store.get(names.token)
    // 端点拒绝旧令牌（例如部署环境与数据库不一致），新令牌照常验证
    const denyOld = async (url, init) =>
      init.headers.Authorization === `Bearer ${oldToken}`
        ? new Response('unauthorized', { status: 401 })
        : mcp.fetch(url, init)
    const plan = await runStep({ ...makeCtx({ admin, keychain, mcp }), fetch: denyOld })
    assert.equal(plan.status, 'planned')
    assert.match(plan.summary, /HTTP 401/)
    const done = await runStep({
      ...makeCtx({ admin, keychain, mcp, apply: true }),
      fetch: denyOld,
    })
    assert.equal(done.status, 'done', done.summary)
    assert.notEqual(keychain.store.get(names.token), oldToken)
    const rows = await tokensOf(admin.id)
    assert.ok(rows[0].revoked_at, '旧令牌已吊销')
  })

  it('封禁的管理员阻塞，不写库', async () => {
    const admin = await seedUser()
    await sql`update "user" set banned = true where id = ${admin.id}`
    const result = await runStep(
      makeCtx({ admin, keychain: fakeKeychain(), mcp: fakeMcp(), apply: true }),
    )
    assert.equal(result.status, 'blocked')
    assert.match(result.summary, /已被封禁/)
    assert.equal((await tokensOf(admin.id)).length, 0)
  })

  it('production 与 staging 指向同一个库时阻塞', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const ctx = makeCtx({ admin, keychain, mcp: fakeMcp(), apply: true })
    keychain.store.set(keychainNames(project, 'staging').database, appUrl)
    ctx.environments = ['production', 'staging']
    ctx.targets.environments.staging = { appUrl: 'https://growth-it-staging.example' }
    const result = await runStep(ctx)
    assert.equal(result.status, 'blocked')
    assert.match(result.summary, /指向同一个库/)
    assert.equal((await tokensOf(admin.id)).length, 0)
  })

  it('条目存在但读取失败：阻塞，不签发、不删除、不覆盖', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    const mcp = fakeMcp()
    await runStep(makeCtx({ admin, keychain, mcp, apply: true }))
    const token = keychain.store.get(names.token)
    keychain.readError = true
    keychain.writes = 0
    for (const apply of [false, true]) {
      const result = await runStep(makeCtx({ admin, keychain, mcp, apply, rotate: true }))
      assert.equal(result.status, 'blocked')
      assert.match(result.missing[0].how, /退出码 36/)
    }
    assert.equal((await tokensOf(admin.id)).length, 1, '没有签发新令牌')
    assert.equal(keychain.writes, 0)
    assert.equal(keychain.removed, 0)
    assert.equal(keychain.store.get(names.token), token)
  })

  it('签发前无法确认条目是否存在时，回滚不删除条目', async () => {
    const admin = await seedUser()
    const keychain = fakeKeychain()
    keychain.unknownExists = true
    keychain.failWrites = 'verify'
    const result = await runStep(makeCtx({ admin, keychain, mcp: fakeMcp(), apply: true }))
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /无法确认原来是否有该条目，未删除/)
    assert.equal(keychain.removed, 0)
  })
})
