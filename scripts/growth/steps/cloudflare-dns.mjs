import { notApplicable } from '../lib/steps.mjs'

/** add-growth-autoprovision 任务 4.2：Cloudflare DNS 凭据。W1 先放占位实现，统一返回「不适用」。 */
export const cloudflareDnsStep = {
  id: 'cloudflare-dns',
  label: 'Cloudflare DNS 凭据',
  scope: 'production',
  internal: true,
  run: async () => notApplicable('尚未实现（任务 4.2）'),
}
