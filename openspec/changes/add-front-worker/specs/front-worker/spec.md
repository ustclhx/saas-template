# front-worker Delta

## ADDED Requirements

### Requirement: 前置 Worker 的职责
Cloudflare 部署 SHALL 以前置 Worker 作为唯一公开入口。前置 Worker SHALL 依次生成请求编号、执行项目闸门、对 GET 与 HEAD 查找静态文件，命中即返回，其余请求转给主 Worker。前置 Worker MUST NOT 持有数据库、KV、队列、Durable Object 绑定，模板默认 MUST NOT 要求任何密钥。预渲染页命中时 MUST NOT 调用主 Worker。

#### Scenario: 冷启动时访问首页
- **WHEN** 主 Worker 没有运行中的实例，访客打开预渲染首页
- **THEN** 前置 Worker 返回首页，主 Worker 不被调用

#### Scenario: 主 Worker 不可用
- **WHEN** 主 Worker 调用失败
- **THEN** 预渲染页仍返回 200；动态请求返回带请求编号、`Cache-Control: no-store` 的 5xx，不含内部错误详情

#### Scenario: 不存在的页面
- **WHEN** 访客打开没有预渲染也没有路由的地址
- **THEN** 主 Worker 返回项目的 404 页面，状态码为 404

### Requirement: 转发保持请求与响应不变
前置 Worker 转发时 SHALL 保留方法、地址、请求体、客户端 IP、地区信息、Cookie、Origin 与签名头，只覆盖内部使用的请求编号与前置版本头。请求体、响应流与 WebSocket MUST NOT 被缓冲或重新封装；重定向 MUST 返回给浏览器而不由前置跟随；多个 Set-Cookie MUST 全部保留。客户端断开 SHALL 传给主 Worker。

#### Scenario: 支付回调验签
- **WHEN** 支付服务商向公开域名发送带签名的回调
- **THEN** 主 Worker 收到逐字节相同的请求体与签名头，验签结果与直接接收时一致

#### Scenario: 伪造客户端 IP
- **WHEN** 访客自带 `cf-connecting-ip` 请求登录接口
- **THEN** Cloudflare 边缘拒绝该请求，或限流与认证使用 Cloudflare 识别的真实 IP；伪造值不被采用

#### Scenario: 登录回跳
- **WHEN** 主 Worker 返回 302 与多个 Set-Cookie
- **THEN** 浏览器收到同一状态、跳转地址与全部 Cookie

#### Scenario: 对话长连接
- **WHEN** 浏览器经公开域名建立到 Durable Object 的 WebSocket
- **THEN** 升级成功，双向消息正常，前置不查静态文件

### Requirement: 主 Worker 不可被绕过
主 Worker 在每个部署环境 MUST NOT 有域名、路由、workers.dev 地址或版本预览地址。合并前检查 SHALL 拦住违反该规则的配置；每次发布后 SHALL 从 Cloudflare 读取实际状态并核对。

#### Scenario: 配置误留域名
- **WHEN** 主 Worker 的任一部署环境配置了 `routes`，或未显式关闭 workers.dev 与版本预览地址
- **THEN** 合并前检查失败，指出环境与应改的字段

#### Scenario: 控制台误开地址
- **WHEN** 发布后主 Worker 的 workers.dev 地址实际为开启
- **THEN** 发布流水线失败并指出该地址需要关闭

### Requirement: 主 Worker 在数据库附近运行
前置 Worker SHALL 在访客附近执行，MUST NOT 设置运行位置。主 Worker 的每个部署环境 SHALL 显式写明运行位置或显式关闭；写明的地区 SHALL 来自按数据库地区实测的对照表，MUST NOT 按同名地区推断。前置 MUST 调用主 Worker 的默认 `fetch` 入口。合并前检查 SHALL 拦住漏写、前置设置了位置、绑定使用具名入口，以及没有前置却设置了位置的配置。

#### Scenario: 多次查库的请求
- **WHEN** 东京访客打开需要多次串行查库的工作台页面
- **THEN** 主 Worker 在数据库附近执行全部查询，访客请求只跨洋一次

#### Scenario: 静态页不随主 Worker 变远
- **WHEN** 主 Worker 固定在美国东部，东京访客打开预渲染首页
- **THEN** 首页由访客附近的前置返回，不经过美国东部

#### Scenario: 漏写运行位置
- **WHEN** 某个部署环境既没有写明地区，也没有显式关闭
- **THEN** 合并前检查失败，并指出环境与应填的字段

#### Scenario: 保留了单独的登录 Worker
- **WHEN** 主 Worker 已设置运行位置，配置中仍绑定单独放置的登录 Worker
- **THEN** 合并前检查失败，并说明应移除登录 Worker 的绑定

