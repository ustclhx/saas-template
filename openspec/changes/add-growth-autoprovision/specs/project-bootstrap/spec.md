## MODIFIED Requirements

### Requirement: 搜索站长验证清单
`PROJECT_SETUP.md` SHALL 写明首次部署成功后运行增长数据源接入命令（先计划、后执行）完成 Google Search Console 与 Bing Webmaster 的站点验证和站点地图提交、Plausible 与 pvuv 的建站，列出该命令所需的凭据及其本机钥匙串条目名，并保留命令不可用时的手工步骤；同时保留发布前核对法律页正文、更新日期与支持邮箱的提示（法律页的模板占位提示由 `pnpm check` 拦住）。

#### Scenario: 读取清单
- **WHEN** 打开生成的 `PROJECT_SETUP.md`
- **THEN** 其中包含接入命令、所需凭据与钥匙串条目名、两个搜索平台的手工兜底步骤和本站 sitemap 地址
