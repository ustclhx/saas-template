/**
 * 本项目预渲染哪几份定价页，写完整的页面路径（带语言或站点前缀，小写，开头有斜杠、结尾没有），
 * 例如 `['/pricing', '/zh/pricing', '/east/plans']`，分别生成 `pricing.html`、`zh/pricing.html`、`east/plans.html`。
 * 本文件归项目所有，template-sync 不覆盖。
 *
 * 没列进来的定价页保持动态：服务端读目录，金额随 HTML 返回。`undefined` 表示按启用的语言各一份 `/pricing`；
 * 有站点的域名用另一种默认语言时（`seo.linking.sites`），静态页会跳过按域名的语言跳转，所以 `undefined` 改为全部保持动态，
 * 要预渲染就按站点分目录并在这里写明。构建按这份清单生成，check-pricing-html.mjs 按同一份清单检查：少一份、
 * 清单外出现定价页、某一份不是加载态，都会构建失败。自有路径的页面须用 pricing-page.tsx 的 PricingBody 标出目录状态，
 * 取数用 pricing-loader.isomorphic.ts。
 */
export const PROJECT_PRICING_PAGES: readonly string[] | undefined = undefined
