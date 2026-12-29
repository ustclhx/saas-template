/** 构建时由 vite.config.ts 从 package.json 注入 */
declare const __APP_VERSION__: string
/** 构建时注入（vite.config.ts、vite.node.config.ts）：本地演示的站点地址，其他构建都是 false（server/local-demo.ts） */
declare const __LOCAL_DEMO__: string | false
