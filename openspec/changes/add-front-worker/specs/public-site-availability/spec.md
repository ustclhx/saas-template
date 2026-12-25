# public-site-availability Delta

## REMOVED Requirements

### Requirement: 静态资源之前的项目闸门
**Reason**: 闸门从主程序移到前置 Worker，静态页不再依赖主程序的环境校验，`staticFirst` 开关随之取消；由「前置 Worker 的项目闸门」取代。
**Migration**: 把 `apps/web/src/server/project-gate.ts` 的规则移到 `apps/web/src/front/project.ts`，删除 `staticFirst` 与对 `envValid` 的使用；需要最终状态码或统一响应头的规则改用最终响应钩子。

## ADDED Requirements

### Requirement: 前置 Worker 的项目闸门
Cloudflare 前置 Worker SHALL 在查找预渲染静态资源之前调用项目自有的闸门钩子；登记为静态文件的路径（与缺失时的不缓存 404）不经过钩子。钩子返回响应时 SHALL 直接返回该响应并按静态响应补安全头；返回改写后的请求时 SHALL 只用它查找静态资源，未命中时转给主 Worker 的 MUST 是原始请求；不处理时沿用模板流程。模板默认实现 MUST 不处理任何请求。静态资源命中与主 Worker 的环境校验结果无关，系统 MUST NOT 提供让静态页随主 Worker 配置错误一起失败的开关。生成器与模板同步 MUST NOT 覆盖项目已有的钩子文件；构建 SHALL 在发现已废弃的旧闸门文件，或产物中有绕过闸门的 `_redirects` 时失败并说明迁移办法。

#### Scenario: 多站点按 Host 选择预渲染页
- **WHEN** 项目钩子把第二个站点 Host 的请求改写到该站点的预渲染目录
- **THEN** 两个站点请求同一路径时各自得到本站的预渲染页面

#### Scenario: 改写后未命中
- **WHEN** 项目钩子改写了静态查找地址，但该预渲染页不存在
- **THEN** 主 Worker 收到访客原来的主机名、路径与查询串

#### Scenario: 主 Worker 环境校验失败时钩子仍先执行
- **WHEN** 主 Worker 环境校验失败，访客请求默认语言前缀的地址，项目钩子对其返回 301
- **THEN** 访客得到 301 与安全头，而不是静态资源或 500

#### Scenario: 缺失的脚本不经过闸门
- **WHEN** 访客请求 `/assets/` 下前置与主 Worker 都没有的脚本，项目钩子会改写所有请求
- **THEN** 钩子不被调用，访客得到 `Cache-Control: no-store` 的 404，不渲染页面

#### Scenario: 衍生项目仍保留旧闸门文件
- **WHEN** 衍生项目同步后仍有 `apps/web/src/server/project-gate.ts`
- **THEN** 构建失败，并指出应迁移到的文件与钩子
