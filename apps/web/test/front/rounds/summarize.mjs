/** 前后相接的往返最多有几个：重叠的（并行）只算一轮。返回这一串往返 */
export function chain(trips) {
  const result = []
  let last = Number.NEGATIVE_INFINITY
  for (const trip of trips.filter(({ end }) => end).sort((a, b) => a.end - b.end)) {
    if (trip.start < last) continue
    result.push(trip)
    last = trip.end
  }
  return result
}

/** 一次请求的统计：响应头发出前、正文发完前、之后异步做的 */
export function count(request) {
  const before = (at) => request.trips.filter((trip) => trip.end && trip.end <= at + 5)
  // 驱动首次用一条带参数的语句要两次往返（先解析，再执行），只数执行的那次
  const serial = (at) => chain(before(at)).filter(({ executes }) => executes).length
  const of = (kind, test = () => true) =>
    request.calls.filter((call) => call.kind === kind && test(call)).length
  return {
    name: request.name,
    status: request.status,
    first: chain(before(request.headers)).length,
    firstStatements: serial(request.headers),
    body: chain(before(request.end)).length,
    bodyStatements: serial(request.end),
    trips: request.trips.length,
    late: request.trips.filter((trip) => trip.start > request.end).length,
    kvRead: of('kv', ({ name }) => /^(get|list)/.test(name)),
    kvWrite: of('kv', ({ name }) => /^(put|delete)/.test(name)),
    external: request.calls.filter(({ kind }) => kind === 'external').map(({ name }) => name),
    bindings: request.calls.filter(({ kind }) => kind === 'binding').map(({ name }) => name),
    ms: request.headers - request.start,
  }
}

export function summarize(results) {
  const lines = []
  for (const { step, pass, requests } of results) {
    lines.push(`\n## ${step}（${pass}）`)
    for (const request of requests) {
      const c = count(request)
      lines.push(
        `${c.name} ${c.status}：响应前 ${c.firstStatements} 条串行查询 ${c.first} 轮往返，正文完 ${c.bodyStatements} 条 ${c.body} 轮，共 ${c.trips} 次往返，响应后 ${c.late}；` +
          `KV 读 ${c.kvRead} 写 ${c.kvWrite}；外部 ${c.external.join('、') || 0}；${c.bindings.join('、')} ${c.ms}ms`,
      )
    }
  }
  return lines.join('\n')
}
