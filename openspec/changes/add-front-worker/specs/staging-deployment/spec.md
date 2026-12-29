# staging-deployment Delta

## MODIFIED Requirements

### Requirement: main 合并后自动部署 staging
main 分支的 CI 检查全部通过后，系统 SHALL 自动按「解析部署资源 → 构建全部 Worker → 核对构建产物 → 数据库迁移 → 部署 jobs → 部署主 Worker → 部署前置 Worker」的顺序更新 staging；任一 staging 域名仍归主 Worker，或已归前置但不能逐个证明由前置处理时，SHALL 改为先部署前置 Worker、再部署主 Worker，且每个域名都由本次提交的前置处理之后才部署主 Worker；任一步失败 MUST 停止后续步骤并使流水线失败；构建或产物核对失败时 MUST NOT 执行迁移。资源解析在 staging 允许创建缺失的可自动创建资源，jobs 与主 Worker MUST 使用解析生成的部署配置构建和部署。手动触发的 staging 发布 MUST 同样要求被发布的 main 提交已通过 CI，只有仓库发布阶段为测试阶段，或上线后手动选择紧急修复并填写原因时可以不要求，并 MUST 在流水线摘要中记录绕过类型、原因与触发人。

#### Scenario: 正常发布
- **WHEN** 一个提交合并到 main 且 CI 检查通过
- **THEN** 资源解析成功后，staging 数据库应用该提交包含的全部迁移，随后 jobs-staging、web-staging、web-front-staging 依次部署该提交

#### Scenario: 资源解析失败
- **WHEN** staging 资源解析因缺少 Hyperdrive、名称冲突或令牌权限不足而失败
- **THEN** 不执行迁移，jobs、主 Worker 与前置 Worker 均不部署，staging 继续运行上一版本

#### Scenario: 产物指错程序
- **WHEN** 前置产物指向的主 Worker 与配置不同
- **THEN** 不执行迁移，不部署任何 Worker，staging 继续运行上一版本

#### Scenario: 迁移失败
- **WHEN** staging 迁移执行失败
- **THEN** jobs、主 Worker 与前置 Worker 均不部署，流水线标记失败，staging 继续运行上一版本

#### Scenario: CI 未通过
- **WHEN** main 上某个提交的 CI 检查失败
- **THEN** 不执行 staging 迁移与部署

#### Scenario: 上线后手动触发未通过 CI 的提交
- **WHEN** 发布阶段为上线后，维护者手动触发 staging 发布，该提交 CI 失败且未选择紧急修复
- **THEN** 流水线在迁移前失败

#### Scenario: 首次切换到前置 Worker
- **WHEN** staging 域名仍归主 Worker 时发布含前置 Worker 的提交
- **THEN** 前置 Worker 先部署并接管域名，验证通过后才部署不含闸门的主 Worker

#### Scenario: 主 Worker 未通过健康检查
- **WHEN** 日常发布中主 Worker 部署后健康检查未通过
- **THEN** 流水线失败，前置 Worker 不部署，预渲染页继续由上一版前置 Worker 返回

### Requirement: 部署后确认版本与可用性
前置与主 Worker 都部署后，流水线 SHALL 轮询 `GET /api/health`，直到返回 200、`db.status` 为 `up` 且 `version` 与 `front.version` 都等于本次提交标识；随后 SHALL 核对 jobs、限流计数 Worker、主 Worker 与前置的当前版本、staging 域名归前置 Worker、主 Worker 无公开地址；在限定时间内未满足 MUST 使流水线失败。

#### Scenario: 新版本生效
- **WHEN** web-front-staging 与 web-staging 部署完成且数据库可达
- **THEN** 健康检查在限定时间内返回本次提交标识，流水线进入冒烟测试

#### Scenario: 数据库不可达
- **WHEN** 部署完成但健康检查持续返回 503
- **THEN** 流水线在限定时间后失败，日志中不包含连接串或密钥

#### Scenario: 前置仍是旧版本
- **WHEN** 健康检查的 `version` 是本次提交，但 `front.version` 是上一提交
- **THEN** 流水线继续等待，超过时限则失败并指出是前置版本不一致

## ADDED Requirements

### Requirement: 手动重新发布指定的旧提交
staging 的手动入口 SHALL 接受一个目标提交，留空为 main 当前提交。目标 MUST 是 main 历史里的完整提交，并 MUST 通过与自动发布相同的 CI 门禁与绕过规则。检出、版本号、Sentry、健康核对与冒烟 MUST 使用同一个目标，发布工具 MUST 取自 main。每次 staging 发布 SHALL 在任何线上写操作之前核对数据库已应用的迁移能否配合目标提交，规则与生产相同。目标格式 MUST 在检出之前验证，检出后 MUST 核对就是该提交。任何方式触发的运行记录 MUST 写明实际目标。

