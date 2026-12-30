import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  parseVideoChapterSeg,
  apfsCloneAtomic,
  collectUnifiedVideoCandidates,
  syncUnifiedDesktopFolder,
  appendSingleClipIfAbsent,
  inspectUnifiedExportFolder,
} from "../unified_export.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "unified-export-test-"));
const mkFile = (relPath, sizeBytes, fillByte) => {
  const abs = path.join(tmpRoot, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const buf = Buffer.alloc(sizeBytes, fillByte);
  // Put unique signature in head & tail
  buf.write(`SIG_${fillByte}_${sizeBytes}`, 0);
  fs.writeFileSync(abs, buf);
  return abs;
};

let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
  console.log(`✅ [PASS ${passed}] ${name}`);
};

try {
  // 1. Filename parsing
  test("parseVideoChapterSeg parses all Moyuwan/Studio formats & skips junk", () => {
    assert.deepEqual(parseVideoChapterSeg("7-1.mp4"), { chapterNum: 7, segNum: 1, key: "7-1", ext: ".mp4" });
    assert.deepEqual(parseVideoChapterSeg("15-12-2.mp4"), { chapterNum: 15, segNum: 12, key: "15-12", ext: ".mp4" });
    assert.deepEqual(parseVideoChapterSeg("第2章 · 视频01 · 第01段.mp4"), { chapterNum: 2, segNum: 1, key: "2-1", ext: ".mp4" });
    assert.deepEqual(parseVideoChapterSeg("第23章 · 视频11 · 第11段.mp4"), { chapterNum: 23, segNum: 11, key: "23-11", ext: ".mp4" });
    assert.equal(parseVideoChapterSeg(".DS_Store"), null);
    assert.equal(parseVideoChapterSeg(".tmp_123_7-1.mp4"), null);
    assert.equal(parseVideoChapterSeg("notes.txt"), null);
  });

  // 2. Priority resolution + corrupt file rejection
  const srcMarkedDir = path.join(tmpRoot, "src_marked");
  const srcOrigDir = path.join(tmpRoot, "src_orig");
  const srcStudioDir = path.join(tmpRoot, "src_studio");
  const srcMediaDir = path.join(tmpRoot, "src_media");

  const f3_11_marked = mkFile("src_marked/第3章 · 视频11 · 第11段.mp4", 40000, 0x31);
  const f3_11_media = mkFile("src_media/3-11-old.mp4", 20000, 0x32);
  const f5_1_media = mkFile("src_media/ch5-1.mp4", 35000, 0x51);
  const f7_1_orig = mkFile("src_orig/7-1.mp4", 45000, 0x71);
  const f12_7_orig = mkFile("src_orig/12-7.mp4", 30000, 0x12);
  const f12_7_studio = mkFile("src_studio/第12章 · 视频07 · 第07段.mp4", 55000, 0x22);
  const f99_corrupt = mkFile("src_orig/99-1.mp4", 500, 0x99); // < 10KB corrupt

  let candidates = [];
  test("collectUnifiedVideoCandidates enforces priority & skips corrupt <10KB files", () => {
    candidates = collectUnifiedVideoCandidates({
      studioMarkedClips: [],
      studioActiveClips: [{ chapterNum: 12, segNum: 7, srcPath: f12_7_studio }],
      moyuwanMarkedDir: srcMarkedDir,
      moyuwanOrigDir: srcOrigDir,
      studioGeneratedDir: srcStudioDir,
      moyuwanMediaClips: [
        { chapterNum: 3, segNum: 11, srcPath: f3_11_media },
        { chapterNum: 5, segNum: 1, srcPath: f5_1_media },
      ],
    });
    const byKey = new Map(candidates.map((c) => [c.key, c]));
    assert.equal(byKey.size, 4, "Should have 3-11, 5-1, 7-1, 12-7 (corrupt 99-1 excluded)");
    assert.equal(byKey.get("3-11").srcPath, f3_11_marked, "3-11 should prefer moyuwan_marked over un-marked media");
    assert.equal(byKey.get("12-7").srcPath, f12_7_studio, "12-7 should prefer studio_active over moyuwan_orig");
    assert.equal(byKey.get("5-1").srcPath, f5_1_media, "5-1 should pick Ch5 from moyuwan_media");
    assert.equal(byKey.get("7-1").srcPath, f7_1_orig, "7-1 should pick from moyuwan_orig");
    assert.equal(byKey.has("99-1"), false, "Corrupt 500B file must be ignored");
    assert.ok(fs.existsSync(f99_corrupt), "Source corrupt file untouched");
  });

  // 3. Initial sync via APFS cp -c + source isolation
  const destDir = path.join(tmpRoot, "Desktop_Unified");
  test("syncUnifiedDesktopFolder clones with APFS cp -c, 0 tmp leftovers, sources 100% isolated", () => {
    const res = syncUnifiedDesktopFolder({ targetDir: destDir, candidates, overwriteChanged: true });
    assert.equal(res.ok, true);
    assert.equal(res.added, 4);
    assert.equal(res.updated, 0);
    assert.equal(res.backedUp, 0);
    assert.equal(res.totalClipsOnDisk, 4);
    if (process.platform === "darwin") {
      assert.equal(res.clonedCount, 4, "All 4 clips should use macOS APFS cp -c");
    }
    const leftovers = fs.readdirSync(destDir).filter((f) => f.startsWith(".tmp_"));
    assert.equal(leftovers.length, 0, "Zero leftover .tmp files");

    // Mutate cloned Desktop file -> verify source is completely unaffected (CoW isolation!)
    const dest7_1 = path.join(destDir, "7-1.mp4");
    const origHashBefore = crypto.createHash("sha256").update(fs.readFileSync(f7_1_orig)).digest("hex");
    fs.appendFileSync(dest7_1, Buffer.from("JIANYING_EDIT_TEST"));
    const origHashAfter = crypto.createHash("sha256").update(fs.readFileSync(f7_1_orig)).digest("hex");
    assert.equal(origHashBefore, origHashAfter, "Editing/deleting Desktop clone must NEVER mutate source!");
    // Restore 7-1 cleanly for next test
    fs.unlinkSync(dest7_1);
    apfsCloneAtomic(f7_1_orig, dest7_1);
  });

  // 4. Idempotent re-sync
  test("Re-running syncUnifiedDesktopFolder skips all identical clips (0 writes, 0 backups)", () => {
    const res = syncUnifiedDesktopFolder({ targetDir: destDir, candidates, overwriteChanged: true });
    assert.equal(res.ok, true);
    assert.equal(res.added, 0);
    assert.equal(res.updated, 0);
    assert.equal(res.backedUp, 0);
    assert.equal(res.unchanged, 4);
  });

  // 5. Overwrite protection -> moves old file to _旧版备份/
  test("Manual sync with updated clip backs up old version into _旧版备份/ before atomic swap", () => {
    const oldBytes = fs.readFileSync(path.join(destDir, "12-7.mp4"));
    const f12_7_v2 = mkFile("src_studio/第12章 · 视频07 · 第07段_v2.mp4", 62000, 0x88);
    const updatedCandidates = candidates.map((c) =>
      c.key === "12-7" ? { ...c, srcPath: f12_7_v2, size: 62000 } : c
    );
    const res = syncUnifiedDesktopFolder({ targetDir: destDir, candidates: updatedCandidates, overwriteChanged: true });
    assert.equal(res.ok, true);
    assert.equal(res.updated, 1);
    assert.equal(res.backedUp, 1);
    assert.equal(res.unchanged, 3);

    const backupDir = path.join(destDir, "_旧版备份");
    const backups = fs.readdirSync(backupDir).filter((f) => f.startsWith("12-7_") && f.endsWith(".mp4"));
    assert.equal(backups.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(backupDir, backups[0])), oldBytes, "Backup matches old file byte-for-byte");
    assert.equal(fs.statSync(path.join(destDir, "12-7.mp4")).size, 62000, "Desktop file updated to v2");
  });

  // 6. Auto-append safety (adds new clip, NEVER silently overwrites existing clip!)
  test("appendSingleClipIfAbsent adds brand-new segment & refuses to silently overwrite existing clip", () => {
    const f24_1 = mkFile("src_studio/第24章 · 视频01 · 第01段.mp4", 48000, 0x41);
    const rNew = appendSingleClipIfAbsent({ targetDir: destDir, chapterNum: 24, segNum: 1, srcPath: f24_1 });
    assert.equal(rNew.ok, true);
    assert.equal(rNew.status, "added");
    assert.equal(fs.statSync(path.join(destDir, "24-1.mp4")).size, 48000);

    // Attempt auto-append on existing 12-7.mp4 -> MUST keep existing (protect Jianying!)
    const f12_7_v3 = mkFile("src_studio/第12章 · 视频07 · 第07段_v3.mp4", 71000, 0x99);
    const rExist = appendSingleClipIfAbsent({ targetDir: destDir, chapterNum: 12, segNum: 7, srcPath: f12_7_v3 });
    assert.equal(rExist.ok, true);
    assert.equal(rExist.status, "exists_kept");
    assert.equal(fs.statSync(path.join(destDir, "12-7.mp4")).size, 62000, "Existing clip untouched by auto-append");

    const sum = inspectUnifiedExportFolder(destDir);
    assert.equal(sum.fileCount, 5);
    assert.equal(sum.backupCount, 1);
  });

  console.log(`\n🎉 ALL ${passed}/6 BLIND TESTS PASSED 100%!`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
