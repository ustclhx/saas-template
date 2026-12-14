import type { EmailLocale } from './locale.ts'

/** 各模板的输入（必须可 JSON 序列化：3.2 会把它放进 EMAIL_QUEUE 消息）。 */
export interface EmailTemplateProps {
  'waitlist-invitation': { readonly url: string }
  'newsletter-confirmation': { readonly url: string }
  newsletter: { readonly subject: string; readonly body: string; readonly unsubscribeUrl: string }

  'refund-update': {
    readonly status: 'approved' | 'rejected' | 'refunded'
    readonly amount: number | null
    readonly currency: string
    readonly note: string
    readonly supportEmail: string
  }

  /** 注册后的邮箱验证 */
  'verify-email': { readonly url: string }
  /** 邮箱验证码（emailOTP 插件），用途决定文案 */
  otp: { readonly otp: string; readonly purpose: OtpPurpose; readonly expiresInMinutes: number }
  /** 后台敏感操作的重新验证码（@saas/auth admin-step-up.ts） */
  'admin-step-up-code': { readonly otp: string; readonly expiresInMinutes: number }
  /** 魔法链接登录 */
  'magic-link': { readonly url: string; readonly expiresInMinutes: number }
  /** 找回密码 */
  'reset-password': { readonly url: string; readonly expiresInMinutes: number }
  /** 团队空间邀请 */
  'workspace-invitation': {
    readonly url: string
    readonly workspaceName: string
    readonly inviterName: string
    readonly role: InvitationRole
    readonly expiresInDays: number
  }
}

export type EmailTemplateName = keyof EmailTemplateProps

/** 与 Better Auth emailOTP 插件 `sendVerificationOTP` 的 `type` 一致 */
export type OtpPurpose = 'sign-in' | 'email-verification' | 'forget-password'
/** 自定义团队后端支持的邀请角色 */
export type InvitationRole = 'owner' | 'admin' | 'member'

/** 所有模板共用的上下文 */
export interface CopyContext {
  readonly appName: string
  /** 收件人称呼；缺省时使用通用问候 */
  readonly recipientName?: string | undefined
}

/** 一封邮件的文案；渲染时由统一布局（templates/layout.tsx）排版。 */
export interface EmailCopy {
  readonly subject: string
  /** 收件箱列表中显示的预览文字 */
  readonly preview: string
  readonly heading: string
  readonly greeting: string
  readonly paragraphs: readonly string[]
  /** 按钮；有按钮时同时显示可复制的链接 */
  readonly action?: { readonly label: string; readonly url: string }
  /** 验证码 */
  readonly code?: string
  /** 按钮无法点击时的提示 */
  readonly linkHint: string
  /** 页脚：非本人操作时的说明 */
  readonly footer: string
}

type CopyBuilders = {
  readonly [N in EmailTemplateName]: (props: EmailTemplateProps[N], ctx: CopyContext) => EmailCopy
}

const minutesEn = (n: number) => (n === 1 ? '1 minute' : `${n} minutes`)
const daysEn = (n: number) => (n === 1 ? '1 day' : `${n} days`)

