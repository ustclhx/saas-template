// 只供测试的包装入口：调用正式入口同一个启动函数，遮挡装好后把探针值打到控制台。
// 命令行用例据此确认正式入口确实装上了遮挡：main() 里少了 redactConsoleOutput()，探针里的连接串就会原样露出。
import { main } from '../sync-stripe-live.ts'

await main({
  afterGuard: () => console.log(`redaction probe: ${process.env.REDACTION_PROBE ?? ''}`),
})
