import { readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { parseSync } from 'oxc-parser'
import { describe, expect, it } from 'vitest'

// 旧标签页换号保护（@saas/auth/account-user）：帐户页上的表单写的是「当前用户自己」，
// 必须用 accountAuthClient(页面加载时的用户 id) 发请求，服务端才能在另一标签页换号后拒绝。
// 静态扫描帐户页路由直接引入的组件文件：不许引入不带用户 id 的 authClient。
// 帐户页新增分区时自动纳入；server function 的 accountUserId 由类型检查保证（validator 必填）。

const ROOT = join(import.meta.dirname, '../../../../..')
const ACCOUNT_ROUTE = 'apps/web/src/routes/account/index.tsx'

function imports(file: string) {
  const source = readFileSync(join(ROOT, file), 'utf8')
  const result = parseSync(file, source)
  if (result.errors.length > 0) throw new Error(`${file} 解析失败`)
  return result.program.body.flatMap((statement) =>
    statement.type === 'ImportDeclaration' ? [statement] : [],
  )
}

/** 帐户页路由引入的本仓库组件文件（.tsx） */
const sectionFiles = imports(ACCOUNT_ROUTE)
  .map((statement) => statement.source.value)
  .filter((source) => source.startsWith('.') && source.endsWith('.tsx'))
  .map((source) => relative(ROOT, join(ROOT, dirname(ACCOUNT_ROUTE), source)))

describe('帐户页的写入都带页面加载时的用户 id', () => {
  it('扫到帐户页的分区组件', () => {
    expect(sectionFiles).toContain('apps/web/src/features/settings/account-sections.tsx')
    expect(sectionFiles).toContain('apps/web/src/features/deletion/deletion-section.tsx')
  })

  it.each(sectionFiles)('%s 不引入 authClient', (file) => {
    const offending = imports(file).flatMap((statement) =>
      statement.specifiers.flatMap((specifier) =>
        specifier.type === 'ImportSpecifier' &&
        specifier.imported.type === 'Identifier' &&
        specifier.imported.name === 'authClient'
          ? [statement.source.value]
          : [],
      ),
    )
    expect(
      offending,
      `${file} 在帐户页上渲染：改用 accountAuthClient(user.id)（features/auth/auth-client.ts），` +
        '另一标签页换了账号时服务端会拒绝，不把修改写进新账号',
    ).toEqual([])
  })
})
