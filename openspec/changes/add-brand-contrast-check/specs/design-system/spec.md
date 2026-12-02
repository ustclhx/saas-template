## ADDED Requirements

### Requirement: 品牌层对比度检查
UI 规范检查 SHALL 对项目品牌 token 文件与基线、当前主题预设合并后的取值，逐个范围（全局浅色与深色、每个站点的浅色与深色）检查与主题预设相同的对比度组合：正文类 ≥ 4.5:1，焦点环与控件类 ≥ 3:1。不达标时 MUST 失败，并指出范围、组合、两侧变量、当前比值与阈值；无法解析的颜色值 MUST 指出变量名。

#### Scenario: 模板的空品牌层
- **WHEN** 在模板仓库运行 UI 规范检查，品牌 token 文件只有注释
- **THEN** 对比度检查通过

#### Scenario: 不达标的品牌色
- **WHEN** 项目在品牌 token 文件的 `:root` 中把 `--muted-foreground` 设为 #8c8c8c，且 `--background` 为 #ffffff
- **THEN** 检查失败，报告「global light」范围中 `--muted-foreground` 对 `--background` 的比值约 3.36:1、阈值 4.5:1

#### Scenario: 多站点的深色覆盖
- **WHEN** 项目在 `@media not print` 内以 `:root.dark[data-site]` 覆盖深色变量，使某站点深色下开关滑块与开启轨道对比度不足 3:1
- **THEN** 检查对每个站点的深色范围分别报告该组合

### Requirement: 品牌层对比度例外
项目 SHALL 能在项目例外清单中登记对比度例外，每条写明范围、组合与原因；登记的例外 SHALL 让对应失败不再导致检查失败。不再匹配任何失败的例外 MUST 被报告为需要删除，模板自身 MUST NOT 登记对比度例外。

#### Scenario: 同步时暂时放行
- **WHEN** 衍生项目同步后对比度检查失败，项目为每一项登记原因为「待使用者决定是否修色」的例外
- **THEN** 检查通过，并输出已登记的例外数量

#### Scenario: 修色后遗留例外
- **WHEN** 项目修改品牌色使某组合达标，但没有删除对应例外
- **THEN** 检查失败，提示该例外已不再需要
