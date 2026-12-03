// 状态小徽标与提示条的配色（工具调用、对话结束状态、Agent 审批、后台提醒）：文字色 + 同色淡底。
// 对比度检查（tools/contrast.mjs 的 statusTonesFromSource）直接读本文件源码，按每一项的文字色与浅色、深色淡底
// 在页面与卡片上逐项算 ≥ 4.5:1，衍生项目的 brand.css 检查同样覆盖；新增状态配色写在这里，不在组件里另写。
// 每项只能是 `bg-<色>[/<透明度>] text-<色> [dark:bg-<色>/<透明度>]`，检查脚本解析不了的写法会直接报错。
export const statusTone = {
  // 中性填充用 --chat-fill（半透明前景色）：深色下 --secondary 与卡片同色，嵌入式面板里会看不出底色
  neutral: 'bg-chat-fill text-muted-foreground',
  accent: 'bg-fluid-accent/12 text-fluid-accent-text dark:bg-fluid-accent/18',
  // --success 本身作小字在淡底上不足 4.5:1（浅色 #fafafa 页面上 6% 底为 4.37:1），文字用与正文色混合的 --success-text
  success: 'bg-success/10 text-success-text dark:bg-success/15',
  warning: 'bg-warning/10 text-warning dark:bg-warning/15',
  danger: 'bg-destructive/10 text-destructive dark:bg-destructive/15',
} as const

export type StatusTone = keyof typeof statusTone
