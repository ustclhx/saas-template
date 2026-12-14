import { EMAIL_OTP_EXPIRES_IN_MINUTES } from '@saas/auth/otp-expiry'

/** 认证邮件与登录页文案中的有效期，与认证后端一致；登录页也引用，不能放进服务端文件 */
export const AUTH_EMAIL_EXPIRY = {
  /** emailOTP 插件 `expiresIn` 与这里同一来源（@saas/auth/otp-expiry） */
  otpMinutes: EMAIL_OTP_EXPIRES_IN_MINUTES,
  /** magicLink 插件 `expiresIn` 默认 300 秒 */
  magicLinkMinutes: 5,
  /** `emailAndPassword.resetPasswordTokenExpiresIn` 默认 3600 秒 */
  resetPasswordMinutes: 60,
  /** 自定义团队后端 team-workspaces.ts 的邀请有效期为 7 天 */
  invitationDays: 7,
} as const
