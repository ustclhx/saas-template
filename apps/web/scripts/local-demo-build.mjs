// 本地演示（`pnpm dev:demo`、`pnpm preview:demo`）在开发与构建时的公共设置：两份 Vite 配置、构建后处理与本机启动都从这里取。
// 演示产物写到 .wrangler/ 下单独的目录：不会盖掉正式产物，提交、镜像、生成器与各项检查本来就跳过那里。CI 与指定了部署环境的构建不允许做成演示。

/** 演示的站点地址；没有开演示时为 null。地址由 scripts/local-demo.mjs 选好端口后给出 */
export function localDemoUrl(env = process.env) {
  if (!env.LOCAL_DEMO) return null
  const blocked = ['CI', 'CLOUDFLARE_ENV', 'WRANGLER_DEPLOY_CONFIG'].filter((name) => env[name])
  if (blocked.length)
    throw new Error(`本地演示不能用于 CI 或部署：先去掉环境变量 ${blocked.join('、')}`)
  if (env.LOCAL_DEMO !== '1' || !env.WEB_PORT)
    throw new Error('本地演示用 pnpm dev:demo 或 pnpm preview:demo 打开，不要自己设置 LOCAL_DEMO')
  return `http://localhost:${env.WEB_PORT}`
}

/** 构建产物目录名（相对 apps/web） */
export function webOutput(target, env = process.env) {
  if (localDemoUrl(env)) return `.wrangler/local-demo/${target}`
  return target === 'node' ? '.output' : 'dist'
}

/** 演示不向任何外部服务发请求：统计、热力图与人机验证一律关闭 */
export function demoTemplateConfig(config) {
  return {
    ...config,
    features: { ...config.features, analytics: false },
    analytics: Object.fromEntries(Object.keys(config.analytics).map((key) => [key, ''])),
    auth: { ...config.auth, turnstile: false },
  }
}

/**
 * 演示的主 Worker 配置：去掉要数据库、jobs 或账号的绑定，变量只留地址与演示标记。
 * 标记写进产物的 wrangler.json，部署脚本见到就停（scripts/deploy/deploy-web.mjs）。
 */
export function demoWorkerConfig(config, url) {
  delete config.ai
  // 这几项在 Wrangler 解析后的配置里必有值，删掉会让开发服务器起不来，改为空
  Object.assign(config, { hyperdrive: [], workflows: [], queues: { producers: [], consumers: [] } })
  config.vars = { SENTRY_ENVIRONMENT: 'development', APP_URL: url, LOCAL_DEMO: '1' }
}
