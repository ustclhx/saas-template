import { createConnection, createServer } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { deferBackground } from './background.mjs'
import { startProxy } from './proxy.mjs'
import { count } from './summarize.mjs'

const trip = (start, end, executes = true, connection = 1) => ({ start, end, executes, connection })
const request = { start: 0, headers: 100, end: 200 }

it('与渲染重叠的后台工作推迟到正文发完后开始', async () => {
  const log = []
  const response = Promise.withResolvers()
  Object.assign(globalThis, {
    __afterResponse: async (start) => {
      await response.promise
      return start()
    },
  })
  const source =
    'runtime.background?.waitUntil(refresh(")", (started) => read(started)).finally(() => {}))'
  const pending = []
  new Function('runtime', 'refresh', deferBackground(source))(
    { background: { waitUntil: (work) => pending.push(work) } },
    async () => log.push('后台'),
  )
  await wait(5)
  log.push('正文发完')
  response.resolve()
  await Promise.all(pending)
  expect(log).toEqual(['正文发完', '后台'])
})

it('按完成时间分段：正文结束时还没完成的查询和之后的外部请求不算进响应', () => {
  const result = count({
    ...request,
    trips: [trip(10, 60), trip(110, 160), trip(190, 203)],
    calls: [{ kind: 'external', name: 'late', start: 210, end: 220 }],
  })
  expect([result.head, result.body, result.after].map(({ statements }) => statements)).toEqual([
    1, 1, 1,
  ])
  expect([result.head.external, result.body.external, result.after.external]).toEqual([
    [],
    [],
    ['late'],
  ])
})

it('并行两条再接一条，中间夹着重叠的解析，语句仍是 2 轮', () => {
  // 连接 1、2 各执行一条，连接 1 再接一条；连接 3 只有两次短解析，让驱动往返多出一轮
  const { head } = count({
    ...request,
    trips: [
      trip(0, 30, true, 1),
      trip(0, 40, true, 2),
      trip(30, 34, false, 3),
      trip(34, 39, false, 3),
      trip(40, 70, true, 1),
    ],
    calls: [],
  })
  expect(head).toMatchObject({ statements: 2, trips: 4 })
})

it('两条并行分支错开半步，不会多算语句轮数', () => {
  const branch = (offset, connection) => [
    trip(offset, offset + 10, false, connection),
    trip(offset + 10, offset + 20, true, connection),
  ]
  const { head } = count({ ...request, trips: [...branch(0, 1), ...branch(10, 2)], calls: [] })
  expect(head.statements).toBe(1)
})

it('就绪报文与查询拆成几块到达时不漏数', async () => {
  const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49])
  const text = Buffer.from('select 1\0')
  const query = Buffer.concat([Buffer.from([0x51, 0, 0, 0, 4 + text.length]), text])
  const database = createServer(async (socket) => {
    socket.setNoDelay(true)
    socket.on('error', () => {})
    socket.once('data', async () => {
      socket.write(ready.subarray(0, 3))
      await wait(20)
      socket.write(ready.subarray(3))
      let waiting = query.length
      socket.on('data', (chunk) => {
        waiting -= chunk.length
        if (waiting === 0) socket.write(ready)
      })
    })
  })
  await new Promise((done) => database.listen(0, '127.0.0.1', done))
  const address = database.address()
  const proxy = await startProxy(`postgres://app@127.0.0.1:${address.port}/db`)
  const client = createConnection(Number(new URL(proxy.url).port), '127.0.0.1')
  client.setNoDelay(true)
  let received = 0
  client.on('data', (chunk) => {
    received += chunk.length
  })
  const until = async (bytes) => {
    while (received < bytes) await wait(5)
  }
  try {
    client.write('application_name\0request-7\0')
    await until(ready.length)
    client.write(query.subarray(0, 4))
    await wait(20)
    client.write(query.subarray(4))
    await until(ready.length * 2)
    expect(proxy.drain()).toMatchObject([{ request: 7, executes: true, sql: ['select 1'] }])
  } finally {
    client.destroy()
    proxy.stop()
    database.close()
  }
})
