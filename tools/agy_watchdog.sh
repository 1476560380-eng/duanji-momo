#!/usr/bin/env bash
# 静默后台巡检 127.0.0.1:3890 的 Antigravity 直连状态：
# - 正常连接或服务未启动：完全静默（无弹窗、无声音）
# - 检测到 3890 在运行但直连断开：仅播放一次提示音提醒同步（不弹窗）

set -u

PORT="${REVIEW_PORT:-3890}"
URL="http://127.0.0.1:${PORT}/api/create/engine"
SOUND="/System/Library/Sounds/Ping.aiff"
INTERVAL="${1:-300}"

while true; do
  resp="$(curl -sS --max-time 2 "$URL" 2>/dev/null || true)"
  if [ -n "$resp" ] && echo "$resp" | grep -q '"connected":false'; then
    if [ -f "$SOUND" ]; then
      afplay "$SOUND" >/dev/null 2>&1 || true
    fi
  fi
  sleep "$INTERVAL"
done
