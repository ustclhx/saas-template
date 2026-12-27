/**
 * 本项目在构建期生成哪几份登录、注册、忘记密码页（只有 Cloudflare 构建生成；自托管始终按运行时环境动态渲染），
 * 写完整的页面路径（带语言或站点前缀，小写，开头有斜杠、结尾没有），例如 `['/login', '/zh/login', '/east/login']`。
 * 本文件归项目所有，template-sync 不覆盖。
 *
 * `undefined` 表示三个页面按启用的语言各一份；`[]` 表示全部保持动态；没列进来的保持动态。
 * 有站点的域名用另一种默认语言时（`seo.linking.sites`），静态页会跳过按域名的语言跳转，所以 `undefined` 改为全部保持动态。
 * 静态页里的第三方登录按钮按模板配置显示，人机验证的公开 key 取自所选环境的 wrangler 配置。同一地址按域名显示不同内容
 * （如登录页区分账户站点）而没有按站点分目录生成的，不要列进来，否则各域名会共用一份。
 * 构建按这份清单生成，scripts/check-auth-html.mjs 按同一份清单检查：少一份、多一份或内容不对都会构建失败。
 */
export const PROJECT_AUTH_PAGES: readonly string[] | undefined = undefined
