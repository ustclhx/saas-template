/**
 * add-deploy-autoprovision 1.3：部署资源解析使用的 Cloudflare REST API 客户端（design 决策 5）。
 * 只覆盖 KV、R2、Queues、Hyperdrive 的列表与创建；列表翻完全部分页后由调用方按名称精确匹配。
 * 错误只保留 HTTP 状态与 Cloudflare 错误码，不回显响应正文、请求体或连接串。
 *
 * 接口与权限名核对自官方 API 参考（2026-11-25，分页规则复核于 2027-01-02）：
 * - KV：https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/methods/list/ 、…/create/
 *   page / per_page ≤ 1000，result 为数组（id、title）；result_info 与其中各字段可选；同名 title 创建返回 400。
 * - R2：https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/list/ 、…/create/
 *   只按游标翻页，per_page ≤ 1000；result_info 与其中的 total_count 必有，cursor 用来取下一页，末页没有。
 *   total_count 是最终一致的，不拿来核对条数。
 *   result 为 { buckets: [{ name, … }] }，桶没有单独的 ID。
 * - Queues：https://developers.cloudflare.com/api/resources/queues/methods/list/ 、…/create/
 *   page / per_page ≤ 500，result 为数组（queue_id、queue_name）；result_info 与其中各字段可选。
 * - Hyperdrive：https://developers.cloudflare.com/api/resources/hyperdrive/subresources/configs/methods/list/ 、…/create/
 *   page / per_page ≤ 100，result 为数组（id、name）；result_info 与其中各字段可选；创建体为 name、origin、caching。
 * - Worker 部署（发布后核对，只读）：https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/deployments/methods/list/
 *   GET /workers/scripts/{script_name}/deployments，result.deployments 第一项是当前承接流量的部署，
 *   其 versions 为 [{ version_id, percentage }]；Workers Scripts Read 或 Write 均可读取（核对于 2026-12-18）。
 *
 * 前置 Worker 发布用到的只读接口（核对于 2026-12-24；除注明外 Workers Scripts Read 或 Write 即可）：
 * - 自定义域名归属：https://developers.cloudflare.com/api/workers/domains/methods/list/
 *   GET /workers/domains?hostname= 或 ?service=，result 为数组（hostname、service、zone_id、enabled）。
 *   分页信息只有 page、per_page、count、total_count，没有 total_pages；不写 per_page 时第二页起按每页 1 条算
 *   （用真实返回核对于 2026-12-28）。所以写明 per_page、只读一页，条数对不上就停。
 * - Worker 详情：https://developers.cloudflare.com/api/workers/methods/get/
 *   GET /workers/workers/{名称}，subdomain.enabled / previews_enabled 为两种公开地址；Worker 不存在时返回 404。
 * - 版本详情：https://developers.cloudflare.com/api/workers/versions/methods/get/
 *   GET /workers/workers/{名称}/versions/{版本 ID}，placement 为该版本的运行位置，没有设置时不返回该字段。
 *   bindings 为该版本的绑定（type、name），密钥只有名称、不返回值；接口里它是可选字段（核对于 2026-12-28）。
 *   以上两项代替官方已标为停用的 /workers/scripts/{名称}/subdomain 与 /settings。
 * - 密钥名称：https://developers.cloudflare.com/api/workers/secrets/methods/list/ （核对于 2026-12-25）
 *   GET /workers/scripts/{名称}/secrets，result 为数组（name、type），不分页，不返回值；Worker 不存在时返回 404。
 * - Zone 路由：https://developers.cloudflare.com/api/workers/routes/methods/list/
 *   GET /zones/{zone_id}/workers/routes，result 为数组（pattern、script）；需要该 Zone 的 Workers Routes Read 或 Write。
 *   路由优先于同名的自定义域名：https://developers.cloudflare.com/workers/configuration/routing/routes/
 * - Hyperdrive 详情：https://developers.cloudflare.com/api/hyperdrive/methods/get/
 *   GET /hyperdrive/configs/{id}，origin.host 为数据库主机，经 Workers VPC 连接时没有 host、只有 service_id；需要 Hyperdrive Read。
 * - Zone 与 DNS 记录：https://developers.cloudflare.com/api/zones/methods/list/ 、https://developers.cloudflare.com/api/dns/records/methods/list/
 *   GET /zones?name=&account.id=&status=active、GET /zones/{zone_id}/dns_records?name.exact=；需要 Zone Read、DNS Read。
 *
 * 读取一律严格：正文断开、空正文、缺 result、类型不对或分页不完整都算读取失败，只有合法的空数组才算「没有」。
 * 只读 GET 没收到响应时最多共发 READ_ATTEMPTS 次；收到任何 HTTP 响应都不重发，写请求只发一次。
 * 这里说的是本文件自己的重发，不包括 Node 自带请求层在底层做的。
 */

const API_BASE = 'https://api.cloudflare.com/client/v4'
/** 防止异常分页信息造成死循环；单账号的资源数量远低于此上限。 */
const MAX_PAGES = 200
/** Zone 与 DNS 列表不传 per_page 时每页至少这么多条；满一页又没有分页信息时不能当成读完。 */
const DEFAULT_PER_PAGE = 20
/** 单个主机名或单个 Worker 的自定义域名一次读完；超过就停下，不翻页。 */
const DOMAINS_PER_PAGE = 100
/** 只读请求每次发送的时限（含读正文） */
export const DEPLOYMENT_TIMEOUT_MS = 15_000
/** 只读请求没收到响应时最多共发几次，以及两次之间等多久 */
const READ_ATTEMPTS = 3
const RETRY_DELAY_MS = 1_000
/** 说明没收到响应、可以重发的错误码；其他错误（如参数不对、被重定向）重发也不会好 */
const DROPPED_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
])

