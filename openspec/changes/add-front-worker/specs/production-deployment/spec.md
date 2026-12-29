# production-deployment Delta

## MODIFIED Requirements

### Requirement: 生产发布顺序、串行与版本确认
生产发布 MUST 串行执行，按「解析部署资源 → 构建 jobs、限流计数 Worker、主 Worker 与前置 Worker → 数据库迁移 → 部署 jobs → 部署限流计数 Worker → 部署主 Worker → 部署前置 Worker」顺序进行；任一生产域名仍归主 Worker，或已归前置但不能逐个证明由前置处理时，SHALL 在限流计数 Worker 之后改为先部署前置 Worker、再部署主 Worker，且每个域名都由本次提交的前置处理之后才部署主 Worker。任一步失败 MUST 停止后续步骤；资源解析或构建失败时 MUST NOT 执行迁移。生产资源解析 MUST 只查找、不创建，jobs 与主 Worker MUST 使用解析生成的部署配置。部署后 SHALL 轮询 `GET /api/health`，直到返回 200、`db.status` 为 `up` 且 `version` 与 `front.version` 都等于本次提交的完整 SHA；限定时间内未满足 MUST 使流水线失败。日志 MUST NOT 包含连接串或密钥。

#### Scenario: 正常发布
- **WHEN** 已审批的生产发布开始
- **THEN** 资源解析找到全部生产资源，全部 Worker 构建成功后，生产数据库应用全部迁移，随后 jobs、限流计数 Worker、主 Worker、前置 Worker 依次部署，健康检查中主 Worker 与前置都返回本次完整 SHA

#### Scenario: 生产资源缺失
- **WHEN** 已审批的生产发布中，资源解析找不到约定名称的生产队列
- **THEN** 流水线在构建前失败，不创建该队列，不执行迁移，生产继续运行上一版本

#### Scenario: 构建失败
- **WHEN** 生产发布的任一 Worker 构建失败
- **THEN** 不执行迁移，生产数据库与 Worker 均不变，流水线失败

#### Scenario: 迁移失败
- **WHEN** 生产迁移失败
- **THEN** jobs、限流计数 Worker、主 Worker 与前置 Worker 均不部署，生产继续运行上一版本，流水线失败

#### Scenario: 并发发布
- **WHEN** 一次生产发布进行中又推送了新的版本 tag
- **THEN** 新发布等待前一次完整结束后才开始，进行中的发布不被取消

### Requirement: 回滚前检查 schema 兼容
生产发布（含回滚）SHALL 在改动任何东西之前，用只读事务查询生产数据库已应用的迁移，与目标提交的迁移日志比较。目标提交没有的每条迁移，MUST 在 main 历史中有内容哈希与数据库记录一致且声明兼容旧代码的版本，两边都有的迁移，除整行注释与空行外内容 MUST 相同；目标提交里还没应用的迁移，时间 MUST 晚于数据库最新的记录。不满足时 MUST 停止，指出是哪一条和处理办法。数据库读取失败时 MUST 停止；迁移记录表不存在（首次上线）时 SHALL 放行。检查 MUST NOT 依赖公开健康接口，日志 MUST NOT 包含连接串。

#### Scenario: 回滚到不兼容的版本
- **WHEN** 生产已应用新增非空列的迁移，维护者尝试回滚到不认识该列的旧 tag
- **THEN** 流水线在部署前失败，生产继续运行当前版本

#### Scenario: 健康接口不通时回滚
- **WHEN** 生产健康接口返回 502 或 503，维护者回滚到迁移兼容的旧 tag
- **THEN** 流水线按数据库的迁移记录放行

#### Scenario: 迁移对不上
- **WHEN** 数据库里比目标新的迁移在 main 历史里找不到，或内容与数据库记录的哈希不一致
- **THEN** 流水线在部署前失败，并指出是哪一条迁移

#### Scenario: 同一时间的迁移内容不同
- **WHEN** 目标提交与数据库有时间相同的迁移，而两份 SQL 不只差整行注释与空行
- **THEN** 流水线在部署前失败，指出这条迁移，并提示先核对数据库的实际结构

