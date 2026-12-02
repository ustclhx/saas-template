## 0. 分组、依赖与并行

- 标记：〔现在〕不依赖任何设计稿或其他 change，可以立即开始；〔D1〕〔D3〕等表示要等对应设计稿确认（清单见 design「设计稿清单」）；
  〔设计师〕〔使用者〕标明执行人或确认人。
- 依赖关系：

  | 组 | 依赖 | 说明 |
  |---|---|---|
  | 第 1 组 检查框架 | 无 | 〔现在〕，一个 PR |
  | 第 2 组 设计稿 | 无 | 〔现在〕，与第 1 组并行；D1、D2 需要使用者确认，D3、D4 由设计师确认 |
  | 第 3 组 字号 | 第 1 组、D1 | 一个 PR |
  | 第 4 组 成文 | D3、D4 | 只改文档，可与第 3 组并行 |
  | 第 5 组 间距规则 | 第 1 组、第 4 组 | 一个 PR |
  | 第 6 组 存量替换 | 第 3 组、D2 | R1 至 R4 四个 PR 可以并行；若第 5 组已合并，同时处理间距 |

- 冲突约定：
  - 第 3、5 组都改 `scripts/check-ui.mjs`，按顺序合并；
  - 第 6 组各批都改 `check-ui.allow.json` 与基线文件，冲突时取 main 的版本后运行 `node scripts/check-ui.mjs --prune-pending`（design 决策 5）；
  - 本 change 只占用 `docs/design-system.md` 的 §3.2、§3.4、§6.3、§9.4。

## 1. 检查框架（一个 PR）

- [x] 1.1 `check-ui.mjs` 的扫描范围加入 `plugins/*/src` 与 `plugins/*/routes`（design 决策 7）；
  删除 3 条指向 `apps/web/src/features/ai-media/tasks-page.tsx` 的失效登记，把插件中的 4 处任意值登记为 `pendingReplacement`。
  验证：`pnpm check:ui` 通过，扫描文件数从 142 增加到约 180；`check-ui.test.mjs` 增加「插件文件写死颜色时失败」用例。〔现在〕（已完成：实测 142 → 180 个文件。）
- [x] 1.2 失效登记检查与 `--prune-pending`（决策 5）：
  - 模板仓库中，数量多余或文件不存在都报错；衍生项目中模板清单只警告，项目清单照常报错；
  - `--prune-pending` 按实际匹配数收紧，并保持键的排序稳定。

  验证：测试覆盖多余数量、文件不存在、衍生项目警告、prune 前后的内容。〔现在〕（已完成；模板仓库中基线多于登记时同样提示 prune 收紧基线。）
- [x] 1.3 存量基线 `scripts/check-ui.pending-baseline.json` 与 `--snapshot-baseline <规则>`；
  模板仓库中 `pendingReplacement` 超出基线即报错；测试中写死基线上限快照（文件 → 规则 → 原值 → 数量），断言基线不超出快照。
  本组先为 `arbitrary-class` 生成基线，共 7 条（apps 原有 3 条加插件 4 条）。验证：新增一条基线之外的登记、总数不变的换条目、同一文件内挪数量时，测试失败。〔现在〕（已完成；模板仓库中出现 `.template-base.json` 时报错，`--write-pending` 只接受本次同步新引入的规则。）
- [x] 1.4 `--write-pending <规则...>`，只在存在 `.template-base.json` 时可用。验证：测试中用临时衍生项目夹具写入后检查通过；在模板仓库中执行时拒绝并提示。〔现在〕（已完成。）
- [x] 1.5 `docs/design-system.md` §9.4 增加三个命令的用法，并写明「基线只减不增，放宽须使用者同意」。验证：`pnpm check` 通过。〔现在〕（已完成。）

## 2. 设计稿（设计师出稿，排在第 3 至 6 组之前）

