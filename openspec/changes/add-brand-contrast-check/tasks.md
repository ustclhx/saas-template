## 0. 分组、依赖与并行

- 本 change 不依赖设计稿，**现在就可以做**，也不依赖其余三个 change。一个 worker、一个 PR。
- 只新增文件，并修改 `packages/ui/test/presets.test.ts`、根 `package.json` 的 `check:ui` 一行与 `docs/design-system.md` 的 §3.3、§9.1、§9.2；
  不改 `scripts/check-ui.mjs` 与 `scripts/check-ui.test.mjs`，可与 `add-ui-scale-rules` 第 1 组并行。

## 1. 共享模块与预设测试

- [x] 1.1 新建 `packages/ui/tools/contrast.mjs`（design 决策 1），把 `presets.test.ts` 中的解析、混色、对比度、`block` 与 `checks` 移入，
  `checks` 的每一组带上两侧变量名；删除过时的「Badge gray / --accent」一组。`presets.test.ts` 改为导入该模块。
  确认 `pnpm check:deps` 允许 `scripts/` 导入它，不允许时按决策 1 改为包导出。
  验证：`pnpm --filter @saas/ui test` 通过，四个预设 × 明暗的用例数不变；`pnpm check:deps` 通过。〔无依赖〕
  完成：`check:deps` 不扫描 `scripts/`，相对路径导入通过，未改包导出；`badgeColors` 由 `badgeColorsFromSource` 从 badge.tsx 源码读取（新增一条与组件导出一致的测试），类型声明在 `contrast.d.mts`。预设 × 明暗用例 8 个不变（presets.test.ts 9 → 10，新增的是 badgeColors 一致性用例），每个用例的组合 52 → 51，其余 51 组比值与迁移前逐项一致。

## 2. brand.css 检查

- [x] 2.1 新建 `scripts/check-brand-contrast.mjs`：读取预设（决策 2）、按选择器归一化合并、逐范围检查、按决策 3 输出、读取 `brandContrast` 例外并报告失效例外（决策 4）。
  验证：在模板仓库运行时通过，并输出检查的范围数。〔依赖 1.1〕
  完成：模板仓库输出「2 个范围，共 102 组」；对本机 xuanxue-saas、product-res 副本只读试算，结果与 design「衍生项目的影响」一致（6 处、13 处）。
- [x] 2.2 新建 `scripts/check-brand-contrast.test.mjs`，用临时目录夹具覆盖以下情形：
  - 空 brand.css 通过；
  - `:root` 设 `--muted-foreground: #8c8c8c` 失败，输出含变量名、3.36 与 4.5；
  - xuanxue 式写法（`@media not print` 内的 `:root.dark[data-site]`，加具名站点）逐站点报告；
  - `:root[data-site="x"].dark` 写法；
  - `@media print` 内的规则被忽略；
  - 无法解析的颜色报出变量名；
  - 例外放行、`*` 范围、失效例外报错；
  - `ui.preset: 'violet'` 时按预设合并。

  验证：`node --test scripts/check-brand-contrast.test.mjs` 通过。〔依赖 2.1〕
  完成：28 个用例通过（含第 1、2 轮评审的写法）；颜色解析与半透明底色的单元用例在 `packages/ui/test/contrast.test.ts`（8 个）。
  后续（#557 评审建议）：同一仓库内的相对 `@import` 改为顺着读取（design 决策 2），真实路径判断越界（符号链接）、被导入文件 1 MB 上限、文件类例外范围统一为仓库相对路径（旧写法 `brand.css` 兼容），用例增至 34 个；本机重跑 xuanxue-saas 6 处（`chart-print.css` 只在 print 下生效）、product-res 13 处。
- [x] 2.3 根 `package.json` 的 `check:ui` 按决策 5 串入检查与测试（只改这一行）。验证：`pnpm check` 通过。〔依赖 2.1、2.2〕
  完成：`pnpm check` 通过。

## 3. 文档与升级说明

- [x] 3.1 `docs/design-system.md` 的修改：
  - §3.3：对比度一句补上「品牌层由 `pnpm check:ui` 检查」；
  - §9.1：`check-ui.allow.local.json` 一行注明 `brandContrast` 键；
  - §9.2 第 1 步：「改色后核对对比度」改为运行 `pnpm check:ui`，并说明如何登记例外、修色由谁确认。

  `packages/ui/UPSTREAM.md` 的统一适配规则加一条：组件改用新的颜色 token 时，同步修改 `tools/contrast.mjs` 的组合。
  验证：文中的命令可运行。〔无依赖〕
  完成。
- [x] 3.2 升级说明（MINOR，需要动作：是）：写明 design「衍生项目的影响」中的处理步骤（报告进同步报告、默认登记例外、修色交使用者确认），
  并附两个项目的试算结果作为预期。版本号由协调者在发版时确定。验证：升级说明索引行存在。〔无依赖〕
  完成：草稿在本 change 目录 `upgrade-notes-draft.md`（沿用 add-deploy-autoprovision 的做法），版本号与索引行由协调者发版时并入 `docs/upgrades/`。

## 4. 发布与采纳（协调者，合并后，不提前勾选）

- [ ] 4.1 main 的 Deploy staging 成功后打模板 tag，通知衍生项目采纳
- [ ] 4.2 xuanxue-saas 同步后在其仓库运行一次检查，结果写进同步报告；修色清单交使用者〔在 xuanxue 仓库执行〕
- [ ] 4.3 product-res 同步到本版本时同样处理，可晚于本 change 归档，记入其同步报告〔在 product-res 仓库执行〕
- [ ] 4.4 归档本 change，规格同步到主 specs（4.2 完成即可归档，4.3 不阻塞）
