## Why

2026-12-04 核实（技术主管事项 134）：Better Auth 读会话时 KV 命中就直接采信，续期时也只看 KV 副本。删号、封号、后台踢下线删了数据库会话而清 KV 失败时，留下的副本会被 Better Auth 自带接口（取会话、会话列表、改用户名、列出空间等）放行，并在每个续期点被续长到再过 30 天，只要定期访问就一直可用。封号和踢下线清 KV 失败时 Better Auth 只记日志、不重试。应用自己的页面、服务函数、后台和计费按数据库校验会话，不受影响。线上只读比对（模板预发、xuanxue 生产）当时没有残留。saas总管 定 A+B。

## What Changes

- **A：KV 会话副本按数据库确认**：`secondaryStorage.get` 命中会话副本时查一次 `select 1 from session where token=…`；数据库里没有就删掉副本、按未命中处理（之后 Better Auth 回退查库也取不到）；数据库不可达时不放行。只在 KV 命中会话副本时查库，没带会话的请求不增加查库。只用 Better Auth 的 `secondaryStorage` 扩展点，不改库源码。
- **B：清 KV 失败记清单重试**：`secondaryStorage.delete` 失败时记一条 `deletion-cleanup:` 清单，由 jobs 现有的删除清单重试任务在 24 小时内重试，与删号一致；覆盖封号、后台踢下线等 Better Auth 自己清 KV 的入口。
- 普通页面的吊销延迟由「Cookie 缓存时长 + 约 60 秒」缩短为「Cookie 缓存时长」。
- 不做缓存写入硬上限（C）。

## Impact

- `packages/auth/src/session.ts`、`auth.ts`、`deletion.ts`；`docs/04-auth-and-tenancy.md`。
- 成本：KV 命中会话副本的请求多一次按主键查库。前端只在已登录页面加载时调用取会话（最多 12 小时一次），这些页面加载本身已经查库；xuanxue 生产近 7 天取会话共 16 次，全部与其他动态请求在同一 5 分钟内，不会单独唤醒数据库。
