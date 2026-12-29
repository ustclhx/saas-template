# marketing-site Delta

## ADDED Requirements

### Requirement: 关闭计费时的预告价格表
项目 SHALL 能用 `marketing.pricingPreview`（默认关闭）在没有启用计费时公开一份只读的预告价格表。预告页 MUST 由服务端 HTML 直接给出全部金额，MUST 明显写明尚未开放购买，MUST NOT 查询数据库或调用支付服务，MUST NOT 包含购买按钮、去结账的链接或 Product / Offer 结构化数据。内容 SHALL 只来自项目自有文件，MUST NOT 使用模板的示例套餐。首页 MUST NOT 显示预告价格，也 MUST NOT 加载预告内容。

#### Scenario: 默认关闭
- **WHEN** `billing.enabled=false` 且没有打开预告，访客打开任一语言的定价页
- **THEN** 返回 404，导航、页脚、站点地图与 llms.txt 都没有定价页

#### Scenario: 打开预告
- **WHEN** `billing.enabled=false` 且打开了预告，不执行脚本的爬虫取任一语言的定价页
- **THEN** 返回 200，看得到每一项的全部金额与尚未开放购买的说明，没有购买入口和报价

#### Scenario: 数据库与绑定都不可用
- **WHEN** 打开了预告，数据库不可达或主程序的环境校验失败
- **THEN** 定价页照常显示预告价格

#### Scenario: 计费入口仍关闭
- **WHEN** 打开了预告，请求账单页、后台计费页或支付回调
- **THEN** 与关闭计费时一样返回 404

### Requirement: 有没有公开定价页只有一个判断
路由、导航、页脚、公开页清单、健康接口、上线检查与环境校验失败时的降级 SHALL 用同一个函数判断有没有公开定价页、是收费还是预告；由公开页清单或健康接口得出的结果 MUST 与它一致。

#### Scenario: 三种状态一致
- **WHEN** 项目处于收费、预告或两者都关的任一状态
- **THEN** 上述各处对「有没有定价页」的回答相同

### Requirement: 预告价格的检查
上线检查与发布后检查 SHALL 按健康接口或模板配置得出的模式核对定价页。预告模式下 MUST 有看得见的金额，MUST 没有购买入口和报价结构化数据；页面显示的模式与应有的模式不一致时 MUST 失败。收费模式的规则 MUST 保持不变。

#### Scenario: 预告页混入购买入口
- **WHEN** 预告页的套餐区出现链接或按钮，或页面任一处出现去结账的链接或报价结构化数据
- **THEN** 检查失败并指出是哪一种

#### Scenario: 收费的站显示成预告页
- **WHEN** 健康接口没有标明预告，页面却是预告状态
- **THEN** 发布后检查失败