#### Scenario: 切换失败后退回
- **WHEN** 首次切换失败，维护者从 main 手动运行并填写此前声明了 staging 域名的旧提交
- **THEN** 旧的 web 取回域名，健康检查返回该旧提交的完整 SHA

#### Scenario: 目标不合格
- **WHEN** 填写的是分支名、标签名、短号或标签对象的编号，或提交不在 main 历史里、没有成功的 CI
- **THEN** 流水线在安装依赖之前失败，线上没有任何改动

#### Scenario: 迁移不兼容旧代码
- **WHEN** 数据库已应用目标提交没有的迁移，且没有声明兼容旧代码
- **THEN** 流水线在创建资源与迁移之前失败，并指出是哪一条

#### Scenario: 旧提交发布成功后再发正式版
- **WHEN** main 当前提交的预发发布失败，随后手动发布旧提交成功
- **THEN** 旧提交算预发成功；main 当前提交仍不算，正式发布门禁拒绝它

### Requirement: 创建资源前核对能否发布
主 Worker 已在用自己的公开地址对外服务、而 staging 域名都还没有归属时，MUST 在创建资源、迁移与部署之前停止，并提示先发布旧结构加固定域名的提交；公开地址开着却读不到当前部署时 MUST 同样停止。域名归本项目以外的 Worker、已有普通 DNS 记录或被别的路由占用时，MUST 在创建资源之前停止。

#### Scenario: 旧主 Worker 还没有绑固定域名
- **WHEN** 主 Worker 仍用 workers.dev 对外服务，固定域名没有归属，维护者合并了含前置 Worker 的提交
- **THEN** 流水线在任何线上写操作之前失败，旧地址继续可用，并提示先发布旧结构加固定域名的提交

#### Scenario: 只为录入密钥建的空 Worker
- **WHEN** 主 Worker 只有密钥、没有其他绑定，staging 域名没有归属
- **THEN** 按首次上线处理，不停止

#### Scenario: 缺资源而域名被占用
- **WHEN** staging 缺少可自动创建的资源，而固定域名归本项目以外的 Worker
- **THEN** 流水线不创建任何资源就停止，并指出是哪个域名

### Requirement: 核对前置密钥与首次切换条件
迁移前，流水线 SHALL 只读核对前置 Worker 登记的必需密钥都已录入，缺失（含前置还不存在）MUST 停止并列出名称，MUST NOT 读取密钥值。任一 staging 域名仍归旧结构的主 Worker 时，MUST 拒绝设了主 Worker 运行位置的提交，提示先关闭运行位置发布一次。退回没有前置 Worker 配置的旧提交时，这两项 MUST NOT 阻止发布。

#### Scenario: 前置漏录密钥
- **WHEN** 前置配置登记了一个密钥，Cloudflare 上没有录入
- **THEN** 流水线在迁移前失败，列出缺少的名称与录入办法

#### Scenario: 首次切换同时打开运行位置
- **WHEN** 域名仍归旧结构的主 Worker，目标提交写了运行位置
- **THEN** 流水线在迁移前失败；改为关闭运行位置后可以发布

### Requirement: 构建期间域名回到旧主 Worker
部署网站程序之前，流水线 SHALL 按当时的域名归属重新判断发布顺序；变成首次切换而目标提交设了主 Worker 运行位置时，MUST 在部署任何网站程序之前停止，并提示先关闭运行位置发布一次。此时数据库迁移与 jobs 已经执行，不撤回。切换中断后重跑、退回没有前置 Worker 配置的旧提交 MUST NOT 被这项判断阻止。

#### Scenario: 核对之后域名被交还
- **WHEN** 迁移前按日常发布核对通过，构建期间另一次旧结构发布把一个域名交还旧主 Worker，目标提交写了运行位置
- **THEN** 迁移与 jobs 已执行，前置、主 Worker 与计数 Worker 都不部署，流水线失败并写明处理办法

### Requirement: 核对主 Worker 运行位置
staging 部署前，流水线 SHALL 只读识别数据库所在地区，并与实测对照表核对主 Worker 配置的运行位置；不一致或对照表没有该地区时 MUST 在迁移前停止并给出实测办法。显式关闭运行位置时 SHALL 跳过该比较。部署后 SHALL 核对 Cloudflare 上的实际设置与配置一致，不一致 MUST 使流水线失败；实际执行机房与数据库往返耗时 SHALL 写入摘要，缺失或偏离时 SHALL 警告。日志 MUST NOT 包含数据库主机名。

#### Scenario: 数据库换了地区
- **WHEN** 数据库迁到另一地区，主 Worker 的运行位置没有更新
- **THEN** 流水线在迁移前失败，指出数据库地区与应核对的配置

#### Scenario: 线上设置与配置不同
- **WHEN** 部署后 Cloudflare 上主 Worker 的运行位置与配置不同
- **THEN** 流水线失败，并列出两者的值
