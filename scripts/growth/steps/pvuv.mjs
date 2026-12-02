import { notApplicable } from '../lib/steps.mjs'

/** add-growth-autoprovision 任务 3.4：pvuv 站点。W1 先放占位实现，统一返回「不适用」。 */
export const pvuvStep = {
  id: 'pvuv',
  label: 'pvuv 站点',
  scope: 'production',
  run: async () => notApplicable('尚未实现（任务 3.4）'),
}
