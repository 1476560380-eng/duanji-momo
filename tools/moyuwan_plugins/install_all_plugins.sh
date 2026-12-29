#!/usr/bin/env bash
# 一键安装/恢复墨鱼丸全部 3 大增强插件（UI双层专区 + 角色换装双层专区 + 坏片巡检与补拍联动）并校核 CSP
set -euo pipefail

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

DIST_DIR="$APP_PATH/Contents/Resources/app/dist"
INDEX_HTML="$DIST_DIR/index.html"

if [ ! -f "$INDEX_HTML" ]; then
  echo "❌ 未找到墨鱼丸 dist/index.html（当前检测路径：$APP_PATH）"
  echo "   请先部署 墨鱼丸工作台.app，或设置 MOYUWAN_APP_PATH 环境变量"
  exit 1
fi

PLUGINS=(
  "ui-template-tab.js"
  "variant-outfit-tab.js"
  "video-review-assist.js"
)

for p in "${PLUGINS[@]}"; do
  SRC="$SCRIPT_DIR/$p"
  DST="$DIST_DIR/$p"
  if [ ! -f "$SRC" ]; then
    echo "❌ 缺少插件源文件：$SRC"
    exit 1
  fi
  cp "$SRC" "$DST"
  node --check "$DST"
  echo "✅ 已部署插件：$p"
done

TS="$(date +%Y%m%d-%H%M%S)"
cp "$INDEX_HTML" "$INDEX_HTML.bak-$TS"

python3 - "$INDEX_HTML" << 'PY'
import re, sys

p = sys.argv[1]
txt = open(p, encoding="utf-8").read()

# 1. 确保 CSP img-src 允许 127.0.0.1:3890（供补拍抽屉/审片台缩略图加载）
if "http://127.0.0.1:3890" not in txt:
    txt = re.sub(
        r"(img-src\s+[^;\"]+)(;)",
        r"\1 http://127.0.0.1:3890\2",
        txt,
        count=1,
    )

# 2. 按顺序确保 3 个插件均已挂载
for script_name in ("ui-template-tab.js", "variant-outfit-tab.js", "video-review-assist.js"):
    tag = f'    <script src="./{script_name}"></script>\n'
    if f'src="./{script_name}"' not in txt:
        if "</body>" in txt:
            txt = txt.replace("</body>", tag + "  </body>", 1)
        else:
            txt += "\n" + tag

open(p, "w", encoding="utf-8").write(txt)
PY

echo "✅ 全部 3 大插件已安装并校验 CSP 完成：$INDEX_HTML"
