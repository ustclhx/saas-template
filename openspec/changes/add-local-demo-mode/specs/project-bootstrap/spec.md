# project-bootstrap Delta

## ADDED Requirements

### Requirement: 不继承来源项目的预告价格
从已有项目生成新项目时，生成器 MUST 关闭 `marketing.pricingPreview`，并把预告内容文件整份换成空白内容：那是来源项目自己的价格。

#### Scenario: 来源项目开着预告
- **WHEN** 来源项目打开了预告并填了价格，用它生成新项目
- **THEN** 新项目的开关为关、内容为空，文件里不留来源项目写的价格，包括写在导出上方的

### Requirement: 生成后不建数据库也能看到公开页
新项目的启动说明 SHALL 把 Demo 命令写在建数据库之前。

#### Scenario: 刚生成的项目
- **WHEN** 生成 Cloudflare 或自托管项目后，不改源码、不建环境文件、不起数据库，运行 `pnpm dev:demo`
- **THEN** 公开页全部可以打开
