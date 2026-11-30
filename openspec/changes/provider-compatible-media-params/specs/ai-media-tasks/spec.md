# Spec Delta

## ADDED Requirements

### Requirement: 切换时的参数换算
受理带备用的媒体任务时，系统 SHALL 为每个备用候选计算该备用的原生参数：
- 主模型参数中声明了标准对应的字段，先换算为标准参数，再按备用的声明换算为备用的原生字段；
- 主模型的专属字段不传给备用，备用缺省的字段使用其 schema 默认值；
- 换算结果 MUST 通过备用 schema 的校验。
主模型某个取值备用无法表达，或备用实际生成的计量（张数或秒数，按标准单位）与主模型计量不相等（多或少）时，该候选 MUST 在受理时跳过，记录原因 `param_unsupported`，计量不相等时记录的参数为计量标准参数名。预扣、定价快照与结算 MUST 仍按主模型。

#### Scenario: 画面比例换算
- **WHEN** 用户以 `image_size: square` 提交 fal 主模型，任务切换到声明了标准对应的 Replicate 备用
- **THEN** 提交给 Replicate 的参数为 `aspect_ratio: 1:1`，用户按主模型价格结算

#### Scenario: 帧数与秒数换算
- **WHEN** 主视频模型声明固定时长 5 秒，kie 备用的 `duration` 对应标准时长且允许 `"5"`
- **THEN** 切换到 kie 时提交 `duration: "5"`

#### Scenario: 取值无法表达
- **WHEN** 用户选择画面比例 `21:9`，第一备用不支持该比例，第二备用支持
- **THEN** 第一备用记为 `param_unsupported` 跳过，主模型失败后切到第二备用

#### Scenario: 专属字段不带给备用
- **WHEN** 主模型有专属字段 `enable_safety_checker`，备用没有对应字段
- **THEN** 提交给备用的参数不含该字段，备用使用自身默认值

#### Scenario: 计量不相等时跳过
- **WHEN** 用户在 fal 主模型选择 3 张图，备用固定生成 1 张
- **THEN** 该备用记为 `param_unsupported`（参数 `num_outputs`）跳过；用户选择 1 张时该备用可用
