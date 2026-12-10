import { describe, expect, it } from 'vitest'
import { saveLanguagePreference } from './preference.functions.ts'

// 只做类型检查（pnpm typecheck）：旧调用 saveLanguagePreference({ data: 'zh' }) 运行时会以 Unsupported locale 失败，
// 必须在编译时就报错，衍生项目同步后漏改的调用才会被指出（0.18.0 升级说明「必须执行的动作」第 1 条）。
function typeOnly() {
  // @ts-expect-error 入参是对象 { locale, accountUserId? }，不再接受语言字符串
  void saveLanguagePreference({ data: 'zh' })
  void saveLanguagePreference({ data: { locale: 'zh' } })
  void saveLanguagePreference({ data: { locale: 'zh', accountUserId: 'user-a' } })
}

describe('saveLanguagePreference 入参类型', () => {
  it('只在类型检查里生效', () => {
    expect(typeof typeOnly).toBe('function')
  })
})
