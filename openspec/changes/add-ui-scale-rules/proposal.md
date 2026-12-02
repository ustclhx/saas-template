## Why

设计规范 §3.2 规定「页面只用这六个角色，不写任意字号」，但阶梯有缺口：title 16px 之后直接是 display 28px，
没有 20、24 两档，也没有营销页大标题。页面因此大量改用 Tailwind 原生字号，`check:ui` 也不拦。
间距、断点和内容宽度则完全没有成文。设计师 bot 2026-12-02 提出第 1、2 项，使用者当天同意。

**2026-12-02 在 main 3c4937ad 重新核对**（任务书的数字在括号中）：

- `apps/web/src` 的 tsx 中原生字号 **202 处、分布在 57 个文件**（约 200）：
  `text-sm` 131、`text-xs` 19、`text-lg` 16、`text-2xl` 11、`text-4xl` 8、`text-3xl` 7、`text-xl` 6、`text-base` 3、`text-5xl` 1，
  与任务书逐项一致。
- 六个字号角色共 **131 处**（132）：caption 62、body 37、title 14、display 9、subtitle 8、micro 1。
- 间距类（gap / p / px / py / space-y）**46 种**（45）。连同 margin、gap-x/y、pt/pb 等全部间距类共 117 种、807 处。
- 断点只散落在组件说明里（768、23rem 等）；内容最大宽度只有对话列 720px 成文，代码中实际用了 max-w-6xl（16 处）、3xl（10）、md（9）等十余种。
- **任务书未提到的两处**：
  - `check:ui` 只扫描 `apps/*/src` 与 `packages/ui/src/project`，不扫描 `plugins/` 下的 38 个 tsx。
    插件页面中还有 13 处原生字号与 4 处任意值工具类未受检查。
  - `scripts/check-ui.allow.json` 中有 3 条 `pendingReplacement` 指向已移到 `plugins/media` 的 `apps/web/src/features/ai-media/tasks-page.tsx`。
    这些条目已经失效，但没有任何报错，说明现有清单不能保证「只减不增」。

## What Changes

- **字号阶梯补齐（第 1 项）**：
  - 基线 `globals.css` 增加 2–3 个字号角色，含 compact 值与行高（数值与名称由设计稿确定，**新增 token 由使用者确认**）；
  - 登记到 `lib/utils.ts` 的 tailwind-merge 字号组与 §3.2 表；
  - `/dev/ui` 增加字号阶梯一节。
- **`check:ui` 新规则 `native-font-size`**：tsx 中禁止 `text-xs`、`text-sm`、`text-base`、`text-lg`、`text-xl` … `text-9xl`（含响应式与状态前缀）。
  存量登记到 `pendingReplacement`，分 4 批替换。
- **间距、断点、内容宽度成文（第 2 项）**：
  - 设计规范新增 §3.4「间距阶梯」，含允许的档位，以及区块之间、卡片内、表单行、列表行的标准间距；
  - 新增 §6.3「断点与内容宽度」，含断点表（各断点下哪些组件换形态）和每种页面模式的内容最大宽度。
  - 档位与表格由设计稿确定。
- **`check:ui` 新规则 `off-scale-spacing`**（成文之后再上）：只拦档位外的间距数值，不拦「区块之间该用几档」这类语境规则。存量同样走 `pendingReplacement`。
- **`pendingReplacement` 只减不增的机制**：
  - 冻结的存量基线：新登记不能超出基线；
  - 失效登记报错，并提供自动收紧命令；
  - 衍生项目一键把存量写入项目自有清单。
- **扫描范围扩到 `plugins/*/src` 与 `plugins/*/routes`**，清理指向旧路径的 3 条失效登记。
- 升级说明（MINOR，**需要动作**）：衍生项目同步时，运行一条命令登记自己的存量，避免 CI 变红。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `design-system`：
  - 修改「设计 token 是颜色与尺寸的唯一来源」：增加原生字号与档位外间距的检查；
  - 新增「字号阶梯覆盖应用与营销标题」「间距、断点与内容宽度成文」「待替换清单只减不增」「插件页面受 UI 规范检查」。

## Impact

- 代码：
  - `packages/ui/src/styles/globals.css`（字号 token）、`packages/ui/src/lib/utils.ts`；
  - `apps/web/src/features/ui-preview/` 与 `messages/*/ui-preview.json`（预览一节）；
  - `scripts/check-ui.mjs`、`scripts/check-ui.test.mjs`、`scripts/check-ui.allow.json`、新增 `scripts/check-ui.pending-baseline.json`；
  - 存量替换涉及约 57 + 插件若干个文件，分批进行。
- 文档：`docs/design-system.md` §3.2、§3.4（新）、§6.3（新）、§9；升级说明。
- 衍生项目：同步后两条新规则会让 `check:ui` 失败，直到运行登记命令；详见 design.md「衍生项目的影响」。
- 需要设计稿 3 份（字号阶梯与替换对照、间距阶梯、断点与内容宽度），排在实现之前，见 design.md「设计稿清单」。
