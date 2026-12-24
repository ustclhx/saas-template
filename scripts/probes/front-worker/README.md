# 前置 Worker 测量脚本

`openspec/changes/add-front-worker` 任务 1.3。标准见该 change 的 design 第 7 节。需要 curl 7.84 以上与 Node 22。

结果与截图写入私有证据库（`EVIDENCE_DIR`），不提交到本仓库。

## 连接测试：`connect.mjs`

轮流请求各个地址，每次用一个新的 curl 进程，因此必定新建连接。每行结果保存时间、退出码、错误原文、解析到的 IP、连接与握手时间、HTTP 版本和数据中心；失败时另存 curl 的连接过程。不发送凭据。

```bash
node scripts/probes/front-worker/connect.mjs --network mac --n 300 \
  --target front=https://<前置地址>/ --target main=https://<现有预发地址>/ \
  --target control=https://developers.cloudflare.com/ --out "$EVIDENCE_DIR/connect-mac.jsonl"
```

- `--bypass-proxy` 忽略代理环境变量；本机代理以虚拟网卡接管流量时，另用 `--interface en0` 指定真实网卡。
- `--ip 4`、`--ip 6` 只用一种 IP。`--interval` 是两次请求之间的毫秒数。

退出码与是否失败无关：有连接失败时脚本仍正常结束，看汇总与结果文件。

## 首字节：`ttfb.mjs`

`sample` 采样，首字节已扣除解析、连接与握手时间：

```bash
# 热：连续请求
node scripts/probes/front-worker/ttfb.mjs sample --phase 甲 --n 50 --interval 1 \
  --target home=https://<地址>/ --out hot.jsonl
# 冷：每 4 分钟一次，对齐到整分，让一分钟内只有一次请求
node scripts/probes/front-worker/ttfb.mjs sample --phase 甲 --n 25 --interval 240 \
  --target home=https://<地址>/ --out cold.jsonl
```

- 登录后的页面用 `--cookie-env 变量名` 或 `--cookie-keychain 条目名` 提供 Cookie，本次全部地址都会带上它，所以只写自己的站点。
- 登录提交用 `--body-env 名称=变量名`：该地址改发 JSON POST，请求体取自环境变量。注意认证限流。

`report` 读取 Cloudflare 的 `workersInvocationsAdaptive.startupCpuTimeUs`，按时间与数据中心对应后分冷热：

```bash
CLOUDFLARE_ACCOUNT_ID=<账号> node scripts/probes/front-worker/ttfb.mjs report hot.jsonl cold.jsonl \
  --script home=<前置 Worker> --script login=<前置 Worker>,<主 Worker> \
  --placed <主 Worker> --out report.jsonl
```

`--script` 只写该地址会调用到的 Worker。`--placed` 写设了运行位置的 Worker：它不在入口数据中心执行，只能按分钟对应。

令牌取自 `CLOUDFLARE_API_TOKEN`，或 `--token-keychain 条目名`；只需账号统计的读取权限。统计有几分钟延迟，采样结束后等 5 分钟再跑。

| 结果 | 条件 |
|---|---|
| 热 | 该分钟内相关 Worker 的启动 CPU 都为 0 |
| 冷 | 该分钟只有这一次请求，且至少一个 Worker 的启动 CPU 大于 0 |
| 分不清 | 该分钟有启动，但不止一次请求；不计入冷热 |
| 没有统计 | 该分钟查不到任何相关 Worker 的记录 |

其他人同时访问被测地址会让样本变成「分不清」，不会误判。
