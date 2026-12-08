# 自建执行机安装（Mac 跑端到端）

在主人的 Mac 上装一台只给本仓库端到端用的 GitHub Actions 自建执行机。用途、安全要求与不在线时的退路见
[CI 规范 §8](../ci.md#8-自建执行机端到端)。下面的命令需要管理员密码，由主人或协调者在终端里逐条执行；
注册令牌只在终端里用一次，不写进仓库、文档、聊天或日志。下面的命令在每个终端先设好仓库名：

```bash
REPO=<owner>/<repo>   # 本仓库，例如 gh repo view --json nameWithOwner -q .nameWithOwner 的输出
```

出处：[添加自建执行机](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/adding-self-hosted-runners)、
[注册令牌接口](https://docs.github.com/en/rest/actions/self-hosted-runners#create-a-registration-token-for-a-repository)、
[以服务方式运行](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/configuring-the-self-hosted-runner-application-as-a-service)、
[job 前后脚本](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/running-scripts-before-or-after-a-job)、
[外部分叉 PR 的运行审批](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository)。
核对日期 2026-12-08。

## 1. 建低权限账号与依赖（管理员）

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

## 2. 下载执行机程序（saas-runner 账号）

```bash
sudo -iu saas-runner
mkdir -p ~/actions-runner && cd ~/actions-runner
version=$(curl -fsSL https://api.github.com/repos/actions/runner/releases/latest | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"].lstrip("v"))')
curl -fsSLO "https://github.com/actions/runner/releases/download/v${version}/actions-runner-osx-arm64-${version}.tar.gz"
# 对照发布页 https://github.com/actions/runner/releases 上该文件的 SHA-256
shasum -a 256 "actions-runner-osx-arm64-${version}.tar.gz"
tar xzf "actions-runner-osx-arm64-${version}.tar.gz"
```

## 3. 取注册令牌并注册（令牌一小时内有效、只能用一次）

在主人自己的终端（已 `gh auth login`，对仓库有管理权限）取令牌，复制后粘贴到 saas-runner 的终端：

```bash
gh api -X POST repos/$REPO/actions/runners/registration-token --jq .token
```

在 saas-runner 账号里注册。只注册到本仓库，标签用默认的 `self-hosted`、`macOS` 加专用的 `saas-e2e`：

```bash
cd ~/actions-runner
REPO=<owner>/<repo>
read -rs RUNNER_TOKEN   # 粘贴令牌后回车，不回显、不进 shell 历史
./config.sh --unattended --url https://github.com/$REPO --token "$RUNNER_TOKEN" \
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

## 4. 开机自动运行（管理员）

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

## 5. 验证

```bash
# 在线、标签正确、只在本仓库（个人账号的执行机只能属于一个仓库）
gh api repos/$REPO/actions/runners --jq '.runners[] | {name, status, labels: [.labels[].name]}'
# 账号不是管理员（输出里不应有 saas-runner）
dscl . -read /Groups/admin GroupMembership
```

- 仓库 Settings → Actions → General → 「Fork pull request workflows from outside collaborators」选
  「Require approval for all external contributors」，作为 workflow 条件之外的又一道门。
- 设仓库变量 `SAAS_E2E_RUNNER=self-hosted`（Settings → Secrets and variables → Actions → Variables，或
  `gh variable set SAAS_E2E_RUNNER --body self-hosted`）。
- 试跑：`gh workflow run nightly.yml -f jobs=e2e-multi-tenant`，确认该 job 的「Set up job」里 Runner name 是这台 Mac 且结果通过；
  再给一个本仓库 PR 打「可以合并」标签，确认 `e2e-smoke` 在这台 Mac 上通过。
- 执行机只接本仓库任务的依据：注册在仓库级别；workflow 里只有 CI 的 `e2e-smoke` 与 Nightly 的两个 e2e job 会选 `saas-e2e` 标签，
  且外部分叉、Dependabot 的 PR 被 `runs-on` 条件送回 GitHub 机器，第一步还会再拦一次（`git grep -n saas-e2e .github` 可列出全部入口）。

## 6. 退回 GitHub 机器与卸载

临时退回（执行机长时间不在线、维修）：`gh variable set SAAS_E2E_RUNNER --body github`，然后按
[CI 规范 §8](../ci.md#8-自建执行机端到端) 重新触发；恢复后改回 `self-hosted`。

彻底卸载：

```bash
gh variable delete SAAS_E2E_RUNNER --repo $REPO
sudo launchctl bootout system /Library/LaunchDaemons/com.saas-template.e2e-runner.plist
sudo rm /Library/LaunchDaemons/com.saas-template.e2e-runner.plist
# 在主人终端取删除令牌，再在 saas-runner 账号里注销
gh api -X POST repos/$REPO/actions/runners/remove-token --jq .token
sudo -iu saas-runner bash -c 'cd ~/actions-runner && read -rs T && ./config.sh remove --token "$T"'
sudo sysadminctl -deleteUser saas-runner
# 不再需要时
brew uninstall postgresql@17
```

注销失败（例如机器已不在）时，在仓库 Settings → Actions → Runners 里直接删除这台执行机。
