import { failoverSupportModels, faultScenarioId, selectFaultModels } from './fault-definitions.ts'
import {
  runAgentFailoverScenario,
  runMediaFailoverScenario,
  runTextFailoverScenario,
} from './fault-failover.ts'
import { withFaultModels } from './fault-models.ts'
import { prepareFaultReadiness } from './fault-readiness.ts'
import { runMediaFaultScenario, runTextFaultScenario } from './fault-support.ts'
import { evidence, test } from './support.ts'

test('Fault acceptance: scenario matrix with terminal observation', async ({ page }) => {
  // 原矩阵 40 分钟；切换场景各自最长等待 40 分钟终态，但正常只需数分钟，整体再预留 50 分钟。
  test.setTimeout(90 * 60_000)
  // 在登录与任何写操作前解析，非法子集不会准备或停用模型。
  const models = selectFaultModels()
  // 备用模型须先于引用它们的主模型创建（后台备用下拉只列已登记模型）。
  const support = failoverSupportModels(models)
  const workspace = await prepareFaultReadiness(page, models)
  await withFaultModels(
    page,
    [...support, ...models],
    async () => {
      await evidence('fault-readiness', {
        ...workspace,
        modelCount: models.length + support.length,
        scenarios: models.map(faultScenarioId),
        fallbackModels: support.map((model) => model.key),
      })
      for (const model of models) {
        await test.step(faultScenarioId(model), async () => {
          if (model.mode === 'agent-unavailable')
            await runAgentFailoverScenario(page, workspace, model)
          else if (model.failover && model.kind === 'image')
            await runMediaFailoverScenario(page, workspace, model)
          else if (model.failover) await runTextFailoverScenario(page, workspace, model)
          else if (model.kind === 'image') await runMediaFaultScenario(page, workspace, model)
          else await runTextFaultScenario(page, workspace, model)
        })
      }
    },
    async (cleanup) => {
      await evidence('fault-cleanup', { cleanup })
    },
  )
})
