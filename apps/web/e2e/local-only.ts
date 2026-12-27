/**
 * 拒绝把只该在本机跑的 e2e 指向线上站点：任一变量有值就停下，不看它指向哪里。
 * Playwright 配置开头用 `// e2e-target:` 写明自己属于哪一类，`scripts/check-e2e-targets.mjs` 逐份试加载核对。
 */
export function refuseRemote(
  suite: string,
  variables: readonly string[] = ['STAGING_URL', 'PRODUCTION_URL'],
) {
  const set = variables.filter((name) => process.env[name])
  if (set.length > 0)
    throw new Error(`${suite} must not run against this target; unset ${set.join(', ')} and retry`)
}
