import { createConnection, createServer } from 'node:net'

const PARSE = 'P'
const EXECUTE = 'E'
const QUERY = 'Q'
const READY = 'Z'

/** 按 PostgreSQL 的消息长度切分：一条消息可能拆在几块里到达，凑齐才交出 */
export function messages() {
  let rest = Buffer.alloc(0)
  return (chunk) => {
    rest = Buffer.concat([rest, chunk])
    const complete = []
    while (rest.length >= 5) {
      const size = 1 + rest.readUInt32BE(1)
      if (rest.length < size) break
      complete.push({ type: String.fromCharCode(rest[0]), body: rest.subarray(5, size) })
      rest = rest.subarray(size)
    }
    return complete
  }
}

/**
 * Postgres 的本机转发层：登录完成后，数据库的每次应答都晚 `delay` 毫秒送到。
 * 一次「往返」从客户端开始发送算起，到下一次开始发送前收到的最后一段应答为止；一次发出的多条语句算一次。
 */
export async function startProxy(connectionString) {
  const target = new URL(connectionString)
  const trips = []
  const state = { delay: 0 }
  let connections = 0
  const server = createServer((client) => {
    const database = createConnection(Number(target.port), target.hostname)
    client.setNoDelay(true)
    database.setNoDelay(true)
    const sent = messages()
    const received = messages()
    const connection = ++connections
    let startup = Buffer.alloc(0)
    let request
    let ready = false
    let answered = true
    let trip
    client.on('data', (chunk) => {
      if (!ready) startup = Buffer.concat([startup, chunk])
      else {
        if (answered) {
          trip = {
            request,
            connection,
            start: Date.now(),
            end: undefined,
            sql: [],
            executes: false,
          }
          trips.push(trip)
          answered = false
        }
        for (const { type, body } of sent(chunk)) {
          if (type === EXECUTE || type === QUERY) trip.executes = true
          // 语句原文只用于认出是哪条查询
          if (type === QUERY) trip.sql.push(body.toString('utf8', 0, body.indexOf(0)))
          if (type === PARSE) {
            const name = body.indexOf(0)
            trip.sql.push(body.toString('utf8', name + 1, body.indexOf(0, name + 1)))
          }
        }
      }
      database.write(chunk)
    })
    database.on('data', (chunk) => {
      if (!ready) {
        // 第一条「可以接收查询」表示登录完成
        if (received(chunk).some(({ type }) => type === READY)) {
          ready = true
          request = Number(startup.toString('latin1').match(/request-(\d+)/)?.[1])
        }
        client.write(chunk)
        return
      }
      const current = trip
      setTimeout(() => {
        if (current) current.end = Date.now()
        answered = true
        if (!client.destroyed) client.write(chunk)
      }, state.delay)
    })
    const close = () => {
      client.destroy()
      database.destroy()
    }
    for (const socket of [client, database]) socket.on('error', close).on('close', close)
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const url = new URL(connectionString)
  url.port = String(server.address().port)
  return {
    url: url.href,
    state,
    drain: () => trips.splice(0),
    stop: () => server.close(),
  }
}
