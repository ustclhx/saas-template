# pvuv f.js 变化后的核对

pvuv.ai 的统计脚本 `https://www.pvuv.ai/f.js` 是远程脚本，随时可能更新。公开页上它的上报都经过
传输闸与改写函数（`apps/web/src/features/analytics/pvuv-transport.ts`、`pvuv-rewrite.ts`），
这两处是按某一版 f.js 的行为写的（[设计说明](../../openspec/changes/add-growth-autoprovision/design.md) 决策 7「敏感地址」）。
`scripts/check-pvuv-fjs.mjs` 固定了已复核版本的 SHA-256，nightly 的 `pvuv-fjs-check` job 每晚核对，
任何变化都会失败，并由 `notify-failure` 开或更新 `nightly-failure` issue。

脚本只读下载公开的 f.js，不需要凭据，也不向 `in.pvuv.ai` 发送请求。本地运行：`node scripts/check-pvuv-fjs.mjs`（需要网络）。
离线用例 `scripts/check-pvuv-fjs.test.mjs` 在 `pnpm check` 中运行。

## 报警含义

脚本的退出码区分原因：nightly 的 `pvuv-fjs-check` job 据此输出 `reason`，`notify-failure` 在 `nightly-failure` issue 里写明
`pvuv-fjs-check（reason=…）` 与对应的处理方式。

| 退出码 / reason | 输出 | 含义 |
|---|---|---|
| 1 / `changed` | `pvuv f.js 已变化：SHA-256 …` | 线上 f.js 与已复核版本的字节不同。可能只是重新压缩，也可能改了字段或传输方式，须按下面「收到报警后」人工复核后才能更新哈希。后面附带的「辅助检查」结果只供参考：未发现问题也要复核。 |
| 1 / `changed` | `pvuv f.js 的传输方式与传输闸的假设不一致` | 哈希没变却报这一条，说明辅助检查的规则本身被改坏了，先查脚本的改动。 |
| 2 / `download` | `下载 … 失败，重试后仍失败：HTTP …` 或 `超时` | 下载失败已自动重试一次（间隔 5 秒），仍失败才报警；不代表 f.js 内容变化。多为 pvuv 服务或网络问题：手动重跑一次 nightly（`workflow_dispatch`）；持续失败时到 pvuv 确认脚本地址是否变更。 |
| 3 / `error` | `pvuv f.js 巡检脚本异常：…` | 脚本自身出错（不是下载或内容问题），按日志中的堆栈修脚本。 |

巡检只负责报警，不阻止加载：哈希变化后、复核完成前，线上页面照常从远程地址加载新版 f.js。现有保护只覆盖已列明的传输方式和地址：传输闸对发往上报主机的未知路径、传输方式和字段失败关闭（最坏情况是统计数据变少），新版若改用其他主机、其他加载方式或新的触发条件，在复核并改好规则之前不受保护，所以报警后要尽快复核。
传输闸只管上报，不管 f.js 加载的其他脚本：12-20 版起页面有 pvuv 广告位标记（`data-pvuv-slot`）时 f.js 会加载未复核的 `fs.js`，传输闸不拦它。`scripts/check-pvuv-slot.mjs`（`pnpm check`）只拦已覆盖写法的已跟踪源码，其余写法靠人工复核。
本地丢弃计数在页面的 `window.__pvuvDropped`（requests / events / fields），排查统计变少时可以在浏览器控制台查看。

## 模板与 xuanxue-saas 各有一份固定哈希

模板（`saas-template`）与 xuanxue-saas 各有一份 `scripts/check-pvuv-fjs.mjs`，固定同一个哈希。pvuv 更新 f.js 时两边的 nightly 都会报警。

1. **先在 xuanxue-saas 核对。** 它有线上流量和生产数据：部署前后可以对照 pvuv 后台的访问量，
   以及线上页面的 `window.__pvuvDropped`，确认改写后统计没有异常减少。按下面「收到报警后」完成核对，合并 xuanxue-saas 的 PR。
2. **模板跟着更新。** 在模板开一个 PR：`PVUV_FJS_SHA256` 改为同一个哈希值，注释写同样的复核日期与字节数；
   如果 xuanxue-saas 的 PR 改了 `FORBIDDEN` 规则、`PVUV_KNOWN_FIELDS`、`PVUV_URL_FIELDS` 或传输闸，模板做同样的改动（两边的 `pvuv-rewrite.ts`、`pvuv-transport.ts` 保持相同）。
   模板 PR 描述引用 xuanxue-saas 的 PR，并在 xuanxue-saas 的 PR 上留言回链模板 PR。模板这边仍要跑一次下面的 e2e。
   合并前按「收到报警后」第 5 步把这一版原件存进模板的私有证据库（xuanxue-saas 已留存的原件逐字节相同，可直接复制并核对哈希）。
