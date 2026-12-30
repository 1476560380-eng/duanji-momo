#!/bin/zsh
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${REVIEW_PORT:-3890}"
URL="http://127.0.0.1:${PORT}"

echo "========================================"
echo "  导演审片台 v3.0.0 · 本地启动器"
echo "========================================"

if ! command -v node >/dev/null 2>&1; then
  echo "❌ 未检测到 Node.js，请先安装 Node.js >= 22.5（推荐 Node 24 LTS）"
  exit 1
fi

NODE_OK="$(node -e 'const [ma,mi]=process.versions.node.split(".").map(Number); console.log(ma>22||(ma===22&&mi>=5)?"1":"0")')"
if [ "$NODE_OK" != "1" ]; then
  echo "❌ 当前 Node.js 版本 $(node -v) 过低！v3.0.0 视频生成引擎内置 node:sqlite 需要 Node.js >= 22.5"
  exit 1
fi

if lsof -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "✅ 审片台服务已在运行，正在为你打开浏览器：$URL"
  open "$URL"
  exit 0
fi

echo "🚀 正在启动本地审片台服务（只读连接墨鱼丸 + 读写 05_审片复盘/）..."
(sleep 1 && open "$URL") &
exec node "$SCRIPT_DIR/tools/review_server.mjs"