const en: CopyBuilders = {
  'waitlist-invitation': ({ url }, { appName, recipientName }) => ({
    subject: `You are invited to ${appName}`,
    preview: 'Your registration invitation is ready.',
    heading: 'You are invited',
    greeting: greetingEn(recipientName),
    paragraphs: [
      'Use this link to create your account while sign-ups are closed. This invite expires in 7 days.',
    ],
    action: { label: 'Create account', url },
    linkHint: 'Copy this link if the button does not work:',
    footer: 'If you did not join the waitlist, ignore this email.',
  }),
  'newsletter-confirmation': ({ url }, { appName, recipientName }) => ({
    subject: `Confirm your ${appName} subscription`,
    preview: 'Confirm to receive our newsletter.',
    heading: 'Confirm your subscription',
    greeting: greetingEn(recipientName),
    paragraphs: ['Click below to confirm your subscription. This link expires in 24 hours.'],
    action: { label: 'Confirm subscription', url },
    linkHint: 'Copy this link if the button does not work:',
    footer: 'If you did not subscribe, ignore this email.',
  }),
  newsletter: ({ subject, body, unsubscribeUrl }, { recipientName }) => ({
    subject,
    preview: subject,
    heading: subject,
    greeting: greetingEn(recipientName),
    paragraphs: [body],
    action: { label: 'Unsubscribe', url: unsubscribeUrl },
    linkHint: 'You can unsubscribe with this link:',
    footer: 'You received this email because you confirmed your subscription.',
  }),

  'refund-update': (
    { status, amount, currency, note, supportEmail },
    { appName, recipientName },
  ) => ({
    subject: `Your ${appName} refund request: ${{ approved: 'approved', rejected: 'declined', refunded: 'refund issued' }[status]}`,
    preview: {
      approved: 'Your refund request was approved.',
      rejected: 'Your refund request was declined.',
      refunded: 'Your refund has been issued.',
    }[status],
    heading: 'Refund request update',
    greeting: greetingEn(recipientName),
    paragraphs: [
      status === 'approved'
        ? 'Your refund request was approved. We are waiting for the payment provider to confirm it.'
        : status === 'refunded'
          ? 'The payment provider has confirmed your refund.'
          : 'Your refund request was rejected.',
      ...(amount === null ? [] : [`Amount: ${(amount / 100).toFixed(2)} ${currency}.`]),
      ...(note ? [note] : []),
      `For help, contact ${supportEmail}.`,
    ],
    linkHint: '',
    footer: "You'll still get refund updates at this email even after deleting your user account.",
  }),

  'verify-email': ({ url }, { appName, recipientName }) => ({
    subject: `Verify your email for ${appName}`,
    preview: `Confirm your email address to finish setting up your ${appName} account.`,
    heading: 'Verify your email',
    greeting: greetingEn(recipientName),
    paragraphs: [`Click below to verify your email for ${appName}.`],
    action: { label: 'Verify email', url },
    linkHint: 'Copy this link if the button does not work:',
    footer: `If you did not create a ${appName} account, ignore this email.`,
  }),
  otp: ({ otp, purpose, expiresInMinutes }, { appName, recipientName }) => {
    const purposeText = {
      'sign-in': `sign in to ${appName}`,
      'email-verification': `verify your email for ${appName}`,
      'forget-password': `reset your ${appName} password`,
    }[purpose]
    return {
      subject: `${otp} is your ${appName} verification code`,
      preview: `Expires in ${minutesEn(expiresInMinutes)}.`,
      heading: 'Your verification code',
      greeting: greetingEn(recipientName),
      paragraphs: [
        `Use the code below to ${purposeText}. It expires in ${minutesEn(expiresInMinutes)}.`,
      ],
      code: otp,
      linkHint: '',
      footer:
        'Never share this code with anyone. If you did not request it, you can ignore this email.',
    }
  },
  'admin-step-up-code': ({ otp, expiresInMinutes }, { appName, recipientName }) => ({
    subject: `${otp} is your ${appName} admin verification code`,
    preview: 'Enter this code to confirm your admin action.',
    heading: 'Confirm a sensitive admin action',
    greeting: greetingEn(recipientName),
    paragraphs: [
      `Enter the code below to confirm a sensitive action in the ${appName} admin console. It expires in ${minutesEn(expiresInMinutes)} and only works in the browser where you requested it.`,
    ],
    code: otp,
    linkHint: '',
    footer:
      'Never share this code. If you did not request it, someone may be using your admin session: sign out of all sessions and change your password.',
  }),
  'magic-link': ({ url, expiresInMinutes }, { appName, recipientName }) => ({
    subject: `Sign in to ${appName}`,
    preview: `Your sign-in link for ${appName}.`,
    heading: `Sign in to ${appName}`,
    greeting: greetingEn(recipientName),
    paragraphs: [
      `Click the button below to sign in. This link expires in ${minutesEn(expiresInMinutes)} and can only be used once.`,
    ],
    action: { label: 'Sign in', url },
    linkHint: 'Copy this link if the button does not work:',
    footer: 'If you did not request this link, ignore this email.',
  }),
  'reset-password': ({ url, expiresInMinutes }, { appName, recipientName }) => ({
    subject: `Reset your ${appName} password`,
    preview: `Follow this link to choose a new password for ${appName}.`,
    heading: 'Reset your password',
    greeting: greetingEn(recipientName),
    paragraphs: [
      `Click below to set a new password for your ${appName} account. This link expires in ${minutesEn(expiresInMinutes)}.`,
    ],
    action: { label: 'Reset password', url },
    linkHint: 'Copy this link if the button does not work:',
    footer:
      'If you did not request a password reset, you can ignore this email; your password will not change.',
  }),
  'workspace-invitation': (
    { url, workspaceName, inviterName, role, expiresInDays },
    { appName, recipientName },
  ) => ({
    subject: `${inviterName} invited you to join the team account ${workspaceName} on ${appName}`,
    preview: `Join the team account ${workspaceName} on ${appName}.`,
    heading: `Join the team account ${workspaceName}`,
    greeting: greetingEn(recipientName),
    paragraphs: [
      `${inviterName} has invited you to join the team account ${workspaceName} on ${appName} as ${{ owner: 'an owner', admin: 'an admin', member: 'a member' }[role]}.`,
      `This invitation expires in ${daysEn(expiresInDays)}.`,
    ],
    action: { label: 'Accept invitation', url },
    linkHint: 'Copy this link if the button does not work:',
    footer: 'If you were not expecting this invitation, you can ignore this email.',
  }),
}