3. 其他衍生项目通过 template-sync 取得新哈希；在同步之前它们的 nightly 也会报警，可以照第 2 步先单独更新。

只在模板这边收到报警、xuanxue-saas 没有报警时，先确认两边的固定哈希是否相同（`git log -p -- scripts/check-pvuv-fjs.mjs`），不要只改一边。

## 收到报警后

1. 下载新版，与上一份认可原件做差异（只读，不向 in.pvuv.ai 发送任何请求）。认可过的原件按版本存在私有证据库
   `saas-template-evidence:pvuv-fjs/`（`<复核日期>-<SHA-256 前 12 位>.js` 与 `.pretty.js`，`README.md` 的表格第一行是当前认可版本）：

   ```sh
   mkdir -p "$TMPDIR/pvuv-fjs" && cd "$TMPDIR/pvuv-fjs"
   curl -s https://www.pvuv.ai/f.js -o new.js
   shasum -a 256 new.js                                   # 与报警中的新哈希一致
   npx --yes prettier@3.3.3 --parser babel new.js > new.pretty.js
   OLD=<证据库>/pvuv-fjs/<上一份>.pretty.js                # 文件名里的哈希前缀与 PVUV_FJS_SHA256 一致
   diff -u "$OLD" new.pretty.js > fjs.diff
   ```

   先逐段读差异，再按第 2 步通读新版里与各项有关的代码。证据库里找不到与当前 `PVUV_FJS_SHA256` 对应的原件时，在 PR 描述里写明
   「上一版没有留存」，直接通读新版。

2. 逐项核对：
   - **传输方式**：发送仍只用全局 `fetch(api + "/in", { body: JSON 字符串 })` 与 `navigator.sendBeacon(api + "/in", JSON 字符串)`。
     出现 XHR、图片、iframe、WebSocket、`fetchLater`、新的上报路径等，要先在传输闸里处理，再更新哈希。
   - **加载其他脚本**：f.js 按自身地址拼出、再插入页面的脚本。12-20 版在页面有 `[data-pvuv-slot]`（或 `data-<data-ns>-slot`）时
     从 f.js 所在主机加载未复核的 `fs.js`（部分自动化访问、带 `__pvhp=1` 的访问和已缓存判定为机器人或爬虫的访客除外）；传输闸不拦它。`scripts/check-pvuv-slot.mjs`（在 `pnpm check` 中）只拦已覆盖写法的已跟踪源码，
     其余写法靠人工复核。它扫描可渲染的源码、文案、内容与 raw import 的 html 片段，认标签属性、属性名字符串（含 `*Attribute()` 里不带插值的模板字面量）、
     选择器里直接写出的完整属性名与 `dataset` 直接赋值；项目不动态构造 pvuv 广告位属性，运行时拼出的属性名不在覆盖范围内。
     加载器设置命名空间只认 `setAttribute('data-ns', '<字面量>')`，其他写法会被它拒绝。已知限制：经 `Object.assign` 写 `dataset`
     （如 `Object.assign(el.dataset, { ns: 'x' })` 或 `{ pvuvSlot: 'a' }`）设命名空间或广告位识别不了，复核时人工确认没有这种写法；
     JSX `title` 等属性值或正文、文案里恰好等于属性名的字符串、被注释掉的标签可能误报，误报时改写法或加说明。
     会漏报的少见写法（复核时人工确认）：JSX 属性值以反斜杠结尾时其后的标记；JSON 字符串里转义引号的 HTML 属性
     （如 `"<div data-pvuv-slot=\"x\">"`）；嵌套 JSX 正文带撇号时外层的标记；`setAttribute (` 括号前有空格或首参前有注释的无插值模板字面量；
     无插值模板字面量作对象键再展开到 JSX（如 ``{...{[`data-pvuv-slot`]: "x"}}``）。
     巡检脚本的 `KNOWN_EXTRA_SCRIPTS` 辅助检查只提示新的 `new URL()` 字面量首参，不能代替通读：复核时还要确认每个额外脚本的触发条件、地址来源和插入方式，触发条件变了要同步改标记检查。
   - **事件字段**：事件构造函数（压缩名每版不同，12-25 版是美化件第 914 行的 `T()`）构造的顶层字段与 `pvuv-rewrite.ts` 的 `PVUV_KNOWN_FIELDS` 一致；新字段默认会被改写函数删除，需要保留时加进白名单，
     并确认它不含地址。
   - **地址相关的读取**：`location.href`、`location.search`、`location.hash`、`document.referrer`、`a.href` 等的用处。
     新出现的地址字段要加进 `PVUV_URL_FIELDS`（或 `pvuv.ts` 中 `pvuvRewrite` 绑定的 `urlFields`）；只含站内路径的字段加进 `PVUV_PATH_FIELDS`（按本站路径改写，不会被当成别的主机；只记路径，第一个 `?` 或 `#` 起的查询和片段整段丢弃、不去空白；路径部分原文只许英文字母、数字、`-._~/`，不含连续 `/` 与点段，否则整条折叠为 `/:token`；首次落在含中文或编码字符的页面时也记为 `/:token`），`form@路径` 这类带前缀的按 `p.form` 的方式处理。
   - **排除与 SPA 行为**：`data-exclude` 的匹配规则（`pvuv-url.ts` 照搬了它）、`pushState` / `replaceState` 的处理、referrer 的记法有没有变。
     12-25 版起另有访客自行停用统计的开关：地址片段恰为 `#pvuv-ignore` 时在本机存储记 `pvuv_ignore=true`，为 `#pvuv-track` 时清除；标记在时不发页面浏览、互动与自定义事件，
     `identify` 不受它限制（模板从不调用）。它只会让上报变少，核对时确认没有变成绕过 `data-exclude` 或改写的入口。
   - **点击触发的自定义事件**：`data-pvuv-event` 属性；12-25 版起没有这个属性时也认 `plausible-event-name=<事件名>`、`plausible-event-<键>=<值>` 类名（Plausible 的点击标记写法，`=` 也可写成 `--`）。
     只读类名与属性，不读输入内容，事件与其他自定义事件一样经改写函数。新增触发写法时确认仍走同一个发送函数。
   - **加载位置**：是否新增需要的 `data-*` 属性或改变 `currentScript` 的读取。
