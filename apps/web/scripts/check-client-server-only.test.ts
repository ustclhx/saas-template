import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BUNDLER_RUNTIME_MODULE, bundlerRuntimeMap } from './bundler-runtime-map.ts'
import {
  findServerOnlyModules,
  isForwardOnly,
  sourcePackages,
} from './check-client-server-only.mjs'

let dir = ''
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = ''
})

function script(path: string, code: string, map?: string[] | string) {
  mkdirSync(join(dir, path, '..'), { recursive: true })
  writeFileSync(join(dir, path), code)
  if (map !== undefined)
    writeFileSync(
      join(dir, `${path}.map`),
      typeof map === 'string' ? map : JSON.stringify({ version: 3, sources: map }),
    )
}

const POSTGRES = '../../../../node_modules/.pnpm/postgres@3.4.9/node_modules/postgres/src/bytes.js'

describe('客户端包不得打包服务端依赖', () => {
  it('常规分包混入真实驱动模块时按 sourcemap 来源报出，不依赖代码里的字符串；子目录与 .mjs 同样扫描', () => {
    dir = mkdtempSync(join(tmpdir(), 'client-server-only-'))
    // 模拟账单路由分包只打包了 postgres 的 src/bytes.js：代码里只有 Buffer.allocUnsafe，没有类名特征
    script('assets/billing-Abc123.js', 'const b=Buffer.allocUnsafe(1);export{b};', [
      '../../src/routes/app/$slug/billing.tsx',
      POSTGRES,
    ])
    script('assets/nested/billing.js', 'const b=Buffer.allocUnsafe(1);export{b};', [POSTGRES])
    script('scripts/billing.js', 'const b=Buffer.allocUnsafe(1);export{b};', [POSTGRES])
    script('assets/billing.mjs', 'const b=Buffer.allocUnsafe(1);export{b};', [POSTGRES])
    script('scripts/nested/pay-Def456.js', 'export const x=1;', [
      '../../../../../node_modules/.pnpm/stripe@23.0.0/node_modules/stripe/esm/stripe.esm.worker.js',
    ])
    // 有映射、来源全是项目自身模块：说明文字里提到 api.stripe.com / PostgresError 也不算
    script('assets/clean-Ghi789.js', 'const t="see api.stripe.com, PostgresError";export{t};', [
      '../../../../node_modules/.pnpm/react@19.2.0/node_modules/react/index.js',
      '../../src/features/billing/stripe-copy.ts',
    ])
    expect(findServerOnlyModules(dir).map(({ file, package: name }) => [file, name])).toEqual([
      [join('assets', 'billing-Abc123.js'), 'postgres'],
      [join('assets', 'billing.mjs'), 'postgres'],
      [join('assets', 'nested', 'billing.js'), 'postgres'],
      [join('scripts', 'billing.js'), 'postgres'],
      [join('scripts', 'nested', 'pay-Def456.js'), 'stripe'],
    ])
  })

  it('缺少、无法解析或来源列表为空的 sourcemap：只放行纯转发，含实际代码时报出', () => {
    dir = mkdtempSync(join(tmpdir(), 'client-server-only-'))
    script('assets/forward-1.js', 'import{p as e}from"./client-1.js";export{e as getCount};')
    script('assets/code-2.js', 'const b=Buffer.allocUnsafe(1);export{b};')
    script('assets/broken-3.js', 'const b=Buffer.allocUnsafe(1);export{b};', '{not json')
    script('assets/forward-broken-4.js', 'export{a}from"./a.js";', '{not json')
    // 能读成 JSON、但来源列表为空或含 null / 空字符串的映射同样无法核对来源
    script('assets/empty-5.js', 'const b=Buffer.allocUnsafe(1);export{b};', [])
    script(
      'assets/null-6.js',
      'const b=Buffer.allocUnsafe(1);export{b};',
      JSON.stringify({ version: 3, sources: [null], mappings: 'AAAA' }),
    )
    script('assets/blank-7.js', 'const b=Buffer.allocUnsafe(1);export{b};', [''])
    script('assets/forward-empty-8.js', 'export{a}from"./a.js";', [])
    expect(findServerOnlyModules(dir)).toEqual([
      { file: join('assets', 'blank-7.js'), reason: 'invalid-sourcemap' },
      { file: join('assets', 'broken-3.js'), reason: 'invalid-sourcemap' },
      { file: join('assets', 'code-2.js'), reason: 'missing-sourcemap' },
      { file: join('assets', 'empty-5.js'), reason: 'invalid-sourcemap' },
      { file: join('assets', 'null-6.js'), reason: 'invalid-sourcemap' },
    ])
  })

  it('打包器的运行时凭构建补上的 sourcemap 通过；同名同体积的业务代码、映射损坏的都报出', async () => {
    dir = mkdtempSync(join(tmpdir(), 'client-server-only-'))
    const runtime = 'var e=Object.create,t=(n,r)=>()=>(r||n((r={exports:{}}).exports,r),r.exports);'
    const name = 'assets/rolldown-runtime-hePW80VL.js'
    const emitted: { fileName?: string; source?: unknown }[] = []
    const chunk = (fileName: string, moduleIds: string[]) => ({
      type: 'chunk',
      fileName,
      moduleIds,
      map: null,
      code: `${runtime}export{t};`,
    })
    const { generateBundle } = bundlerRuntimeMap()
    if (typeof generateBundle !== 'function') throw new Error('插件写法变了')
    const mixed = 'assets/rolldown-runtime-mixed.js'
    await generateBundle.call(
      { emitFile: (file: (typeof emitted)[number]) => emitted.push(file) } as never,
      {} as never,
      {
        [name]: chunk(name, [BUNDLER_RUNTIME_MODULE]),
        [mixed]: chunk(mixed, [BUNDLER_RUNTIME_MODULE, '/src/a.ts']),
        'assets/rolldown-runtime-other.js': chunk('assets/rolldown-runtime-other.js', [
          '/src/a.ts',
        ]),
      } as never,
      false,
    )
    expect(emitted.map(({ fileName }) => fileName)).toEqual([`${name}.map`])

    script(name, `${runtime}export{t};`, String(emitted[0]?.source))
    script(mixed, `${runtime}export{t};`)
    const business = 'const b=Buffer.allocUnsafe(1);export{b};'
    script('assets/rolldown-runtime-business.js', business.padEnd(runtime.length + 10, ' '))
    script('assets/rolldown-runtime-broken.js', `${runtime}export{t};`, '{not json')
    expect(findServerOnlyModules(dir)).toEqual([
      { file: join('assets', 'rolldown-runtime-broken.js'), reason: 'invalid-sourcemap' },
      { file: join('assets', 'rolldown-runtime-business.js'), reason: 'missing-sourcemap' },
      { file: join('assets', 'rolldown-runtime-mixed.js'), reason: 'missing-sourcemap' },
    ])
  })

  it('包名按 pnpm 路径取真实包，带作用域的包也认得', () => {
    expect(sourcePackages(POSTGRES)).toEqual(['postgres'])
    expect(
      sourcePackages(
        '../node_modules/.pnpm/@neondatabase+serverless@1.0.0/node_modules/@neondatabase/serverless/index.mjs',
      ),
    ).toContain('@neondatabase/serverless')
    expect(isForwardOnly('import"./a.js";export{b as c}from"./b.js";/* x */')).toBe(true)
    expect(
      isForwardOnly('import{a as b,c}from"./d.js";import e,{f}from"./g.js";export*from"./h.js";'),
    ).toBe(true)
    expect(isForwardOnly('export const a=Buffer.allocUnsafe(1);')).toBe(false)
    expect(isForwardOnly('export default function(){}')).toBe(false)
    expect(isForwardOnly('Buffer.allocUnsafe(1);export{}')).toBe(false)
  })
})
