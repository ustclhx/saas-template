import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PUBLIC_READ_FUNCTIONS } from './public-read-functions.ts'

const webRoot = fileURLToPath(new URL('../../', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
}

describe('公开读取登记表与源码一致', () => {
  it('挂 publicRead 中间件的 server function 都登记在 PUBLIC_READ_FUNCTIONS，登记的都确实挂了', () => {
    const found: Record<string, string[]> = {}
    for (const file of sourceFiles(join(webRoot, 'src'))) {
      const source = readFileSync(file, 'utf8')
      // 每个 createServerFn 声明到它的 .handler( 为止，看 .middleware([...]) 里有没有 publicRead
      for (const match of source.matchAll(
        /const\s+(\w+)\s*=\s*createServerFn\b([\s\S]*?)\.handler\(/g,
      )) {
        if (!/\.middleware\(\s*\[[^\]]*\bpublicRead\b/.test(match[2] ?? '')) continue
        const key = relative(webRoot, file).replace(/\\/g, '/')
        found[key] = [...(found[key] ?? []), match[1] as string]
      }
    }
    const sorted = (record: Readonly<Record<string, readonly string[]>>) =>
      Object.fromEntries(
        Object.entries(record)
          .map(([file, names]) => [file, [...names].sort()] as const)
          .sort(([a], [b]) => a.localeCompare(b)),
      )
    // 不一致时：新挂 publicRead 的函数补进 src/server/public-read-functions.ts，去掉的从登记表删除
    expect(sorted(found)).toEqual(sorted(PUBLIC_READ_FUNCTIONS))
  })
})
