// 在本进程里运行一份 Worker 配置（local-site.ts 为前置与主 Worker 各启动一个）：<配置> <端口> <临时目录>
// 不用 `wrangler dev` 命令：它监视产物并在文件通知到达时重载，macOS 上刚写好的文件会迟几秒才通知，
// 运行途中重载会让前置有一两秒连不上主 Worker。只有这个接口能关掉监视。
import { join } from 'node:path'
import { unstable_startWorker } from 'wrangler'

const [config, port, directory] = process.argv.slice(2)

const worker = await unstable_startWorker({
  config,
  dev: {
    server: { hostname: 'localhost', port: Number(port) },
    inspector: false,
    persist: join(directory, 'state'),
    registry: join(directory, 'registry'),
    watch: false,
  },
})
await worker.ready
