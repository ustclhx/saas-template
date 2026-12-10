## Why

同一个 Stripe 账户下有几个站时，Stripe 把全账户的通知发给每个站。别的站的付款、续费和退款在本站找不到对应记录，被登记成处理失败，反复重投并触发告警，真正需要处理的失败被淹没。

## What Changes

- 验签通过的 Stripe 通知，正文自带合法的 `app` 标记、标的是别的站、并且正文里的编号在本站库里都没有记录时，直接返回成功：不登记、不入账、不发消息、不告警，只记一条普通日志。
- 其余通知照原流程处理：没有标记、标记为空或不合格式、标的是本站、本站没设 `billing.appId`、本站有任何一条对应记录、查库失败。
- 修正把 `billing.appId` 说成「只写入元数据」的文档、注释和尚未归档的规范。

## Capabilities

### Modified Capabilities

- `payment-webhooks`：新增「忽略明确属于别的站的 Stripe 通知」。

## Impact

影响 `packages/billing` 的 Stripe 验签入口和处理管线、网站的支付通知接口。不改 PayPal、结账、金额、积分、退款，不新增 Stripe 请求、开关或数据库迁移。
