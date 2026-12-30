import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const MIN_VALID_VIDEO_BYTES = 10 * 1024; // 10 KB — 过滤空文件/损坏半截文件
const MANIFEST_FILENAME = ".unified-sync-manifest.json";
const BACKUP_DIRNAME = "_旧版备份";

/**
 * 从任意命名格式提取标准 <章>-<段> 键：
 *  - "7-1.mp4" / "15-1-2.mp4" -> { chapterNum: 7, segNum: 1, key: "7-1" }
 *  - "第2章 · 视频01 · 第01段.mp4" -> { chapterNum: 2, segNum: 1, key: "2-1" }
 */
export function parseVideoChapterSeg(filename = "") {
  const base = path.basename(String(filename || ""));
  if (!base || base.startsWith(".") || !/\.(mp4|mov|webm|mkv|m4v)$/i.test(base)) {
    return null;
  }
  let m = /^(\d+)-(\d+)(?:-\d+)?\.(mp4|mov|webm|mkv|m4v)$/i.exec(base);
  if (m) {
    const chapterNum = Number(m[1]);
    const segNum = Number(m[2]);
    if (chapterNum > 0 && segNum > 0) {
      return { chapterNum, segNum, key: `${chapterNum}-${segNum}`, ext: `.${m[3].toLowerCase()}` };
    }
  }
  m = /^第\s*(\d+)\s*章\s*·\s*视频\s*0*(\d+)\s*·\s*第\s*0*(\d+)\s*段.*\.(mp4|mov|webm|mkv|m4v)$/i.exec(base);
  if (m) {
    const chapterNum = Number(m[1]);
    const segNum = Number(m[3] || m[2]);
    if (chapterNum > 0 && segNum > 0) {
      return { chapterNum, segNum, key: `${chapterNum}-${segNum}`, ext: `.${m[4].toLowerCase()}` };
    }
  }
  return null;
}

/**
 * 快速文件内容指纹（仅采样头部 64KB + 尾部 64KB + 文件大小，耗时 < 0.3ms）
 * 用于判断桌面已有文件与源文件是否内容完全一致，避免重复备份或重复写入。
 */
