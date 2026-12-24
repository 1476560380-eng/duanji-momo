#!/bin/zsh
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_PATH="${MOYUWAN_APP_PATH:-}"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  for cand in "$HOME/Desktop/墨鱼丸工作台.app" "/Applications/墨鱼丸工作台.app" "$HOME/Applications/墨鱼丸工作台.app"; do
    if [ -d "$cand" ]; then
      APP_PATH="$cand"
      break
    fi
  done
fi
APP_PATH="${APP_PATH:-$HOME/Desktop/墨鱼丸工作台.app}"
BRIDGE_FILE="$APP_PATH/Contents/Resources/app/data/.runtime-bridge.json"
SYNC_SCRIPT="$SCRIPT_DIR/sync_to_moyuwan.mjs"

echo "========================================"
echo "  通用漫剧母版 · 安全同步到墨鱼丸"
echo "========================================"

# 优先走墨鱼丸 Live Bridge 静默推入 Staging 候选轨：免杀进程、免重启、不打断在跑视频
if [ -f "$BRIDGE_FILE" ] && pgrep -f "墨鱼丸工作台.app/Contents/MacOS/Electron" >/dev/null 2>&1; then
  echo "⚡ 检测到墨鱼丸多项目事务桥正在运行，执行免重启静默推入 Staging 候选轨..."
  if node "$SYNC_SCRIPT" --staging "$@"; then
    echo ""
    echo "✅ 已免重启推送完毕（未关闭墨鱼丸，也不影响其他项目与在跑视频）。"
    exit 0
  fi
fi

echo "🔍 第 1 步：无损安全预检（校验锁死剧目 + 检查全剧库是否有在跑视频任务）..."
if ! node "$SYNC_SCRIPT" --preflight "$@"; then
  echo ""
  echo "⛔ 已取消同步，未关闭也未影响正在运行的墨鱼丸工作台。"
  exit 1
fi

if pgrep -f "墨鱼丸工作台.app/Contents/MacOS/Electron" >/dev/null 2>&1; then
  echo "⏳ 第 2 步：预检通过，正在优雅退出墨鱼丸工作台以防止数据覆盖..."
  pkill -TERM -f "墨鱼丸工作台.app/Contents/MacOS/Electron" || true
  for i in {1..10}; do
    if ! pgrep -f "墨鱼丸工作台.app/Contents/MacOS/Electron" >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
  if pgrep -f "墨鱼丸工作台.app/Contents/MacOS/Electron" >/dev/null 2>&1; then
    pkill -KILL -f "墨鱼丸工作台.app/Contents/MacOS/Electron" || true
    sleep 0.5
  fi
fi

echo "📦 第 3 步：正在写入分镜与资产卡提示词到锁定目标剧目..."
node "$SYNC_SCRIPT" --direct "$@"

echo "🚀 正在重新打开墨鱼丸工作台..."
open -a "$APP_PATH"

echo ""
echo "✅ 同步完成！可关闭此窗口。"
