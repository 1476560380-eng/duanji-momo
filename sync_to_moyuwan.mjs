#!/usr/bin/env node
/**
 * 将本工作区 03_分镜成品/ 中的分镜文档 (.md / .txt)
 * 与 04_资产与参考图/出卡结果.md 中的素材卡提示词
 * 同步写入 墨鱼丸工作台.app 的目标剧目。
 *
 * 用法：
 *   node sync_to_moyuwan.mjs                   # 同步 03_分镜成品/ 下全部 .md/.txt 到当前激活剧目
 *   node sync_to_moyuwan.mjs 第01集.md         # 仅同步指定文件
 *   node sync_to_moyuwan.mjs --dry-run         # 仅预览解析结果，不写入磁盘
 *   node sync_to_moyuwan.mjs --drama "剧名"     # 指定目标剧目（推荐测试时指定独立剧名）
 */

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const APP_ROOT = "/Users/zhishu/Desktop/墨鱼丸工作台.app/Contents/Resources/app";
const DATA_DIR = path.join(APP_ROOT, "data");
const LIBRARY_FILE = path.join(DATA_DIR, "drama-library.json");
const STORYBOARD_DIR = path.join(__dirname, "03_分镜成品");
const ASSET_CARDS_FILE = path.join(__dirname, "04_资产与参考图", "出卡结果.md");

