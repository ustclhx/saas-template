import { useEffect } from 'react'

// 当前页面加载时的登录账号（@saas/auth/account-user 的旧标签页换号保护）。
// 根布局上的全局控件（语言菜单等）不在页面的组件树里，拿不到页面数据；显示某个账号数据的页面
// （帐户页、应用区布局）挂载时登记账号 id，全局控件写账号设置时带上它，服务端核对与当前会话一致。
// 外层布局和子页可以同时登记：每次登记单独撤销，子页卸载不影响仍挂载的外层布局的登记。

const registrations: { userId: string }[] = []

/** 页面挂载期间登记它加载时的账号；卸载时只撤销这一次登记 */
export function usePageAccount(userId: string) {
  useEffect(() => {
    const entry = { userId }
    registrations.push(entry)
    return () => {
      const index = registrations.indexOf(entry)
      if (index !== -1) registrations.splice(index, 1)
    }
  }, [userId])
}

/** 最近一次仍有效的登记；公开页等没有登记时为 null */
export function pageAccountId(): string | null {
  return registrations.at(-1)?.userId ?? null
}
