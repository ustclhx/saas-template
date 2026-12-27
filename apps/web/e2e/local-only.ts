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

/** 本机验收的开发服务器：STAGING_URL 只能是本工作区自己的地址（由 Playwright 配置写入），直接从命令行启动时也一样 */
export function requireLocalOrigin(suite: string, origin: string) {
  refuseRemote(suite, ['PRODUCTION_URL'])
  if (process.env.STAGING_URL && process.env.STAGING_URL !== origin)
    throw new Error(`${suite} only runs against ${origin}; unset STAGING_URL and retry`)
}
