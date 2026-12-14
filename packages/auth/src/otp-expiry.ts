/**
 * 邮箱验证码有效期的唯一来源：emailOTP 插件的 `expiresIn`、登录页提示与验证码邮件文案都读这里。
 * 本文件不依赖任何模块，浏览器代码经 `@saas/auth/otp-expiry` 引入。
 */
export const EMAIL_OTP_EXPIRES_IN_SECONDS = 300

/** 文案里的分钟数 */
export const EMAIL_OTP_EXPIRES_IN_MINUTES = EMAIL_OTP_EXPIRES_IN_SECONDS / 60