/** 各资源读取 / 创建所需的令牌权限（官方 API 参考的 Token permissions，取最小的一项）。 */
export const PERMISSIONS = {
  kv: { list: 'Workers KV Storage Read', create: 'Workers KV Storage Write' },
  r2: { list: 'Workers R2 Storage Read', create: 'Workers R2 Storage Write' },
  queue: { list: 'Queues Read', create: 'Queues Write' },
  hyperdrive: { list: 'Hyperdrive Read', read: 'Hyperdrive Read', create: 'Hyperdrive Write' },
  // add-growth-autoprovision 4.2：增长数据源接入的 DNS 客户端（见文件后半部分）
  zone: { list: 'Zone Read' },
  dns: { list: 'DNS Read', create: 'DNS Write' },
  token: { verify: '（无需额外权限）' },
  deployment: { list: 'Workers Scripts Read' },
  domain: { list: 'Workers Scripts Read' },
  worker: { read: 'Workers Scripts Read' },
  version: { read: 'Workers Scripts Read' },
  secret: { list: 'Workers Scripts Read' },
  route: { list: 'Workers Routes Read（限该域名所在的 Zone）' },
}

const LABELS = {
  kv: 'KV',
  r2: 'R2',
  queue: 'Queues',
  hyperdrive: 'Hyperdrive',
  zone: 'Zone',
  dns: 'DNS 记录',
  token: 'API 令牌',
  deployment: 'Worker 部署',
  domain: 'Worker 自定义域名',
  worker: 'Worker 详情',
  version: 'Worker 版本详情',
  secret: 'Worker 密钥名称',
  route: 'Workers 路由',
  guard: 'Cloudflare 请求',
}
const ACTION_LABELS = { create: '创建', list: '列表', read: '读取', verify: '校验', request: '' }

/** 只留系统错误码或错误类名；异常里的其他文字可能带请求内容。 */
function networkReason(error) {
  if (error?.name === 'TimeoutError') return '请求超时'
  const name = String(error?.cause?.code ?? error?.name ?? '')
  return `网络错误（${/^(?:E[A-Z_]+|UND_ERR_[A-Z_]+|[A-Za-z]*(?:Error|Exception))$/.test(name) ? name : 'unknown'}）`
}

export class CloudflareApiError extends Error {
  constructor({ kind, action, status, codes = [], reason }) {
    const label = `${LABELS[kind] ?? kind} ${ACTION_LABELS[action] ?? action}`.trim()
    let message
    if (status === 403)
      message = `${label}被拒绝（HTTP 403）：API 令牌缺少「${PERMISSIONS[kind]?.[action] ?? '对应'}」权限`
    else if (status === 401) message = `${label}被拒绝（HTTP 401）：API 令牌无效或已过期`
    else if (status) message = `${label}失败：HTTP ${status}`
    else message = `${label}失败：${reason ?? '网络错误'}`
    if (codes.length) message += `，Cloudflare 错误码 ${codes.join(', ')}`
    super(message)
    this.name = 'CloudflareApiError'
    this.kind = kind
    this.action = action
    this.status = status
    this.codes = codes
  }
}

const isText = (value) => typeof value === 'string' && value !== ''
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const isName = (value) => isText(value) && value.trim() !== ''
const malformed = (kind, action, reason = '返回内容不完整或格式不对') =>
  new CloudflareApiError({ kind, action, reason })

/**
 * 两个客户端共用的发送：返回解析后的正文。GET 每次发送限时 DEPLOYMENT_TIMEOUT_MS，没收到响应时重发；
 * `timeoutMs` 是调用方的剩余时间，连同重发一起不超过它。
 * 都不跟随重定向：令牌在请求头里，不能转给别的地址；跟随 307 / 308 也等于把写请求再发一次。
 */
async function send(
  { token, fetch, sleep = defaultSleep, now = () => performance.now() },
  { kind, action, url, method = 'GET', body, timeoutMs = Number.POSITIVE_INFINITY },
) {
  const isRead = method === 'GET'
  const deadline = now() + timeoutMs
  for (let attempt = 1; ; attempt += 1) {
    const left = deadline - now()
    if (left <= 0) throw new CloudflareApiError({ kind, action, reason: '请求超时' })
    const controller = new AbortController()
    const timer =
      isRead &&
      setTimeout(
        () => controller.abort(new DOMException('timeout', 'TimeoutError')),
        Math.min(left, DEPLOYMENT_TIMEOUT_MS),
      )
    try {
      let response
      try {
        response = await fetch(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'error',
          ...(isRead && { signal: controller.signal }),
        })
      } catch (error) {
        const dropped = error?.name === 'TimeoutError' || DROPPED_CODES.has(error?.cause?.code)
        if (isRead && dropped && attempt < READ_ATTEMPTS && deadline - now() > RETRY_DELAY_MS) {
          clearTimeout(timer)
          await sleep(RETRY_DELAY_MS)
          continue
        }
        // 只保留错误类别，不带可能回显请求内容的消息
        throw new CloudflareApiError({ kind, action, reason: networkReason(error) })
      }
      let payload = null
      try {
        payload = await response.json()
      } catch (error) {
        if (response.ok && error?.name === 'TimeoutError')
          throw new CloudflareApiError({ kind, action, reason: '请求超时' })
      }
      const codes = (Array.isArray(payload?.errors) ? payload.errors : [])
        .map((item) => item?.code)
        .filter((code) => Number.isInteger(code))
      if (!response.ok || payload?.success === false)
        throw new CloudflareApiError({ kind, action, status: response.status || undefined, codes })
      // 正文断在中途、为空或不是 JSON 时 payload 是 null，不能当成「没有」
      if (isRead && (payload?.result === undefined || payload.result === null))
        throw malformed(kind, action)
      return payload ?? {}
    } finally {
      clearTimeout(timer)
    }
  }
}

