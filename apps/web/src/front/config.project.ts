// 项目自有：模板只创建本文件，之后不再修改。项目钩子（./project.ts）要用的公开配置写在这里。
import type { FrontConfigSource } from './config-source.ts'

/**
 * 前置的部署配置不写 vars，钩子因此读不到站点标识、语言清单这类公开配置。`pnpm build` 打包前置时运行本函数，
 * 把返回值写进前置的代码，钩子从参数里取：`gateProjectRequest(request, env, config)`、`finalizeResponse(…, { config })`。
 * 参数：`vars` 是主 Worker 在所选环境（预发、正式）的公开变量，`config` 是模板配置。例如：
 *
 *   return {
 *     pvuv: pvuvSite(config.features.analytics, vars), // '@saas/config/analytics'
 *     locales: config.i18n.locales,
 *   }
 *
 * 返回值要能写成 JSON，只放公开内容：密钥不在 `vars` 里，照旧声明在 ProjectFrontEnv、录入前置的密钥。
 * 本文件只在构建时运行，引用的代码不进前置，可以正常使用 `@saas/config`。
 */
export function projectFrontConfig(_source: FrontConfigSource) {
  return {}
}

export type ProjectFrontConfig = ReturnType<typeof projectFrontConfig>