function loadAssetCardPrompts(filePath) {
  const map = new Map();
  if (!fs.existsSync(filePath)) return map;
  const text = fs.readFileSync(filePath, "utf8");
  const blocks = text.split(/(?=^###\s+)/m);
  for (const blk of blocks) {
    const h = blk.match(/^###\s+[^·\n]+·\s*(.+?)\s*$/m);
    if (!h) continue;
    const name = h[1].trim();
    const descM = blk.match(/^中文简述：(.+)$/m);
    const promptM = blk.match(/```(?:text)?\s*\r?\n([\s\S]*?)\r?\n```/);
    if (promptM) {
      map.set(name, {
        description: descM ? descM[1].trim() : "",
        prompt: promptM[1].trim(),
      });
    }
  }
  return map;
}

const { appendImportedStoryboards } = await import(
  path.join(APP_ROOT, "electron/storyboard-asset-pipeline.mjs")
);
const { normalizeHeadings, stripSegmentNotes } = await import(
  path.join(__dirname, "scripts", "normalize_headings.mjs")
);
const { readProject, writeProject } = await import(
  path.join(APP_ROOT, "electron/project-storage.mjs")
);
const { removeStoryboardDocuments } = await import(
  path.join(APP_ROOT, "electron/storyboard-removal.mjs")
);
const { organizeDocuments, groupChapters } = await import(
  path.join(APP_ROOT, "electron/chapters.mjs")
);
const { captureStoryboardSource } = await import(
  path.join(APP_ROOT, "electron/storyboard-source.mjs")
);

function isAppRunning() {
  try {
    const out = execSync('pgrep -f "墨鱼丸工作台.app/Contents/MacOS/Electron"', {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const args = { dryRun: false, force: false, drama: null, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--force") args.force = true;
    else if (a === "--drama" && argv[i + 1]) args.drama = argv[++i];
    else args.files.push(a);
  }
  return args;
}

function collectFiles(targets) {
  const cleanTargets = targets.filter((t) => typeof t === "string" && t.trim().length > 0);
  if (cleanTargets.length > 0) {
    return cleanTargets.map((t) => {
      const p = path.isAbsolute(t) ? t : path.join(STORYBOARD_DIR, t);
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
        throw new Error(`找不到指定文件: ${p}`);
      }
      return p;
    });
  }
  if (!fs.existsSync(STORYBOARD_DIR)) {
    throw new Error(`找不到分镜目录: ${STORYBOARD_DIR}`);
  }
  return fs
    .readdirSync(STORYBOARD_DIR)
    .filter((f) => /\.(md|txt|markdown)$/i.test(f) && !f.startsWith(".") && !f.startsWith("_") && f.toLowerCase() !== "readme.md")
    .map((f) => path.join(STORYBOARD_DIR, f))
    .filter((p) => fs.statSync(p).isFile())
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
}

function writeAtomic(filePath, dataObj) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(dataObj), "utf8");
  fs.renameSync(tmp, filePath);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.dryRun && !args.force && isAppRunning()) {
    console.error(
      "❌ 检测到「墨鱼丸工作台」正在运行！\n" +
        "   为避免软件退出时用内存覆盖磁盘数据，请先退出墨鱼丸后再运行本脚本（或加 --dry-run 预览）。"
    );
    process.exit(1);
  }

  if (!fs.existsSync(LIBRARY_FILE)) throw new Error(`找不到剧目索引文件: ${LIBRARY_FILE}`);
  const library = JSON.parse(fs.readFileSync(LIBRARY_FILE, "utf8"));
  const targetDrama = args.drama
    ? library.dramas.find((d) => d.id === args.drama || d.name === args.drama)
    : library.dramas.find((d) => d.id === library.activeId) || library.dramas[0];
  if (!targetDrama) throw new Error(`未找到目标剧目: ${args.drama || library.activeId}`);

  const dramaDir = path.join(DATA_DIR, "dramas", targetDrama.id);
  const projectFile = path.join(dramaDir, "project.json");
  if (!fs.existsSync(projectFile)) throw new Error(`找不到剧目数据文件: ${projectFile}`);

  const files = collectFiles(args.files);
  if (files.length === 0) {
    console.log(`ℹ️ ${STORYBOARD_DIR} 中暂无可同步的 .md / .txt 分镜文件（目标剧目：${targetDrama.name}）。`);
    return;
  }

  let state = await readProject(projectFile);
  state.documents ||= [];
  state.videos ||= [];

  const incoming = files.map((fp) => ({
    fp,
    name: path.basename(fp),
    content: stripSegmentNotes(
      normalizeHeadings(fs.readFileSync(fp, "utf8"), path.basename(fp)).text
    ).text,
  }));

  const stripOuterSixAndFence = (segText) =>
    segText.replace(
      /(^#{2,6}[ \t]*[^\n]*第\s*\d+\s*段[^\n]*\n)(?:(?!^#{1,6}[ \t]).*\r?\n)*?```(?:text)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gm,
      "$1\n$2"
    );
  const legacyStripOuterSixAndFence = (segText) =>
    segText.replace(
      /(^#{1,6}[ \t]*第[^\n]+\n)[\s\S]*?```(?:text)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gm,
      "$1\n$2"
    );

  const existingByName = new Map();
  for (const d of state.documents) {
    if (!d.manualStoryboard && !d.sourceOwnerId) existingByName.set(d.name, d);
  }
  const replaceIds = [];
  const toImport = [];
  const unchanged = [];
  for (const item of incoming) {
    const old = existingByName.get(item.name);
    const oldSource = old?.sourceSnapshot?.content ?? old?.content;
    const cleanedItem = stripOuterSixAndFence(item.content);
    const legacyCleaned = legacyStripOuterSixAndFence(item.content);
    const expectedSegCount = (item.content.match(/^#{2,6}[ \t]*[^\n]*第\s*\d+\s*段[^\n]*/gm) || []).length;
    const oldVideoCount = old ? (state.videos || []).filter((v) => v.docId === old.id).length : 0;
    const segCountOk = expectedSegCount === 0 || oldVideoCount === expectedSegCount;
    if (
      old &&
      segCountOk &&
      (oldSource === cleanedItem ||
        old.content === cleanedItem ||
        oldSource === legacyCleaned ||
        old.content === legacyCleaned)
    ) {
      unchanged.push(item.name);
      continue;
    }
    if (old) replaceIds.push(old.id);
    toImport.push(item);
  }

  const nowIso = new Date().toISOString();
  let nextState = state;
  let added = [];

  if (toImport.length > 0) {
    if (replaceIds.length) state = removeStoryboardDocuments(state, replaceIds);

    const raw = toImport.map((item) => {
      const id = randomUUID();
      const dir = path.join(dramaDir, "documents", id);
      const originalPath = path.join(dir, item.name);
      if (!args.dryRun) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(originalPath, item.content, "utf8");
      }
      return { id, name: item.name, content: item.content, originalPath };
    });
    const newDocs = organizeDocuments(raw).map((d) =>
      captureStoryboardSource({ ...d, importedAt: nowIso })
    );
    const res = appendImportedStoryboards(state, newDocs);
    nextState = res.state;
    added = res.added;

    const addedDocIds = new Set(added.map((d) => d.id));
    for (const v of nextState.videos || []) {
      if (!addedDocIds.has(v.docId) || typeof v.content !== "string") continue;
      const m = v.content.match(/```(?:text)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
      if (m) v.content = m[1].trim();
    }
    for (const d of nextState.documents || []) {
      if (!addedDocIds.has(d.id)) continue;
      if (typeof d.content === "string") d.content = stripOuterSixAndFence(d.content);
      if (d.sourceSnapshot && typeof d.sourceSnapshot.content === "string") {
        d.sourceSnapshot.content = stripOuterSixAndFence(d.sourceSnapshot.content);
      }
    }
  }

  const assetCards = loadAssetCardPrompts(ASSET_CARDS_FILE);
  let assetsUpdated = 0;
  for (const a of nextState.assets || []) {
    if (a.locked) continue;
    const card = assetCards.get(a.name);
    if (!card) continue;
    let changed = false;
    if (card.prompt && a.prompt !== card.prompt) {
      a.prompt = card.prompt;
      changed = true;
    }
    if (card.description && a.description !== card.description) {
      a.description = card.description;
      changed = true;
    }
    if (changed) assetsUpdated++;
  }

  if (toImport.length === 0 && assetsUpdated === 0) {
    console.log("ℹ️ 所有分镜与资产提示词均已是最新，无需重复写入。");
    return;
  }

  const chapters = groupChapters(nextState.documents || [], nextState.videos || []);
  const summary = {
    drama: `${targetDrama.name} (${targetDrama.id})`,
    新导入: added.map((d) => d.name),
    替换旧版: replaceIds.length,
    未变化跳过: unchanged,
    回填资产提示词: assetsUpdated,
    totalDocuments: (nextState.documents || []).length,
    totalChapters: chapters.length,
    totalVideos: (nextState.videos || []).length,
    totalAssets: (nextState.assets || []).length,
  };

  if (args.dryRun) {
    console.log("🔍 [Dry Run] 解析预览结果（未写入磁盘）：");
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const backupDir = path.join(dramaDir, "sync-backups", nowIso.replace(/[:.]/g, "-"));
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(projectFile, path.join(backupDir, "project.json"));
  const partsDir = path.join(dramaDir, "project-parts");
  if (fs.existsSync(partsDir)) {
    fs.cpSync(partsDir, path.join(backupDir, "project-parts"), { recursive: true });
  }

  await writeProject(projectFile, nextState);

  const nextLibrary = {
    ...library,
    dramas: library.dramas.map((d) =>
      d.id === targetDrama.id
        ? {
            ...d,
            updatedAt: nowIso,
            documentCount: summary.totalDocuments,
            chapterCount: summary.totalChapters,
            videoCount: summary.totalVideos,
            assetCount: summary.totalAssets,
          }
        : d
    ),
  };
  writeAtomic(LIBRARY_FILE, nextLibrary);

  console.log("✅ 已成功同步写入墨鱼丸工作台！");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("❌ 同步失败：", err?.message || err);
  process.exit(1);
});