/** 分页字段在文档里都是可选的；给了就得对得上，否则会把没读完的当成读完。 */
function pageInfo(kind, info, { page, perPage, length }) {
  if (info === undefined || info === null) return {}
  const within = (value, min, max = Number.POSITIVE_INFINITY) =>
    value === undefined || (Number.isInteger(value) && value >= min && value <= max)
  if (
    !isRecord(info) ||
    !within(info.page, page, page) ||
    // 比请求的还大时，满页会被当成不满的末页
    !within(info.per_page, length, perPage) ||
    !within(info.count, length, length) ||
    !within(info.total_count, 0) ||
    !within(info.total_pages, 0)
  )
    throw malformed(kind, 'list', '分页信息不对')
  return info
}

/**
 * 读完 page / per_page 分页的列表，`read(page)` 返回一页的正文，`valid` 核对每一项。
 * 总数或总页数说明还有就继续读，读到空页仍不够、或条数与总数不等算读取失败；两者都没给时读到不满一页为止。
 * 两者可以在任何一页缺省，出现过就一直算数。`filtered` 表示带筛选条件：官方文档把 total_count 定义为不带条件的总数，
 * 不拿来判断是否读完，只拦下说不通的：比已读到的还少，或空页只有大于 0 的总数、没有别的字段说明确实没有。
 */
async function readPages(kind, perPage, read, { id, valid, filtered = false }) {
  const items = []
  const known = {}
  // 上一页的总数或总页数说过还有
  let declared = false
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { result, result_info } = await read(page)
    if (!Array.isArray(result) || !result.every((item) => isRecord(item) && valid(item)))
      throw malformed(kind, 'list')
    const info = pageInfo(kind, result_info, { page, perPage, length: result.length })
    for (const key of ['total_count', 'total_pages']) {
      known[key] ??= info[key]
      if (info[key] !== undefined && info[key] !== known[key])
        throw malformed(kind, 'list', '分页信息前后不一致')
    }
    const total = filtered ? undefined : known.total_count
    const pages = known.total_pages
    items.push(...result)
    // 同一页又发了一遍，算进条数会以为读完了
    if (new Set(items.map(id)).size !== items.length) throw malformed(kind, 'list', '分页内容重复')
    const more =
      total === undefined && pages === undefined
        ? result.length > 0 && result.length >= (info.per_page ?? perPage)
        : items.length < (total ?? 0) || page < (pages ?? 0)
    if (more && result.length > 0) {
      declared = total !== undefined || pages !== undefined
      continue
    }
    const contradicted =
      filtered &&
      (known.total_count < items.length ||
        (items.length === 0 &&
          known.total_count > 0 &&
          info.count === undefined &&
          pages === undefined))
    if (
      more ||
      contradicted ||
      (declared && result.length === 0) ||
      (total !== undefined && items.length !== total)
    )
      throw malformed(kind, 'list', '分页不完整')
    return items
  }
  throw malformed(kind, 'list', `分页超过 ${MAX_PAGES} 页`)
}

/**
 * 解析 Postgres 连接串为 Hyperdrive origin。连接串只在内存中拆分，
 * 解析失败时的错误信息不包含原文。
 */
export function originFromConnectionString(connectionString) {
  let url
  try {
    url = new URL(connectionString)
  } catch {
    throw new Error('HYPERDRIVE_APP_URL 不是有效的连接串')
  }
  const scheme = url.protocol.replace(/:$/, '')
  if (!['postgres', 'postgresql'].includes(scheme))
    throw new Error('HYPERDRIVE_APP_URL 必须以 postgres:// 或 postgresql:// 开头')
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''))
  if (!url.hostname || !url.username || !url.password || !database)
    throw new Error('HYPERDRIVE_APP_URL 必须包含用户名、密码、主机与数据库名')
  return {
    scheme,
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    database,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  }
}

/**
 * 创建 API 客户端。`fetch` 可注入，测试用假实现；所有方法返回 `{ id, name }` 列表或单项。
 * R2 桶没有 ID，以桶名作为 id。
 */
