# local-demo-mode Delta

## ADDED Requirements

### Requirement: 显式打开的本地演示
系统 SHALL 提供 `pnpm dev:demo` 与 `pnpm preview:demo`，在没有数据库、缓存服务和密钥时展示全部公开页。Demo MUST 只由这两个命令打开，MUST NOT 因为缺少数据库配置而自动进入。Demo 下 MUST NOT 启动 jobs，MUST NOT 向外部服务发送统计或加载人机验证脚本。Demo MUST NOT 读取本机的环境文件，也 MUST NOT 把终端里导出的数据库地址与密钥带给它启动的进程。

#### Scenario: 浏览公开页
- **WHEN** 在没有数据库的机器上运行任一 Demo 命令并打开公开页
- **THEN** 页面返回 200，日志里没有查库失败，也没有发往第三方的请求

#### Scenario: 本机已有环境文件
- **WHEN** 仓库里的 `.dev.vars`、`.env*`、`.env.worktree` 写着数据库地址、密钥和正式环境名，运行任一 Demo 命令
- **THEN** 首页返回 200，健康接口返回 503 且标明是 Demo，这些值不出现在 Demo 启动的进程、页面和日志里

#### Scenario: 需要数据的入口
- **WHEN** 在 Demo 下打开登录页并提交
- **THEN** 页面写明未接数据库，提交接口返回 503

#### Scenario: 漏网的取库调用
- **WHEN** Demo 下有代码仍去取数据库
- **THEN** 立即得到写明 Demo 的错误，不等连接超时

#### Scenario: 没有开 Demo 又没有数据库
- **WHEN** 本地用普通命令启动而数据库不可用
- **THEN** 照旧失败，报错写明可改用 `pnpm dev:demo`

### Requirement: Demo 进不了预发与正式环境
构建、部署与运行 MUST 各有一道拦截。Demo 产物 MUST 只在启动时另外拿到运行条件才运行，这个条件 MUST NOT 写进产物或配置。预发与正式环境缺少数据库时 MUST 照旧失败，MUST NOT 静默降级。

#### Scenario: 部署 Demo 产物
- **WHEN** 主 Worker、前置或静态文件里任一处带 Demo 标记，运行部署
- **THEN** 部署在上传 web 之前失败

#### Scenario: 直接用 Wrangler 发布 Demo 产物
- **WHEN** 对 Demo 目录里的主 Worker 或前置直接运行 Wrangler
- **THEN** 命令失败，没有可发布的配置

#### Scenario: Demo 产物被拿去别处运行
- **WHEN** 没有经 Demo 命令启动 Demo 的主 Worker 或自托管入口，不论有没有设置环境名
- **THEN** 拒绝运行

#### Scenario: 线上出现 Demo 变量
- **WHEN** 预发或正式环境设置了 Demo 变量
- **THEN** 程序启动失败

#### Scenario: 正式产物
- **WHEN** 普通构建完成
- **THEN** 产物检查确认不含 Demo 分支
