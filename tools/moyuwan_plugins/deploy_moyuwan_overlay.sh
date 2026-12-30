#!/usr/bin/env bash
# 安全覆写部署脚本：将 GitHub 拉取的 moyuwanwww 源码（v1.3.0）安全覆写到官方 墨鱼丸工作台.app
# 严格保留官方客户端的 resources/cli（即梦/豆包内核）、resources/tools（ffmpeg）、node_modules 与用户 data/ 数据！
set -euo pipefail

SRC_REPO="${1:-}"
APP_PATH="${2:-${MOYUWAN_APP_PATH:-}}"

if [ -z "$SRC_REPO" ]; then
  SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
  CAND_SIBLING="$(cd "$SCRIPT_DIR/../../.." && pwd)/moyuwanwww"
  if [ -d "$CAND_SIBLING/electron" ] && [ -d "$CAND_SIBLING/dist" ]; then
    SRC_REPO="$CAND_SIBLING"
  fi
fi

if [ -z "$SRC_REPO" ] || [ ! -d "$SRC_REPO/electron" ] || [ ! -d "$SRC_REPO/dist" ]; then
  echo "用法: bash deploy_moyuwan_overlay.sh <moyuwanwww源码目录> [墨鱼丸工作台.app路径]"
  echo "❌ 未找到有效的 moyuwanwww 源码目录（需包含 electron/ 与 dist/）"
  exit 1
fi

if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  for cand in "$HOME/Desktop/墨鱼丸工作台.app" "/Applications/墨鱼丸工作台.app" "$HOME/Applications/墨鱼丸工作台.app"; do
    if [ -d "$cand" ]; then
      APP_PATH="$cand"
      break
    fi
  done
fi

DST_APP="$APP_PATH/Contents/Resources/app"
if [ ! -d "$DST_APP" ]; then
  echo "❌ 未找到目标 墨鱼丸工作台.app/Contents/Resources/app（当前：$APP_PATH）"
  echo "   请先在新电脑安装官方 墨鱼丸工作台.app 后再运行本覆写脚本。"
  exit 1
fi

# 检查墨鱼丸是否在运行
if pgrep -f "墨鱼丸工作台.app" >/dev/null 2>&1; then
  echo "⚠️ 检测到墨鱼丸工作台正在运行，请先完全退出墨鱼丸工作台（Cmd+Q）再执行覆写！"
  exit 1
fi

TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$HOME/.moyuwan_overlay_backup/$TS"
mkdir -p "$BACKUP_DIR"

echo "源仓库: $SRC_REPO"
echo "目标端: $DST_APP"
echo "备份至: $BACKUP_DIR"

# 1. 备份目标端现有 electron/ 与 dist/（绝不动 data/ / resources/ / node_modules/）
[ -d "$DST_APP/electron" ] && cp -R "$DST_APP/electron" "$BACKUP_DIR/electron"
[ -d "$DST_APP/dist" ] && cp -R "$DST_APP/dist" "$BACKUP_DIR/dist"

# 2. 安全覆写（严格排除 .git / node_modules / data / resources / sync-backups / *.bak*）
rsync -a \
  --exclude='.git' \
  --exclude='.DS_Store' \
  --exclude='node_modules' \
  --exclude='data' \
  --exclude='sync-backups' \
  --exclude='resources/cli' \
  --exclude='resources/tools' \
  --exclude='*.bak' \
  --exclude='*.bak-*' \
  "$SRC_REPO/" "$DST_APP/"

# 3. 语法与关键文件自检（含 v1.3.0 密钥代理桥 + 6 大外挂插件）
for f in \
  "$DST_APP/electron/main.mjs" \
  "$DST_APP/electron/project-storage.mjs" \
  "$DST_APP/electron/multi-project-bridge.mjs" \
  "$DST_APP/electron/workspace-hot-sync.mjs" \
  "$DST_APP/dist/perf-smooth.js" \
  "$DST_APP/dist/hot-sync-ui.js" \
  "$DST_APP/dist/image-context-copy.js" \
  "$DST_APP/dist/review-studio-shell.js" \
  "$DST_APP/dist/ui-template-tab.js" \
  "$DST_APP/dist/variant-outfit-tab.js" \
  "$DST_APP/dist/video-review-assist.js" \
  "$DST_APP/dist/chapter-grid-picker.js" \
  "$DST_APP/dist/smart-template-relay.js"; do
  if [ -f "$f" ]; then
    node --check "$f"
  else
    echo "❌ 覆写后缺失关键文件：$f"
    exit 1
  fi
done

# 校验 v1.3.0 本地密钥代理桥是否存在
if ! grep -q "/providers/proxy-http" "$DST_APP/electron/multi-project-bridge.mjs"; then
  echo "❌ 覆写后缺失 /providers/proxy-http 通道代理桥"
  exit 1
fi

if [ ! -d "$DST_APP/resources/cli" ]; then
  echo "⚠️ 提示：目标客户端未发现 resources/cli，请确认先安装了官方完整版墨鱼丸工作台.app"
fi

echo "✅ 墨鱼丸 v1.3.0 安全覆写完成（13 项语法全绿 + 密钥代理桥就绪；已保留 resources/cli、resources/tools、node_modules、data）"
echo "   如需回退，可从备份恢复：$BACKUP_DIR"
