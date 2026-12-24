# public-site-availability Delta

## MODIFIED Requirements

### Requirement: 构建资源与分享卡片字体缓存
Cloudflare 和 Node SHALL 对 `/assets/*` 下文件名含内容哈希的构建资源和 `/fonts/share-card/*` 下的分享卡片字体返回 `Cache-Control: public, max-age=31536000, immutable`。Cloudflare SHALL 对 `/og/*` 的分享图缓存一天，MUST NOT 将一年缓存用于其他路径，包括预渲染页面、站点图标、robots.txt 和站点地图。Cloudflare 对 `/assets/*`、`/og/*` 与 `/fonts/share-card/*` 下不存在的文件 SHALL 返回 `Cache-Control: no-store` 的 404，MUST NOT 带长期缓存。两个目标 MUST NOT 将 `_headers` 作为静态文件提供。

#### Scenario: 回访时加载新版页面
- **WHEN** 新版本更新了样式表，访客再次打开首页
- **THEN** 首页不受一年缓存限制，引用新地址的样式表，未变更的带指纹资源可继续复用

#### Scenario: 发版时请求尚不存在的脚本
- **WHEN** 浏览器请求 `/assets/` 下前置与主 Worker 都没有的文件
- **THEN** 得到 404 与 `Cache-Control: no-store`，该文件上线后再次请求可正常取得

## REMOVED Requirements

### Requirement: 静态资源之前的项目闸门
**Reason**: 闸门从主程序移到前置 Worker，静态页不再依赖主程序的环境校验，`staticFirst` 开关随之取消；由「前置 Worker 的项目闸门」取代。
**Migration**: 把 `apps/web/src/server/project-gate.ts` 的规则移到 `apps/web/src/front/project.ts`，删除 `staticFirst` 与对 `envValid` 的使用；需要最终状态码或统一响应头的规则改用最终响应钩子。

## ADDED Requirements

### Requirement: 前置 Worker 的项目闸门
Cloudflare 前置 Worker SHALL 在查找预渲染静态资源之前调用项目自有的闸门钩子。钩子返回响应时 SHALL 直接返回该响应并按静态响应补安全头；返回改写后的请求时 SHALL 只用它查找静态资源，未命中时转给主 Worker 的 MUST 是原始请求；不处理时沿用模板流程。模板默认实现 MUST 不处理任何请求。静态资源命中与主 Worker 的环境校验结果无关，系统 MUST NOT 提供让静态页随主 Worker 配置错误一起失败的开关。生成器与模板同步 MUST NOT 覆盖项目已有的钩子文件；构建 SHALL 在发现已废弃的旧闸门文件时失败并说明迁移办法。

#### Scenario: 多站点按 Host 选择预渲染页
- **WHEN** 项目钩子把第二个站点 Host 的请求改写到该站点的预渲染目录
- **THEN** 两个站点请求同一路径时各自得到本站的预渲染页面

#### Scenario: 改写后未命中
- **WHEN** 项目钩子改写了静态查找地址，但该预渲染页不存在
- **THEN** 主 Worker 收到访客原来的主机名、路径与查询串

#### Scenario: 主 Worker 环境校验失败时钩子仍先执行
- **WHEN** 主 Worker 环境校验失败，访客请求默认语言前缀的地址，项目钩子对其返回 301
- **THEN** 访客得到 301 与安全头，而不是静态资源或 500

#### Scenario: 衍生项目仍保留旧闸门文件
- **WHEN** 衍生项目同步后仍有 `apps/web/src/server/project-gate.ts`
- **THEN** 构建失败，并指出应迁移到的文件与钩子
