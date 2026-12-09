/**
 * 包 scope 衍生出的改名前缀，生成器（create-project.mjs）与 check-rename-escapes.mjs 共用：
 * `@scope/`、`scope-`、`scope_`、`SCOPE_`。下划线前缀把连字符换成下划线（库名、环境变量里不能有连字符），
 * 源名与新名都按同一规则规范化，从带连字符的项目再次生成时旧前缀也能对上。
 * @param {string} scope 不含 @ 的包 scope
 * @returns {[string, string][]} [前缀主体, 分隔符]
 */
export function scopePrefixes(scope) {
  const snake = scope.replaceAll('-', '_')
  return [
    [`@${scope}`, '/'],
    [scope, '-'],
    [snake, '_'],
    [snake.toUpperCase(), '_'],
  ]
}
