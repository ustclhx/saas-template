/**
 * 上线检查（check-geo.mjs）要在页面源码里找到的文字：产品定位、关键数字、对比表里的要点、每个套餐的价格。
 * 键是页面路径（非默认语言带前缀），值是必须原样出现的文字，空格多少与大小写不计，例如：
 *
 *   '/': ['Resize images in your browser', 'up to 50 MB per file'],
 *   '/pricing': ['Pro', '$19', '2,000 credits'],
 *   '/zh': ['在浏览器里直接改图片尺寸'],
 *
 * 一个部署服务多个站点时，用 template.config.ts 的 seo.linking.sites 里的域名（或 previewHost）分开登记，
 * 每个站点一份；没有单独登记的站点用上面这种直接按路径写的：
 *
 *   'example.cn': { '/': ['在浏览器里直接改图片尺寸'] },
 *
 * 本文件归项目所有，template-sync 不覆盖。留空时上线检查不通过：没有登记就等于没有核对。
 * @type {import('./check-geo.mjs').GeoFacts}
 */
export const PROJECT_GEO_FACTS = {}
