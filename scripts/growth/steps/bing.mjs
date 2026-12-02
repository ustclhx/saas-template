import { notApplicable } from '../lib/steps.mjs'

/** add-growth-autoprovision 任务 4.4：Bing Webmaster。W1 先放占位实现，统一返回「不适用」。 */
export const bingStep = {
  id: 'bing',
  label: 'Bing Webmaster',
  scope: 'production',
  uses: ['cloudflare-dns'],
  run: async () => notApplicable('尚未实现（任务 4.4）'),
}
