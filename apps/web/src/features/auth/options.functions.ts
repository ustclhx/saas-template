import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { pageAuthUiOptions } from './options.ts'

/**
 * 认证页面的 loader：在服务端读取模板配置与 env，只返回公开的部分。
 * `data` 是访客看到的完整路径（路由的 `location.publicHref`），决定这一页按预渲染页还是动态页取数。
 */
export const getAuthUiOptions = createServerFn({ method: 'GET' })
  .inputValidator((path: string) => String(path))
  .handler(({ data: path }) => {
    const { config, authPageRules } = getWebRuntime()
    const cookie = getRequest().headers.get('cookie')
    return pageAuthUiOptions(templateConfig, config, { path, cookie }, authPageRules)
  })
