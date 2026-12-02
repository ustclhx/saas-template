import {
  CloudflareApiError,
  createCloudflareDnsApi,
  waitForDnsRecord,
} from '../../deploy/cloudflare-api.mjs'
import { STATUS } from '../lib/steps.mjs'

/**
 * add-growth-autoprovision 任务 4.2：Cloudflare DNS 凭据（内部步骤，被 gsc / bing 软依赖）。
 *
 * 读取钥匙串 cloudflare-api-token（环境变量 GROWTH_CLOUDFLARE_API_TOKEN 覆盖；不用 CLOUDFLARE_API_TOKEN，
 * 以免误读 wrangler 部署用的同名变量），调用 /user/tokens/verify 校验。可用时把只暴露白名单操作的客户端放到
 * ctx.cloudflareDns 上，供 gsc / bing 在需要写 DNS 时使用；令牌只在客户端闭包中，不进结果、输出或清单。
 * 令牌由主人提供，权限多于所需（决策 11），边界由 scripts/deploy/cloudflare-api.mjs 的 DNS 白名单守住。
 */

export const CLOUDFLARE_TOKEN_ITEM = 'cloudflare-api-token'
export const CLOUDFLARE_TOKEN_ENV = 'GROWTH_CLOUDFLARE_API_TOKEN'

/**
 * gsc / bing 的某个域名需要写 DNS 但客户端不可用时的结果，状态跟随 cloudflare-dns：
 * cloudflare-dns failed（令牌失效、网络错误）时报 failed，blocked（缺令牌）时报 blocked。
 */
export function dnsUnavailable(ctx, host) {
  const result = ctx.results?.get('cloudflare-dns')
  const reason = result ? result.summary : '未运行 cloudflare-dns'
  if (result?.status === STATUS.failed)
    return {
      status: STATUS.failed,
      summary: `${host} 需要写 DNS 验证记录，但 Cloudflare 凭据校验失败（${reason}）`,
    }
  return {
    status: STATUS.blocked,
    summary: `${host} 需要 DNS 验证`,
    missing: [
      {
        item: CLOUDFLARE_TOKEN_ITEM,
        how: `需要写 DNS 验证记录，但 Cloudflare 凭据不可用（${reason}）。钥匙串条目 ${CLOUDFLARE_TOKEN_ITEM} 或环境变量 ${CLOUDFLARE_TOKEN_ENV}，令牌至少需要 Zone Read 与 DNS Write`,
      },
    ],
  }
}

/** zone 未激活（名称服务器尚未切到 Cloudflare 等）时，新增的记录不会对外生效：直接阻塞，不写记录、不等 DoH。 */
export function inactiveZone(zone, host) {
  if (zone.status === 'active') return null
  return {
    status: STATUS.blocked,
    summary: `${host} 所在的 Cloudflare zone ${zone.name} 状态为 ${zone.status ?? '未知'}，未激活`,
    missing: [
      {
        item: `Cloudflare zone ${zone.name}`,
        how: '在 Cloudflare 完成该 zone 的接入（把域名的名称服务器切到 Cloudflare，状态变为 active）后重新运行',
      },
    ],
  }
}

export const cloudflareDnsStep = {
  id: 'cloudflare-dns',
  label: 'Cloudflare DNS 凭据',
  scope: 'production',
  internal: true,
  async run(ctx) {
    ctx.cloudflareDns = undefined
    const token = await ctx.keychain.read(CLOUDFLARE_TOKEN_ITEM, { envVar: CLOUDFLARE_TOKEN_ENV })
    if (!token.ok)
      return {
        status: STATUS.blocked,
        summary: '缺少 Cloudflare API 令牌',
        missing: [
          {
            item: CLOUDFLARE_TOKEN_ITEM,
            how: `${token.message}。内容为 Cloudflare API 令牌，至少需要 Zone Read 与 DNS Write，见 docs/runbooks/growth-provision.md`,
          },
        ],
      }
    const create = ctx.createCloudflareDnsApi ?? createCloudflareDnsApi
    const api = create({ token: token.value, fetch: ctx.fetch })
    let verified
    try {
      verified = await api.verifyToken()
    } catch (error) {
      const message =
        error instanceof CloudflareApiError ? error.message : '校验 Cloudflare 令牌失败'
      return { status: STATUS.failed, summary: ctx.redact.apply(message) }
    }
    if (verified.status !== 'active')
      return {
        status: STATUS.failed,
        summary: `Cloudflare 令牌状态为 ${verified.status}，不可用`,
      }
    ctx.cloudflareDns = api
    return { status: STATUS.ok, summary: '令牌有效' }
  },
}

/**
 * gsc / bing 共用：在 zone 中只新增一条验证记录（已有同值时不重复），再等 DoH 可见。
 * @returns {Promise<{ created: boolean, visible: boolean }>}
 */
export async function addVerificationRecord(ctx, zone, { type, name, value }) {
  const { created } = await ctx.cloudflareDns.ensureRecord(zone, { type, name, value })
  const wait = await (ctx.waitForDnsRecord ?? waitForDnsRecord)({
    name,
    type,
    value,
    fetch: ctx.fetch,
    now: ctx.now,
    sleep: ctx.sleep,
  })
  return { created, visible: wait.visible }
}
