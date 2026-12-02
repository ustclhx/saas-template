## MODIFIED Requirements

### Requirement: 设计 token 是颜色与尺寸的唯一来源
应用页面的颜色、圆角、字号、间距与阴影 SHALL 取自设计 token 或其对应的工具类；应用源码 MUST NOT 写死颜色值或使用任意值尺寸，MUST NOT 使用 Tailwind 原生字号类，MUST NOT 使用设计规范间距阶梯之外的间距档。UI 规范检查 SHALL 在违反时失败并列出位置。

#### Scenario: 页面写死颜色
- **WHEN** `apps/web` 的组件中出现十六进制、rgb 或 oklch 颜色字面量
- **THEN** UI 规范检查失败并报告文件与行号

#### Scenario: 使用 token 工具类
- **WHEN** 页面使用 `bg-primary`、`text-muted-foreground` 等 token 工具类
- **THEN** UI 规范检查通过

#### Scenario: 新写原生字号
- **WHEN** 应用源码新增 `md:text-sm` 或 `text-2xl`
- **THEN** UI 规范检查失败，报告文件、行号与原值，并列出可用的字号角色

#### Scenario: 新写档位外间距
- **WHEN** 间距检查生效后，应用源码新增阶梯之外的间距档（如 `gap-7`）
- **THEN** UI 规范检查失败，报告文件、行号与允许的档位

## ADDED Requirements

### Requirement: 字号阶梯覆盖应用与营销标题
基线 SHALL 提供足以覆盖应用界面与营销页标题的字号角色，包括 16px 与 28px 之间的标题档与营销大标题档；每个角色 SHALL 在默认与紧凑密度下都有字号与行高，并在浅色与深色下生效。设计规范 SHALL 列出全部角色与原生字号到角色的对照。

#### Scenario: 紧凑密度下的新角色
- **WHEN** 项目把 `ui.density` 设为 compact 并渲染使用新标题角色的页面
- **THEN** 标题取该角色的紧凑字号与行高

#### Scenario: 合并类名不丢字号
- **WHEN** 组件以 `cn('<新角色类名>', 'text-muted-foreground')` 合并类名
- **THEN** 结果同时保留字号与颜色类名

### Requirement: 间距、断点与内容宽度成文
设计规范 SHALL 给出允许的间距档位，以及区块之间、卡片内、表单行、列表行的标准间距；SHALL 给出断点表，列出各断点下换形态的组件；SHALL 给出每种页面模式的内容最大宽度。设计稿与实现 SHALL 能逐项对照这些表。

#### Scenario: 设计师确认新页面
- **WHEN** 设计师核对一个后台列表新页面的设计稿
- **THEN** 能按规范表格逐项核对其间距档、768 宽下的组件形态与内容最大宽度

### Requirement: 待替换清单只减不增
UI 规范检查的存量待替换登记 SHALL 不超过新规则引入时冻结的存量基线；登记数量大于实际匹配数或文件已不存在时，模板仓库中的检查 MUST 失败并提示收紧。衍生项目 SHALL 能用一条命令把自己的存量登记到项目例外清单；模板清单在衍生项目中失效的条目 SHALL 只给警告。

#### Scenario: 替换后未收紧登记
- **WHEN** 模板中一个文件的原生字号全部替换，但待替换清单仍登记该文件
- **THEN** 检查失败，提示运行收紧命令

#### Scenario: 为新违例登记待替换
- **WHEN** 有人为基线中不存在的文件新增一条待替换登记
- **THEN** 检查失败，指出该登记超出存量基线

#### Scenario: 衍生项目同步新规则
- **WHEN** 衍生项目同步到含新规则的版本并运行存量登记命令
- **THEN** 项目例外清单写入当前全部存量，UI 规范检查通过

### Requirement: 插件页面受 UI 规范检查
UI 规范检查 SHALL 同时扫描插件目录中的页面源码，规则与应用源码相同。

#### Scenario: 插件页面写死颜色
- **WHEN** 某插件的页面组件新增十六进制颜色字面量
- **THEN** UI 规范检查失败并报告该插件文件与行号
