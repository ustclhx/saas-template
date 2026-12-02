import { createRequire } from 'node:module'
import { newId } from '../../../packages/shared/src/id.ts'
import {
  adminTokenPrefix,
  DAY_MS,
  generateAdminToken,
  hashAdminToken,
} from '../../../plugins/admin-mcp/src/token-core.ts'
import { notApplicable, STATUS } from '../lib/steps.mjs'

/**
 * add-growth-autoprovision 决策 4：命令行为引导管理员签发只含 admin:read 的 MCP 令牌。
 *
 * 计划模式只读：核对管理员、按钥匙串中现有令牌的哈希查询状态、对 MCP 端点调用 ping。
 * --apply：签发（事务 + 审计）→ 新令牌 ping → 写钥匙串并读回 → 吊销旧的 growth-bot 令牌（事务 + 审计）。
 * ping 或钥匙串失败时立即吊销刚签发的新令牌，旧令牌与钥匙串保持原样。
 */

export const TOKEN_NAME = 'growth-bot'
export const TOKEN_SCOPES = ['admin:read']
/** 距到期不足这么多天时轮换。 */
export const ROTATE_BEFORE_DAYS = 14

const require = createRequire(new URL('../../../packages/db/package.json', import.meta.url))

/** 用 db 工作区的 postgres 驱动直连（沿用 scripts/production/migrate.mjs 的方式）。 */
export function connectDatabase(url) {
  const postgres = require('postgres')
  return postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 15 })
}

const suffix = (environment) => (environment === 'staging' ? '-staging' : '')

export const keychainNames = (project, environment) => ({
  token: `growth-admin-mcp-${project}${suffix(environment)}`,
  database: `growth-db-${project}${suffix(environment)}`,
  adminEmail: 'growth-admin-email',
})

/** 环境变量覆盖：production 用 GROWTH_DATABASE_URL，staging 用 GROWTH_DATABASE_URL_STAGING。 */
export const databaseEnvVar = (environment) =>
  environment === 'staging' ? 'GROWTH_DATABASE_URL_STAGING' : 'GROWTH_DATABASE_URL'

const isPlatformAdmin = (role) => (role ?? '').split(',').some((item) => item.trim() === 'admin')

/** 与后台 isActiveAdmin 一致，另外要求邮箱已验证。返回不满足的条件。 */
export function adminProblems(row, now) {
  if (!row) return ['用户不存在']
  const problems = []
  if (!isPlatformAdmin(row.role)) problems.push('不是平台管理员')
  if (row.banned === true && (row.ban_expires === null || row.ban_expires > now))
    problems.push('已被封禁')
  if (!row.email_verified) problems.push('邮箱未验证')
  return problems
}

export class McpPingError extends Error {
  constructor(status, reason) {
    super(status ? `MCP ping 返回 HTTP ${status}` : `MCP ping 失败：${reason}`)
    this.name = 'McpPingError'
    this.status = status
  }
}

/** 取 JSON 或 SSE（data: 行）中的 JSON-RPC 响应。 */
function parseRpcBody(text) {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return JSON.parse(trimmed)
  const data = trimmed
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .at(-1)
  return data ? JSON.parse(data) : null
}

/** 对 MCP 端点调用 tools/call ping，期望 pong。HTTP 错误只保留状态码。 */
export async function pingMcp(fetchImpl, endpoint, token) {
  let response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ping', arguments: {} },
      }),
    })
  } catch (error) {
    throw new McpPingError(undefined, error?.code ?? error?.name ?? '网络错误')
  }
  if (!response.ok) throw new McpPingError(response.status)
  let body
  try {
    body = parseRpcBody(await response.text())
  } catch {
    throw new McpPingError(undefined, '响应不是 JSON-RPC')
  }
  const text = body?.result?.content?.find?.((item) => item.type === 'text')?.text
  if (text !== 'pong')
    throw new McpPingError(undefined, body?.error ? `错误码 ${body.error.code}` : '没有返回 pong')
}

async function findAdmin(sql, email) {
  const [row] = await sql`
    select id, role, banned, ban_expires, email_verified from "user"
    where lower(email) = lower(${email})`
  return row
}

async function insertAudit(sql, { adminId, action, tokenId, meta }) {
  await sql`
    insert into audit_log (id, actor_user_id, action, target_type, target_id, ip, meta)
    values (${newId()}, ${adminId}, ${action}, 'admin_api_token', ${tokenId}, null, ${sql.json(meta)})`
}

