#!/bin/zsh
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${REVIEW_PORT:-3890}"
URL="http://127.0.0.1:${PORT}"

echo "========================================"
echo "  导演对标审片台 V1 · 本地启动器"
echo "========================================"

if lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "✅ 审片台服务已在运行，正在为你打开浏览器：$URL"
  open "$URL"
  exit 0
fi

echo "🚀 正在启动本地审片台服务（只读连接墨鱼丸 + 读写 05_审片复盘/）..."
(sleep 1 && open "$URL") &
exec node "$SCRIPT_DIR/tools/review_server.mjs"
