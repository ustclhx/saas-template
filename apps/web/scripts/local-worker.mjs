// 在本进程里运行一份 Worker 配置（local-site.ts 为计数、主 Worker 与前置各启动一个）：<配置> <端口> <临时目录>
// 不用 `wrangler dev` 命令：它监视产物并在文件通知到达时重载，macOS 上刚写好的文件会迟几秒才通知，
// 运行途中重载会让前置有一两秒连不上主 Worker。只有这个接口能关掉监视。
// 自己在指定端口上监听之后才通知父进程；端口被占时报错退出，父进程不会把占用者当成 Worker。
import { createServer } from 'node:net'
import { join } from 'node:path'
import { unstable_startWorker } from 'wrangler'

const [config, port, directory] = process.argv.slice(2)

// localhost 的两个地址都要空着；被占时马上说清楚，不等运行时超时
for (const host of ['127.0.0.1', '::1'])
  await new Promise((done) => {
    const probe = createServer()
    probe.on('error', ({ code }) => {
      if (code !== 'EADDRINUSE') return done()
      console.error(`端口 ${port} 已被别的程序占用（${host}），本机 Worker 没有启动`)
      process.exit(1)
    })
    probe.listen(Number(port), host, () => probe.close(done))
  })

const worker = await unstable_startWorker({
  config,
  dev: {
    server: { hostname: 'localhost', port: Number(port) },
    inspector: false,
    persist: join(directory, 'state'),
    registry: join(directory, 'registry'),
    watch: false,
    // 配置里即使有标了 remote 的绑定也不连线上
    remote: false,
  },
})
// 端口被占、配置有误等启动错误：默认只打印，进程会一直等着
worker.raw.on('error', (event) => {
  console.error(`本机 Worker 启动失败（端口 ${port}，${event.reason}）：`, event.cause)
  process.exit(1)
})
await worker.ready
const { port: actual } = await worker.url
process.send?.({ port: Number(actual) })
