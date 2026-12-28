#!/usr/bin/env node
// 首字节测量（design 7.2）：`sample` 采样，`report` 按时间与数据中心对应真实启动 CPU 后分冷热汇总。
// 用法见 README.md。凭据只从环境变量或钥匙串读取，不写入结果。
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import {
  classify,
  createRecorder,
  parsePairs,
  parseTargets,
  readSecret,
  request,
  startupRows,
  summary,
} from './lib.mjs'

const [command, ...args] = process.argv.slice(2)
if (command === 'sample') await sample()
else if (command === 'report') await report()
else throw new Error('用法：ttfb.mjs sample|report …（见 README.md）')

async function sample() {
  const { values } = parseArgs({
    args,
    options: {
      target: { type: 'string', multiple: true },
      'body-env': { type: 'string', multiple: true },
      expect: { type: 'string', multiple: true },
      'cookie-env': { type: 'string' },
      'cookie-keychain': { type: 'string' },
      phase: { type: 'string' },
      n: { type: 'string', default: '50' },
      interval: { type: 'string', default: '1' },
      out: { type: 'string' },
    },
  })
  const targets = parseTargets(values.target)
  const interval = Number(values.interval) * 1000
  if (targets.length === 0 || !values.phase || !values.out)
    throw new Error('需要 --target 名称=地址（可多个）、--phase 状态名称、--out 结果文件')
  const perTarget = (option, read) =>
    new Map(
      parsePairs(values[option], option).map(([name, value]) => {
        if (!targets.some(([target]) => target === name))
          throw new Error(`--${option} 没有对应的地址：${name}`)
        return [name, read(name, value)]
      }),
    )
  const bodies = perTarget('body-env', (name, env) => readSecret({ env }, `${name} 的请求体`))
  const expected = perTarget('expect', (name, value) => {
    if (!/^[1-5]\d\d$/.test(value)) throw new Error(`--expect ${name} 应是一个状态码`)
    return Number(value)
  })
  const cookie =
    values['cookie-env'] || values['cookie-keychain']
      ? readSecret({ env: values['cookie-env'], keychain: values['cookie-keychain'] }, ' Cookie')
      : undefined
  const record = createRecorder(values.out, [cookie, ...bodies.values()])
  for (let round = 0; round < Number(values.n); round++) {
    for (let index = 0; index < targets.length; index++) {
      const [name, url] = targets[(round + index) % targets.length]
      // 间隔不短于一分钟时对齐到整分后 2 秒，保证一分钟内只有一次请求，冷启动才能对得上
      await sleep(interval < 60_000 ? interval : interval - (Date.now() % interval) + 2000)
      const result = record({
        phase: values.phase,
        target: name,
        expectedStatus: expected.get(name) ?? 200,
        ...(await request(url, { cookie, body: bodies.get(name) })),
      })
      console.log(
        `${result.at} ${name} ${result.status ?? result.error} ${result.colo ?? '-'} ${result.waitMs ?? '-'} ms`,
      )
    }
  }
}

async function report() {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      script: { type: 'string', multiple: true },
      placed: { type: 'string', multiple: true, default: [] },
      'token-env': { type: 'string', default: 'CLOUDFLARE_API_TOKEN' },
      'token-keychain': { type: 'string' },
      out: { type: 'string' },
    },
  })
  const samples = positionals.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  )
  const scripts = new Map(
    parsePairs(values.script, 'script').map(([name, list]) => [
      name,
      list.split(',').filter(Boolean),
    ]),
  )
  const unlisted = [...new Set(samples.map((item) => item.target))].filter(
    (name) => !scripts.get(name)?.length,
  )
  if (samples.length === 0 || unlisted.length > 0)
    throw new Error(
      `需要采样文件，并为每个地址写 --script 名称=Worker[,Worker]：${unlisted.join('、')}`,
    )
  const names = new Set([...scripts.values()].flat())
  const unused = values.placed.filter((script) => !names.has(script))
  if (unused.length > 0) throw new Error(`--placed 没有出现在 --script 里：${unused.join('、')}`)
  const account = readSecret({ env: 'CLOUDFLARE_ACCOUNT_ID' }, '账号')
  const token = readSecret(
    { env: values['token-env'], keychain: values['token-keychain'] },
    ' Cloudflare 令牌',
  )

  const times = samples.map((item) => Date.parse(item.at))
  const from = new Date(Math.min(...times) - 60_000).toISOString()
  const to = new Date(Math.max(...times) + 60_000).toISOString()
  const rows = new Map()
  for (const script of names) {
    rows.set(script, await startupRows({ account, token, script, from, to }))
    console.log(`${script}：${rows.get(script).length} 行统计`)
  }

  const record = createRecorder(values.out, [token])
  const groups = new Map()
  const startups = new Map()
  let unknown = 0
  for (const item of samples) {
    const result = classify(item, samples, { scripts, rows, placed: values.placed })
    const saved = record({ ...item, ...result })
    const key = `${item.phase} ${item.target} ${item.colo ?? '-'} ${result.state}`
    groups.set(key, [...(groups.get(key) ?? []), saved.waitMs])
    if (result.state === '未知') unknown++
    if (result.state !== '冷') continue
    for (const [script, worker] of Object.entries(result.workers))
      if (worker.state === '冷') {
        const startup = `${item.phase} ${script} ${worker.colo}`
        startups.set(startup, [...(startups.get(startup) ?? []), worker.startupMs])
      }
  }
  const print = (title, entries) => {
    console.log(`\n${title}`)
    for (const [key, list] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
      const { n, p50, p75 } = summary(list.filter((value) => value !== null))
      console.log(`${key}：${n} 次，中位数 ${p50} ms，p75 ${p75} ms`)
    }
  }
  print('首字节（已扣除连接时间）：状态 地址 入口数据中心 冷热', groups)
  print('启动 CPU：状态 Worker 执行数据中心', startups)
  if (unknown > 0)
    console.log(
      `\n${unknown} 条未知，不计入冷热。Cloudflare 的统计可能迟到，可稍后用同一采样文件重跑。`,
    )
}
