import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findDuplicateSources } from './check-node-duplicates.mjs'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('findDuplicateSources', () => {
  it('找出进入多个产物文件的仓库源文件，放行启动文件、第三方依赖与虚拟模块', () => {
    dir = mkdtempSync(join(tmpdir(), 'node-duplicates-'))
    const server = join(dir, 'server')
    mkdirSync(join(server, '_ssr'), { recursive: true })
    const map = (file: string, sources: (string | null)[]) =>
      writeFileSync(join(server, file), JSON.stringify({ sources }))
    map('index.mjs.map', ['../packages/shared/src/errors.ts'])
    map('application.mjs.map', [
      '../packages/shared/src/errors.ts',
      '../src/node/http.ts',
      '../node_modules/zod/index.js',
      'virtual:entry',
      null,
    ])
    map('_ssr/ssr.mjs.map', [
      '../../packages/shared/src/errors.ts',
      '../../node_modules/zod/index.js',
      'virtual:entry',
    ])
    expect(findDuplicateSources(server, dir)).toEqual({
      checked: 2,
      duplicates: [
        { file: 'packages/shared/src/errors.ts', outputs: ['_ssr/ssr.mjs', 'application.mjs'] },
      ],
    })
  })
})
