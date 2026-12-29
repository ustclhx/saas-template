import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

// 用真的 Vite 与 Wrangler 读：升级后它们若换了读法，这里会先失败
const PROBE = `
import fs, { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { loadEnv } from 'vite'
import { unstable_getVarsForDev } from 'wrangler'
const dir = process.argv[1]
const attempt = async (read) => { try { return String(await read()) } catch (error) { return error.code } }
console.log(JSON.stringify({
  vite: Object.keys(loadEnv('development', dir, 'PROBE')),
  wrangler: Object.keys(unstable_getVarsForDev(dir + '/wrangler.jsonc', undefined, {}, undefined, true)),
  exists: existsSync(dir + '/.dev.vars'),
  sync: await attempt(() => readFileSync(dir + '/.env')),
  promise: await attempt(() => readFile(dir + '/.env.local')),
  callback: await attempt(() => new Promise((done, fail) => fs.readFile(dir + '/.env', (error, data) => error ? fail(error) : done(data)))),
  other: await attempt(() => readFileSync(dir + '/.environment')),
}))`
const web = fileURLToPath(new URL('..', import.meta.url))
const isolate = new URL('./local-demo-isolate.mjs', import.meta.url).href
let directory: string

beforeEach(() => {
  mkdirSync(join(web, 'node_modules/.cache'), { recursive: true })
  directory = mkdtempSync(join(web, 'node_modules/.cache/isolate-'))
  for (const file of ['.env', '.env.local', '.dev.vars', '.environment'])
    writeFileSync(join(directory, file), `PROBE_${file.replaceAll('.', '_')}=1`)
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const read = (...args: string[]) => {
  const result = spawnSync(
    process.execPath,
    [...args, '--input-type=module', '-e', PROBE, directory],
    { cwd: web, encoding: 'utf8' },
  )
  return JSON.parse(result.stdout.trim().split('\n').at(-1) || JSON.stringify(result.stderr))
}

it('加载后 Vite、Wrangler 与直接读取都看不到环境文件，其他文件照常', () => {
  const other = 'PROBE__environment=1'
  expect(read()).toMatchObject({ vite: ['PROBE__env', 'PROBE__env_local'], exists: true, other })
  expect(read('--import', isolate)).toEqual({
    vite: [],
    wrangler: [],
    exists: false,
    sync: 'ENOENT',
    promise: 'ENOENT',
    callback: 'ENOENT',
    other,
  })
})
