#!/usr/bin/env node
/**
 * 导演对标审片台 · 独立版本管理与一键回滚工具
 * - 代码级回滚：仅备份/恢复 tools/ 审片台代码与启动器，绝不碰用户的剧本、分镜、批注和视频素材；
 * - 命令行兜底（即便某次改版导致网页打不开，也能 1 秒救回）：
 *     node tools/version_manager.mjs list
 *     node tools/version_manager.mjs snapshot v1.2.0 "版本说明"
 *     node tools/version_manager.mjs rollback v1.2.0
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const TOOLS_DIR = __dirname;
export const VERSIONS_DIR = path.join(TOOLS_DIR, ".versions");
export const MANIFEST_FILE = path.join(VERSIONS_DIR, "manifest.json");
export const VERSION_FILE = path.join(TOOLS_DIR, "REVIEW_VERSION");

const TRACKED_FILES = [
  "tools/REVIEW_VERSION",
  "tools/workspace_context.mjs",
  "tools/moyuwan_adapter.mjs",
  "tools/review_server.mjs",
  "tools/framethrower_client.mjs",
  "tools/creation_studio.mjs",
  "tools/adaptation_engine.mjs",
  "tools/novel_studio.mjs",
  "tools/methodology_library.mjs",
  "tools/ROUTE3_DUAL_DECK_SPEC.md",
  "tools/methodology_kb/01_savethecat_beats.md",
  "tools/methodology_kb/02_studiobinder_blocking_shots.md",
  "tools/methodology_kb/03_scriptshadow_redflags.md",
  "tools/methodology_kb/04_localization_comedy_guide.md",
  "tools/methodology_kb/05_skill_succession.md",
  "tools/methodology_kb/06_skill_sitcom_comedy.md",
  "tools/methodology_kb/07_skill_chinese_practice.md",
  "tools/methodology_kb/08_skill_dialogue.md",
  "tools/methodology_kb/09_skill_scene_craft.md",
  "tools/methodology_kb/10_skill_story_structure.md",
  "tools/methodology_kb/11_skill_character_conflict.md",
  "tools/methodology_kb/12_skill_korean_french.md",
  "tools/review_ui/index.html",
  "tools/review_ui/styles.css",
  "tools/review_ui/app.js",
  "tools/review_ui/creation.css",
  "tools/review_ui/creation.js",
  "tools/review_ui/remix_v22.js",
  "tools/review_ui/dual_deck_v22.js",
  "tools/review_ui/framethrower_drawer.css",
  "tools/review_ui/framethrower_drawer.js",
  "tools/review_ui/director_chat_panel.css",
  "tools/review_ui/director_chat_panel.js",
  "tools/review_ui/novel_studio.css",
  "tools/review_ui/novel_studio.js",
  "tools/agy_watchdog.sh",
  "tools/MOYUWAN_MIGRATION_PLAN.md",
  "sync_to_moyuwan.mjs",
  "一键打开审片台.command",
  "一键同步到墨鱼丸.command",
];

function ensureDirs() {
  fs.mkdirSync(VERSIONS_DIR, { recursive: true });
}

export function getCurrentToolVersion() {
  if (fs.existsSync(VERSION_FILE)) {
    return fs.readFileSync(VERSION_FILE, "utf8").trim() || "v1.0.0";
  }
  return "v1.0.0";
}

export function loadToolManifest() {
  ensureDirs();
  if (fs.existsSync(MANIFEST_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(MANIFEST_FILE, "utf8"));
    } catch {}
  }
  return { currentVersion: getCurrentToolVersion(), versions: [] };
}

function saveToolManifest(m) {
  ensureDirs();
  fs.writeFileSync(MANIFEST_FILE, JSON.stringify(m, null, 2), "utf8");
}

function safeTag(ver) {
  return String(ver || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function createToolSnapshot(versionTag, note = "") {
  ensureDirs();
  const ver = safeTag(versionTag || `v1.0.0-${Date.now()}`);
  const snapDir = path.join(VERSIONS_DIR, ver);
  fs.mkdirSync(snapDir, { recursive: true });

  // Update REVIEW_VERSION first so snapshot matches tag
  fs.writeFileSync(VERSION_FILE, `${ver}\n`, "utf8");

  const copied = [];
  for (const rel of TRACKED_FILES) {
    const src = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(snapDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied.push(rel);
  }

  const manifest = loadToolManifest();
  const entry = {
    version: ver,
    note: note || "手动保存审片台版本快照",
    createdAt: new Date().toISOString(),
    fileCount: copied.length,
    files: copied,
  };
  manifest.versions = [entry, ...manifest.versions.filter((v) => v.version !== ver)];
  manifest.currentVersion = ver;
  saveToolManifest(manifest);
  return entry;
}

export function rollbackToolVersion(targetVersion) {
  const manifest = loadToolManifest();
  const ver = safeTag(targetVersion);
  const snapDir = path.join(VERSIONS_DIR, ver);
  if (!fs.existsSync(snapDir)) {
    throw new Error(`找不到目标版本快照: ${ver}`);
  }

  // Always save an automatic safety backup of current files before overwriting!
  const curVer = getCurrentToolVersion();
  const safetyTag = `backup-before-rollback-${Date.now()}`;
  const safetyDir = path.join(VERSIONS_DIR, safetyTag);
  fs.mkdirSync(safetyDir, { recursive: true });
  const backed = [];
  for (const rel of TRACKED_FILES) {
    const src = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(safetyDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    backed.push(rel);
  }

  // Restore target snapshot files (preserving executable permissions)
  const restored = [];
  for (const rel of TRACKED_FILES) {
    const src = path.join(snapDir, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(REPO_ROOT, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    try {
      fs.chmodSync(dst, fs.statSync(src).mode);
    } catch {}
    restored.push(rel);
  }

  manifest.versions.unshift({
    version: safetyTag,
    note: `回滚到 ${ver} 前的自动安全备份（原版本 ${curVer}）`,
    createdAt: new Date().toISOString(),
    fileCount: backed.length,
    files: backed,
    isAutoBackup: true,
  });
  manifest.currentVersion = ver;
  saveToolManifest(manifest);
  return { restoredVersion: ver, safetyBackup: safetyTag, restoredFiles: restored };
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, arg1, ...rest] = process.argv.slice(2);
  if (cmd === "list") {
    const m = loadToolManifest();
    console.log(`当前审片台版本: ${getCurrentToolVersion()}`);
    for (const v of m.versions) {
      console.log(`  - ${v.version}  (${v.createdAt})  ${v.note}`);
    }
  } else if (cmd === "snapshot") {
    const ver = arg1 || getCurrentToolVersion();
    const note = rest.join(" ") || "CLI 手动快照";
    const res = createToolSnapshot(ver, note);
    console.log(`✅ 已创建审片台代码快照: ${res.version} (${res.fileCount} 个文件)`);
  } else if (cmd === "rollback") {
    if (!arg1) {
      console.error("用法: node tools/version_manager.mjs rollback <版本号>");
      process.exit(1);
    }
    const res = rollbackToolVersion(arg1);
    console.log(`✅ 已回滚审片台到 ${res.restoredVersion}（原状态已自动备份至 ${res.safetyBackup}）`);
    console.log("ℹ️ 若改动涉及后端，请重启审片台服务后刷新浏览器。");
  } else {
    console.log("用法:\n  node tools/version_manager.mjs list\n  node tools/version_manager.mjs snapshot <版本号> [说明]\n  node tools/version_manager.mjs rollback <版本号>");
  }
}
