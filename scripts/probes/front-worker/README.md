# 前置 Worker 测量脚本

`openspec/changes/add-front-worker` 任务 1.3。标准见该 change 的 design 第 7 节。需要 curl 7.84 以上与 Node 22。

结果与截图写入私有证据库（`EVIDENCE_DIR`），不提交到本仓库。先设好再运行下面的命令：

```bash
export EVIDENCE_DIR="$HOME/evidence/front-worker"
mkdir -p "$EVIDENCE_DIR"
```

示例里的 `front.example.com`、`main.example.com` 换成被测地址，`example-front`、`example-main` 换成 Worker 名称，其余可直接复制。

两个脚本都只测第一跳，不跟随跳转；跳转后的页面要另列一个地址测。地址只支持 http 与 https，不能带用户名密码。本机的 `.curlrc` 不生效。

## 连接测试：`connect.mjs`

轮流请求各个地址，每次用一个新的 curl 进程，因此必定新建连接。不发送凭据。

```bash
node scripts/probes/front-worker/connect.mjs --network "mac" --n 300 \
  --target "front=https://front.example.com/" \
  --target "main=https://main.example.com/" \
  --target "control=https://developers.cloudflare.com/" \
  --out "$EVIDENCE_DIR/connect-mac.jsonl"
```

- `--bypass-proxy` 忽略代理环境变量；本机代理以虚拟网卡接管流量时，另用 `--interface en0` 指定真实网卡。代理接管域名解析、`ip` 显示 `198.18.*` 这类假地址时，再用 `--resolve "主机名:443:真实 IP"`（可多个）指定被测地址的 IP。
- `--ip 4`、`--ip 6` 只用一种 IP。`--interval` 是两次请求之间的毫秒数。

每行结果保存起止时间、退出码、失败阶段（`stage`）、curl 的错误信息、尝试的 IP、连接与握手时间、HTTP 版本和数据中心。错误信息已去掉代理地址和地址里的用户信息。连接失败或没有拿到状态码都算失败；有失败时脚本仍正常结束，看汇总与结果文件。

值为 `null` 表示未知：

- `proxyUsed`：这个版本的 curl 不提供该信息，不代表没有走代理。
- `ip`、`triedIps`：可能经过代理，curl 给出的是代理的 IP。要看被测地址的 IP，用 `--bypass-proxy`。
- `colo`、`placement`：响应没有对应的头，或格式不对。

「握手」阶段在经过代理时包含代理建立通道的时间。

## 首字节：`ttfb.mjs`

`sample` 采样，首字节已扣除解析、连接与握手时间：

```bash
# 热：连续请求
node scripts/probes/front-worker/ttfb.mjs sample --phase "甲" --n 50 --interval 1 \
  --target "home=https://front.example.com/" --out "$EVIDENCE_DIR/hot.jsonl"
# 冷：每 4 分钟一次，对齐到整分，让一分钟内只有一次请求
node scripts/probes/front-worker/ttfb.mjs sample --phase "甲" --n 25 --interval 240 \
  --target "home=https://front.example.com/" --out "$EVIDENCE_DIR/cold.jsonl"
```

- 预期状态码默认 200；登录提交等以跳转为成功的地址用 `--expect "login=302"` 声明。状态码不符或没有状态码都算请求失败。
- 登录后的页面用 `--cookie-env 变量名` 或 `--cookie-keychain 条目名` 提供 Cookie，本次全部地址都会带上它，所以只写自己的站点。
- 登录提交用 `--body-env "login=变量名"`：该地址改发 JSON POST，请求体取自环境变量。注意认证限流。

`report` 读取 Cloudflare 的 `workersInvocationsAdaptive.startupCpuTimeUs`，与采样对应后分冷热：

```bash
export CLOUDFLARE_ACCOUNT_ID="换成账号 ID"
node scripts/probes/front-worker/ttfb.mjs report "$EVIDENCE_DIR/hot.jsonl" "$EVIDENCE_DIR/cold.jsonl" \
  --script "home=example-front" --out "$EVIDENCE_DIR/report.jsonl"
```

- `--script` 为每个地址声明必经的 Worker。前置直接返回的静态地址只写前置；会转给主 Worker 的写两个，如 `--script "login=example-front,example-main"`。
- `--placed "example-main"` 写设了运行位置的 Worker：它不在入口数据中心执行，只能按分钟对应。

令牌取自 `CLOUDFLARE_API_TOKEN`，或 `--token-keychain 条目名`；只需账号统计的读取权限。

| 结果 | 条件 |
|---|---|
| 热 | 每个必经 Worker 都有唯一对应的统计行，启动 CPU 都为 0 |
| 冷 | 同上，且至少一个 Worker 的启动 CPU 大于 0，那一行只有这一次请求 |
| 未知 | 其余情况，不计入冷热：请求跨了分钟；某个必经 Worker 缺统计行、数值为空或无效、次数比采样少；同一分钟有另一条经过它、但归属不明的采样（跨分钟、没有响应、没有结束时间或入口数据中心未知）；有多个机房或多个版本；有启动但不止一次请求 |
| 请求失败 | 连接失败、没有状态码，或状态码与预期不符 |