### Requirement: 静态文件在新旧版本间可取
前置与主 Worker SHALL 携带各自构建的静态文件。直出目录中存在的文件 SHALL 由前置的静态层直接返回；前置没有时 SHALL 再由主 Worker 查找，两边都没有才返回不缓存的 404。需要先经闸门的静态文件 MUST 先进入前置 Worker，构建检查 SHALL 拦住未登记的静态文件与排除式规则。

#### Scenario: 主 Worker 先更新
- **WHEN** 新动态页引用的脚本只存在于主 Worker 的新版本，前置仍为旧版本
- **THEN** 访客从同一域名取得该脚本，状态 200

#### Scenario: 转义写法绕过闸门
- **WHEN** 访客用转义字符请求一个预渲染页的文件地址
- **THEN** 请求先经过项目闸门，最终地址不带 `.html`

#### Scenario: 新增静态文件未登记
- **WHEN** 构建产物新增一个既不在直出目录、也不命中先进 Worker 规则的文件
- **THEN** 构建失败并列出该文件与登记位置

### Requirement: 最终响应扩展点
前置 Worker SHALL 提供项目自有的最终响应钩子，对经过前置的每个非 WebSocket 响应（预渲染页、闸门与主 Worker 的响应）调用一次，提供原始请求、最终响应与后台延续能力。静态目录中由静态层直接返回的文件不经过钩子，其响应头 SHALL 由 `_headers` 提供。前置 SHALL 提供改响应头的函数，保留状态、状态文字与全部 Set-Cookie，不读取响应体。钩子出错时 SHALL 记录错误并返回原响应；前置的错误日志 MUST NOT 含异常正文、cause 与堆栈。模板默认实现 MUST 不改变响应。

#### Scenario: 上报爬虫访问
- **WHEN** 项目钩子登记爬虫上报，爬虫访问一个返回 404 的动态页
- **THEN** 钩子得到状态码 404，上报在后台进行，不延迟响应

#### Scenario: 整站不收录
- **WHEN** 项目钩子设置 noindex，并在 `_headers` 中为直出目录补上同一响应头
- **THEN** 预渲染页、动态页、重定向与静态目录中的文件都带该响应头，状态码与 Cookie 不变

#### Scenario: 异常正文含令牌
- **WHEN** 闸门、静态查找、主 Worker 调用、钩子或其后台工作抛出的异常正文含令牌
- **THEN** 日志只有说明停在哪一步的事件名与错误类型，不含该令牌

### Requirement: 项目钩子的公开配置
模板 SHALL 提供项目自有的 `apps/web/src/front/config.project.ts`：打包前置时以主 Worker 在所选环境的公开变量与模板配置为参数运行一次，返回值写进前置产物，并传给闸门与最终响应两个钩子。该文件引用的代码 MUST NOT 进入前置产物；密钥 MUST NOT 经它传入，照旧登记为前置的 secret。

#### Scenario: 钩子需要站点标识与语言清单
- **WHEN** 项目在 `config.project.ts` 里从变量与模板配置取出站点标识、语言清单并返回
- **THEN** 两个钩子从参数得到这些值，前置产物不含配置包，也不需要在前置的部署配置里重复登记

### Requirement: 前置 Worker 大小与启动上限
合并前检查 SHALL 对前置 Worker 的生产构建产物检查 gzip 体积与本机启动耗时，模板上限为 20 KiB 与 50 ms；超出时 MUST 失败并列出最大的来源。项目 SHALL 能在预算文件中调整自己的上限。

#### Scenario: 误引入重依赖
- **WHEN** 前置代码从配置包根入口导入，带入数据校验库
- **THEN** 预算检查失败，并列出该依赖

### Requirement: 切换前隔离与验收
在切换获批之前，实施 MUST NOT 改变现有预发主 Worker 的代码、绑定、密钥与访问地址。预发切换后 SHALL 完成连接成功率、首字节、真实启动 CPU、功能、绕过、运行位置与回滚的前后对比，并分别从东京和首尔入口测量首页、定价、登录与工作台，冷热分开；任一项未达到 design 第 7 节的标准 MUST NOT 视为通过，也 MUST NOT 据此切换正式网站。

#### Scenario: 切换前试跑
- **WHEN** 独立的预发前置绑定现有 web-staging 进行测量
- **THEN** 现有预发地址、登录与发布流程不变

#### Scenario: 预发验收结论
- **WHEN** 东京、首尔机房级测量全部达标
- **THEN** 结论写明仅为机房级结果，真实日韩访客要到正式站试点才能确认，不以其他城市的结果代替

#### Scenario: 连接失败仍可重现
- **WHEN** 只有前置地址出现连接失败，且在同一网络的对照地址没有
- **THEN** 停止切换，保留脱敏后的错误信息、失败阶段与连接信息继续排查
