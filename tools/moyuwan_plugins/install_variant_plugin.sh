#!/bin/zsh
# 墨鱼丸「角色换装双层专区 + 防叠穿守卫」一键安装/恢复脚本（防软件整包升级覆盖）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_SRC="$SCRIPT_DIR/variant-outfit-tab.js"

APP_PATH="${MOYUWAN_APP_PATH:-}"
if [ -z "$APP_PATH" ] || [ ! -d "$APP_PATH" ]; then
  for cand in "$HOME/Desktop/墨鱼丸工作台.app" "/Applications/墨鱼丸工作台.app" "$HOME/Applications/墨鱼丸工作台.app"; do
    if [ -d "$cand" ]; then
      APP_PATH="$cand"
      break
    fi
  done
fi

DIST_DIR="$APP_PATH/Contents/Resources/app/dist"
INDEX_HTML="$DIST_DIR/index.html"
PLUGIN_DST="$DIST_DIR/variant-outfit-tab.js"

if [ ! -f "$PLUGIN_SRC" ]; then
  echo "❌ 找不到插件源文件：$PLUGIN_SRC"
  exit 1
fi
if [ ! -f "$INDEX_HTML" ]; then
  echo "❌ 找不到墨鱼丸 dist/index.html：$INDEX_HTML"
  exit 1
fi

cp "$PLUGIN_SRC" "$PLUGIN_DST"
node --check "$PLUGIN_DST"

if ! grep -q 'variant-outfit-tab.js' "$INDEX_HTML"; then
  TS="$(date +%Y%m%d-%H%M%S)"
  cp "$INDEX_HTML" "$INDEX_HTML.bak-$TS"
  python3 - "$INDEX_HTML" << 'PY'
import sys
p = sys.argv[1]
txt = open(p, encoding="utf-8").read()
tag = '    <script src="./variant-outfit-tab.js"></script>\n'
if '<script src="./ui-template-tab.js"></script>' in txt:
    txt = txt.replace('<script src="./ui-template-tab.js"></script>\n', '<script src="./ui-template-tab.js"></script>\n' + tag, 1)
elif '</body>' in txt:
    txt = txt.replace('</body>', tag + '  </body>', 1)
else:
    txt += '\n' + tag
open(p, "w", encoding="utf-8").write(txt)
PY
  echo "✅ 已挂载 <script src=\"./variant-outfit-tab.js\"></script> 到 index.html"
else
  echo "✅ index.html 已包含 variant-outfit-tab.js（幂等跳过）"
fi

echo "✅ 插件安装/更新完成：$PLUGIN_DST"