`workers` 里写明每个 Worker 的判定与未知的原因。未放置的 Worker 按同一分钟、同一入口数据中心对应。

统计可能迟到。采样结束后等 5 分钟再跑；仍有「未知」时，稍后用同一采样文件重跑 `report`，不用重新采样。

其他人同时访问被测地址会让更多样本变成「未知」。

## 从东京、首尔、法兰克福测：`baseline/`

任务 5.2、6.2 用：甲、乙、丙三种状态用同一份脚本。临时探针放在三个城市，只能请求 `baseline/measure.js` 里写死的预发域名，口令不对返回 404，不绑定存储、不写日志。

**三个临时探针（`tmp-front-baseline-tokyo`、`-seoul`、`-frankfurt`）已在 2026-12-30 测完后删除，平时线上没有。** 要再测时先生成一次性口令，存到仓库外、只有自己能读的文件，再部署；测完用 `wrangler delete --name` 逐个删除，口令作废：

```bash
export FRONT_PROBE_TOKEN_FILE="$HOME/.front-probe-token"
(umask 077; openssl rand -hex 32 > "$FRONT_PROBE_TOKEN_FILE")
H=$(tr -d '\n' < "$FRONT_PROBE_TOKEN_FILE" | shasum -a 256 | cut -d' ' -f1)
for city in tokyo seoul frankfurt; do
  wrangler deploy -c scripts/probes/front-worker/baseline/wrangler.jsonc --env $city --var TOKEN_SHA256:$H
done
```

采样需要的环境变量只写文件位置：`FRONT_PROBE_TOKEN_FILE`（一次性口令）、`STAGING_ENV_FILE`（含 `STAGING_USER_EMAIL`、`STAGING_USER_PASSWORD`）。账号由请求体传给探针，结果里没有账号、Cookie 与空间地址。

```bash
R="node scripts/probes/front-worker/baseline/run.mjs"
S="--phase 乙 --version <线上完整提交> --dir $EVIDENCE_DIR/b"
$R hot $S --minutes 12 --targets home,pricing,login,register,forgot-password,pricing-data
$R flow $S --n 40 --cities tokyo,seoul          # 登录提交、/app 跳转、工作台页面与首屏接口
$R burst $S --targets home --n 60                # 冷：先闲置约 20 分钟，再每城每秒一次连发一小段
$R hot $S --minutes 4 --interval 3000 --cities frankfurt,local --targets home
$R flow $S --n 40 --cities frankfurt,local
$R limit $S                                     # 26 次逐个登录；之后等 2 分钟再登录
```

- `hot`、`flow`、`burst` 不能同时测同一个城市；不同城市可以。登录流程同一时间只跑一个。`burst` 前约 20 分钟别碰那个城市，冷样本不够就隔 20 分钟再来一轮。
- 每批开始和结束都核对线上版本，中途换了版本就报错，那一批不能用。乙、丙切换部署后用新的 `--phase` 与目录。
- 探针的 `waitMs` 从发出请求到收到响应头；之前先取一次不经过 Worker 的边缘地址把连接建好，其耗时单独记为 `edgeMs`。
- 本机样本按 `cf-ray` 核对入口机房，出口变了就剔除。本机连接偶尔断开时记一条失败，不中断整批。
- 比较放置前后时加 `--expect-placement SEA` 或 `--expect-placement off`，每批前后与响应头不符就停。
- 登录流程要多凑热样本时用 `--flow-interval 15000`，一次只测一个城市。即使这样，2026-12-30 放置打开时也只有约一成的分钟能确认为热，成对比较前先定好用全部样本还是只用热样本。

汇总写出 `table.md` 与 `classified.jsonl`，热与上面的 `report` 规则相同；冷按秒对应（design 7.2）：同一秒、同一机房，统计里恰好一次请求且有启动、版本一致，采样也只有一条，其余都是未知：

```bash
export CLOUDFLARE_ACCOUNT_ID="换成账号 ID"   # 令牌取自钥匙串 cloudflare-api-token
$R report --dir "$EVIDENCE_DIR/a"                                              # 甲
$R report --dir "$EVIDENCE_DIR/b" --main web-staging --front <前置名称> --front-version <前置的 Worker 版本号>          # 乙
$R report --dir "$EVIDENCE_DIR/c" --main web-staging --front <前置名称> --front-version <前置的 Worker 版本号> --placed # 丙
```

统计每分钟会少记约 2%，少一条那一整分钟就是「未知」，所以默认每城每分钟只发约 40 次；加快采样反而得不到更多合格样本。

有前置时，首页与登录类页面只对应前置；定价页由主 Worker 直出，与接口一样两个都要对应。

一个目录只放一种状态、一个主 Worker 版本；重新部署后换目录，否则汇总报错。

启动 CPU 按秒读取，一行就是一次启动；前置与主 Worker 各跑一次：

```bash
$R startup --dir "$EVIDENCE_DIR/a" --main web-staging --worker-version <Worker 版本号> --since 2026-12-28T00:00:00Z
```
