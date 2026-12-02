## ADDED Requirements

### Requirement: 可选的 pvuv 页面统计
部署 SHALL 能通过环境配置启用 pvuv.ai 页面统计：单站配置一个 site id；一个部署服务多个访问域名时配置域名到 site id 的映射，域名规范化规则与 Plausible 站点映射相同，未登记的域名退回默认 site，没有默认 site 时不统计。未配置、`features.analytics` 关闭、访客设置了 DNT 或 GPC，或者当前是应用区、后台与接口路径时，系统 MUST NOT 加载 pvuv 脚本或发送事件；未配置时公开页面输出 MUST 与未引入该功能时相同。客户端产品事件 SHALL 只在公开页面转发给 pvuv，MUST NOT 发送用户标识。staging 与 production MUST NOT 共用同一个 pvuv site id，发布门禁 SHALL 核对页面为当前域名注入的 site。

#### Scenario: 多站按域名选择
- **WHEN** 部署配置了 `a.com=SITE_A,b.com=SITE_B`，访客从 `www.b.com` 的公开页进入
- **THEN** 页面加载的 pvuv 脚本使用 `SITE_B`

#### Scenario: 未配置
- **WHEN** 部署没有配置任何 pvuv site
- **THEN** 页面不包含 pvuv 配置或脚本，CSP 不放行 pvuv 域名

#### Scenario: 应用区
- **WHEN** 访客从公开页跳转到 `/app` 下的页面并触发产品事件
- **THEN** 该事件不转发给 pvuv，应用区页面浏览也不上报
