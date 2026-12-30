#!/usr/bin/env bash
# 一键安装 macOS 审片台 3890 (v3.0.0) 开机自启 + 崩溃 3 秒自动复活守护 (LaunchAgent)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
SERVER_JS="$REPO_ROOT/tools/review_server.mjs"
NODE_BIN="$(command -v node || echo "/opt/homebrew/bin/node")"
LABEL="${LAUNCHD_LABEL:-com.duanji.review-server}"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"

if [ ! -f "$SERVER_JS" ]; then
  echo "❌ 未找到 $SERVER_JS"
  exit 1
fi
if [ ! -x "$NODE_BIN" ]; then
  echo "❌ 未找到可执行 node：$NODE_BIN（请先安装 Node.js >= 22.5，推荐 Node 24 LTS）"
  exit 1
fi

NODE_VER="$("$NODE_BIN" -v)"
NODE_OK="$("$NODE_BIN" -e 'const [ma,mi]=process.versions.node.split(".").map(Number); console.log(ma>22||(ma===22&&mi>=5)?"1":"0")')"
if [ "$NODE_OK" != "1" ]; then
  echo "❌ Node.js 版本过低（当前 ${NODE_VER}）：审片台 v3.0.0 视频生成引擎内置 node:sqlite 需要 Node.js >= 22.5！"
  echo "   请运行 brew install node 升级后再安装守护进程。"
  exit 1
fi

if ! command -v ffmpeg >/dev/null 2>&1 && [ ! -x "/opt/homebrew/bin/ffmpeg" ] && [ ! -x "/usr/local/bin/ffmpeg" ]; then
  echo "⚠️ 未在系统 PATH 检测到 ffmpeg（尾帧提取/视频裁剪/封面生成依赖 ffmpeg，推荐运行 brew install ffmpeg；审片台会自动尝试回退墨鱼丸内置工具）"
fi

mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${NODE_BIN}</string>
        <string>${SERVER_JS}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${REPO_ROOT}</string>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
        <key>HOME</key>
        <string>${HOME}</string>
        <key>REVIEW_PORT</key>
        <string>3890</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>3</integer>
    <key>StandardOutPath</key>
    <string>/tmp/review_server_3890.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/review_server_3890.err.log</string>
</dict>
</plist>
EOF

plutil -lint "$PLIST"
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
PIDS="$(lsof -tiTCP:3890 -sTCP:LISTEN 2>/dev/null || true)"
if [ -n "$PIDS" ]; then
  kill $PIDS 2>/dev/null || true
fi
sleep 0.8
launchctl bootstrap "gui/${UID_NUM}" "$PLIST"
sleep 1.2
CODE="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3890/api/moyuwan/wearable-guard-map || true)"
echo "✅ 3890 守护已就绪（Node ${NODE_VER} · HTTP ${CODE}）：$PLIST"
