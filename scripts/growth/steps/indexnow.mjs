import { notApplicable } from '../lib/steps.mjs'

/** add-growth-autoprovision 任务 4.5：IndexNow 提交。W1 先放占位实现，统一返回「不适用」。 */
export const indexnowStep = {
  id: 'indexnow',
  label: 'IndexNow 提交',
  scope: 'production',
  run: async () => notApplicable('尚未实现（任务 4.5）'),
}
