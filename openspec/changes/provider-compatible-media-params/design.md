# Design

## Context

- 媒体模型的参数 schema（`ai_model.params_schema`）用服务商的原生字段写成，是平面 JSON Schema，由 `parseMediaSchema` 解析。
  字段只允许受限的关键字；根级扩展有 `x-media.unitsParam`（计量字段）与 `x-acceptance-fault`。
- 备用兼容由 `packages/ai/src/models.ts` 的 `assertMediaParamsCompatible` 逐字段判断：
  主模型每个字段经 `paramMap` 改名后，都必须被备用 schema 接受；计量字段必须对应。
  受理时 `mapFallbackParams` 只改名，再用备用 schema 校验；计量超过主模型的候选记为 `units_mismatch` 跳过。
- 后台已有参考模板 `PARAMS_SCHEMA_TEMPLATES`（`apps/web/src/features/ai/admin-model-params.ts`），目前只有 fal 与 Workers AI。
- 计量值支持数字与纯数字字符串枚举（#531）。
- 依赖：本 change 修改的「备用模型配置」要求来自 `add-media-provider-fallback`（已归档，template-v0.11.2）。

## Goals / Non-Goals

**Goals:**
- 同一个底层模型在不同服务商之间互为备用时，后台用参考模板即可配好，不需要另建"简化版"主模型。
- 规则只放宽不收紧：现有通过的配置与未标注的模型行为不变。

**Non-Goals:**
- 不同底层模型之间的"等效"判断（例如 FLUX 与 Nano Banana 画风不同）。可以配置，但效果由管理员负责，规则只保证参数能被接受。
- 用户侧改用标准参数提交。用户仍按主模型的原生 schema 填表，标准参数只在服务端换算时使用。
- 文本模型。文本备用已按工具能力判断，不涉及参数。

## Decisions

### D1 标注写在字段上：`x-standard`
每个字段可带 `x-standard`，例如：

```json
"image_size": {
  "type": "string",
  "enum": ["square", "landscape_16_9", "portrait_16_9"],
  "x-standard": {
    "param": "aspect_ratio",
    "values": { "square": "1:1", "landscape_16_9": "16:9", "portrait_16_9": "9:16" }
  }
}
```

- 数值字段写 `{ "param": "duration", "scale": 16, "offset": 1, "round": "nearest" }`，表示原生值 = 标准值 × scale + offset。
- 根级 `x-media` 增加 `fixedDuration`（秒），用于没有时长字段的视频模型。
- 放在同一份 schema 里，后台粘贴、Admin MCP `paramsSchema` 和模板都无需新增字段，导入导出也是一份 JSON。
- 备选方案是在 `ai_model` 上加独立的标注列，需要迁移，并要改后台与 MCP 两套输入，不采用。

### D2 标准参数表放在 `packages/ai/src/media/standard.ts`
- 表中定义各标准参数的名称、取值类型与校验，例如画面比例为 `w:h` 正整数、分辨率为 `<数字>p`，以及哪些参数是计量参数（图片张数、视频时长）。
- 浏览器入口 `@saas/ai/client` 导出解析函数，供后台实时显示兼容报告。
- 换算函数是纯函数：`toStandard(schema, params)` → 标准参数加专属字段；`fromStandard(schema, standard)` → 原生参数，或给出无法表达的取值。

### D3 兼容判断在保存时出报告，在受理时逐请求换算
- 保存时由 `models.ts` 产出报告：
  - 硬错误三类，提示词、计量、备用必填字段，对应规格中的拒绝条件；
  - 提示两类，主模型哪些取值备用表达不了、哪些专属字段会丢弃。
  - 后台备用编辑区与 MCP 结果都返回这份报告。
- 受理时由 `media-tasks.ts` 对每个候选执行 `toStandard → fromStandard → 备用 schema 校验`：
  - 失败记为 `param_unsupported`；
  - 备用实际生成的计量（标准单位）与主模型计量不相等（多或少），同样记为 `param_unsupported`（参数为计量标准参数名），原 `units_mismatch` 并入此码，旧任务快照中的 `units_mismatch` 仍能正常读取。
- 未标注的字段沿用同名或 `paramMap` 改名透传，等同现行规则。两种方式同时存在时，标准对应优先。

### D4 计量按标准单位
- 主模型与备用都换算为标准张数或秒数后再比较，必须相等：备用多生成时用户只按主模型数量结算，少生成时用户拿不到所选数量，两种都跳过该备用。主模型的 `unitsLimit` 与定价快照不变。
- 保存时逐个检查主模型可选的计量取值（枚举或有界整数），用受理时同一换算得到备用实际生成的计量：全部取值都不相等才是硬错误；部分不相等时报告列出这些张数 / 秒数，作为提示。连续范围无法逐个检查时只作提示。
- `fixedDuration` 只参与比较，不改变主模型的 `unitsLimit`。按秒计费的主模型必须有可换算的时长字段，否则保存报错，因为定价需要秒数。

### D5 参考模板补全
- 补上 Replicate FLUX schnell、Replicate Wan 2.2 fast、kie Nano Banana、kie Wan 2.2 Turbo 的模板，并给现有 fal / Workers AI 模板补 `x-standard`。
- 每个模板注明官方文档链接与核对日期。staging 已验证的取值直接沿用验收模型中的定义。

## Risks / Trade-offs

- [对照表写错，取值换算成了另一种比例] → 保存时校验对照表中的取值属于字段允许范围、标准值合法。模板经 staging 真实生成验收。`add-ai-model` 技能要求每个主备对做一次真实生成。
- [丢弃专属字段改变了效果，例如关闭安全检查的字段被丢弃] → 报告中明示"将丢弃"的字段，由管理员决定是否接受；安全相关字段建议声明标准对应，或在备用中设默认值。
- [标准参数表后续扩展] → 只新增，不改变已有参数含义。未知的 `x-standard.param` 在保存时拒绝，防止拼写错误被静默忽略。

## Migration Plan

1. 部署后现有模型均未标注，行为不变。
2. 管理员按需为模型插入新模板或补标注；staging 上的长期主模型 `acceptance-failover-*` 改为使用完整 fal 模板（不再只含 prompt），用于验收新规则。
3. 回滚：删除 `x-standard` 标注即回到改名透传。回退代码版本前**必须先清理标注**：旧版本的 schema 解析会拒绝未知字段关键字，带标注的模型在旧版本上无法提交。升级说明需写明这一点。

## Open Questions

- 参考图（标准 `image`）的多图语义：单张与多张参考图之间如何换算。首版只支持单张，多张字段按专属字段处理，不影响本方案。
