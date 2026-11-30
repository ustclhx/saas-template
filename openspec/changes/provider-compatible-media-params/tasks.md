# Tasks

前置已满足：`add-media-provider-fallback` 已随 template-v0.11.2 发布并于 2026-11-30 归档，「备用模型配置」已在主规格中。

## 1. 标准参数与换算

- [x] 1.1 新增 `packages/ai/src/media/standard.ts`：定义标准参数表（提示词、反向提示词、画面比例、分辨率、时长、张数、种子、参考图）与取值校验；`toStandard` / `fromStandard` 纯函数，覆盖枚举对照表与数值倍数、偏移、取整；单测覆盖每类参数，以及无法表达的取值
- [x] 1.2 `parseMediaSchema` 接受字段级 `x-standard` 与根级 `x-media.fixedDuration`，按规格「模型字段声明标准对应」校验：同一标准参数不得对应两个字段、对照表取值合法、未知标准参数拒绝；`@saas/ai/client` 导出解析与换算；`params.test.ts` 覆盖拒绝场景与「未标注的模型不受影响」

## 2. 保存时兼容性报告

- [x] 2.1 `models.ts` 用报告替换逐字段规则：
  - 硬错误三类：提示词、计量、备用必填字段；
  - 提示两类：不可表达的取值、丢弃的专属字段。

  未标注字段沿用同名或 `paramMap` 透传。单测覆盖规格「备用模型配置」全部场景，原有通过的配置用例仍通过。
- [x] 2.2 后台模型编辑页的备用区显示报告（小型表单改动，免设计稿）；Admin MCP `models.update` / `models.get` 返回报告，同 PR 更新参数说明与 `docs/admin-mcp.md`；组件测试与 `admin-mcp.test.ts` 通过

## 3. 受理时换算

- [x] 3.1 `plugins/media/src/web/media-tasks.ts` 的候选筛选改为「主参数 → 标准 → 备用原生 → 备用 schema 校验」，失败或换算后计量超出时记 `param_unsupported`。`units_mismatch` 并入新码，旧快照可读；计量按标准单位比较，支持 `fixedDuration`。集成测试覆盖规格「切换时的参数换算」全部场景，并保证 `ai-media-tasks.test.ts` 原用例通过
- [x] 3.2 后台任务详情与 MCP `media.task` 显示 `param_unsupported` 的跳过原因（不含参数取值）；相关测试通过

## 4. 参考模板与文档

- [x] 4.1 给 `PARAMS_SCHEMA_TEMPLATES` 现有的 fal / Workers AI 模板补 `x-standard`，新增 Replicate FLUX schnell、Replicate Wan 2.2 fast、kie Nano Banana、kie Wan 2.2 Turbo 模板，每个注明官方文档链接与核对日期；模板测试校验每个模板可被解析，且 fal 与对应备用之间兼容报告无硬错误
- [x] 4.2 `docs/06-ai.md` 备用模型章节改写为标准参数规则；`add-ai-model` 与 `configure-feature-model` 技能（`.agents` 与 `.claude` 副本 `cmp` 一致）补充标注与报告的使用；`pnpm check` 通过

## 5. Staging 验收

- [x] 5.1 验收模型改用完整模板，使用新 key（避免与 staging 旧行冲突）：长期主模型 `acceptance-std-image`（fal FLUX schnell 模板，含 `image_size` 等字段）与 `acceptance-std-video`（fal Wan 模板，声明 `fixedDuration`），备用为 Replicate / kie 参考模板的 `acceptance-std-*`；旧 `acceptance-failover-*` 保留不用。新增切换场景 `std-aspect-replicate`、`std-aspect-kie`、`std-param-unsupported`（`fal-rate-limited` 故障主模型接受模板取值，张数上限 2）；本地夹具（`provider-media.local.config.ts`、`fault.local.config.ts`）通过
- [ ] 5.2 staging 真实验收：用非默认画面比例提交长期主模型并注入 fal 限流，验证 Replicate 与 kie 收到换算后的参数并成功；用一个备用无法表达的取值验证 `param_unsupported` 跳过；证据写入 `EVIDENCE_DIR`
- [ ] 5.3 升级说明 `docs/upgrades/<版本>.md`：非破坏、标注方式、回滚前须清理标注；按发版流程打 tag
