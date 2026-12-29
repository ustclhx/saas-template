/**
 * 项目自己的登录后入口，例如 `['/buy', '/create']`：写不带语言前缀的路径，同名开头的地址都算
 * （`/create` 也会让 `/create-guide` 禁抓；可索引页与它冲突时构建失败，要么页面改名，要么改这里）。
 * 登记后 robots.txt 对所有爬虫禁抓，页面与跳转响应都带 noindex, nofollow，上线检查也会核对；
 * 模板已有的应用区与登录类页面在 private-paths.ts，不用重复写。
 * 本文件归项目所有，template-sync 不覆盖。
 */
export const PROJECT_PRIVATE_PATHS: readonly string[] = []
