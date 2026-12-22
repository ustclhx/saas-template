import { EnvValidationError, loadEnv, pluginBindingsShape } from '@saas/config'
import { log } from '@saas/shared/log'
import { z } from 'zod'
import workerPlugins from '../../plugins.worker.gen.ts'
import type { WorkerPluginRegistration } from './plugins.ts'

// 插件绑定状态只在动态请求装配运行时时需要；与入口的环境校验（env.ts）分开，
// 静态请求不必为此加载插件注册表（plugins.worker.gen.ts 会导入各插件的前置处理）。

/** 插件可用状态：`unavailable` 表示其清单声明的必需绑定缺失或形状不对 */
export type PluginStatus = 'up' | 'unavailable'

const pluginStatuses = new WeakMap<object, Readonly<Record<string, PluginStatus>>>()

/**
 * 启用插件声明的 web 绑定按插件分别校验（public-site-availability「插件绑定缺失只影响该插件」）：
 * 不进入全站 checkEnv，缺失时只让该插件的入口返回 503，并在 /api/health 中体现。
 * 部署前由 `pnpm check` 的 scripts/check-plugins.mjs 核对各环境 wrangler 配置，把漏配挡在上线前。
 * 同一 env 对象在 isolate 内只校验并记录一次日志（只含插件 id 与绑定名）。
 */
export function pluginBindingStatus(
  env: unknown,
  plugins: readonly Pick<WorkerPluginRegistration, 'id' | 'bindings'>[] = workerPlugins,
): Readonly<Record<string, PluginStatus>> {
  const key = typeof env === 'object' && env !== null ? env : undefined
  const cached = key && plugins === workerPlugins ? pluginStatuses.get(key) : undefined
  if (cached) return cached
  const statuses: Record<string, PluginStatus> = {}
  for (const plugin of plugins) {
    if (plugin.bindings.length === 0) continue
    try {
      loadEnv(env, z.object(pluginBindingsShape(plugin.bindings)))
      statuses[plugin.id] = 'up'
    } catch (error) {
      if (!(error instanceof EnvValidationError)) throw error
      statuses[plugin.id] = 'unavailable'
      log.error('plugin.bindings_invalid', {
        plugin: plugin.id,
        missing: error.missing,
        invalid: error.invalid,
      })
    }
  }
  if (key && plugins === workerPlugins) pluginStatuses.set(key, statuses)
  return statuses
}
