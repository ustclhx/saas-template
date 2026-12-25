/**
 * 项目自己的令牌参数名：公开页地址里用别的参数名带令牌时（如 `/claim?claimCode=…` 的 `claimCode`），把名字登记在这里，
 * 会自己读取完整地址的统计脚本就不在这些页面运行（规则见 docs/analytics.md「带令牌的地址」）。
 * 本文件归项目所有，template-sync 不覆盖；与模板自带的参数（route-path.ts）合并生效，这里去不掉模板的。
 *
 * 只写参数名，不写 `?`、`=` 或正则：字母、数字、`_`、`-`，以字母或 `_` 开头，匹配时不区分大小写。
 * 不能用统计保留的参数名（`utm_source` 等五个 `utm_` 参数与 `__pvhp`）：统计会照常记录它们的值，令牌请换一个参数名。
 * 写错或重名时构建与测试直接报错。
 */
export const projectTokenParams: readonly string[] = []