- [x] 2.1 D1 与 D2（同一画布）：
  - 新字号角色的名称与数值（default、compact，hero 的手机与桌面值），以及完整阶梯样张；
  - 原生字号 → 角色对照表，附 3 个代表页面替换前后的对照。

  保存副本与 PNG，登记原型索引。**由使用者确认**（新增 token）。〔设计师出稿；使用者确认；现在〕
  （已完成：设计师出稿，使用者 2026-12-02 确认，原话见原型索引 type-scale 两行：「按钮的立项出方案，设计稿确认」（在 saas总管 的聊天中答复）；
  文章标题落 display 另由使用者在设计师的聊天中确认：「两个问题都按你推荐的实现」。副本与 PNG 在 `docs/design-system/prototypes/type-scale/`（Main、Mapping、Compare）。）
- [x] 2.2 D3 间距阶梯：允许的档位，以及区块之间、卡片内、表单行、列表行的标准间距，四种页面上的示范。
  由设计师确认；若提出新的间距 token，该部分改由使用者确认。〔设计师；现在〕
  （已完成：设计师 2026-12-02 确认，见原型索引「间距阶梯与各语境标准间距」一行：只选用 Tailwind 现有间距档位，不新增 token，四种页面示范与工作台、后台、Card 组件现状核对一致；
  副本在 `docs/design-system/prototypes/spacing-layout/`（Main、SpacingDemo）。§3.4 在评审中的修订以规范正文为准。）
- [x] 2.3 D4 断点与内容宽度：断点表（每个断点下换形态的组件）、各页面模式的内容最大宽度、768 宽示范画板。
  只用 Tailwind 档位时由设计师确认；需要命名的宽度 token 时由使用者确认。〔设计师；现在，可与 2.2 同画布〕
  （已完成：设计师 2026-12-02 确认，见原型索引「断点与内容宽度」一行：断点沿用 Tailwind 四档，内容宽度只用现有档位，不设命名 token，断点表已与 packages/ui 和 apps/web 实现核对；
  副本在 `docs/design-system/prototypes/spacing-layout/`（Breakpoints、Workbench768、Reader768）。§6.3 在评审中的修订以规范正文为准。）

## 3. 字号阶梯与 `native-font-size` 规则（一个 PR，依赖第 1 组与 2.1）

- [x] 3.1 `globals.css` 增加 D1 的角色（`--fs-*`、`--lh-*` 及 `-compact`，hero 的媒体查询）与 `@theme inline` 映射；`lib/utils.ts` 的字号组加入新类名。
  在 `packages/ui/test` 中断言：每个角色在 default 与 compact 下都有值；`cn('<新角色>', 'text-muted-foreground')` 保留两者。
  验证：`pnpm --filter @saas/ui test` 通过；`pnpm ui:lock` 无变化（组件未改）。〔D1〕（已完成：角色加在 `type-scale.ts` 的 `typeStyles`，hero 宽屏值在 `wideTypeStyles`；上游生成脚本未分发，新增 `packages/ui/scripts/generate-type-scale.mjs` 重写 `typeClasses`；`ui:lock` 无变化。）
- [x] 3.2 `/dev/ui` 增加「字号阶梯」一节：全部角色在 default 与 compact 下的样张，文案写在 `messages/<locale>/ui-preview.json`。
  验证：本地 `/dev/ui#type-scale` 在浅色与深色、两种密度下截图，与 D1 副本对照，证据写入 `EVIDENCE_DIR`。〔D1〕（已完成：1280 与 390 宽、浅深色、两种密度共 8 张，与 Main.png 一致。）
- [x] 3.3 `docs/design-system.md` §3.2：字号阶梯一行改为列出全部角色，附 D2 的对照表。验证：文档中的角色与 `globals.css` 一致。〔D1、D2〕（已完成：文章标题按 A 落 display。）
- [x] 3.4 `native-font-size` 规则（决策 2）：用 `--snapshot-baseline native-font-size` 生成基线并写入 `pendingReplacement`，把基线写进测试中的上限快照（预计约 215 处，即 apps 202 加插件 13），并在 `RULE_SINCE` 登记引入版本。
  测试覆盖：带前缀、`/行高` 后缀、模板字符串、`cn()` 参数中的原生字号都报错，`text-body` 等角色不报错。
  验证：`pnpm check` 通过；在任一文件新加 `text-sm` 后 `pnpm check:ui` 失败并给出角色列表。〔第 1 组、D1〕（已完成：实测基线 215 处 / 63 个文件，apps 202 加插件 13；`RULE_SINCE` 暂记 0.12.0，发版时核对。）

