#!/usr/bin/env bash
# Sentry 发布：上传服务端 source map（upload）或标记发布完成（finalize）。预发与生产部署共用。
# 三项配置（SENTRY_AUTH_TOKEN、SENTRY_ORG、SENTRY_PROJECT）都没配：项目没接 Sentry，跳过并告警；
# 只配了一部分：报错退出（配置写漏了，不能悄悄跳过）；都配了才调用 sentry-cli。
# 用 if 判断而不是 `test … && test …`：后者在 bash -e 下失败不会退出，空值会一路传到 sentry-cli。
set -euo pipefail

mode="${1:-}"
release="${SENTRY_RELEASE:-${DEPLOY_SHA:-}}"
configured=0
for name in SENTRY_AUTH_TOKEN SENTRY_ORG SENTRY_PROJECT; do
  if [ -n "${!name:-}" ]; then configured=$((configured + 1)); fi
done

delete_client_maps() {
  # 浏览器暂未接入 SDK，客户端 map 不需要部署；避免被静态 assets 公开。
  if [ -d apps/web/dist/client ]; then find apps/web/dist/client -type f -name '*.map' -delete; fi
}

case "$mode" in
  upload | finalize) ;;
  *)
    echo "用法：sentry-release.sh upload|finalize" >&2
    exit 2
    ;;
esac

if [ "$configured" -eq 0 ]; then
  echo "::warning::Sentry is not configured (SENTRY_AUTH_TOKEN, SENTRY_ORG, SENTRY_PROJECT); skipping $mode"
  if [ "$mode" = upload ]; then delete_client_maps; fi
  exit 0
fi
if [ "$configured" -ne 3 ]; then
  echo "::error::Sentry is partly configured: set all of SENTRY_AUTH_TOKEN, SENTRY_ORG and SENTRY_PROJECT, or none of them"
  exit 1
fi
if [ -z "$release" ]; then
  echo "::error::SENTRY_RELEASE (or DEPLOY_SHA) is required"
  exit 1
fi

if [ "$mode" = finalize ]; then
  pnpm exec sentry-cli releases finalize "$release"
  exit 0
fi

test -f apps/web/dist/server/index.js.map
test -f apps/jobs/dist/index.js.map
pnpm exec sentry-cli releases new "$release"
pnpm exec sentry-cli sourcemaps inject apps/web/dist/server
pnpm exec sentry-cli sourcemaps inject apps/jobs/dist
pnpm exec sentry-cli sourcemaps upload --release "$release" --dist web --validate --strict --wait apps/web/dist/server
pnpm exec sentry-cli sourcemaps upload --release "$release" --dist jobs --validate --strict --wait apps/jobs/dist
delete_client_maps
