// 本地演示（`pnpm dev:demo`、`pnpm preview:demo`）在开发与构建时的公共设置：两份 Vite 配置、构建后处理与本机启动都从这里取。
// 演示产物写到 .wrangler/ 下单独的目录：不会盖掉正式产物，提交、镜像、生成器与各项检查本来就跳过那里。CI 与指定了部署环境的构建不允许做成演示。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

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

/** 演示的主 Worker 配置：去掉要数据库、jobs 或账号的绑定，变量只留地址。运行条件不写在这里（src/server/demo-guard.ts） */
export function demoWorkerConfig(config, url) {
  delete config.ai
  // 这几项在 Wrangler 解析后的配置里必有值，删掉会让开发服务器起不来，改为空
  Object.assign(config, { hyperdrive: [], workflows: [], queues: { producers: [], consumers: [] } })
  config.vars = { APP_URL: url }
  // 构建期要用的配置万一没删掉（进程被强制结束），Wrangler 也发布不了：它优先用配置里的账号
  config.account_id = 'local-demo'
}

/**
 * 构建演示前调用，返回同步的收尾：删掉构建期的配置与运行条件，把 .wrangler/deploy/config.json 恢复原样。
 * 上次被强制结束而留下的、指向演示产物的那一份不算原样。
 */
export function demoBuildCleanup(root) {
  const output = join(root, '.wrangler/local-demo/cloudflare')
  const pointer = join(root, '.wrangler/deploy/config.json')
  const found = existsSync(pointer) ? readFileSync(pointer, 'utf8') : null
  const before = found?.includes('local-demo/') ? null : found
  return () => {
    for (const file of ['server/wrangler.json', 'limiter/wrangler.json', 'server/.dev.vars'])
      rmSync(join(output, file), { force: true })
    if (before === null) rmSync(pointer, { force: true })
    else {
      mkdirSync(dirname(pointer), { recursive: true })
      writeFileSync(pointer, before)
    }
  }
}
