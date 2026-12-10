## ADDED Requirements

### Requirement: 测试账号与管理员不发服务端事件
服务端 `sign_up` 与 `payment_success` SHALL 在发送时按共用判定检查账号：注册事件看注册账号，付款事件看付款人，付款人与归因用的空间所有者都取后台统计同一份代表所有者判定；不计入统计的账号（已标记或管理员）MUST NOT 发送，也 MUST NOT 占用投递去重位。注册时自动标记的账号 MUST 第一次就不发送。已经发出的历史事件不撤回。

#### Scenario: 示例邮箱注册
- **WHEN** 用户以示例邮箱注册
- **THEN** 外部统计收不到这次 `sign_up`

#### Scenario: 测试账号付款
- **WHEN** 已标记的账号完成一次付款
- **THEN** 外部统计收不到这次 `payment_success`，订单与积分照常入账

#### Scenario: 付款后才取消标记
- **WHEN** 测试账号付款未发送事件，之后被取消标记
- **THEN** 这笔付款的事件不补发