#### Scenario: 迁移会被永远跳过
- **WHEN** 目标提交里有一条还没应用的迁移，时间早于数据库最新的记录
- **THEN** 流水线在部署前失败，指出这条迁移，并提示把它的时间改到最新记录之后

### Requirement: 生产与 staging 凭据和资源隔离
生产 MUST 使用独立的 Neon 项目、Hyperdrive、KV、Queues、Workflows、R2 与限流计数 Worker；仓库带预发时 MUST NOT 复用 staging 的数据库、资源 ID 或 secrets。生产迁移凭据 MUST 只存在于 `production` environment，PR 流水线与 staging 流水线（如有）MUST NOT 获得。

#### Scenario: PR 流水线
- **WHEN** 一个 PR 或 main → staging 发布运行
- **THEN** 其作业环境中不存在生产数据库凭据，也无法部署生产 Worker

#### Scenario: 不带预发项目的 PR 流水线
- **WHEN** 不带预发的项目运行 PR 或 main CI
- **THEN** 其作业环境中不存在生产数据库凭据，也无法部署生产 Worker

## ADDED Requirements

### Requirement: 旧提交只从 main 的发布流程发布
推送版本标签触发的生产发布，目标提交里的生产发布流程文件 MUST 与 main 上的逐字一致；不一致或读不到时 MUST 在改动任何东西之前停止，并提示从 main 手动运行并填写该标签。任何 CI 绕过 MUST NOT 跳过这项检查。

#### Scenario: 给旧提交推送新标签
- **WHEN** 维护者给带有旧发布流程的提交推送新的版本标签，发布阶段为测试阶段
- **THEN** 流水线在验证阶段失败并提示从 main 手动运行，不进入部署

#### Scenario: 从 main 手动发布同一提交
- **WHEN** 维护者从 main 手动运行并填写该标签
- **THEN** 这项检查不拦，照常核对 main 历史、CI 与数据库已应用的迁移

### Requirement: 按实际部署的提交认定预发成功
仓库带预发时，正式发布门禁 SHALL 以预发运行记录写明的实际目标认定预发成功，MUST NOT 以运行记录所挂的提交代替。没有写明目标的升级前旧记录 SHALL 仍按所挂提交认定。查不到时 MUST 拒绝，并提示从 main 补一次该提交的预发。

#### Scenario: 连续合并
- **WHEN** 提交 A 的自动预发成功、运行记录挂在随后合并的 B 上，B 自己的预发失败
- **THEN** 正式发布 A 放行，发布 B 被拒绝

### Requirement: 发布前核对生产域名归属
迁移前，流水线 SHALL 只读查询生产域名当前归属。域名归本项目以外的 Worker，或已有普通 DNS 记录时，MUST 停止并指出是哪个域名及原因，MUST NOT 自动接管。当前归前置的域名不在目标提交的配置里时，MUST 在任何写入前停止并列出。主 Worker 已在用自己的公开地址对外服务、而生产域名都还没有归属时，MUST 在任何写入前停止，并提示先发布旧结构加固定域名的提交；只有密钥、没有其他绑定的空 Worker MUST NOT 因此停止。

#### Scenario: 域名被其他 Worker 占用
- **WHEN** 生产域名当前归本项目以外的 Worker
- **THEN** 流水线在迁移前失败并指出是哪个域名，不接管该域名

#### Scenario: 旧主 Worker 还没有绑固定域名
- **WHEN** 主 Worker 仍用 workers.dev 对外服务，生产域名没有归属，维护者发布含前置 Worker 的提交
- **THEN** 流水线在迁移前失败，旧地址继续可用

### Requirement: 迁移前核对构建产物
构建之后、迁移之前，流水线 SHALL 比对网站各 Worker 产物的名称、域名、运行位置，以及前置指向的主 Worker、主 Worker 绑定的限流计数 Worker 与目标提交的配置；SHALL 核对 jobs 要上传的入口文件存在，部署所用的环境、程序名称与账号正确。不合格 MUST 停止，不执行迁移、不部署任何 Worker。

