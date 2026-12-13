import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'
import { PUBLIC_READ_FUNCTIONS } from '../src/server/public-read-functions.ts'

/**
 * 登记的公开读取函数在生产构建里的函数 ID。函数 ID 不改写，沿用 TanStack Start 的默认规则：
 * sha256(「相对 apps/web 的文件--变量名_createServerFn_handler」)（start-plugin-core 的
 * start-compiler/compiler.js generateFunctionId）。发布前打开的页面继续用同一 ID 请求新服务端。
 * 构建结束时 publicReadFunctionIds 插件核对服务端产物确实含有这些 ID，框架改了规则即构建失败。
 */
export function publicReadFunctionId(file: string, name: string) {
  return createHash('sha256').update(`${file}--${name}_createServerFn_handler`).digest('hex')
}

export function publicReadFunctionIdList(
  registry: Readonly<Record<string, readonly string[]>> = PUBLIC_READ_FUNCTIONS,
) {
  return Object.entries(registry)
    .flatMap(([file, names]) => names.map((name) => publicReadFunctionId(file, name)))
    .sort()
}

/**
 * 把公开读取函数 ID 集合注入为 __PUBLIC_READ_FUNCTION_IDS__（server/public-read-functions.ts 精确查表）。
 * Cloudflare 与 Node 构建（scripts/vite-shared.ts）、各 vitest 配置都挂它；未注入时没有函数被当成公开读取。
 */
export function publicReadFunctionIds(): Plugin {
  const ids = publicReadFunctionIdList()
  let checked = false
  return {
    name: 'saas:public-read-function-ids',
    config: () => ({ define: { __PUBLIC_READ_FUNCTION_IDS__: JSON.stringify(ids) } }),
    // 服务端按框架生成的函数清单（按函数 ID 查找）分发；登记的 ID 不在清单里，说明框架默认 ID 规则变了，
    // 或登记的文件、导出名不存在。只看清单模块本身，注入的 ID 集合不算。
    transform(code, id) {
      if (this.environment?.mode !== 'build' || this.environment.name !== 'ssr') return
      if (!id.includes('tanstack-start-server-fn-resolver')) return
      checked = true
      const missing = ids.filter(
        (functionId) => !new RegExp(`['"]${functionId}['"]\\s*:`).test(code),
      )
      if (missing.length > 0)
        this.error(
          `公开读取函数 ID 不在服务端函数清单里（${missing.join(', ')}）：核对 src/server/public-read-functions.ts 的登记，` +
            '以及 scripts/public-read-function-ids.ts 与 TanStack Start 默认函数 ID 规则是否一致',
        )
    },
    buildEnd(error) {
      if (error || this.environment?.mode !== 'build' || this.environment.name !== 'ssr') return
      if (!checked)
        this.error(
          '没有找到 TanStack Start 的服务端函数清单，无法核对公开读取函数 ID（scripts/public-read-function-ids.ts）',
        )
    },
  }
}