export function createCloudflareApi({
  token,
  accountId,
  fetch = globalThis.fetch,
  base = API_BASE,
  sleep,
  now,
}) {
  if (!token || !accountId) throw new Error('需要 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID')
  const root = `${base}/accounts/${encodeURIComponent(accountId)}`

  const request = (kind, action, path, { prefix = root, ...options } = {}) =>
    send({ token, fetch, sleep, now }, { ...options, kind, action, url: `${prefix}${path}` })

  /** 只发 GET：调用方给的选项里只取 `timeoutMs` 与 `prefix`。 */
  const read = (kind, action, path, { timeoutMs, prefix } = {}) =>
    request(kind, action, path, { timeoutMs, prefix })

  /** 读单个对象；`valid` 核对调用方要用的字段，不符合就算读取失败。 */
  async function readObject(kind, path, options, valid = () => true) {
    const { result } = await read(kind, 'read', path, options)
    if (!isRecord(result) || !valid(result)) throw malformed(kind, 'read')
    return result
  }

  /** 读完整个列表。第一页没有分页信息时按单页处理（路由与密钥名称接口不分页）；给了就必须翻完，后续页的分页信息要与第一页一致，条数要对得上。 */
  async function readList(kind, path, { query = {}, prefix, remaining, timeoutMs }, valid) {
    const items = []
    let first
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const search = new URLSearchParams({ ...query, ...(page > 1 && { page: String(page) }) })
      const { result, result_info: info } = await read(
        kind,
        'list',
        `${path}${search.size ? `?${search}` : ''}`,
        { prefix, timeoutMs: remaining ? remaining() : timeoutMs },
      )
      if (!Array.isArray(result) || !result.every((item) => isRecord(item) && valid(item)))
        throw malformed(kind, 'list')
      items.push(...result)
      if (page === 1 && (info === undefined || info === null)) {
        if (!['route', 'secret'].includes(kind) && items.length >= DEFAULT_PER_PAGE)
          throw malformed(kind, 'list', '分页不完整')
        return items
      }
      if (
        !isRecord(info) ||
        info.page !== page ||
        !Number.isInteger(info.total_pages) ||
        !Number.isInteger(info.total_count)
      )
        throw malformed(kind, 'list', '分页信息不对')
      first ??= info
      if (info.total_pages !== first.total_pages || info.total_count !== first.total_count)
        throw malformed(kind, 'list', '分页信息前后不一致')
      if (page < first.total_pages) continue
      if (items.length !== first.total_count) throw malformed(kind, 'list', '分页不完整')
      return items
    }
    throw malformed(kind, 'list', `分页超过 ${MAX_PAGES} 页`)
  }

  /** 读错会把别人的域名当成没有归属，所以本页条数、总数与实际内容必须全部一致，也不能有重复。 */
  async function domains(query, { remaining, timeoutMs } = {}, matches) {
    const search = new URLSearchParams({ ...query, per_page: String(DOMAINS_PER_PAGE) })
    const { result, result_info: info } = await read(
      'domain',
      'list',
      `/workers/domains?${search}`,
      { timeoutMs: remaining ? remaining() : timeoutMs },
    )
    // 返回了没有按条件过滤的内容时也算读取失败，不能当成「没有」
    const valid = (item) =>
      isRecord(item) &&
      isText(item.hostname) &&
      isText(item.service) &&
      isText(item.zone_id) &&
      typeof item.enabled === 'boolean' &&
      matches(item)
    if (!Array.isArray(result) || !result.every(valid)) throw malformed('domain', 'list')
    // total_pages 现在不返回；给了就不能超过一页。空结果的 per_page 是 0
    if (
      !isRecord(info) ||
      info.page !== 1 ||
      !Number.isInteger(info.per_page) ||
      info.per_page < result.length ||
      ![undefined, 0, 1].includes(info.total_pages) ||
      (info.total_pages === 0 && result.length > 0)
    )
      throw malformed('domain', 'list', '分页信息不对')
    if (info.count !== result.length || info.total_count !== result.length)
      throw malformed('domain', 'list', '分页不完整')
    const found = result.map((item) => ({
      hostname: normalizeHost(item.hostname),
      service: item.service,
      zoneId: item.zone_id,
      enabled: item.enabled,
    }))
    if (new Set(found.map((item) => item.hostname)).size !== found.length)
      throw malformed('domain', 'list')
    return found
  }

  /** 资源清单的每一项都要认得出 ID 与名称，否则会被当成资源不存在而重复创建。 */
  async function listPaged(kind, path, perPage, [id, name]) {
    const items = await readPages(
      kind,
      perPage,
      (page) => read(kind, 'list', `${path}?page=${page}&per_page=${perPage}`),
      { id: (item) => item[id], valid: (item) => isName(item[id]) && isName(item[name]) },
    )
    return items.map((item) => ({ id: item[id], name: item[name] }))
  }

  /** 有游标就继续读，空页也一样，没有游标才算读完。 */
  async function listR2() {
    const names = []
    let cursor
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ per_page: '1000' })
      if (cursor) query.set('cursor', cursor)
      const { result, result_info: info } = await read('r2', 'list', `/r2/buckets?${query}`)
      const { buckets } = result
      if (!Array.isArray(buckets) || !buckets.every((item) => isName(item?.name)))
        throw malformed('r2', 'list')
      names.push(...buckets.map((item) => item.name))
      if (new Set(names).size !== names.length) throw malformed('r2', 'list', '分页内容重复')
      if (
        !isRecord(info) ||
        !Number.isInteger(info.total_count) ||
        info.total_count < 0 ||
        !['undefined', 'string'].includes(typeof info.cursor) ||
        (info.cursor && info.cursor === cursor)
      )
        throw malformed('r2', 'list', '分页信息不对')
      cursor = info.cursor
      if (!cursor) return names.map((name) => ({ id: name, name }))
    }
    throw malformed('r2', 'list', `分页超过 ${MAX_PAGES} 页`)
  }

  return {
    /**
     * Worker 当前承接流量的部署：列表第一项。只取第一页，不需要历史部署；
     * 返回 `{ id, versions: [{ versionId, percentage }] }`，Worker 还没有部署时为 null。
     */
    async currentDeployment(scriptName, options) {
      const payload = await read(
        'deployment',
        'list',
        `/workers/scripts/${encodeURIComponent(scriptName)}/deployments?per_page=1`,
        options,
      )
      const deployments = payload.result?.deployments
      if (!Array.isArray(deployments)) throw malformed('deployment', 'list')
      if (deployments.length === 0) return null
      const [current] = deployments
      if (
        !Array.isArray(current?.versions) ||
        !current.versions.every(
          (item) => isText(item?.version_id) && Number.isFinite(item.percentage),
        )
      )
        throw malformed('deployment', 'list')
      return {
        id: current.id,
        versions: current.versions.map((item) => ({
          versionId: item.version_id,
          percentage: item.percentage,
        })),
      }
    },

    /** 自定义域名当前归哪个 Worker；没有归属时为 null。 */
    async workerDomain(hostname, options) {
      const found = await domains(
        { hostname },
        options,
        (item) => normalizeHost(item.hostname) === hostname,
      )
      if (found.length > 1) throw malformed('domain', 'list')
      return found[0] ?? null
    },

    /** 某个 Worker 的全部自定义域名。 */
    serviceDomains: (service, options) =>
      domains({ service }, options, (item) => item.service === service),

    /** Worker 的 workers.dev 地址与版本预览地址是否打开；Worker 不存在时为 null。 */
    async workerExposure(name, options) {
      try {
        const { subdomain } = await readObject(
          'worker',
          `/workers/workers/${encodeURIComponent(name)}`,
          options,
          (item) =>
            isRecord(item.subdomain) &&
            ['enabled', 'previews_enabled'].every((key) =>
              ['boolean', 'undefined'].includes(typeof item.subdomain[key]),
            ),
        )
        // 两项在接口里都是可选的，省略即关闭（wrangler 4.146.0 读同一接口时也按 false）
        return {
          workersDev: subdomain.enabled ?? false,
          previewUrls: subdomain.previews_enabled ?? false,
        }
      } catch (error) {
        if (error instanceof CloudflareApiError && error.status === 404) return null
        throw error
      }
    },

    /** Worker 上已录入的密钥名称，不含值；Worker 不存在时为 null。 */
    async workerSecretNames(name, options = {}) {
      try {
        const secrets = await readList(
          'secret',
          `/workers/scripts/${encodeURIComponent(name)}/secrets`,
          options,
          (item) => isText(item.name),
        )
        return secrets.map((item) => item.name)
      } catch (error) {
        if (error instanceof CloudflareApiError && error.status === 404) return null
        throw error
      }
    },

    /** 某个版本实际生效的运行位置；没有设置时为 undefined。 */
    async versionPlacement(name, versionId, options) {
      const { placement } = await readObject(
        'version',
        `/workers/workers/${encodeURIComponent(name)}/versions/${encodeURIComponent(versionId)}`,
        options,
        // 没有设置时接口不返回 placement，所以先确认读到的确实是这个版本
        (item) =>
          item.id === versionId && (item.placement === undefined || isRecord(item.placement)),
      )
      return placement
    },

    /** 某个版本的绑定类型，如 `['secret_text', 'kv_namespace']`；接口没有返回绑定时为 null。 */
    async versionBindingTypes(name, versionId, options) {
      const { bindings } = await readObject(
        'version',
        `/workers/workers/${encodeURIComponent(name)}/versions/${encodeURIComponent(versionId)}`,
        options,
        (item) =>
          item.id === versionId &&
          (item.bindings === undefined ||
            (Array.isArray(item.bindings) && item.bindings.every((entry) => isText(entry?.type)))),
      )
      return bindings?.map((entry) => entry.type) ?? null
    },

    async zoneRoutes(zoneId, options) {
      const routes = await readList(
        'route',
        '/workers/routes',
        { ...options, prefix: `${base}/zones/${encodeURIComponent(zoneId)}` },
        (item) =>
          isText(item.pattern) &&
          (item.script === undefined || item.script === null || typeof item.script === 'string'),
      )
      return routes.map(({ pattern, script }) => ({ pattern, script }))
    },

    /**
     * 域名所在的 Zone ID：只认本账号里已启用的，最长后缀优先；没有时为 null。
     * 不用 createCloudflareDnsApi 的 findZone：它服务增长接入，会接受还没启用的 Zone。
     */
    async activeZone(hostname, options) {
      for (const name of zoneCandidates(hostname)) {
        const zones = await readList(
          'zone',
          '/zones',
          {
            ...options,
            prefix: base,
            query: { name, status: 'active', 'account.id': accountId },
          },
          (item) =>
            isText(item.id) &&
            normalizeHost(item.name) === name &&
            item.status === 'active' &&
            item.account?.id === accountId,
        )
        if (zones.length > 1) throw malformed('zone', 'list')
        if (zones.length) return zones[0].id
      }
      return null
    },

    /** 某个主机名上的 DNS 记录类型。 */
    async recordTypes(zoneId, hostname, options) {
      const records = await readList(
        'dns',
        '/dns_records',
        {
          ...options,
          prefix: `${base}/zones/${encodeURIComponent(zoneId)}`,
          query: { 'name.exact': hostname },
        },
        (item) => isText(item.type) && normalizeHost(item.name) === hostname,
      )
      return records.map((item) => item.type)
    },

    /** 数据库主机名只用于认出地区，调用方不得写进日志。经 Workers VPC 连接、没有主机名时为 null。 */
    async hyperdriveHost(id, options) {
      const { origin } = await readObject(
        'hyperdrive',
        `/hyperdrive/configs/${encodeURIComponent(id)}`,
        options,
        (item) => isText(item.origin?.host) || isText(item.origin?.service_id),
      )
      return origin.host ?? null
    },

    list(kind) {
      switch (kind) {
        case 'kv':
          return listPaged('kv', '/storage/kv/namespaces', 1000, ['id', 'title'])
        case 'r2':
          return listR2()
        case 'queue':
          return listPaged('queue', '/queues', 500, ['queue_id', 'queue_name'])
        case 'hyperdrive':
          return listPaged('hyperdrive', '/hyperdrive/configs', 100, ['id', 'name'])
        default:
          throw new Error(`不支持的资源种类 ${kind}`)
      }
    },

    async create(kind, name, options = {}) {
      switch (kind) {
        case 'kv': {
          const { result } = await request('kv', 'create', '/storage/kv/namespaces', {
            method: 'POST',
            body: { title: name },
          })
          return { id: result?.id, name: result?.title ?? name }
        }
        case 'r2': {
          const { result } = await request('r2', 'create', '/r2/buckets', {
            method: 'POST',
            body: { name },
          })
          return { id: result?.name ?? name, name: result?.name ?? name }
        }
        case 'queue': {
          const { result } = await request('queue', 'create', '/queues', {
            method: 'POST',
            body: { queue_name: name },
          })
          return { id: result?.queue_id, name: result?.queue_name ?? name }
        }
        case 'hyperdrive': {
          // 连接串只进入请求体；缓存配置与 docs/07 §2 一致：关闭缓存，或缓存 60 秒
          const origin = originFromConnectionString(options.connectionString)
          const { result } = await request('hyperdrive', 'create', '/hyperdrive/configs', {
            method: 'POST',
            body: {
              name,
              origin,
              caching: options.cached ? { disabled: false, max_age: 60 } : { disabled: true },
            },
          })
          return { id: result?.id, name: result?.name ?? name }
        }
        default:
          throw new Error(`不支持的资源种类 ${kind}`)
      }
    },
  }
}

