/** 前后相接的最多有几个：重叠的（并行）只算一轮 */
export function rounds(trips) {
  let count = 0
  let last = Number.NEGATIVE_INFINITY
  for (const { start, end } of trips.toSorted((a, b) => a.end - b.end)) {
    if (start < last) continue
    count++
    last = end
  }
  return count
}

/**
 * 真正执行了的语句。驱动首次用一条带参数的语句要两次往返，先解析、再执行；只解析的那次并进同一连接上
 * 随后的执行，不单独算。不并的话，两条并行分支错开半步，执行就对不齐，会被当成前后相接而多算。
 */
export function statements(trips) {
  const parsed = new Map()
  const executed = []
  for (const trip of trips.toSorted((a, b) => a.start - b.start)) {
    const start = parsed.get(trip.connection) ?? trip.start
    if (trip.executes) executed.push({ start, end: trip.end })
    if (trip.executes) parsed.delete(trip.connection)
    else parsed.set(trip.connection, start)
  }
  return executed
}

/**
 * 按完成时间分成三段：响应头发出前、正文期间、正文发完后。
 * 交给后台的工作在正文发完后才开始（background.mjs），所以前两段都是这次响应自己的。
 */
export function count(request) {
  const phase = ({ end }) =>
    end === undefined || end > request.end ? 'after' : end > request.headers ? 'body' : 'head'
  const trips = Object.groupBy(request.trips, phase)
  const calls = Object.groupBy(request.calls, phase)
  const summary = (name) => {
    const crossed = trips[name] ?? []
    const of = (kind) => (calls[name] ?? []).filter((call) => call.kind === kind)
    return {
      statements: rounds(statements(crossed)),
      trips: rounds(crossed),
      kvRead: of('kv').filter(({ name }) => /^(get|list)/.test(name)).length,
      kvWrite: of('kv').filter(({ name }) => /^(put|delete)/.test(name)).length,
      external: of('external').map(({ name }) => name),
      bindings: of('binding').map(({ name }) => name),
    }
  }
  return {
    name: request.name,
    status: request.status,
    ms: request.headers - request.start,
    head: summary('head'),
    body: summary('body'),
    after: summary('after'),
  }
}

export function summarize(results) {
  const lines = []
  for (const { step, pass, requests } of results) {
    lines.push(`\n## ${step}（${pass}）`)
    for (const request of requests) {
      const c = count(request)
      lines.push(`${c.name} ${c.status} ${c.ms}ms`)
      for (const [label, part] of [
        ['响应头前', c.head],
        ['正文期间', c.body],
        ['正文后', c.after],
      ]) {
        const others = [...part.external, ...part.bindings]
        if (part.trips || part.kvRead || part.kvWrite || others.length)
          lines.push(
            `  ${label}：语句 ${part.statements} 轮，驱动往返 ${part.trips} 轮；` +
              `KV 读 ${part.kvRead} 写 ${part.kvWrite}；${others.join('、')}`,
          )
      }
    }
  }
  return lines.join('\n')
}
