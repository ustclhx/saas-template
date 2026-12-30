import type { TemplateConfig } from '@saas/config'

/** 构建前置时可用的公开配置（config.project.ts 的参数）。构建脚本也引用本文件，不放 Workers 的类型。 */
export interface FrontConfigSource {
  /** 主 Worker 在所选环境的公开变量（wrangler.jsonc 的 vars） */
  readonly vars: Readonly<Record<string, string | undefined>>
  readonly config: TemplateConfig
}
