# deploy-resource-provisioning Delta

## MODIFIED Requirements

### Requirement: 不能自动创建的资源
Hyperdrive 缺失时，解析命令 MUST 失败并给出创建所需的步骤，除非显式开启从受保护环境变量读取连接串的创建开关。连接串 MUST NOT 出现在命令参数、输出或生成的文件中。限流计数 Worker 随发布部署，解析命令 MUST NOT 为它创建资源或要求填写编号。

#### Scenario: Hyperdrive 缺失
- **WHEN** staging 的 `HYPERDRIVE` 为占位值且账号中找不到约定名称的 Hyperdrive，未开启创建开关
- **THEN** 命令失败，提示期望名称与创建方式，日志中没有连接串

#### Scenario: 显式创建 Hyperdrive
- **WHEN** 开启创建开关，并在进程环境中提供 app 账号连接串
- **THEN** 命令按约定名称创建关闭缓存与开启缓存的两个配置，输出与日志中只出现名称和 ID
