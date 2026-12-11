## Why

在 Stripe 后台查看新结账产生的付款或订阅时，需要能辨认来自哪个项目。同一条支付通知反复处理失败时，运营人员每天只需在各渠道收到一条告警。

## What Changes

- 新增 `billing.appId`，新项目由生成器填入，启用计费的项目由根配置测试检查。
- Stripe 在创建结账会话时，同时给会话以及付款或订阅写入 `app`。结账幂等键增加版本前缀。
- 每个运营渠道对同一投递的处理失败，每个 UTC 自然日最多发送一条告警。

## Capabilities

### Modified Capabilities

- `payments`：Stripe 结账项目标识及版本化的幂等键。
- `payment-webhooks`：处理失败告警按 UTC 日期和渠道去重。
- `project-bootstrap`：从项目名称生成结账项目标识。

## Impact

启用计费的现有项目需要在根目录配置 `billing.appId`。PayPal 使用原有字段。本变更不改支付通知的处理，忽略别的项目的通知见后续变更 `ignore-foreign-stripe-events`。无需数据库迁移。
