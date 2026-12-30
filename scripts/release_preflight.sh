#!/usr/bin/env bash
# 大觉工作流 v3.3.0 / 审片台 v3.0.0 — 洁净室发版预检门禁（Release Preflight Gate）
# 用法：
#   bash scripts/release_preflight.sh
#   bash scripts/release_preflight.sh --moyuwan /path/to/moyuwanwww
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MOYUWAN_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --moyuwan) MOYUWAN_DIR="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

echo "============================================================"
echo "  🛡️  Release Preflight Gate (duanji-momo v3.3.0 / 审片台 v3.0.0)"
echo "============================================================"

# [1] Node.js >= 22.5 检查（内置 node:sqlite 强依赖）
NODE_VER="$(node -v)"
NODE_OK="$(node -e 'const [ma,mi]=process.versions.node.split(".").map(Number); console.log(ma>22||(ma===22&&mi>=5)?"1":"0")')"
if [ "$NODE_OK" != "1" ]; then
  echo "❌ [GATE 1] Node.js ${NODE_VER} < 22.5（内置 node:sqlite 不兼容）"
  exit 1
fi
echo "✅ [GATE 1] Node.js ${NODE_VER} (>= 22.5 OK)"

# [2] 全量 JS/MJS 语法校验
SYNTAX_CNT=0
for f in \
  "$REPO_ROOT/sync_to_moyuwan.mjs" \
  "$REPO_ROOT/tools"/*.mjs \
  "$REPO_ROOT/tools/video_studio"/*.mjs \
  "$REPO_ROOT/tools/video_studio/tests"/*.mjs \
  "$REPO_ROOT/tools/moyuwan_plugins"/*.js; do
  [ -f "$f" ] || continue
  node --check "$f"
  SYNTAX_CNT=$((SYNTAX_CNT + 1))
done
echo "✅ [GATE 2] 全量 JS/MJS 语法通过（共 ${SYNTAX_CNT} 个文件）"

# [3] 前端路由闭环 + 内联脚本零缺失 + video_studio 零第三方 npm 依赖检查
node - "$REPO_ROOT/tools/video_studio" <<'EOF'
const fs = require('fs');
const path = require('path');
const base = process.argv[2];
const router = fs.readFileSync(path.join(base, 'videogen_router.mjs'), 'utf8');
const ui = fs.readFileSync(path.join(base, 'video_gen_ui.html'), 'utf8');

const uiRoutes = new Set([...ui.matchAll(/["'`](\/api\/videogen\/[a-zA-Z0-9_\/-]+)/g)].map(m => m[1]));
const routerRoutes = new Set([...router.matchAll(/["'`](\/api\/videogen\/[a-zA-Z0-9_\/-]+)/g)].map(m => m[1]));
const missing = [...uiRoutes].filter(r => !routerRoutes.has(r) && ![...routerRoutes].some(rr => r.startsWith(rr)));
if (missing.length) {
  console.error('❌ [GATE 3] 缺失路由:', missing);
  process.exit(1);
}

for (const f of fs.readdirSync(base).filter(x => x.endsWith('.mjs'))) {
  const txt = fs.readFileSync(path.join(base, f), 'utf8');
  for (const m of txt.matchAll(/^\s*import\s+[\s\S]*?from\s+["']([^"']+)["']/gm)) {
    const spec = m[1];
    if (!spec.startsWith('node:') && !spec.startsWith('./') && !spec.startsWith('../')) {
      console.error('❌ [GATE 3] 检测到外部 npm 依赖:', f, spec);
      process.exit(1);
    }
  }
}
console.log(`✅ [GATE 3] 前端 ${uiRoutes.size} 条 API 路由 100% 闭环，tools/video_studio 0 外部 npm 依赖`);
EOF

# [4] 隐私、敏感密钥、硬编码路径与禁止入库文件扫描
LEAKS="$(grep -rnE '/Users/zhishu|sk-[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{30,}' \
  "$REPO_ROOT/tools/video_studio" \
  "$REPO_ROOT/tools/moyuwan_plugins" \
  "$REPO_ROOT/tools/review_server.mjs" \
  "$REPO_ROOT/tools/review_ui" \
  "$REPO_ROOT/scripts/link_workspace.py" \
  "$REPO_ROOT/scripts/project_doctor.py" \
  --exclude='*.bak*' 2>/dev/null || true)"
if [ -n "$LEAKS" ]; then
  echo "❌ [GATE 4] 发现疑似硬编码个人路径或敏感密钥："
  echo "$LEAKS" | head -n 20
  exit 1
fi
for forbidden in \
  "tools/.videogen_provider_keys.json" \
  "tools/.videogen_export_config.json" \
  "tools/.zhipu_config.json" \
  "tools/.framethrower_config.json" \
  "tools/workspaces.json"; do
  if (cd "$REPO_ROOT" && git ls-files --error-unmatch "$forbidden" >/dev/null 2>&1); then
    echo "❌ [GATE 4] 敏感配置文件被 Git 跟踪：$forbidden"
    exit 1
  fi
done
echo "✅ [GATE 4] 隐私与密钥扫描 0 泄露，敏感配置全部处于 .gitignore 保护下"

# [5] 运行全部 3 套零依赖盲测/回归测试（20 项断言）
node "$REPO_ROOT/tools/video_studio/tests/blind_test_credits_and_duration.mjs" >/dev/null
echo "✅ [GATE 5A] 积分/时长/防假预估盲测 8/8 通过"
node "$REPO_ROOT/tools/video_studio/tests/blind_test_queue_concurrency_and_switch.mjs" >/dev/null
echo "✅ [GATE 5B] 独立并发/切排队/优先插队/3道安全锁盲测 6/6 通过"
node "$REPO_ROOT/tools/video_studio/tests/blind_test_unified_export.mjs" >/dev/null
echo "✅ [GATE 5C] 桌面 APFS 零空间克隆/旧版备份/自动追加盲测 6/6 通过"

# [6] 若指定 --moyuwan，同步校验 moyuwanwww v1.3.0 完整性与隐私隔离
if [ -n "$MOYUWAN_DIR" ]; then
  for req in \
    "electron/main.mjs" \
    "electron/multi-project-bridge.mjs" \
    "electron/project-storage.mjs" \
    "electron/workspace-hot-sync.mjs" \
    "dist/perf-smooth.js" \
    "dist/hot-sync-ui.js" \
    "dist/image-context-copy.js" \
    "dist/review-studio-shell.js" \
    "dist/ui-template-tab.js" \
    "dist/variant-outfit-tab.js" \
    "dist/video-review-assist.js" \
    "dist/chapter-grid-picker.js" \
    "dist/smart-template-relay.js"; do
    if [ ! -f "$MOYUWAN_DIR/$req" ]; then
      echo "❌ [GATE 6] moyuwanwww 缺失关键文件：$req"
      exit 1
    fi
    node --check "$MOYUWAN_DIR/$req"
  done
  if ! grep -q "/providers/proxy-http" "$MOYUWAN_DIR/electron/multi-project-bridge.mjs"; then
    echo "❌ [GATE 6] moyuwanwww 缺失 /providers/proxy-http 本地密钥代理桥"
    exit 1
  fi
  if [ -d "$MOYUWAN_DIR/data" ] || [ -d "$MOYUWAN_DIR/resources/cli" ]; then
    echo "❌ [GATE 6] moyuwanwww 不应包含个人 data/ 或官方二进制 resources/cli"
    exit 1
  fi
  MYW_LEAKS="$(grep -rnE '/Users/zhishu|sk-[A-Za-z0-9]{20,}' "$MOYUWAN_DIR/electron" "$MOYUWAN_DIR/dist" --exclude='assets/*' 2>/dev/null || true)"
  if [ -n "$MYW_LEAKS" ]; then
    echo "❌ [GATE 6] moyuwanwww 发现隐私泄露：$MYW_LEAKS"
    exit 1
  fi
  echo "✅ [GATE 6] moyuwanwww v1.3.0 全量 13 核心文件语法 + 代理桥 + 隐私隔离通过"
fi

echo "============================================================"
echo "  🎉 ALL RELEASE PREFLIGHT GATES PASSED 100%!"
echo "============================================================"