3. 有行为变化时先改代码与测试；无论有没有行为变化，都运行下面的 pvuv e2e。
4. 确认无误后更新哈希：把 `scripts/check-pvuv-fjs.mjs` 的 `PVUV_FJS_SHA256` 改为新值，注释里写复核日期与字节数，
   在 PR 描述中写明核对了哪几项、结论是什么，以及 e2e 的结果。`node scripts/check-pvuv-fjs.mjs` 通过后合并。
5. 同时留存新认可的原件：把 `new.js` 与 `new.pretty.js` 存进私有证据库 `pvuv-fjs/`，命名为 `<复核日期>-<SHA-256 前 12 位>.js` 与
   `.pretty.js`，在其 `README.md` 表格顶部加一行（日期、完整哈希、字节数、认可的模板 PR），提交并推送证据库；PR 描述只引用证据库路径。
   没有留存原件，下次报警就无法做差异。

## pvuv e2e

公开页在浏览器空闲时才下载传输闸分包（空闲回调超时 4 秒，不支持时等页面加载完成后再延迟 1.5 秒）。传输闸生效后才插入 `f.js`。
已配置 pvuv 的站点在插入或放弃插入脚本后，会在 `<html>` 上标记 `data-pvuv-settled`。等标记出现后再核对脚本数量，敏感页应为 0。
公开页还要等相应事件实际发出，精确核对路径和查询串。等待期间发生站内跳转时，首条页面浏览应对应脚本启动时的页面。

`apps/web/e2e/pvuv.spec.ts` 用真实 f.js 验证改写闸：开发服务器启用 `PVUV_SITE`，测试时从 `www.pvuv.ai` 只读下载 f.js，
拦截发往 `in.pvuv.ai` 的上报（返回 204，不向真实服务上报），断言上报正文不含令牌、邀请 id 与邮箱，地址字段只剩 origin + 路径，
丢弃计数为 0。场景与反向对照见 [设计说明](../../openspec/changes/add-growth-autoprovision/design.md) 决策 7 的「验证」一段。

**必须运行的时机**：

- 升级 pvuv 相关代码，或从 xuanxue-saas / 模板同步 pvuv 实现；
- 更新 `PVUV_FJS_SHA256`（即 f.js 变化）；
- 修改改写规则（`pvuv-rewrite.ts`、`pvuv-loader.ts` 的 `pvuvRewrite` 绑定、`pvuv-url.ts` 的敏感页）或传输闸（`pvuv-transport.ts`）。

**运行方式**（本地，需要访问 `www.pvuv.ai`，以及本 worktree 的本地数据库，与默认 e2e 相同）：

```sh
pnpm --filter @saas/web exec playwright test -c playwright.pvuv.config.ts
```

它不在 CI 中运行：默认 Playwright 配置的 `testIgnore` 忽略 `pvuv.spec.ts`，nightly 的 `test:e2e`、CI 的 smoke 与部署流水线都不会选中它；
`playwright.pvuv.config.ts` 设置了 `PRODUCTION_URL`（或带预发项目的 `STAGING_URL`）时直接报错，只对本地开发服务器运行。
原因是每次运行都要下载真实 f.js，结果随 pvuv 发版变化，放进合并检查会让无关 PR 失败；f.js 的变化由 nightly 的哈希巡检报警。
在 PR 描述中写明运行结果。