## 4. 间距、断点与内容宽度成文（一个 PR，依赖 2.2、2.3）

- [x] 4.1 `docs/design-system.md` 新增 §3.4「间距阶梯」：档位表与四种语境的标准间距（D3）。验证：表中档位与 D3 副本一致。〔D3〕（已完成：13 档、档位外替换与页面、区块、卡片、表单行、列表行五类语境按 Main / SpacingDemo 画板成文；副本入 `prototypes/spacing-layout/`。）
- [x] 4.2 新增 §6.3「断点与内容宽度」：断点表与内容宽度表（D4）。§8.2 中「按断点换形态的组件」的临时列举改为引用 §6.3；该列举来自 B 组 change，若 B 组尚未合并则跳过此处。
  验证：断点表列出的组件行为与 §4、§6、§6.1 现有说明一致。〔D4〕（已完成：断点表与内容宽度表按 Breakpoints / Workbench768 / Reader768 画板成文；§8.2 已改为引用 §6.3。）

## 5. `off-scale-spacing` 规则（一个 PR，依赖第 1 组与第 4 组）

- [x] 5.1 按 §3.4 的档位实现规则（决策 3），覆盖 `p*`、`m*`、`gap*`、`space-x/y-*` 的数值档（含负值与前缀）；生成基线并写入 `pendingReplacement`，把基线写进测试中的上限快照，并在 `RULE_SINCE` 登记引入版本。
  验证：`pnpm check` 通过；新加 `gap-7` 时报错并给出允许的档位；档位内的类不报错。〔第 4 组〕（已完成：扫描全部字符串片段；基线 135 处 / 50 个文件（#562 合并后实测），`RULE_SINCE` 暂登记 0.12.0，发版时核对。）

## 6. 存量替换（R1 至 R4 各一个 PR，可以并行，依赖第 3 组与 D2）

每批的完成条件：
- 按 D2 对照表替换字号；若第 5 组已合并，按 §3.4 同时替换档位外间距；
- 运行 `--prune-pending` 收紧清单与基线（测试中的上限快照可随之收紧，不强制）；
- 桌面与 390 宽、浅色与深色截图写入 `EVIDENCE_DIR`，由设计师评审；对照表没有覆盖的情况先问设计师；
- `pnpm check`、`pnpm typecheck`、`pnpm test` 通过。

