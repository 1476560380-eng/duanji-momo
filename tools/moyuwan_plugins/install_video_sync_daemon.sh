#!/usr/bin/env bash
# 一键安装 macOS 墨鱼丸成片自动导出守护（每 30 秒硬链导出为 ~/Desktop/墨鱼丸视频导出/<剧名>/S01E01_v1.mp4）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_PY="$SCRIPT_DIR/sync_videos.py"
APP_PATH="${MOYUWAN_APP_PATH:-}"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  for cand in "$HOME/Desktop/墨鱼丸工作台.app" "/Applications/墨鱼丸工作台.app" "$HOME/Applications/墨鱼丸工作台.app"; do
    if [ -d "$cand" ]; then
      APP_PATH="$cand"
      break
    fi
  done
fi

if [ ! -f "$SRC_PY" ]; then
  echo "❌ 未找到 $SRC_PY"
  exit 1
fi
if [ ! -d "$APP_PATH/Contents/Resources/app" ]; then
  echo "❌ 未找到墨鱼丸工作台.app（当前检测：$APP_PATH），请设置 MOYUWAN_APP_PATH"
  exit 1
fi

SUPPORT_DIR="$HOME/Library/Application Support/墨鱼丸视频同步"
DST_PY="$SUPPORT_DIR/sync_videos.py"
DATA_DIR="$APP_PATH/Contents/Resources/app/data"
LABEL="${LAUNCHD_LABEL:-com.duanji.moyuwan.videosync}"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"
PYTHON_BIN="$(command -v python3 || echo "/usr/bin/python3")"

mkdir -p "$SUPPORT_DIR" "$HOME/Library/LaunchAgents" "$DATA_DIR/media"
cp "$SRC_PY" "$DST_PY"
chmod +x "$DST_PY"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${PYTHON_BIN}</string>
        <string>${DST_PY}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>HOME</key>
        <string>${HOME}</string>
        <key>MOYUWAN_APP_PATH</key>
        <string>${APP_PATH}</string>
    </dict>
    <key>WatchPaths</key>
    <array>
        <string>${DATA_DIR}/media</string>
        <string>${DATA_DIR}/drama-library.json</string>
    </array>
    <key>StartInterval</key>
    <integer>30</integer>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${SUPPORT_DIR}/sync.log</string>
    <key>StandardErrorPath</key>
    <string>${SUPPORT_DIR}/sync.err.log</string>
</dict>
</plist>
EOF

plutil -lint "$PLIST"
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST"
echo "✅ 墨鱼丸视频自动同步守护已就绪：$PLIST"
echo "   监控目录：$DATA_DIR"
echo "   导出目录：$HOME/Desktop/墨鱼丸视频导出"
