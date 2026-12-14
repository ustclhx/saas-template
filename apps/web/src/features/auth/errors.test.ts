import { TURNSTILE_TOKEN_HEADER as SERVER_HEADER } from '@saas/auth'
import { afterEach, describe, expect, it } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { baseLocale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'
import { AUTH_ERROR_MESSAGES, authErrorMessage, secondStepOver } from './errors.ts'
import { TURNSTILE_TOKEN_HEADER } from './turnstile.tsx'

describe('authErrorMessage（按错误码提示）', () => {
  afterEach(() => overwriteGetLocale(() => baseLocale))

  it('按调用时的语言显示认证错误，未知错误仍显示本地化通用提示', () => {
    const locale = locales.find((locale) => String(locale) === 'zh') ?? baseLocale
    overwriteGetLocale(() => locale)
    expect(authErrorMessage('INVALID_EMAIL_OR_PASSWORD')).toBe(
      String(locale) === 'zh' ? '邮箱或密码不正确。' : 'Incorrect email or password.',
    )
    expect(authErrorMessage('UNRECOGNIZED')).toBe(
      String(locale) === 'zh' ? '操作失败，请重试。' : 'Something went wrong. Please try again.',
    )
  })

  it('429 一律提示限流', () => {
    expect(authErrorMessage({ status: 429 })).toBe(AUTH_ERROR_MESSAGES.RATE_LIMITED)
    expect(authErrorMessage({ status: 429, code: 'RATE_LIMITED' })).toBe(
      AUTH_ERROR_MESSAGES.RATE_LIMITED,
    )
  })

  it('两步验证：账号暂时锁定与普通限流分开提示，第二步作废才回到密码步骤', () => {
    expect(authErrorMessage({ status: 429, code: 'ACCOUNT_TEMPORARILY_LOCKED' })).toBe(
      m.auth_error_two_factor_locked(),
    )
    expect(secondStepOver({ code: 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE' })).toBe(
      m.auth_error_two_factor_too_many_attempts(),
    )
    // SESSION_REQUIRED：浏览器里留着已被撤销的会话，再试也不会成功
    for (const code of ['INVALID_TWO_FACTOR_COOKIE', 'SESSION_REQUIRED'])
      expect(secondStepOver({ status: 401, code })).toBe(m.auth_error_two_factor_expired())
    for (const code of ['INVALID_CODE', 'INVALID_BACKUP_CODE', 'ACCOUNT_TEMPORARILY_LOCKED'])
      expect(secondStepOver({ code })).toBeNull()
    expect(secondStepOver({ status: 429 })).toBeNull()
  })

  it('403 EMAIL_NOT_VERIFIED 提示去邮箱验证（已自动重发）', () => {
    expect(authErrorMessage({ status: 403, code: 'EMAIL_NOT_VERIFIED' })).toBe(
      AUTH_ERROR_MESSAGES.EMAIL_NOT_VERIFIED,
    )
  })

  it('Turnstile 失败与凭据错误', () => {
    expect(authErrorMessage({ status: 403, code: 'TURNSTILE_FAILED' })).toBe(
      AUTH_ERROR_MESSAGES.TURNSTILE_FAILED,
    )
    expect(authErrorMessage({ status: 401, code: 'INVALID_EMAIL_OR_PASSWORD' })).toBe(
      AUTH_ERROR_MESSAGES.INVALID_EMAIL_OR_PASSWORD,
    )
  })

  it('503 TURNSTILE_UNAVAILABLE 提示验证服务暂时不可用，与验证失败区分', () => {
    const locale = locales.find((locale) => String(locale) === 'zh') ?? baseLocale
    overwriteGetLocale(() => locale)
    expect(authErrorMessage({ status: 503, code: 'TURNSTILE_UNAVAILABLE' })).toBe(
      String(locale) === 'zh'
        ? '验证服务暂时不可用，请稍后重试。'
        : 'Human verification is temporarily unavailable. Please try again in a moment.',
    )
    expect(AUTH_ERROR_MESSAGES.TURNSTILE_UNAVAILABLE).not.toBe(AUTH_ERROR_MESSAGES.TURNSTILE_FAILED)
    // 衍生项目的默认语言可能是 zh（生成器 --locale zh），期望值按默认语言选择
    overwriteGetLocale(() => baseLocale)
    expect(authErrorMessage({ status: 503, code: 'TURNSTILE_UNAVAILABLE' })).toBe(
      String(baseLocale) === 'zh'
        ? '验证服务暂时不可用，请稍后重试。'
        : 'Human verification is temporarily unavailable. Please try again in a moment.',
    )
  })

  it('回调 URL 中的错误码（字符串、小写）也能识别', () => {
    expect(authErrorMessage('INVALID_TOKEN')).toBe(AUTH_ERROR_MESSAGES.INVALID_TOKEN)
    expect(authErrorMessage('access_denied')).toBe(AUTH_ERROR_MESSAGES.ACCESS_DENIED)
    expect(authErrorMessage('account_not_linked')).toBe(AUTH_ERROR_MESSAGES.ACCOUNT_NOT_LINKED)
  })

  it('未知错误给通用提示，不回显服务端原文；未启用的接口（404）提示不可用', () => {
    expect(authErrorMessage({ status: 500, code: 'SOMETHING' })).toBe(AUTH_ERROR_MESSAGES.UNKNOWN)
    expect(authErrorMessage(null)).toBe(AUTH_ERROR_MESSAGES.UNKNOWN)
    expect(authErrorMessage({ status: 404 })).toBe(AUTH_ERROR_MESSAGES.NOT_FOUND)
  })
})

describe('Turnstile 请求头', () => {
  it('与 @saas/auth 校验的请求头一致', () => {
    expect(TURNSTILE_TOKEN_HEADER).toBe(SERVER_HEADER)
  })
})