/** 单事务：锁定并复核管理员 → 插入令牌 → 写审计（meta 不含令牌值与哈希）。 */
export async function issueToken(sql, { adminId, days, now }) {
  const token = generateAdminToken()
  const tokenHash = await hashAdminToken(token)
  const expiresAt = new Date(now + days * DAY_MS)
  const metadata = await sql.begin(async (tx) => {
    const [admin] = await tx`
      select id, role, banned, ban_expires, email_verified from "user" where id = ${adminId} for update`
    const problems = adminProblems(admin, new Date(now))
    if (problems.length) throw new Error(`引导管理员不再满足条件：${problems.join('、')}`)
    const [row] = await tx`
      insert into admin_api_token (id, user_id, name, prefix, token_hash, scopes, expires_at)
      values (${newId()}, ${adminId}, ${TOKEN_NAME}, ${adminTokenPrefix(token)}, ${tokenHash},
              ${TOKEN_SCOPES}, ${expiresAt})
      returning id, prefix, expires_at`
    await insertAudit(tx, {
      adminId,
      action: 'admin.api_token.create',
      tokenId: row.id,
      meta: {
        name: TOKEN_NAME,
        prefix: row.prefix,
        scopes: TOKEN_SCOPES,
        expiresAt: row.expires_at.toISOString(),
        via: 'cli',
      },
    })
    return row
  })
  return { token, id: metadata.id, prefix: metadata.prefix, expiresAt: metadata.expires_at }
}

/** 单事务吊销若干令牌，每个写一条审计；已吊销的跳过。返回实际吊销的 id。 */
export async function revokeTokens(sql, { adminId, ids, reason }) {
  if (ids.length === 0) return []
  return sql.begin(async (tx) => {
    const revoked = []
    for (const id of ids) {
      const [row] = await tx`
        update admin_api_token set revoked_at = now()
        where id = ${id} and user_id = ${adminId} and revoked_at is null
        returning id`
      if (!row) continue
      await insertAudit(tx, {
        adminId,
        action: 'admin.api_token.revoke',
        tokenId: id,
        meta: reason ? { via: 'cli', reason } : { via: 'cli' },
      })
      revoked.push(id)
    }
    return revoked
  })
}

function manifestEntry(endpoint, keychain, token) {
  return {
    adminMcp: {
      endpoint,
      keychain,
      scopes: TOKEN_SCOPES,
      tokenPrefix: token.prefix,
      expiresAt: new Date(token.expiresAt).toISOString(),
    },
  }
}

/** 读取凭据；缺失项汇总到 missing。 */
async function readCredentials(ctx, environment, names) {
  const missing = []
  const database = await ctx.keychain.read(names.database, { envVar: databaseEnvVar(environment) })
  if (database.ok) {
    // 驱动的错误信息可能带出连接串的片段；密码单独登记，整串已由钥匙串封装登记
    try {
      ctx.redact.add(decodeURIComponent(new URL(database.value).password))
    } catch {}
  }
  if (!database.ok)
    missing.push({
      item: names.database,
      how: `${database.message}。内容为目标环境 app 角色的非 pooled 直连串，见 docs/runbooks/growth-provision.md`,
    })
  const email = await ctx.keychain.read(names.adminEmail, { envVar: 'GROWTH_ADMIN_EMAIL' })
  if (!email.ok)
    missing.push({ item: names.adminEmail, how: `${email.message}。内容为引导管理员邮箱` })
  const token = await ctx.keychain.read(names.token)
  if (!token.ok && token.reason !== 'missing')
    missing.push({ item: names.token, how: token.message })
  return {
    missing,
    databaseUrl: database.ok ? database.value : undefined,
    adminEmail: email.ok ? email.value : undefined,
    existingToken: token.ok ? token.value : undefined,
  }
}