/*
 * add-growth-autoprovision 4.2：增长数据源接入（scripts/growth）用的 Cloudflare DNS 客户端与 DoH 轮询。
 *
 * 令牌是主人提供的通用令牌（钥匙串 cloudflare-api-token），权限多于所需（design 决策 11），所以客户端自己守住边界：
 * 只允许 DNS_ALLOWED_REQUESTS 中的方法与路径——校验令牌、按名称查 zone、列出 DNS 记录、新增 TXT / CNAME 记录。
 * 每个请求发出前都核对白名单；不修改、不删除任何已有记录（没有 PUT / PATCH / DELETE），也不调用 Workers、KV 等其他接口。
 *
 * 接口核对自官方 API 参考与文档（2026-12-02）：
 * - 校验令牌：https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/
 *   GET /user/tokens/verify，result.status 为 active / disabled / expired；无需额外权限。
 * - 列出 zone：https://developers.cloudflare.com/api/resources/zones/methods/list/
 *   GET /zones?name=<名称>（精确匹配），per_page 5–50；需要 Zone Read。
 * - 列出记录：https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/
 *   GET /zones/{zone_id}/dns_records?type=&name.exact=；需要 DNS Read。不传 cursor 时按 page / per_page 翻页（复核于 2027-01-02）。
 * - 新增记录：https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/
 *   POST /zones/{zone_id}/dns_records，ttl 为 1 表示自动；需要 DNS Write（控制台显示为 Zone · DNS · Edit）。
 * - TXT 内容带引号：https://developers.cloudflare.com/dns/manage-dns-records/reference/dns-record-types/#txt
 * - DoH JSON：https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/
 *   GET https://cloudflare-dns.com/dns-query?name=&type=，accept: application/dns-json；Answer[].type 16 为 TXT、5 为 CNAME。
 */

