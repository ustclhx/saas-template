# 自建执行机安装（Mac 跑大版本发版前的端到端）

在主人的 Mac 上装一台 GitHub Actions 自建执行机，在模板发大版本（MINOR 及以上）前手动跑一次最重的 `e2e-full` 与 `e2e-multi-tenant`。
为什么只能注册到私有仓库、它怎样只测公开仓库 main 上的代码，见 [CI 规范 §8](../ci.md#8-自建执行机端到端)。

下面的命令需要管理员密码或仓库管理权限，由主人或协调者在终端里逐条执行。注册令牌与 App 私钥只在终端里输入，
不写进仓库、文档、聊天或日志。每个终端先设好两个仓库名：

```bash
REPO=<owner>/<repo>               # 公开仓库（本仓库），例如 gh repo view --json nameWithOwner -q .nameWithOwner 的输出
MAC_REPO=<owner>/<repo>-mac-e2e    # 新建的私有仓库，只放一个 workflow
```

出处：[公开仓库不要用自建执行机](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners)、
[分叉 PR 的运行审批](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository#controlling-changes-from-forks-to-workflows-in-public-repositories)、
[添加自建执行机](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/adding-self-hosted-runners)、
[注册令牌接口](https://docs.github.com/en/rest/actions/self-hosted-runners#create-a-registration-token-for-a-repository)、
[以服务方式运行](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/configuring-the-self-hosted-runner-application-as-a-service)、
[job 前后脚本](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/running-scripts-before-or-after-a-job)、
[调用可复用 workflow](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)、
[提交状态接口](https://docs.github.com/en/rest/commits/statuses#create-a-commit-status)、
[注册 GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)、[在 workflow 里用 App 换令牌](https://github.com/actions/create-github-app-token)。
核对日期 2026-12-09。

## 1. 建私有仓库并放入 workflow（主人终端，仓库管理权限）

私有仓库里只有一个 workflow：`.github/mac-e2e/nightly-mac.yml` 的副本，把其中的 `OWNER/REPO` 换成公开仓库名。
私有仓库的 GitHub 机器用量只有每次两个约 1 分钟的小 job（核对提交、写回结果），每个大版本一次。

```bash
gh repo create "$MAC_REPO" --private --description "Nightly e2e on the owner's Mac (trusted, scheduled and manual only)"
work=$(mktemp -d) && gh repo clone "$MAC_REPO" "$work" && mkdir -p "$work/.github/workflows"
sed "s#OWNER/REPO#$REPO#g" .github/mac-e2e/nightly-mac.yml > "$work/.github/workflows/nightly-mac.yml"
grep -c "$REPO" "$work/.github/workflows/nightly-mac.yml"   # 应为 6
git -C "$work" add .github && git -C "$work" commit -m "Mac nightly e2e" && git -C "$work" push origin HEAD:main
```

公开仓库里的 `nightly-mac.yml` 改了以后，按同样的命令重新复制一次。

## 2. 写回结果用的 GitHub App（主人，网页）

用专用 App 写状态，状态的发布者是 `<App 名>[bot]`，发版闸门只认它；别人（包括其他 workflow 的 `github-actions[bot]`）写的同名状态不算。

1. 在 GitHub「Settings → Developer settings → GitHub Apps → New GitHub App」新建：名字如 `<repo>-mac-e2e-status`；
   Homepage 填公开仓库地址；取消勾选 Webhook「Active」；Repository permissions 只给 **Commit statuses: Read and write**
   （Metadata: Read-only 自动带上），其他都不给；「Where can this GitHub App be installed」选「Only on this account」。
2. 建好后在 App 页面记下 App ID，点「Generate a private key」下载 `.pem`。
3. 「Install App」→ 选公开仓库所有者 →「Only select repositories」只勾公开仓库 `$REPO`。
4. 把 App ID 与私钥存进私有仓库，存完删掉本地私钥：

```bash
gh variable set STATUS_APP_ID --repo "$MAC_REPO" --body <App ID>
gh secret set STATUS_APP_PRIVATE_KEY --repo "$MAC_REPO" < ~/Downloads/<下载的私钥>.pem
rm ~/Downloads/<下载的私钥>.pem
```

5. 在公开仓库登记可信发布者与私有仓库（发版闸门读取；设了 `NIGHTLY_MAC_REPORTER` 之后大版本才强制要求 Mac 结果，所以等第 7 步试跑通过再设）：

```bash
gh variable set NIGHTLY_MAC_REPORTER --repo "$REPO" --body "<App 名的小写短名>[bot]"
gh variable set NIGHTLY_MAC_REPO --repo "$REPO" --body "$MAC_REPO"
```

App 私钥只在私有仓库 GitHub 机器上的 `report` job 里换成一小时有效的令牌，不进 Mac。第 7 步试跑后用
`gh api repos/$REPO/commits/<被测提交>/statuses --jq '.[] | select(.context|startswith("nightly-mac/")) | .creator.login'`
核对发布者与 `NIGHTLY_MAC_REPORTER` 完全一致。

## 3. 建低权限账号与依赖（管理员）

```bash
# 非管理员账号；随机密码只用于本机登录，不需要记住，执行机以系统服务方式运行，不登录图形界面
sudo sysadminctl -addUser saas-runner -fullName "SaaS e2e runner" -password "$(openssl rand -base64 24)" -home /Users/saas-runner
sudo createhomedir -c -u saas-runner
# 不让它出现在登录窗口
sudo dscl . create /Users/saas-runner IsHidden 1
# 主人主目录对其他账号不可读（默认 700 时可跳过）
ls -ld /Users/"$(whoami)"

# 端到端用的 Postgres 17 程序（只装程序，不启动服务；每个 job 自己建一次性集群）
brew install postgresql@17
ls /opt/homebrew/opt/postgresql@17/bin/initdb
# git 来自 Xcode 命令行工具
xcode-select -p || xcode-select --install
```

## 4. 下载执行机程序（saas-runner 账号）

```bash
sudo -iu saas-runner
mkdir -p ~/actions-runner && cd ~/actions-runner
version=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"].lstrip("v"))')
curl -fsSLO "https://github.com/actions/runner/releases/download/v${version}/actions-runner-osx-arm64-${version}.tar.gz"
# 对照发布页 https://github.com/actions/runner/releases 上该文件的 SHA-256
shasum -a 256 "actions-runner-osx-arm64-${version}.tar.gz"
tar xzf "actions-runner-osx-arm64-${version}.tar.gz"
```

## 5. 取注册令牌并注册到私有仓库（令牌一小时内有效、只能用一次）

在主人自己的终端（已 `gh auth login`，对私有仓库有管理权限）取令牌，复制后粘贴到 saas-runner 的终端：

```bash
gh api -X POST repos/$MAC_REPO/actions/runners/registration-token --jq .token
```

在 saas-runner 账号里注册。只注册到**私有仓库**，标签用默认的 `self-hosted`、`macOS` 加专用的 `saas-e2e`：

```bash
cd ~/actions-runner
MAC_REPO=<owner>/<repo>-mac-e2e
read -rs RUNNER_TOKEN   # 粘贴令牌后回车，不回显、不进 shell 历史
./config.sh --unattended --url https://github.com/$MAC_REPO --token "$RUNNER_TOKEN" \
  --name "$(scutil --get LocalHostName)-saas-e2e" --labels saas-e2e --work _work --replace
unset RUNNER_TOKEN
```

job 运行期间不让 Mac 休眠（空闲时照常休眠，任务排队）：

```bash
mkdir -p ~/runner-hooks
cat > ~/runner-hooks/job-started.sh <<'SH'
#!/bin/bash
# 最多保持唤醒 1 小时；job 结束时执行机会清理本 job 启动的进程
nohup caffeinate -i -t 3600 >/dev/null 2>&1 &
SH
chmod +x ~/runner-hooks/job-started.sh
# 执行机启动时读取 .env；改动后要重启服务才生效
echo "ACTIONS_RUNNER_HOOK_JOB_STARTED=$HOME/runner-hooks/job-started.sh" >> ~/actions-runner/.env
exit   # 回到管理员账号
```

## 6. 开机自动运行（管理员）

用系统级 LaunchDaemon 以 saas-runner 身份运行，开机即可接任务，不需要登录这个账号：

```bash
sudo tee /Library/LaunchDaemons/com.saas-template.e2e-runner.plist >/dev/null <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.saas-template.e2e-runner</string>
  <key>UserName</key><string>saas-runner</string>
  <key>WorkingDirectory</key><string>/Users/saas-runner/actions-runner</string>
  <key>ProgramArguments</key>
  <array><string>/Users/saas-runner/actions-runner/runsvc.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>/Users/saas-runner</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/saas-runner/actions-runner/_diag/launchd.out.log</string>
  <key>StandardErrorPath</key><string>/Users/saas-runner/actions-runner/_diag/launchd.err.log</string>
</dict>
</plist>
PLIST
sudo cp /Users/saas-runner/actions-runner/bin/runsvc.sh /Users/saas-runner/actions-runner/runsvc.sh
sudo chown saas-runner /Users/saas-runner/actions-runner/runsvc.sh
sudo launchctl bootstrap system /Library/LaunchDaemons/com.saas-template.e2e-runner.plist
```

## 7. 核对

```bash
# 执行机在线、标签正确，且在私有仓库里（个人账号的执行机只能属于一个仓库）
gh api repos/$MAC_REPO/actions/runners --jq '.runners[] | {name, status, labels: [.labels[].name]}'
# 公开仓库没有任何自建执行机（应输出 0）
gh api repos/$REPO/actions/runners --jq .total_count
# 账号不是管理员（输出里不应有 saas-runner）
dscl . -read /Groups/admin GroupMembership
```

试跑一次（测公开仓库 main 当前的提交）：

```bash
gh workflow run nightly-mac.yml --repo "$MAC_REPO" -f sha="$(gh api repos/$REPO/commits/main --jq .sha)"
gh run watch --repo "$MAC_REPO" "$(gh run list --repo "$MAC_REPO" -w nightly-mac.yml -L 1 --json databaseId -q '.[0].databaseId')"
```

- 两个 e2e job 的「Set up job」里 Runner name 是这台 Mac，「Require a commit already on main」通过；
- 被测提交上出现两条状态：`gh api repos/$REPO/commits/<被测提交>/statuses --jq '.[] | select(.context|startswith("nightly-mac/")) | {context, state, by: .creator.login}'`，发布者应为 `NIGHTLY_MAC_REPORTER`；
- 拒绝路径：`gh workflow run nightly-mac.yml --repo "$MAC_REPO" -f sha=<一个不在 main 上的提交>`，`resolve` 应失败，Mac 上不启动任何 job；
- 以上都通过后按第 2 步第 5 项设好两个变量，再核对闸门能读到：`node scripts/ci/nightly-gate.mjs <被测提交> --version 9.9.0` 的 Mac 一行应为通过（Nightly 一行看当天结果）。

## 8. 大版本发版前怎么用

确定发版提交后触发一次，两项全绿再打 `template-v<x.y.0>` 标签（[CI 规范 §6](../ci.md#6-e2e-配置一览)）：

```bash
gh workflow run nightly-mac.yml --repo "$MAC_REPO" -f sha=<发版提交完整 SHA>
```

Mac 要开机、不休眠，约 40 分钟。失败时修复合并后，在新的发版提交上重新触发；补丁版本不需要这一步。

## 9. 卸载

```bash
sudo launchctl bootout system /Library/LaunchDaemons/com.saas-template.e2e-runner.plist
sudo rm /Library/LaunchDaemons/com.saas-template.e2e-runner.plist
# 在主人终端取删除令牌，再在 saas-runner 账号里注销
gh api -X POST repos/$MAC_REPO/actions/runners/remove-token --jq .token
sudo -iu saas-runner bash -c 'cd ~/actions-runner && read -rs T && ./config.sh remove --token "$T"'
sudo sysadminctl -deleteUser saas-runner
# 不再需要时：删掉变量与私有仓库里的 secret，并在 GitHub 网页卸载、删除第 2 步的 App
gh variable delete NIGHTLY_MAC_REPORTER --repo "$REPO"
gh variable delete NIGHTLY_MAC_REPO --repo "$REPO"
gh secret delete STATUS_APP_PRIVATE_KEY --repo "$MAC_REPO"
brew uninstall postgresql@17
```

注销失败（例如机器已不在）时，在私有仓库 Settings → Actions → Runners 里直接删除这台执行机。
