# Proposal

## Why

`add-media-provider-fallback` 规定：备用模型必须接受主模型的每个参数字段，计量字段（张数、秒数）一一对应，参数映射只能改名。
各家服务商的参数写法不同：fal 写 `image_size: square`，Replicate 写 `aspect_ratio: 1:1`；fal Wan 按帧数出视频，kie Seedance 按字符串秒数 `"5"`。
按这条规则，常见的同模型跨服务商配对几乎都配不上。2026-11-30 的 staging 验收只能另建"只接受 prompt"的主模型，才把 fal 主、Replicate 与 kie 两个备用挂上。
使用者当天要求把兼容判断改为面向服务商：由系统了解每家服务商的参数写法，备用不必逐字段照搬主模型。

## What Changes

- 新增**标准媒体参数**：一组与服务商无关的参数及取值写法，包括提示词、反向提示词、画面比例、分辨率、时长（秒）、张数、随机种子、参考图。
  模型参数 schema 的字段可声明自己对应哪个标准参数，以及取值如何换算：枚举值对照表，或数值的倍数与偏移，例如帧数换算为秒数。
- 内置**服务商参考模板**：fal、Replicate、kie、Workers AI 的常用模型带好标准参数标注。管理员在后台插入模板即可，不用手写对照。
- 切换时的参数转换：主模型参数先换算为标准参数，再换算为备用模型的原生参数。
  没有标准对应的主模型专属字段不带给备用，备用使用自己的默认值。
  标准参数的某个取值备用无法表达时，该备用在受理时跳过，记录原因 `param_unsupported`。
- 计量统一按标准单位比较（图片按张，视频按秒）。主模型时长固定、没有时长字段时，可声明固定时长。切换仍按主模型定价快照结算，这一点不变。
- 保存备用链时的校验改为**兼容性报告**：
  - 硬性拒绝只保留几类：提示词无法传递、计量参数无法对应、备用的必填字段既无标准对应也无默认值。
  - 其余取值覆盖不全只作提示，后台与 Admin MCP 显示哪些取值会跳过该备用。
  - 规则只会变宽松，原先通过的配置仍然有效。
- 字段改名映射 `paramMap` 继续支持，作为没有标准对应时的同义改名。

## Capabilities

### New Capabilities

- `ai-media-param-standard`：标准媒体参数及取值写法、模型字段到标准参数的声明与换算、内置服务商参考模板。

### Modified Capabilities

- `ai-model-registry`：「备用模型配置」的媒体兼容规则改为按标准参数判断并给出兼容性报告。该要求由 `add-media-provider-fallback` 引入（2026-11-30 归档，随 template-v0.11.2 发布）。
- `ai-media-tasks`：「备用模型自动切换」增加两点：受理时按标准参数换算备用参数；取值无法表达时记为 `param_unsupported` 跳过该备用。计量按标准单位比较。

## Impact

- 代码：
  - `packages/ai/src/media/params.ts`（schema 解析接受 `x-standard` 标注）；
  - `packages/ai/src/models.ts`（兼容校验与报告，替换 `assertMediaParamsCompatible` 的逐字段规则）；
  - 新增 `packages/ai/src/media/standard.ts`（标准参数定义与换算）；
  - `plugins/media/src/web/media-tasks.ts`（候选参数换算与跳过原因）；
  - `apps/web/src/features/ai/admin-model-params.ts`（参考模板补充 Replicate / kie 并带标注）；
  - 后台模型编辑页的备用区域（显示兼容性报告）；
  - Admin MCP `models.update` / `models.get`（返回报告）。
- 数据：无迁移。标注存放在现有的 `ai_model.params_schema`；任务快照中的候选参数在受理时已换算好。
- 衍生项目：非破坏。未标注的模型按同名字段兼容（等同现在的改名透传）；只有标注后才启用换算与宽松规则。
- 文档：`docs/06-ai.md` 备用模型章节、`docs/admin-mcp.md`、`add-ai-model` / `configure-feature-model` 技能。