export function computeFastVideoFingerprint(filePath) {
  const st = fs.statSync(filePath);
  const hash = crypto.createHash("sha256");
  hash.update(String(st.size));
  const sampleLen = Math.min(65536, st.size);
  const fd = fs.openSync(filePath, "r");
  try {
    const headBuf = Buffer.alloc(sampleLen);
    fs.readSync(fd, headBuf, 0, sampleLen, 0);
    hash.update(headBuf);
    if (st.size > sampleLen) {
      const tailLen = Math.min(65536, st.size - sampleLen);
      const tailBuf = Buffer.alloc(tailLen);
      fs.readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
      hash.update(tailBuf);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { size: st.size, mtimeMs: st.mtimeMs, fp: hash.digest("hex").slice(0, 24) };
}

/**
 * macOS APFS 原生写时复制克隆 + 原子重命名：
 *  - 同盘 0 额外硬盘空间、0 内存常驻
 *  - 先写临时文件再校验字节数并原子 rename，绝不出现半截损坏文件
 *  - 跨盘自动平滑回退 fs.copyFileSync
 */
export function apfsCloneAtomic(srcPath, destPath) {
  if (!srcPath || !fs.existsSync(srcPath)) {
    throw new Error(`源文件不存在: ${srcPath}`);
  }
  const srcStat = fs.statSync(srcPath);
  if (srcStat.size < MIN_VALID_VIDEO_BYTES) {
    throw new Error(`源文件过小疑似损坏 (${srcStat.size} bytes): ${srcPath}`);
  }
  const destDir = path.dirname(destPath);
  fs.mkdirSync(destDir, { recursive: true });

  const rand = crypto.randomBytes(4).toString("hex");
  const tmpPath = path.join(destDir, `.tmp_${process.pid}_${rand}_${path.basename(destPath)}`);
  let usedClone = false;

  try {
    if (process.platform === "darwin") {
      try {
        execFileSync("cp", ["-c", srcPath, tmpPath], { stdio: "pipe", timeout: 30000 });
        usedClone = true;
      } catch {
        // 跨卷或非 APFS 自动安全回退普通拷贝
        if (fs.existsSync(tmpPath)) {
          try { fs.unlinkSync(tmpPath); } catch {}
        }
        fs.copyFileSync(srcPath, tmpPath);
      }
    } else {
      fs.copyFileSync(srcPath, tmpPath);
    }

    const tmpStat = fs.statSync(tmpPath);
    if (tmpStat.size !== srcStat.size) {
      throw new Error(`写入校验失败: 期望 ${srcStat.size} bytes, 实际 ${tmpStat.size} bytes`);
    }
    fs.renameSync(tmpPath, destPath);
    return { size: srcStat.size, mtimeMs: srcStat.mtimeMs, usedClone };
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    throw err;
  }
}

function formatBackupStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * 覆盖已有文件前，原子移入同目录 `_旧版备份/`（同盘 rename，0 额外空间，绝不丢旧片）
 */
export function backupExistingClip(destPath, backupDir) {
  if (!fs.existsSync(destPath)) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const ext = path.extname(destPath) || ".mp4";
  const stem = path.basename(destPath, ext);
  const stamp = formatBackupStamp();
  let candidate = path.join(backupDir, `${stem}_${stamp}${ext}`);
  let seq = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(backupDir, `${stem}_${stamp}_${seq}${ext}`);
    seq++;
  }
  fs.renameSync(destPath, candidate);
  return candidate;
}

export function sanitizeDesktopFolderName(rawName = "未命名剧目") {
  const cleaned = String(rawName || "未命名剧目")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim()
    .replace(/\.+$/, "");
  return `${cleaned || "未命名剧目"}_视频原件总汇`;
}

export function getDefaultUnifiedExportDir(dramaTitle = "未命名剧目", desktopRoot = "") {
  const base = desktopRoot || path.join(os.homedir(), "Desktop");
  return path.join(base, sanitizeDesktopFolderName(dramaTitle));
}

function readManifest(targetDir) {
  const fp = path.join(targetDir, MANIFEST_FILENAME);
  if (!fs.existsSync(fp)) return { version: 1, entries: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8")) || {};
    return {
      version: 1,
      updatedAt: parsed.updatedAt || "",
      entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
    };
  } catch {
    return { version: 1, entries: {} };
  }
}

function writeManifestAtomic(targetDir, manifest) {
  const fp = path.join(targetDir, MANIFEST_FILENAME);
  const tmp = `${fp}.tmp.${process.pid}.${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ ...manifest, updatedAt: new Date().toISOString() }, null, 2), "utf8");
    fs.renameSync(tmp, fp);
  } catch {
    if (fs.existsSync(tmp)) {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
}

/**
 * 扫描单个只读目录并按 <章>-<段> 归集（同段取最新 mtime 的合法视频）
 */
function scanReadOnlyVideoDir(dirPath, sourceTag) {
  const map = new Map();
  if (!dirPath || !fs.existsSync(dirPath)) return map;
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return map;
  }
  for (const fname of entries) {
    const parsed = parseVideoChapterSeg(fname);
    if (!parsed) continue;
    const absPath = path.join(dirPath, fname);
    try {
      const st = fs.statSync(absPath);
      if (!st.isFile() || st.size < MIN_VALID_VIDEO_BYTES) continue;
      const prev = map.get(parsed.key);
      if (!prev || st.mtimeMs > prev.mtimeMs) {
        map.set(parsed.key, {
          chapterNum: parsed.chapterNum,
          segNum: parsed.segNum,
          key: parsed.key,
          ext: parsed.ext || ".mp4",
          srcPath: absPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
          source: sourceTag,
        });
      }
    } catch {}
  }
  return map;
}

/**
 * 汇总全剧所有只读来源（绝不修改任何源目录！），并按严格优先级去重：
 *   1. studio_marked   (审片台明确标记的成片版本)
 *   2. studio_active   (审片台 generated-videos/ 当前生效版本)
 *   3. moyuwan_marked  (桌面 墨鱼丸已标记视频/<剧名>/ 定稿)
 *   4. moyuwan_orig    (墨鱼丸 dramas/<id>/视频原件/)
 *   5. moyuwan_media   (SQLite/墨鱼丸 media/ 当前生效版本，自动补齐第5~6章等)
 */
export function collectUnifiedVideoCandidates({
  studioMarkedClips = [],
  studioActiveClips = [],
  moyuwanMarkedDir = "",
  moyuwanOrigDir = "",
  studioGeneratedDir = "",
  moyuwanMediaClips = [],
} = {}) {
  const chosen = new Map();

  const register = (item, priority) => {
    if (!item || !item.srcPath || !item.chapterNum || !item.segNum) return;
    if (!fs.existsSync(item.srcPath)) return;
    let st;
    try {
      st = fs.statSync(item.srcPath);
    } catch {
      return;
    }
    if (!st.isFile() || st.size < MIN_VALID_VIDEO_BYTES) return;
    const key = `${Number(item.chapterNum)}-${Number(item.segNum)}`;
    const prev = chosen.get(key);
    if (!prev || priority < prev.priority) {
      chosen.set(key, {
        chapterNum: Number(item.chapterNum),
        segNum: Number(item.segNum),
        key,
        ext: (path.extname(item.srcPath) || ".mp4").toLowerCase(),
        srcPath: item.srcPath,
        size: st.size,
        mtimeMs: st.mtimeMs,
        source: item.source || "unknown",
        priority,
      });
    }
  };

  // Priority 1: 审片台显式已标记成片
  for (const c of studioMarkedClips) register({ ...c, source: "studio_marked" }, 1);
  // Priority 2: 审片台生成的当前激活成片
  for (const c of studioActiveClips) register({ ...c, source: "studio_active" }, 2);
  // Priority 2.5: 审片台 generated-videos/ 目录兜底（防止尚未进表的新片漏掉）
  for (const c of scanReadOnlyVideoDir(studioGeneratedDir, "studio_generated").values()) {
    register(c, 2.5);
  }
  // Priority 3: 墨鱼丸已标记视频目录（尊重用户此前在墨鱼丸里亲自标记的定稿如 3-11）
  for (const c of scanReadOnlyVideoDir(moyuwanMarkedDir, "moyuwan_marked").values()) {
    register(c, 3);
  }
  // Priority 4: 墨鱼丸 视频原件 目录
  for (const c of scanReadOnlyVideoDir(moyuwanOrigDir, "moyuwan_orig").values()) {
    register(c, 4);
  }
  // Priority 5: 墨鱼丸 media/ 底库（补齐第5、6章等未导出的已完成片段）
  for (const c of moyuwanMediaClips) register({ ...c, source: "moyuwan_media" }, 5);

  return [...chosen.values()].sort((a, b) =>
    a.chapterNum !== b.chapterNum ? a.chapterNum - b.chapterNum : a.segNum - b.segNum
  );
}

/**
 * 方案 A 自动追加钩子（视频刚生成完成时调用）：
 *  - 若桌面总汇文件夹中尚无 `<章>-<段>.mp4`，1ms 内用 APFS `cp -c` 原子写入
 *  - 若桌面已有同名旧文件，绝不静默覆盖（保护正在剪映剪辑的工程和已选定老片）
 */
export function appendSingleClipIfAbsent({
  targetDir,
  chapterNum,
  segNum,
  srcPath,
  source = "studio_auto",
} = {}) {
  const ch = Number(chapterNum);
  const sg = Number(segNum);
  if (!targetDir || !ch || !sg || !srcPath || !fs.existsSync(srcPath)) {
    return { ok: false, status: "invalid_args" };
  }
  const srcStat = fs.statSync(srcPath);
  if (srcStat.size < MIN_VALID_VIDEO_BYTES) {
    return { ok: false, status: "invalid_size", size: srcStat.size };
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const ext = (path.extname(srcPath) || ".mp4").toLowerCase();
  const filename = `${ch}-${sg}${ext}`;
  const destPath = path.join(targetDir, filename);

  if (fs.existsSync(destPath)) {
    return { ok: true, status: "exists_kept", filename, destPath };
  }

  const res = apfsCloneAtomic(srcPath, destPath);
  const fp = computeFastVideoFingerprint(srcPath);
  const manifest = readManifest(targetDir);
  manifest.entries[filename] = {
    chapterNum: ch,
    segNum: sg,
    srcPath,
    srcSize: fp.size,
    srcMtimeMs: fp.mtimeMs,
    fingerprint: fp.fp,
    source,
    usedClone: res.usedClone,
    syncedAt: new Date().toISOString(),
  };
  writeManifestAtomic(targetDir, manifest);
  return { ok: true, status: "added", filename, destPath, usedClone: res.usedClone, size: res.size };
}

/**
 * 全量/增量同步到桌面总汇文件夹：
 *  - 全部采用 APFS `cp -c` 0 额外空间 + 原子改名
 *  - 已有同名文件若内容相同则跳过；若内容已更新且 overwriteChanged=true，则先把旧片移进 `_旧版备份/` 再替换
 */
export function syncUnifiedDesktopFolder({
  targetDir,
  candidates = [],
  overwriteChanged = true,
} = {}) {
  if (!targetDir) throw new Error("缺少目标汇总文件夹路径 targetDir");
  fs.mkdirSync(targetDir, { recursive: true });

  const backupDir = path.join(targetDir, BACKUP_DIRNAME);
  const manifest = readManifest(targetDir);

  let added = 0;
  let updated = 0;
  let backedUp = 0;
  let unchanged = 0;
  let keptExisting = 0;
  let clonedCount = 0;
  const errors = [];
  const sourceStats = {};
  const chapterSet = new Set();

  for (const item of candidates) {
    const filename = `${item.chapterNum}-${item.segNum}${item.ext || ".mp4"}`;
    const destPath = path.join(targetDir, filename);
    chapterSet.add(item.chapterNum);
    sourceStats[item.source] = (sourceStats[item.source] || 0) + 1;

    try {
      const srcFp = computeFastVideoFingerprint(item.srcPath);
      if (!fs.existsSync(destPath)) {
        const res = apfsCloneAtomic(item.srcPath, destPath);
        if (res.usedClone) clonedCount++;
        manifest.entries[filename] = {
          chapterNum: item.chapterNum,
          segNum: item.segNum,
          srcPath: item.srcPath,
          srcSize: srcFp.size,
          srcMtimeMs: srcFp.mtimeMs,
          fingerprint: srcFp.fp,
          source: item.source,
          usedClone: res.usedClone,
          syncedAt: new Date().toISOString(),
        };
        added++;
        continue;
      }

      // 桌面已存在同名文件 -> 判断是否完全一致
      const dstStat = fs.statSync(destPath);
      const prevEntry = manifest.entries[filename];
      let isSame = false;
      if (dstStat.size === srcFp.size) {
        if (
          prevEntry &&
          prevEntry.srcPath === item.srcPath &&
          prevEntry.srcSize === srcFp.size &&
          Math.abs((prevEntry.srcMtimeMs || 0) - srcFp.mtimeMs) < 2
        ) {
          isSame = true;
        } else {
          const dstFp = computeFastVideoFingerprint(destPath);
          if (dstFp.fp === srcFp.fp) {
            isSame = true;
          }
        }
      }

      if (isSame) {
        manifest.entries[filename] = {
          ...(prevEntry || {}),
          chapterNum: item.chapterNum,
          segNum: item.segNum,
          srcPath: item.srcPath,
          srcSize: srcFp.size,
          srcMtimeMs: srcFp.mtimeMs,
          fingerprint: srcFp.fp,
          source: item.source,
          syncedAt: prevEntry?.syncedAt || new Date().toISOString(),
        };
        unchanged++;
        continue;
      }

      if (!overwriteChanged) {
        keptExisting++;
        continue;
      }

      // 内容不同且允许覆盖 -> 先把旧文件移入 _旧版备份/ 再原子写入新版
      const backupPath = backupExistingClip(destPath, backupDir);
      if (backupPath) backedUp++;
      const res = apfsCloneAtomic(item.srcPath, destPath);
      if (res.usedClone) clonedCount++;
      manifest.entries[filename] = {
        chapterNum: item.chapterNum,
        segNum: item.segNum,
        srcPath: item.srcPath,
        srcSize: srcFp.size,
        srcMtimeMs: srcFp.mtimeMs,
        fingerprint: srcFp.fp,
        source: item.source,
        usedClone: res.usedClone,
        syncedAt: new Date().toISOString(),
      };
      updated++;
    } catch (err) {
      errors.push({ filename, error: err?.message || String(err) });
    }
  }

  writeManifestAtomic(targetDir, manifest);
  const summary = inspectUnifiedExportFolder(targetDir);

  return {
    ok: errors.length === 0,
    targetDir,
    totalCandidates: candidates.length,
    totalClipsOnDisk: summary.fileCount,
    backupCount: summary.backupCount,
    added,
    updated,
    backedUp,
    unchanged,
    keptExisting,
    clonedCount,
    chaptersCovered: [...chapterSet].sort((a, b) => a - b),
    sourceStats,
    errors,
  };
}

export function inspectUnifiedExportFolder(targetDir) {
  const exists = Boolean(targetDir && fs.existsSync(targetDir));
  let fileCount = 0;
  let backupCount = 0;
  let updatedAt = "";

  if (exists) {
    try {
      fileCount = fs
        .readdirSync(targetDir)
        .filter((f) => !f.startsWith(".") && /\.(mp4|mov|webm|mkv|m4v)$/i.test(f)).length;
    } catch {}
    const backupDir = path.join(targetDir, BACKUP_DIRNAME);
    if (fs.existsSync(backupDir)) {
      try {
        backupCount = fs
          .readdirSync(backupDir)
          .filter((f) => !f.startsWith(".") && /\.(mp4|mov|webm|mkv|m4v)$/i.test(f)).length;
      } catch {}
    }
    const mf = readManifest(targetDir);
    updatedAt = mf.updatedAt || "";
  }

  return {
    targetDir,
    folderName: targetDir ? path.basename(targetDir) : "",
    exists,
    fileCount,
    backupCount,
    updatedAt,
  };
}
