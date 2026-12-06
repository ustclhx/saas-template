---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（订阅卡账单显示站名，Stripe）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。
-->
## 概要

PATCH，兼容。新增 `billing.statementSuffix`（默认 `null`，不加，行为与以前相同）。多个站共用一个 Stripe 账户时设成本站名，买家卡账单上就能看出订阅扣款是哪个站的：

- 订阅首付与续费：价格同步（测试模式 `billing:sync` 与正式环境 `billing:sync-stripe-live`）**之后新建**的订阅商品带完整描述「账户缩短前缀 后缀」（账户没设缩短前缀时取静态描述前 10 个字符；完整描述 5–22 个字符、不含 `<>\'"*`）。已有商品、已有订阅不改。
- 正式同步：演练不读 Stripe 账户，可用 `BILLING_SYNC_STATEMENT_PREFIX` 给出核对过的账户缩短前缀。目录内价格全部已映射的订阅套餐标保持原样；还有占位价格的（含月付已手工映射、年付还是占位的混合情况），演练确认不了 Stripe 上是否已有商品，标「本地无法确认，写入时以远端为准」并给出若新建时的描述。只要可能新建商品，写入时就在任何写请求前只读一次账户前缀，与演练前缀不一致、账户没有前缀或描述不合格都在这里退出，核对过的前缀用于这次执行的所有新商品。写入命令带上演练确认的同一个 `BILLING_SYNC_STATEMENT_PREFIX`。
- 一次性付款（积分包）不带站名，结账不受这个配置影响；PayPal 也不带。

只影响账单上显示的字样，扣款金额、时机、入账、退款都不变。

## 必须执行的动作

无。按项目情况：

- 共用 Stripe 账户的多站项目（如 xuanxue-saas 东西两站）：照自己现有的按站点品牌名生成后缀的做法（`GANJIDAY`、`ARCANUMBER`），模板的 `billing.statementSuffix` 作为单站默认。**已有自己一次性付款站名逻辑的项目（如 xuanxue-saas 给积分包结账加 `statement_descriptor_suffix`），同步模板时保留自己那段**，模板的结账代码不涉及这部分。
- 独立 Stripe 账户的站点（如 MemeWhirl、Pilfer Party）：保持 `null`，账户名称本身就是站名；`null` 时同步不会给商品写描述字段。

## 配置变更

- `billing.statementSuffix: string | null`，默认 `null`。2–10 个大写拉丁字母、数字或空格，至少一个字母，首尾不能是空格；不合规时启动配置校验直接报错并写清格式。
- 正式同步可选的运行时变量 `BILLING_SYNC_STATEMENT_PREFIX`（执行人临时注入），见 `docs/05-billing.md` §8。

## 数据库变更

无

## 部署顺序

无，只影响价格同步脚本新建的商品。

## 验证

设了后缀的项目：在测试模式运行价格同步新建订阅商品后，商品的 Statement descriptor 为「账户缩短前缀 后缀」。正式环境先跑 `billing:sync-stripe-live` 演练（带 `BILLING_SYNC_STATEMENT_PREFIX=<账户缩短前缀>`），确认订阅商品各自的说明后再写入。参考 [Stripe 卡账单描述](https://docs.stripe.com/get-started/account/statement-descriptors)、[商品描述参数](https://docs.stripe.com/api/products/create#create_product-statement_descriptor)。

## 回滚

只回退代码。已新建的商品描述保留在 Stripe 上，不影响扣款。

## 已知问题

- 已有订阅商品不会自动加描述，需要时在 Stripe 后台手动改。