#### Scenario: 产物指错程序
- **WHEN** 构建成功，但前置产物指向的主 Worker 或主 Worker 产物绑定的计数 Worker 与配置不同
- **THEN** 不执行迁移，不部署任何 Worker，并指出是哪个产物不对

#### Scenario: jobs 产物不合格
- **WHEN** jobs 的入口文件不存在，或解析后的部署配置指向另一个程序
- **THEN** 不执行迁移，不部署任何 Worker

### Requirement: 核对前置密钥与首次切换条件
迁移前，流水线 SHALL 只读核对前置 Worker 登记的必需密钥都已录入，缺失（含前置还不存在）MUST 停止并列出名称，MUST NOT 读取密钥值。任一生产域名仍归旧结构的主 Worker 时，MUST 拒绝设了主 Worker 运行位置的提交，提示先关闭运行位置发布一次。退回没有前置 Worker 配置的旧提交时，这两项 MUST NOT 阻止发布。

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

### Requirement: 发布后核对线上 Worker
健康检查通过后，流水线 SHALL 只读核对前置、主 Worker、限流计数 Worker 与 jobs 的当前部署都只有本次上传的一个版本且占 100%，健康接口回报的前置与主 Worker 版本 ID 与控制面一致，生产域名归前置 Worker，主 Worker 没有域名、workers.dev 地址与版本预览地址。边缘传播 SHALL 有限次重试且有总时限；令牌被拒（401/403）MUST 直接失败不重试；仍不满足 MUST 使流水线失败并给出排查提示。

#### Scenario: 域名没有移到前置
- **WHEN** 发布完成后生产域名仍归主 Worker
- **THEN** 流水线失败并指出域名归属，不进入冒烟测试

#### Scenario: 当前部署有版本分流
- **WHEN** 任一 Worker 的当前部署不是本次版本占 100%
- **THEN** 重试到时限后流水线失败，并指出该 Worker 与版本

### Requirement: 回滚到旧结构时的核对范围
回滚到没有前置 Worker 配置的旧 tag 时，流水线 SHALL 跳过前置步骤与前置核对，由旧的 web 部署取回域名。旧 tag 的 web 部署配置未声明 version_metadata 绑定时，MUST NOT 探测健康接口的 Worker 版本字段（边缘上可能仍是上一版回报的 ID），只核对控制面。旧 tag 没有限流计数 Worker 配置时，流水线 SHALL 跳过它的部署与核对，MUST NOT 删除或改动线上已有的计数 Worker，以便再次切换。旧 tag 的完整提交 MUST 仍由健康检查核对。

#### Scenario: 回滚到单 Worker 旧版本
- **WHEN** 维护者回滚到没有前置 Worker 配置的旧 tag
- **THEN** 旧 web 部署取回域名，健康检查返回旧 tag 的完整 SHA，前置 Worker 不再接收访客请求

#### Scenario: 退回限流改造前的版本再切回
- **WHEN** 维护者先发布没有限流计数 Worker 配置的旧提交，再重新发布新提交
- **THEN** 两次部署都成功，既有智能体对话数据不变，计数 Worker 全程保留

### Requirement: 核对生产主 Worker 运行位置
生产部署前，流水线 SHALL 只读识别数据库所在地区，并与实测对照表核对主 Worker 配置的运行位置；不一致或对照表没有该地区时 MUST 在迁移前停止并给出实测办法。显式关闭运行位置时 SHALL 跳过该比较。部署后 SHALL 核对 Cloudflare 上的实际设置与配置一致，不一致 MUST 使流水线失败；实际执行机房与数据库往返耗时 SHALL 写入摘要，缺失或偏离时 SHALL 警告。日志 MUST NOT 包含数据库主机名。

#### Scenario: 数据库换了地区
- **WHEN** 数据库迁到另一地区，主 Worker 的运行位置没有更新
- **THEN** 流水线在迁移前失败，指出数据库地区与应核对的配置

#### Scenario: 线上设置与配置不同
- **WHEN** 部署后 Cloudflare 上主 Worker 的运行位置与配置不同
- **THEN** 流水线失败，并列出两者的值