const ZONE_ID = '[0-9a-f]{32}'
/** 唯一允许的 CNAME 目标：Bing 的 DNS 验证（design 决策 8）。 */
export const ALLOWED_CNAME_TARGET = 'verify.bing.com'
/** 唯一允许的 TXT 内容：Google Site Verification 的 DNS_TXT 值（design 决策 6），去引号后判断。 */
export const GOOGLE_TXT = /^google-site-verification=[A-Za-z0-9_-]{8,128}$/
const RECORD_KEYS = ['type', 'name', 'content', 'ttl', 'proxied']

/**
 * 新增记录的内容检查：记录名必须是 zone 名本身或其子域名；TXT 只允许 Google 验证值，且内容只能是一段
 * 带引号的值（值本身含引号会被 Cloudflare 拆成多段 TXT，直接拒绝）；CNAME 只允许指向 verify.bing.com、
 * 不开代理，且记录名至少比 zone 多一级（zone 顶点不能有 CNAME）。返回不通过的原因，通过时返回 null。
 */
export function recordProblem(zoneName, body) {
  const zone = normalizeHost(zoneName)
  if (!zone || !zone.includes('.')) return '缺少 zone 名'
  if (!body || typeof body !== 'object') return '缺少请求体'
  if (!Object.keys(body).every((key) => RECORD_KEYS.includes(key))) return '请求体含不允许的字段'
  const name = normalizeHost(body.name)
  if (name !== zone && !name.endsWith(`.${zone}`)) return `记录名不在 zone ${zone} 内`
  if (body.ttl !== 1) return 'TTL 必须为自动'
  if (body.type === 'TXT') {
    if (body.proxied !== undefined) return 'TXT 不能带 proxied'
    const value = stripOuterQuotes(body.content)
    if (value.includes('"')) return 'TXT 值不能含引号'
    return GOOGLE_TXT.test(value) ? null : 'TXT 内容不是 Google 验证值'
  }
  if (body.type === 'CNAME') {
    if (body.proxied !== false) return 'CNAME 必须不开代理'
    if (name === zone) return `CNAME 不能写在 zone 顶点 ${zone}`
    return normalizeHost(body.content) === ALLOWED_CNAME_TARGET
      ? null
      : `CNAME 目标只能是 ${ALLOWED_CNAME_TARGET}`
  }
  return `不允许的记录类型 ${body.type}`
}

/**
 * DNS 客户端允许的请求：方法 + 路径（不含查询串）+ 请求体检查。
 * 新增记录时还要检查记录名与内容（recordProblem），因此需要调用方给出 zone 名。
 */
