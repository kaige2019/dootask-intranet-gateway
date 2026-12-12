#!/usr/bin/env sh
# 安装/升级钩子：只做提示与预校验，任何失败都不影响安装
echo "[intranet-gateway] action=${ACTION:-install} phase=${PHASE:-after} app=${APP_ID:-?} version=${APP_VERSION:-?}"

if [ -n "${SYSTEMS_JSON:-}" ] && command -v node >/dev/null 2>&1; then
  if node -e "JSON.parse(process.env.SYSTEMS_JSON)" >/dev/null 2>&1; then
    echo "[intranet-gateway] SYSTEMS_JSON 合法"
  else
    echo "[intranet-gateway] 警告：SYSTEMS_JSON 不是合法 JSON，容器启动时会回退到空清单，请在管理页里补填"
  fi
fi

echo "[intranet-gateway] ready"
exit 0
