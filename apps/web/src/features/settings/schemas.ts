import { profileImageSchema, profileNameSchema, timezoneSchema } from '@saas/auth/settings-schema'
import { z } from 'zod'
import { m } from '../../paraglide/messages.js'
import type { Locale } from '../../paraglide/runtime.js'

// 设置页表单的校验（TanStack Form + Zod）。字段规则与服务端共用 @saas/auth/settings-schema；
// 表单里空字符串表示「未设置」，提交时转换为 null。

export const LOCALE_DEFAULT = '__default__'

export const profileFormSchema = z.object({
  name: profileNameSchema,
  image: z.union([z.literal(''), profileImageSchema.unwrap()]),
})

export const preferencesFormSchema = (locales: readonly string[]) =>
  z.object({
    locale: z.union([z.literal(''), z.enum(locales as readonly [string, ...string[]])]),
    timezone: z.union([z.literal(''), timezoneSchema.unwrap()]),
  })

// Better Auth 默认的密码长度限制（emailAndPassword.minPasswordLength / maxPasswordLength）
const PASSWORD_MIN_LENGTH = 8
const PASSWORD_MAX_LENGTH = 128

/** `locale`：页面渲染时的语言（usePageLocale） */
export const changePasswordFormSchema = (locale: Locale) =>
  z
    .object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
      confirmPassword: z.string(),
    })
    .refine((v) => v.newPassword === v.confirmPassword, {
      path: ['confirmPassword'],
      message: m.account_password_mismatch({}, { locale }),
    })

export const passwordOnlyFormSchema = z.object({ password: z.string().min(1) })

export const totpCodeFormSchema = z.object({ code: z.string().regex(/^\d{6}$/) })

/** 表单中的空字符串 → null（清除该字段） */
export const emptyToNull = (value: string): string | null => (value.trim() === '' ? null : value)