export const adminTokenStep = {
  id: 'admin-token',
  label: '管理员 MCP 只读令牌',
  scope: 'env',
  async run(ctx, environment) {
    if (!ctx.targets.adminMcp.enabled)
      return notApplicable('template.config.ts 未启用 admin-mcp 插件')
    const target = ctx.targets.environments[environment]
    if (!target?.appUrl)
      return {
        status: STATUS.blocked,
        summary: '缺少站点地址',
        missing: [
          {
            item: `apps/web/wrangler.jsonc env.${environment}.vars.APP_URL`,
            how: 'selfhost 用 --app-url 传入',
          },
        ],
      }
    const endpoint = `${target.appUrl}/api/admin/mcp`
    const names = keychainNames(ctx.project, environment)
    const credentials = await readCredentials(ctx, environment, names)
    if (credentials.missing.length > 0)
      return { status: STATUS.blocked, summary: '缺少凭据', missing: credentials.missing }

    const now = ctx.now()
    const days = ctx.options.days
    const sql = ctx.connectDatabase(credentials.databaseUrl)
    try {
      const admin = await findAdmin(sql, credentials.adminEmail)
      const problems = adminProblems(admin, new Date(now))
      if (problems.length > 0)
        return {
          status: STATUS.blocked,
          summary: `growth-admin-email 指定的用户不能签发令牌：${problems.join('、')}`,
          missing: [
            {
              item: names.adminEmail,
              how: '改为一个已验证邮箱、未封禁的平台管理员；命令不会提升任何人的权限',
            },
          ],
        }

      let current
      if (credentials.existingToken) {
        const hash = await hashAdminToken(credentials.existingToken)
        ;[current] = await sql`
          select id, user_id, prefix, expires_at, revoked_at from admin_api_token where token_hash = ${hash}`
      }
      const active = await sql`
        select id, prefix from admin_api_token
        where user_id = ${admin.id} and name = ${TOKEN_NAME} and revoked_at is null
        order by created_at`

      // 判定现有令牌是否可继续使用
      let reason
      if (!credentials.existingToken) reason = `钥匙串中没有 ${names.token}`
      else if (!current) reason = '钥匙串中的令牌在数据库中不存在'
      else if (current.user_id !== admin.id) reason = '钥匙串中的令牌不属于引导管理员'
      else if (current.revoked_at) reason = '现有令牌已吊销'
      else if (current.expires_at.getTime() <= now) reason = '现有令牌已过期'
      else if (current.expires_at.getTime() - now < ROTATE_BEFORE_DAYS * DAY_MS)
        reason = `现有令牌距到期不足 ${ROTATE_BEFORE_DAYS} 天`
      else if (ctx.options.rotate) reason = '指定了 --rotate'

      if (!reason) {
        try {
          await pingMcp(ctx.fetch, endpoint, credentials.existingToken)
        } catch (error) {
          if (error.status === 404)
            return {
              status: STATUS.blocked,
              summary: `${endpoint} 返回 404：已部署的版本没有启用 admin-mcp`,
            }
          if (error.status === 401 || error.status === 403)
            reason = `现有令牌被端点拒绝（HTTP ${error.status}）`
          else return { status: STATUS.failed, summary: error.message }
        }
      }

      const stale = active.filter((row) => !reason && row.id !== current?.id)
      if (!reason && stale.length === 0)
        return {
          status: STATUS.ok,
          summary: `令牌 ${current.prefix}… 有效至 ${current.expires_at.toISOString().slice(0, 10)}`,
          manifest: manifestEntry(endpoint, names.token, {
            prefix: current.prefix,
            expiresAt: current.expires_at,
          }),
        }

      // 现有令牌可用、只剩残留旧令牌未吊销（上次第 4 步失败）
      if (!reason) {
        const actions = stale.map((row) => `吊销残留的旧令牌 ${row.prefix}…`)
        const manifest = manifestEntry(endpoint, names.token, {
          prefix: current.prefix,
          expiresAt: current.expires_at,
        })
        if (!ctx.options.apply)
          return { status: STATUS.planned, summary: '有残留的旧令牌', actions, manifest }
        await revokeTokens(sql, { adminId: admin.id, ids: stale.map((row) => row.id) })
        return {
          status: STATUS.done,
          summary: `已吊销 ${stale.length} 个残留的旧令牌`,
          actions,
          manifest,
        }
      }

      const actions = [
        `签发 ${TOKEN_NAME} 令牌（${TOKEN_SCOPES.join(', ')}，${days} 天）并写审计`,
        `用新令牌调用 ${endpoint} 的 ping`,
        `写入钥匙串 ${names.token}`,
        ...active.map((row) => `吊销旧令牌 ${row.prefix}…`),
      ]
      if (!ctx.options.apply) return { status: STATUS.planned, summary: reason, actions }

      const issued = await issueToken(sql, { adminId: admin.id, days, now })
      ctx.redact.add(issued.token)
      const rollback = async (message) => {
        try {
          await revokeTokens(sql, { adminId: admin.id, ids: [issued.id], reason: 'rollback' })
        } catch {
          return {
            status: STATUS.failed,
            summary: `${message}；新令牌 ${issued.prefix}… 回滚吊销也失败，请在后台手工吊销`,
            actions,
          }
        }
        return {
          status: STATUS.failed,
          summary: `${message}；已吊销新令牌 ${issued.prefix}…，旧令牌与钥匙串未改动`,
          actions,
        }
      }
      try {
        await pingMcp(ctx.fetch, endpoint, issued.token)
      } catch (error) {
        return rollback(`新令牌 ping 失败（${error.message}）`)
      }
      try {
        await ctx.keychain.write(names.token, issued.token)
      } catch (error) {
        return rollback(`写入钥匙串失败（${error.message}）`)
      }
      const manifest = manifestEntry(endpoint, names.token, issued)
      try {
        await revokeTokens(sql, {
          adminId: admin.id,
          ids: active.map((row) => row.id).filter((id) => id !== issued.id),
        })
      } catch {
        return {
          status: STATUS.failed,
          summary: `新令牌 ${issued.prefix}… 已可用并写入钥匙串，但吊销旧令牌失败；再次运行会继续吊销`,
          actions,
          manifest,
        }
      }
      return {
        status: STATUS.done,
        summary: `${reason}；已签发 ${issued.prefix}…`,
        actions,
        manifest,
      }
    } finally {
      await sql.end({ timeout: 5 })
    }
  },
}