const zh: CopyBuilders = {
  'waitlist-invitation': ({ url }, { appName, recipientName }) => ({
    subject: `邀请你注册 ${appName}`,
    preview: '现在可以创建你的账号了。',
    heading: '注册邀请',
    greeting: greetingZh(recipientName),
    paragraphs: ['公开注册尚未开放，你可以通过此链接直接创建账号。邀请 7 天内有效。'],
    action: { label: '创建账号', url },
    linkHint: '如果按钮无法点击，请复制此链接：',
    footer: '如果你没有加入等候名单，请忽略这封邮件。',
  }),
  'newsletter-confirmation': ({ url }, { appName, recipientName }) => ({
    subject: `确认订阅 ${appName} 邮件`,
    preview: '确认后才会收到我们的订阅邮件。',
    heading: '确认订阅',
    greeting: greetingZh(recipientName),
    paragraphs: ['点击下方按钮确认订阅，确认后才会收到订阅邮件。链接 24 小时内有效。'],
    action: { label: '确认订阅', url },
    linkHint: '如果按钮无法点击，请复制此链接：',
    footer: '如果你没有订阅，请忽略这封邮件。',
  }),
  newsletter: ({ subject, body, unsubscribeUrl }, { recipientName }) => ({
    subject,
    preview: subject,
    heading: subject,
    greeting: greetingZh(recipientName),
    paragraphs: [body],
    action: { label: '退订', url: unsubscribeUrl },
    linkHint: '你可以通过此链接退订：',
    footer: '你收到此邮件是因为已确认订阅。',
  }),

  'refund-update': (
    { status, amount, currency, note, supportEmail },
    { appName, recipientName },
  ) => ({
    subject: `${appName} 退款申请：${{ approved: '已批准', rejected: '已驳回', refunded: '已退款' }[status]}`,
    preview: `退款申请${{ approved: '已批准，待平台确认', rejected: '已驳回', refunded: '已由平台确认退款' }[status]}。`,
    heading: '退款申请进度',
    greeting: greetingZh(recipientName),
    paragraphs: [
      status === 'approved'
        ? '申请已批准，退款尚待支付平台确认。'
        : status === 'refunded'
          ? '支付平台已确认退款。'
          : '退款申请已驳回。',
      ...(amount === null ? [] : [`金额：${(amount / 100).toFixed(2)} ${currency}。`]),
      ...(note ? [note] : []),
      `如需帮助，请联系 ${supportEmail}。`,
    ],
    linkHint: '',
    footer: '即使删除登录账号，退款进度仍会发送到申请时留的邮箱。',
  }),

  'verify-email': ({ url }, { appName, recipientName }) => ({
    subject: `验证你的 ${appName} 邮箱`,
    preview: `确认邮箱地址，完成 ${appName} 账号注册。`,
    heading: '验证你的邮箱',
    greeting: greetingZh(recipientName),
    paragraphs: [`请点击下方按钮验证你的 ${appName} 邮箱。`],
    action: { label: '验证邮箱', url },
    linkHint: '如果按钮无法点击，请复制此链接：',
    footer: `如果你没有注册 ${appName} 账号，请忽略这封邮件。`,
  }),
  otp: ({ otp, purpose, expiresInMinutes }, { appName, recipientName }) => {
    const purposeText = {
      'sign-in': `登录 ${appName}`,
      'email-verification': `验证你的 ${appName} 邮箱`,
      'forget-password': `重置 ${appName} 密码`,
    }[purpose]
    return {
      subject: `${otp} 是你的 ${appName} 验证码`,
      preview: `${expiresInMinutes} 分钟内有效。`,
      heading: '你的验证码',
      greeting: greetingZh(recipientName),
      paragraphs: [`请使用以下验证码${purposeText}，${expiresInMinutes} 分钟内有效。`],
      code: otp,
      linkHint: '',
      footer: '请勿将验证码告诉任何人。如果这不是你本人的操作，请忽略这封邮件。',
    }
  },
  'admin-step-up-code': ({ otp, expiresInMinutes }, { appName, recipientName }) => ({
    subject: `${otp} 是你的 ${appName} 后台操作验证码`,
    preview: '输入验证码以确认本次后台操作。',
    heading: '确认敏感后台操作',
    greeting: greetingZh(recipientName),
    paragraphs: [
      `请输入以下验证码，确认在 ${appName} 后台执行的敏感操作。验证码 ${expiresInMinutes} 分钟内有效，仅限当前发起请求的浏览器使用。`,
    ],
    code: otp,
    linkHint: '',
    footer:
      '请勿将验证码告诉任何人。如果这不是你本人的操作，你的后台会话可能已被盗用：请退出所有会话并修改密码。',
  }),
  'magic-link': ({ url, expiresInMinutes }, { appName, recipientName }) => ({
    subject: `登录 ${appName}`,
    preview: `你的 ${appName} 登录链接。`,
    heading: `登录 ${appName}`,
    greeting: greetingZh(recipientName),
    paragraphs: [`点击下方按钮即可登录。链接 ${expiresInMinutes} 分钟内有效，且只能使用一次。`],
    action: { label: '登录', url },
    linkHint: '如果按钮无法点击，请复制此链接：',
    footer: '如果这不是你本人的操作，请忽略这封邮件。',
  }),
  'reset-password': ({ url, expiresInMinutes }, { appName, recipientName }) => ({
    subject: `重置你的 ${appName} 密码`,
    preview: `通过此链接为 ${appName} 账号设置新密码。`,
    heading: '重置密码',
    greeting: greetingZh(recipientName),
    paragraphs: [
      `请点击下方按钮为你的 ${appName} 账号设置新密码，链接 ${expiresInMinutes} 分钟内有效。`,
    ],
    action: { label: '重置密码', url },
    linkHint: '如果按钮无法点击，请复制此链接：',
    footer: '如果这不是你本人的操作，请忽略这封邮件，你的密码不会改变。',
  }),
  'workspace-invitation': (
    { url, workspaceName, inviterName, role, expiresInDays },
    { appName, recipientName },
  ) => ({
    subject: `${inviterName} 邀请你加入 ${appName} 的团队账户「${workspaceName}」`,
    preview: `加入 ${appName} 的团队账户「${workspaceName}」。`,
    heading: `加入团队账户「${workspaceName}」`,
    greeting: greetingZh(recipientName),
    paragraphs: [
      `${inviterName} 邀请你以${{ owner: '所有者', admin: '管理员', member: '成员' }[role]}身份加入 ${appName} 的团队账户「${workspaceName}」。`,
      `邀请 ${expiresInDays} 天内有效。`,
    ],
    action: { label: '接受邀请', url },
    linkHint: '如果按钮无法点击，请复制此链接：',
    footer: '如果你不认识邀请人，请忽略这封邮件。',
  }),
}

function greetingEn(name: string | undefined): string {
  return name ? `Hi ${name},` : 'Hi,'
}

function greetingZh(name: string | undefined): string {
  return name ? `${name}，你好：` : '你好：'
}

export const copies: { readonly [L in EmailLocale]: CopyBuilders } = { en, zh }
