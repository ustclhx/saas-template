import { expect, it } from 'vitest'
import templateConfig from '../../../template.config.ts'

it('sets a project-specific app ID in the root configuration when billing is enabled', () => {
  if (!templateConfig.billing.enabled) return
  expect(
    templateConfig.billing.appId,
    '请在根目录 template.config.ts 的 billing.appId 填写项目标识（2–16 位小写字母、数字或连字符，以字母或数字开头）。同一 Stripe 账户下的项目必须使用不同标识。',
  ).toBeTruthy()
})
