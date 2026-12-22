import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkPvuvScript,
  downloadScript,
  EXIT,
  PVUV_FJS_SHA256,
  run,
  sha256,
} from './check-pvuv-fjs.mjs'

// 与线上 f.js 相同的传输写法（压缩代码的片段），填充到足够长度
const padding = `/*${'x'.repeat(1200)}*/`
const current = `${padding}function P(e){let t=JSON.stringify(S);if(e&&d.sendBeacon){d.sendBeacon(ge+"/in",t);return}fetch(ge+"/in",{method:"POST",body:t});}function V(){fetch(ge+"/v",{})}`

test('当前写法：只用 fetch / sendBeacon 发往 /in', () => {
  assert.deepEqual(checkPvuvScript(current), [])
})

test('改用 XHR、图片信标或新路径时报告', () => {
  assert.match(
    checkPvuvScript(`${current};var x=new XMLHttpRequest();x.open("POST",ge+"/in")`).join(),
    /XMLHttpRequest/,
  )
  assert.match(checkPvuvScript(`${current};new Image().src=ge+"/p"`).join(), /图片信标/)
  assert.match(checkPvuvScript(`${current};fetch(ge+"/collect")`).join(), /\/collect/)
  assert.match(checkPvuvScript(`${current};fetch(\`\${ge}/collect\`)`).join(), /\/collect/)
  assert.match(checkPvuvScript(`${current};fetchLater(ge+"/in")`).join(), /fetchLater/)
  assert.match(
    checkPvuvScript(current.replaceAll('sendBeacon', 'beacon')).join(),
    /不再使用 sendBeacon/,
  )
  assert.deepEqual(checkPvuvScript(''), ['f.js 内容为空或过短'])
  // 已复核过的 fs.js 不提示；按 f.js 地址拼出的其他文件名提示人工复核
  assert.deepEqual(checkPvuvScript(`${current};r.src=new URL("fs.js",v.src).href`), [])
  assert.match(
    checkPvuvScript(`${current};r.src=new URL("ads.js",v.src).href`).join(),
    /新的 new URL\(\) 字面量首参：ads\.js，需人工复核/,
  )
})

test('哈希按字节计算，固定值是 64 位十六进制', async () => {
  assert.match(PVUV_FJS_SHA256, /^[0-9a-f]{64}$/)
  assert.equal(
    await sha256('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  )
})

/** 按顺序返回给定结果的假 fetch；Error 表示网络错误或超时 */
function fakeFetch(...results) {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    const result = results[calls.length - 1]
    if (result instanceof Error) throw result
    return { ok: result.status < 400, status: result.status, text: async () => result.body }
  }
  return { fetchImpl, calls }
}

const quiet = { retryDelayMs: 0, log: () => {} }

test('下载失败时重试一次，重试成功就返回内容', async () => {
  const { fetchImpl, calls } = fakeFetch({ status: 503 }, { status: 200, body: current })
  assert.deepEqual(await downloadScript({ fetchImpl, ...quiet }), { ok: true, source: current })
  assert.equal(calls.length, 2)
})

test('重试后仍失败时返回下载错误，run 用下载失败的退出码', async () => {
  const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' })
  const { fetchImpl, calls } = fakeFetch(new TypeError('fetch failed'), timeout)
  const result = await downloadScript({ fetchImpl, ...quiet })
  assert.deepEqual(result, { ok: false, error: '超时' })
  assert.equal(calls.length, 2)

  const errors = []
  const code = await run({ download: async () => result, error: (line) => errors.push(line) })
  assert.equal(code, EXIT.download)
  assert.equal(EXIT.download, 2)
  assert.match(errors.join(), /重试后仍失败：超时。这是下载问题，不代表 f\.js 内容变化/)
})

test('哈希变化时用内容变化的退出码', async () => {
  const errors = []
  const error = (line) => errors.push(line)
  const changed = await run({ download: async () => ({ ok: true, source: current }), error })
  assert.equal(changed, EXIT.changed)
  assert.equal(EXIT.changed, 1)
  assert.match(errors.join(), /pvuv f\.js 已变化：SHA-256 [0-9a-f]{64}/)
  assert.match(errors.join(), /辅助检查（传输方式）未发现问题/)
})

test('路径含空格与中文时直接运行仍执行检查，不会静默通过', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pvuv 巡检 '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const scriptDir = join(dir, '脚本 目录')
  mkdirSync(scriptDir)
  const script = join(scriptDir, 'check-pvuv-fjs.mjs')
  copyFileSync(fileURLToPath(new URL('./check-pvuv-fjs.mjs', import.meta.url)), script)
  // 入口判断依赖 ./lib/is-main.mjs，随脚本一起复制
  mkdirSync(join(scriptDir, 'lib'))
  copyFileSync(
    fileURLToPath(new URL('./lib/is-main.mjs', import.meta.url)),
    join(scriptDir, 'lib', 'is-main.mjs'),
  )
  // 预加载替换全局 fetch，返回一份内容不同的 f.js：不访问网络，main 执行时必然以内容变化退出
  const preload = join(dir, 'fake-fetch.mjs')
  writeFileSync(
    preload,
    `globalThis.fetch = async () => new Response(${JSON.stringify(current)}, { status: 200 })\n`,
  )
  const child = spawnSync(process.execPath, ['--import', preload, script], { encoding: 'utf8' })
  assert.equal(child.status, EXIT.changed, child.stderr)
  assert.match(child.stderr, /pvuv f\.js 已变化/)
})
