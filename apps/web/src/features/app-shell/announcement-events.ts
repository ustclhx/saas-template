// 公告保存后的页面内通知：后台设置页发出、根布局的公告横幅接收。单独成文件，
// 后台代码引用它时不会带上站点文案（check-admin-copy）。

export const ANNOUNCEMENT_SAVED_EVENT = 'saas:announcement-saved'

/** 后台保存公告成功后调用：横幅直接换成新内容，不等设置缓存（约 60 秒）过期 */
export function publishAnnouncement(value: string) {
  window.dispatchEvent(new CustomEvent<string>(ANNOUNCEMENT_SAVED_EVENT, { detail: value }))
}
