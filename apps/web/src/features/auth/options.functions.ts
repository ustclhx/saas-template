import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { pageAuthUiOptions } from './options.ts'

/**
 * 在服务端读取模板配置与 env，只返回公开的部分。`data` 是访客看到的路径，决定这一页按预渲染页还是动态页取数。
 * 页面用下面的 loadAuthUiOptions，不直接调用。
 */
const getAuthUiOptions = createServerFn({ method: 'GET' })
  .inputValidator((path: string) => String(path))
  .handler(({ data: path }) => {
    const { config, authPageRules } = getWebRuntime()
    const cookie = getRequest().headers.get('cookie')
    return pageAuthUiOptions(templateConfig, config, { path, cookie }, authPageRules)
  })

/**
 * 认证页面的 loader。站内跳转时这是一次单独的请求，只带路径：查询串与片段里可能有邀请编号、回跳目标，
 * 读取选项用不到，也不该多发一遍。
 */
export const loadAuthUiOptions = ({ location }: { location: { publicHref: string } }) =>
  getAuthUiOptions({ data: location.publicHref.replace(/[?#].*$/s, '') })
