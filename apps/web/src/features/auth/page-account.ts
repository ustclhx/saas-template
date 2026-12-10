import { useEffect } from 'react'

// 当前页面加载时的登录账号（@saas/auth/account-user 的旧标签页换号保护）。
// 根布局上的全局控件（语言菜单等）不在页面的组件树里，拿不到页面数据；显示某个账号数据的页面
// （帐户页、应用区布局）挂载时登记账号 id，全局控件写账号设置时带上它，服务端核对与当前会话一致。

let current: string | null = null

/** 页面挂载期间登记它加载时的账号；卸载时撤销 */
export function usePageAccount(userId: string) {
  useEffect(() => {
    current = userId
    return () => {
      if (current === userId) current = null
    }
  }, [userId])
}

/** 当前页面登记的账号；公开页等没有登记时为 null */
export function pageAccountId(): string | null {
  return current
}
