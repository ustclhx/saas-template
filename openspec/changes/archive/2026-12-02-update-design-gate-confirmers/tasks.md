## 1. 规则与技能（本 PR）

- [x] 1.1 `docs/design-system.md` §8：§8.1 表头与拿不准时的处理；§8.2 确认者两类、核心流程清单、不能出稿的 agent、索引列「确认者与依据」；新增 §8.4 界面验收与手机验收
- [x] 1.2 `ui-design` 技能：谁做哪几步、谁确认、第 5 步两种确认与索引示例、第 6 步手机验收、常见故障与交付；`new-page`、`new-static-page` 第 1 步同步；`.agents/skills` 与 `.claude/skills` 字节一致
- [x] 1.3 引用处保持一致：`AGENTS.md`、`docs/share-cards.md`、模板原型索引（表头与旧行补「使用者：」）、`scripts/create-project.mjs` 写入新项目的说明与索引表头
- [x] 1.4 技能守卫测试 `scripts/agent-skills.test.mjs` 增加确认者与手机验收的断言；`pnpm check`、`pnpm test:create-project` 通过
- [x] 1.5 升级说明 `docs/upgrades/0.11.4.md` 与索引行

## 2. 发布与采纳（协调者，合并后，不提前勾选）

- [x] 2.1 main 的 Deploy staging 成功后打 `template-v0.11.4` 并通知衍生项目经 template-sync 采纳
- [x] 2.2 归档本 change，规格同步到主 specs
