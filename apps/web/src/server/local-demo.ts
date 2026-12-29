// 不接数据库的本地演示（openspec add-local-demo-mode 决策 6、7）。只由 `pnpm dev:demo`、`pnpm preview:demo` 打开：
// 常量在构建时写死，缺数据库、域名和请求头都改变不了它；其他构建里它是 false，走不到的演示代码由打包器删掉
// （scripts/check-demo-artifact.mjs 在正式构建后核对）。

/** 演示站点的地址；不是演示时为 null */
export const LOCAL_DEMO_URL: string | null =
  typeof __LOCAL_DEMO__ === 'string' ? __LOCAL_DEMO__ : null

/** 是否为本地演示。服务端都看它；浏览器也会加载的组件直接写 `typeof __LOCAL_DEMO__ === 'string'`，正式产物才删得干净 */
export const LOCAL_DEMO = typeof __LOCAL_DEMO__ === 'string'