export const DNS_ALLOWED_REQUESTS = Object.freeze([
  { method: 'GET', path: /^\/user\/tokens\/verify$/ },
  { method: 'GET', path: /^\/zones$/ },
  { method: 'GET', path: new RegExp(`^/zones/${ZONE_ID}/dns_records$`) },
  {
    method: 'POST',
    path: new RegExp(`^/zones/${ZONE_ID}/dns_records$`),
    body: (body, { zoneName } = {}) => recordProblem(zoneName, body) === null,
  },
])

export class CloudflareDnsGuardError extends Error {
  constructor(method, path, reason) {
    super(
      `拒绝 Cloudflare 请求 ${method} ${path}：不在增长接入的 DNS 白名单中${reason ? `（${reason}）` : ''}`,
    )
    this.name = 'CloudflareDnsGuardError'
  }
}

/** 请求发出前的白名单检查；不通过时抛 CloudflareDnsGuardError。新增记录时 context.zoneName 必填。 */
export function assertDnsRequestAllowed(method, path, body, context = {}) {
  const allowed = DNS_ALLOWED_REQUESTS.some(
    (rule) =>
      rule.method === method &&
      rule.path.test(path) &&
      (rule.body ? rule.body(body, context) : !body),
  )
  if (!allowed)
    throw new CloudflareDnsGuardError(
      method,
      path,
      method === 'POST' && body ? recordProblem(context.zoneName, body) : undefined,
    )
}

/** 访问域名可能是子域名：从最长到最短（至少两段）逐个作为 zone 名候选。 */
export function zoneCandidates(hostname) {
  const labels = String(hostname).toLowerCase().replace(/\.$/, '').split('.').filter(Boolean)
  const candidates = []
  for (let i = 0; i <= labels.length - 2; i += 1) candidates.push(labels.slice(i).join('.'))
  return candidates
}

/** TXT 内容统一成不带引号的值：Cloudflare 新记录带引号，旧记录可能不带；长值可能分成多段。 */
export function normalizeTxt(content) {
  const text = String(content ?? '').trim()
  if (!text.startsWith('"')) return text
  const parts = [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) =>
    match[1].replace(/\\(.)/g, '$1'),
  )
  return parts.join('')
}

/** 只去掉最外层的一对引号（新增记录时内容由 txtBody 加引号），不做多段合并。 */
const stripOuterQuotes = (content) => {
  const text = String(content ?? '').trim()
  return text.length >= 2 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text
}

const normalizeHost = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')

const normalizeValue = (type, value) =>
  type === 'TXT' ? normalizeTxt(value) : normalizeHost(value)

/**
 * 创建 DNS 客户端。返回的对象只暴露白名单内的操作，令牌只在闭包中，不出现在返回值里。
 * `fetch` 可注入，测试用假实现。
 */