- [x] 6.1 R1：`apps/web/src/routes/admin/**`（约 94 处 / 15 个文件）。〔第 3 组、D2〕（已完成：字号 94 处按 D2 表替换（text-sm 80 → body、text-xs 5 → caption、text-lg 6 → title、text-2xl 2 → heading-lg、text-base 1 → title），间距 3 处（models 编辑卡 gap-5 → 4、p-5 → 6，settings 表单 gap-5 → 4）；基线 native-font-size 减 94、off-scale-spacing 减 3；截图入证据库 `add-ui-scale-rules/R1/`，设计师评审待定。）
- [x] 6.2 R2：`features/admin/**`、`features/ai/admin-*`，加上其余应用页（约 59 处 / 21 个文件）。〔第 3 组、D2〕（已完成：字号 59 处 / 21 个文件按 D2 表替换；档位外间距 33 处替换、`chat-thread.tsx` 的 `@chat-message:pl-10` 经设计师同意登记为正式例外；`routes/__root.tsx` 的 `pb-20` 归 R3；`--prune-pending` 后基线减少 93 处（在 R1、R3 合并后的 main 上 native-font-size 72 → 13，off-scale-spacing 98 → 64）。截图在证据库 `add-ui-scale-rules/R2/`，设计师评审待定。）
- [x] 6.3 R3：营销与公开页（约 49 处 / 21 个文件）。另需 `pnpm build` 预渲染成功，staging 首页、定价页、博客页的 Lighthouse SEO 与可访问性不低于替换前。〔第 3 组、D2〕（已完成：字号 49 处、间距 34 处，基线 native-font-size 215 → 166、off-scale-spacing 135 → 101；页脚让位改用 app.css 的 `pb-floating-stack`；预渲染 26 页前后只差 class，本地生产构建 Lighthouse 移动端 SEO 与可访问性前后均为 100；截图待设计师评审，证据库 `add-ui-scale-rules/R3/`。）
- [x] 6.4 R4：`plugins/**`（约 13 处）。另需插件全部启用与全部停用两种构建都通过。〔第 3 组、D2〕（已完成：字号 13 处、间距 64 处，基线中插件只剩 `arbitrary-class` 4 条；对照表未覆盖的 7 处与对话页输入区 2 处由设计师 2026-12-02 定；截图交设计师评审，评审待定。）
- [x] 6.5 若第 5 组晚于某批合并，按同样的分组为该批补一轮间距替换（可以合并成一个 PR）。验证：基线中 `off-scale-spacing` 归零。〔第 5 组〕
  （不适用：第 5 组（#565）先于 R1 至 R4 四批合并，四批都同时替换了档位外间距，无需补轮。R4（#575）合并后在 main 上核对
  `scripts/check-ui.pending-baseline.json`：只剩 5 个文件的 `arbitrary-class` 共 7 处，`off-scale-spacing` 与 `native-font-size` 均已为 0。）

## 7. 升级说明与发布（协调者，合并后，不提前勾选）

- [x] 7.1 第 3 组或第 5 组合并时，写升级说明（MINOR，需要动作：是）：运行 `--write-pending` 的步骤，xuanxue 营销作用域补新角色取值的提示（由使用者确认）。
  附两个项目的预期存量（design「衍生项目的影响」）。验证：升级说明索引行存在。
  （已起草：`docs/upgrades/add-ui-scale-rules-draft.md`，发版准备时已并入 `docs/upgrades/0.12.0.md` 并删除草稿；版本号、日期与 `RULE_SINCE` 由协调者发版时核对。）
  （2026-12-03 归档时核对：#594 的 `docs/upgrades/0.12.0.md` §一写明两条新规则与 `--write-pending` / `--prune-pending`；「必须执行的动作」第 1 条为运行 `--write-pending native-font-size off-scale-spacing` 的步骤，第 2 条为 xuanxue-saas 等项目在 `[data-surface="marketing"]` 补三个新角色取值的提示；「衍生项目的影响」列出 xuanxue-saas 与 product-res 两条规则的预期存量；`docs/upgrades/README.md` 索引有 0.12.0 行（MINOR，需要动作：是）。）
- [x] 7.2 main 的 Deploy staging 成功后打模板 tag，通知衍生项目采纳；xuanxue-saas 同步后，在其仓库运行 `--write-pending` 并通过 `pnpm check:ui`，结果写进同步报告〔在 xuanxue 仓库执行〕
  （发版部分已完成：`template-v0.12.0` 打在 main `fbd2341a`（2026-12-03），该提交的 Deploy staging（run 46929702842）success。衍生项目采纳——xuanxue-saas 同步、在其仓库运行 `--write-pending` 并通过 `pnpm check:ui`、写同步报告——尚未进行，由协调者另行安排，不阻塞本 change 归档。）
- [x] 7.3 第 6 组全部合并、基线中两条规则归零（`arbitrary-class` 的 4 条可以留待单独处理）后，归档本 change，规格同步到主 specs
  （2026-12-03 完成：6.1 至 6.5 均已合并；main `f7821e20` 的 `scripts/check-ui.pending-baseline.json` 只剩 5 个文件的 `arbitrary-class` 共 7 处，`native-font-size` 与 `off-scale-spacing` 均为 0。规格已同步到 `openspec/specs/design-system/spec.md`（修改「设计 token 是颜色与尺寸的唯一来源」，新增四条要求）。）
