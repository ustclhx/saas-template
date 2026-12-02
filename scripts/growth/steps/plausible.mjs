import { notApplicable } from '../lib/steps.mjs'

/** add-growth-autoprovision 任务 2.2：Plausible 站点、目标与属性。W1 先放占位实现，统一返回「不适用」。 */
export const plausibleStep = {
  id: 'plausible',
  label: 'Plausible 站点、目标与属性',
  scope: 'env',
  run: async () => notApplicable('尚未实现（任务 2.2）'),
}
