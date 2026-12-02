---
version: 0.12.0
previous: 0.11.4
date: YYYY-MM-DD
breaking: false
---

<!-- 升级说明草稿。发布时核对版本与上一版本，填写实际发布日期。 -->

## 概要

新增首次部署后的增长数据源接入命令，覆盖管理员 MCP 只读令牌、Plausible、pvuv、Google Search Console、Bing Webmaster 和 IndexNow。衍生项目通过 template-sync 采纳命令、管理员令牌共用逻辑、pvuv 集成、发布门禁与文档。

## 必须执行的动作

无

## 配置变更

- 可选的 `PVUV_SITE` 与 `PVUV_SITES` 分别用于单站 ID 和域名到 site ID 的映射。Cloudflare 写入 web 对应环境的 vars，自托管写入 `.env`。两个变量默认留空。未配置时，页面 HTML、水合数据与 CSP 不变，也不发出任何 pvuv 请求；客户端包里会多出 pvuv 的几个字符串常量与判断代码。项目已有配置按 template-sync 规则合并。建议只配置 `PVUV_SITES` 映射：`PVUV_SITE` 兜底会让所有未登记的访问域名（预览地址、别名）都计入该 site。
- 自托管预渲染用 `template.config.ts` 的 `analytics.pvuvSite` 与 `analytics.pvuvSites`，默认留空。
- 部署绑定无增删。

## 数据库变更

无

## 部署顺序

按项目的常规流程发布。增长接入命令在目标环境部署成功后运行。

### 可选动作

1. 在本机运行 `pnpm growth:provision --env production` 查看计划，或选择实际已部署的环境。确认后可加 `--apply`。
2. 核对命令打印的项目名。取值顺序为 `--project` → `GROWTH_PROJECT` → git `origin` 仓库名 → 根 `package.json` 的 `name`。生产使用 `growth-db-<项目名>`、`growth-admin-mcp-<项目名>`，staging 在同名条目后加 `-staging`。其他凭据见 [接入手册](../../../docs/runbooks/growth-provision.md#钥匙串与环境变量)。
3. 已有自有 pvuv 实现的项目，先删除旧脚本注入、事件调用与对应 CSP，再启用模板变量。将这些改动放在同一个 PR，避免两套实现同时加载 `f.js`。
4. 执行模式生成或更新 `docs/growth-sources.md` 后，审阅公开标识并随项目 PR 提交。增长官按该文件取数。每个项目自行维护，template-sync 不同步。

## 验证

运行 `pnpm check`，启用了 pvuv 的项目发布后用站点串扰门禁核对每个访问域名的 site ID。增长接入后重跑计划，检查各数据源已就绪。

## 回滚

清空 pvuv 配置后重新部署可关闭模板统计。可在 `/admin/api-tokens` 吊销命令签发的令牌。第三方站点与验证记录保留，供已完成的统计与所有权验证继续使用。

## 已知问题

无
