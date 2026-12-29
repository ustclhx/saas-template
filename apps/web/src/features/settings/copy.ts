import { m } from '../../paraglide/messages.js'
import type { Locale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'

// 按当前页面语言惰性取文案，避免模块初始化时固定为默认语言。
export const ACCOUNT_COPY = {
  get title() {
    return m.account_title()
  },
  get heading() {
    return m.account_heading()
  },
  get saving() {
    return m.account_saving()
  },
  profile: {
    get heading() {
      return m.account_profile_heading()
    },
    get name() {
      return m.account_profile_name()
    },
    get image() {
      return m.account_profile_image()
    },
    get imageHint() {
      return m.account_profile_imagehint()
    },
    get email() {
      return m.account_profile_email()
    },
    get submit() {
      return m.account_profile_submit()
    },
    get saved() {
      return m.account_profile_saved()
    },
  },
  preferences: {
    get heading() {
      return templateConfig.i18n.enabled
        ? m.account_preferences_heading()
        : m.account_preferences_timezoneheading()
    },
    get locale() {
      return m.account_preferences_locale()
    },
    get localeDefault() {
      return m.account_preferences_localedefault()
    },
    get timezone() {
      return m.account_preferences_timezone()
    },
    get timezoneHint() {
      return m.account_preferences_timezonehint()
    },
    get useBrowserTimezone() {
      return m.account_preferences_usebrowsertimezone()
    },
    get submit() {
      return m.account_preferences_submit()
    },
    get saved() {
      return m.account_preferences_saved()
    },
  },
  verification: {
    get heading() {
      return m.account_verification_heading()
    },
    get verified() {
      return m.account_verification_verified()
    },
    get unverified() {
      return m.account_verification_unverified()
    },
    get send() {
      return m.account_verification_send()
    },
    get sent() {
      return m.account_verification_sent()
    },
    get callbackFailed() {
      return m.account_verification_callbackfailed()
    },
  },
  password: {
    get heading() {
      return m.account_password_heading()
    },
    get current() {
      return m.account_password_current()
    },
    get next() {
      return m.account_password_next()
    },
    get confirm() {
      return m.account_password_confirm()
    },
    get mismatch() {
      return m.account_password_mismatch()
    },
    get submit() {
      return m.account_password_submit()
    },
    get changed() {
      return m.account_password_changed()
    },
    get noPasswordSocial() {
      return m.account_password_nopassword_social()
    },
    get noPasswordEmail() {
      return m.account_password_nopassword_email()
    },
    get set() {
      return m.account_password_set()
    },
  },
  twoFactor: {
    get heading() {
      return m.account_twofactor_heading()
    },
    get enabled() {
      return m.account_twofactor_enabled()
    },
    get disabled() {
      return m.account_twofactor_disabled()
    },
    get needsPassword() {
      return m.account_twofactor_needspassword()
    },
    get password() {
      return m.account_twofactor_password()
    },
    get enable() {
      return m.account_twofactor_enable()
    },
    get disable() {
      return m.account_twofactor_disable()
    },
    get setupIntro() {
      return m.account_twofactor_setupintro()
    },
    get totpUri() {
      return m.account_twofactor_totpuri()
    },
    get backupCodes() {
      return m.account_twofactor_backupcodes()
    },
    get code() {
      return m.account_twofactor_code()
    },
    get verify() {
      return m.account_twofactor_verify()
    },
    get turnedOn() {
      return m.account_twofactor_turnedon()
    },
    get turnedOff() {
      return m.account_twofactor_turnedoff()
    },
  },
} as const

const ACCOUNT_ERRORS: Record<string, (inputs: object, options: { locale: Locale }) => string> = {
  INVALID_PASSWORD: m.account_errors_invalid_password,
  PASSWORD_TOO_SHORT: m.account_errors_password_too_short,
  PASSWORD_TOO_LONG: m.account_errors_password_too_long,
  VALIDATION_ERROR: m.account_errors_validation_error,
  INVALID_CODE: m.account_errors_invalid_code,
  INVALID_TWO_FACTOR_AUTHENTICATION: m.account_errors_invalid_two_factor_authentication,
  SESSION_REQUIRED: m.account_errors_session_required,
  USER_BANNED: m.account_errors_user_banned,
  RATE_LIMITED: m.account_errors_rate_limited,
  ACCOUNT_SWITCHED: m.account_errors_account_switched,
}

/**
 * 帐户页写入被拒时按错误码取文案。`locale` 传页面渲染时的语言（usePageLocale）：另一标签页换成语言不同的账号后，
 * 直接取当前语言会得到新账号的语言。没有对应文案时返回 null，由调用方给自己的失败提示。
 */
export function knownErrorMessage(code: string | undefined, locale: Locale): string | null {
  return ACCOUNT_ERRORS[code ?? '']?.({}, { locale }) ?? null
}

/** Better Auth 客户端返回的错误：按错误码取文案，没有对应文案时为通用失败提示 */
export function errorMessage(
  error: { code?: string | undefined } | null | undefined,
  locale: Locale,
): string {
  return knownErrorMessage(error?.code, locale) ?? m.account_errors_unknown({}, { locale })
}
