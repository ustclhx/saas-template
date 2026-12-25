#!/usr/bin/env node
// 新建连接测试（design 7.1）：轮流请求各个地址，每次新建连接，保存失败阶段、尝试的 IP 与脱敏后的 curl 错误。
// 用法见 README.md。不发送 Cookie 或任何凭据。
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { createRecorder, parseTargets, request, summary } from './lib.mjs'

const { values } = parseArgs({
  options: {
    target: { type: 'string', multiple: true },
    network: { type: 'string' },
    n: { type: 'string', default: '300' },
    interval: { type: 'string', default: '0' },
    'max-time': { type: 'string', default: '15' },
    'bypass-proxy': { type: 'boolean', default: false },
    interface: { type: 'string' },
    resolve: { type: 'string', multiple: true },
    ip: { type: 'string' },
    out: { type: 'string' },
  },
})
const targets = parseTargets(values.target)
const rounds = Number(values.n)
if (targets.length === 0 || !values.network || !values.out || !(rounds > 0))
  throw new Error('需要 --target 名称=地址（可多个）、--network 网络名称、--out 结果文件')
if (values.ip && !['4', '6'].includes(values.ip)) throw new Error('--ip 只能是 4 或 6')

const record = createRecorder(values.out)
// 没有拿到状态码也算失败
const isFailure = (item) => item.exitCode !== 0 || item.status === null
const results = new Map(targets.map(([name]) => [name, []]))
for (let round = 0; round < rounds; round++) {
  // 每轮换一个起点，避免某个地址总排在最前
  for (let index = 0; index < targets.length; index++) {
    const [name, url] = targets[(round + index) % targets.length]
    const sample = await request(url, {
      maxTime: Number(values['max-time']),
      bypassProxy: values['bypass-proxy'],
      interface: values.interface,
      resolve: values.resolve,
      ipVersion: values.ip,
    })
    const saved = record({ network: values.network, target: name, round, ...sample })
    results.get(name).push(saved)
    if (isFailure(saved))
      console.log(
        `失败 ${name} ${saved.at} 退出码 ${saved.exitCode}，停在${saved.stage ?? '未知阶段'}：${saved.error ?? '没有状态码'}`,
      )
    await sleep(Number(values.interval))
  }
}

const count = (items, key) =>
  Object.entries(Object.groupBy(items, (item) => String(item[key])))
    .map(([value, group]) => `${value}×${group.length}`)
    .join(' ')
console.log(`\n网络：${values.network}`)
for (const [name, items] of results) {
  const failed = items.filter(isFailure)
  const tls = summary(items.flatMap((item) => item.tlsMs ?? []))
  console.log(
    `${name}：${items.length} 次，失败 ${failed.length} 次；握手中位数 ${tls.p50} ms、p75 ${tls.p75} ms；状态 ${count(items, 'status')}；数据中心 ${count(items, 'colo')}；IP ${count(items, 'ip')}`,
  )
}