export function createCloudflareDnsApi({
  token,
  fetch = globalThis.fetch,
  base = API_BASE,
  sleep,
  now,
}) {
  if (!token) throw new Error('需要 Cloudflare API 令牌')

  async function request(kind, action, method, path, { query, body, zoneName } = {}) {
    assertDnsRequestAllowed(method, path, body, { zoneName })
    return send(
      { token, fetch, sleep, now },
      { kind, action, url: `${base}${path}${query ? `?${query}` : ''}`, method, body },
    )
  }

  /** 没按条件过滤、或认不出的内容算读取失败：当成「没有」会写进上一级 zone，或重复新增记录。 */
  const listAll = (kind, path, params, perPage, valid) =>
    readPages(
      kind,
      perPage,
      (page) =>
        request(kind, 'list', 'GET', path, {
          query: new URLSearchParams({ ...params, page: String(page), per_page: String(perPage) }),
        }),
      {
        id: (item) => item.id,
        valid: (item) => isName(item.id) && valid(item),
        filtered: Object.keys(params).length > 0,
      },
    )

  /** 只能向本客户端经 findZone 查到的 zone 写入；zone 名取查询结果，不信任调用方给的名字。 */
  const knownZones = new Map()
  const knownZone = (zone) => {
    const name = knownZones.get(String(zone?.id))
    if (!name)
      throw new CloudflareDnsGuardError('POST', 'dns_records', '只能写入经 findZone 查到的 zone')
    return { id: String(zone.id), name }
  }

  const zonePath = (zoneId) => {
    if (!new RegExp(`^${ZONE_ID}$`).test(String(zoneId))) throw new Error('zone id 格式不正确')
    return `/zones/${zoneId}/dns_records`
  }

  /** 校验令牌；返回 { status }，status 为 active / disabled / expired。 */
  async function verifyToken() {
    const { result } = await request('token', 'verify', 'GET', '/user/tokens/verify')
    return { status: result?.status ?? 'unknown', expiresOn: result?.expires_on ?? null }
  }

  /** 按访问域名找 zone：最长后缀优先；同名多个时优先 active。找不到返回 null。 */
  async function findZone(hostname) {
    for (const name of zoneCandidates(hostname)) {
      const zones = await listAll(
        'zone',
        '/zones',
        { name },
        50,
        (zone) => normalizeHost(zone.name) === name && isText(zone.status),
      )
      if (zones.length === 0) continue
      const zone = zones.find((item) => item.status === 'active') ?? zones[0]
      knownZones.set(String(zone.id), normalizeHost(zone.name))
      return { id: zone.id, name: normalizeHost(zone.name), status: zone.status }
    }
    return null
  }

  /** 列出 zone 中指定名称（与类型）的记录。 */
  async function listRecords(zoneId, { name, type } = {}) {
    const params = {}
    if (type) params.type = type
    if (name) params['name.exact'] = normalizeHost(name)
    const records = await listAll(
      'dns',
      zonePath(zoneId),
      params,
      100,
      (record) =>
        (type ? record.type === type : isText(record.type)) &&
        (name ? normalizeHost(record.name) === normalizeHost(name) : isText(record.name)) &&
        // 判断是否已有同值记录只看这两类的内容
        (!['TXT', 'CNAME'].includes(record.type) || isText(record.content)),
    )
    return records.map((record) => ({
      id: record.id,
      type: record.type,
      name: normalizeHost(record.name),
      content: record.content,
      proxied: record.proxied ?? false,
    }))
  }

  /** 先在本地做内容检查（不通过时不发任何请求），请求层再核对一次白名单。 */
  function checkRecord(zone, body) {
    const problem = recordProblem(zone.name, body)
    if (problem) throw new CloudflareDnsGuardError('POST', `/zones/${zone.id}/dns_records`, problem)
  }

  async function createRecord(zone, body) {
    const target = knownZone(zone)
    checkRecord(target, body)
    const { result } = await request('dns', 'create', 'POST', zonePath(target.id), {
      body,
      zoneName: target.name,
    })
    return {
      id: result?.id,
      type: result?.type ?? body.type,
      name: normalizeHost(result?.name ?? body.name),
      content: result?.content ?? body.content,
    }
  }

  const txtBody = (name, value) => ({
    type: 'TXT',
    name: normalizeHost(name),
    // 不先去引号：调用方给的值含引号时原样带进内容，由 recordProblem 拒绝，不发请求
    content: `"${String(value ?? '').trim()}"`,
    ttl: 1,
  })
  const cnameBody = (name, target) => ({
    type: 'CNAME',
    name: normalizeHost(name),
    content: normalizeHost(target),
    ttl: 1,
    proxied: false,
  })

  /** 新增 TXT 记录（只限 Google 验证值）：内容加引号，TTL 自动。zone 为 findZone 的结果。 */
  function createTxtRecord(zone, { name, value }) {
    return createRecord(zone, txtBody(name, value))
  }

  /** 新增 CNAME 记录（只限指向 verify.bing.com）：不开代理（验证方要看到真实目标），TTL 自动。 */
  function createCnameRecord(zone, { name, target }) {
    return createRecord(zone, cnameBody(name, target))
  }

  /**
   * 只新增：已有同名同值记录时不重复创建，返回 { created: false }。
   * CNAME 不能与同名的其他记录共存：同名已有其他记录时报错，不改动它们。
   * 记录名、类型与内容先过 recordProblem，越界时不发任何请求。
   */
  async function ensureRecord(zone, { type, name, value }) {
    if (type !== 'TXT' && type !== 'CNAME')
      throw new CloudflareDnsGuardError('POST', 'dns_records', `不允许的记录类型 ${type}`)
    const target = knownZone(zone)
    const body = type === 'TXT' ? txtBody(name, value) : cnameBody(name, value)
    checkRecord(target, body)
    const existing = await listRecords(target.id, {
      name: body.name,
      type: type === 'TXT' ? 'TXT' : undefined,
    })
    const wanted = normalizeValue(type, value)
    if (
      existing.some(
        (record) => record.type === type && normalizeValue(type, record.content) === wanted,
      )
    )
      return { created: false }
    if (type === 'CNAME' && existing.length > 0)
      throw new Error(
        `该名称已有 ${[...new Set(existing.map((record) => record.type))].join('、')} 记录，CNAME 不能与之共存；命令不修改已有记录，请手工处理`,
      )
    return { created: true, record: await createRecord(target, body) }
  }

  return Object.freeze({
    verifyToken,
    findZone,
    listRecords,
    createTxtRecord,
    createCnameRecord,
    ensureRecord,
  })
}

export const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query'
const DNS_TYPE_CODES = { TXT: 16, CNAME: 5 }
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 经 DoH 查询一个名称的记录值（已规范化：TXT 去引号、CNAME 去结尾的点并转小写）。 */
export async function queryDoh({ name, type, fetch = globalThis.fetch }) {
  const query = new URLSearchParams({ name: normalizeHost(name), type })
  const response = await fetch(`${DOH_ENDPOINT}?${query}`, {
    headers: { accept: 'application/dns-json' },
    redirect: 'error',
  })
  if (!response.ok) throw new Error(`DoH 查询失败：HTTP ${response.status}`)
  const payload = await response.json()
  return (payload?.Answer ?? [])
    .filter((answer) => answer?.type === DNS_TYPE_CODES[type])
    .map((answer) => normalizeValue(type, answer.data))
}

/**
 * 轮询 DoH 直到记录可见，最多 timeoutMs（默认 5 分钟）。不用本机 dig：本机代理会返回 fake-ip（design 决策 6）。
 * 时钟与 sleep 可注入。查询出错按「暂不可见」处理并继续轮询。
 * @returns {Promise<{ visible: boolean, attempts: number, waitedMs: number }>}
 */
export async function waitForDnsRecord({
  name,
  type,
  value,
  fetch = globalThis.fetch,
  now = Date.now,
  sleep = defaultSleep,
  timeoutMs = 300_000,
  intervalMs = 10_000,
}) {
  const wanted = normalizeValue(type, value)
  const started = now()
  let attempts = 0
  for (;;) {
    attempts += 1
    try {
      if ((await queryDoh({ name, type, fetch })).includes(wanted))
        return { visible: true, attempts, waitedMs: now() - started }
    } catch {}
    const waited = now() - started
    if (waited + intervalMs > timeoutMs) return { visible: false, attempts, waitedMs: waited }
    await sleep(intervalMs)
  }
}
