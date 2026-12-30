/**
 * 导演审片台 2.0 · ④ 视频生成 SQLite 存储内核 (Sandbox Verified Edition)
 * - 基于 Node 24 原生 node:sqlite (DatabaseSync)，零第三方二进制编译依赖
 * - 开启 WAL 高并发模式 + busy_timeout=5000ms
 * - 四重主键隔离: (workspace_id, drama_id, video_id)
 * - 原生支持一键无损导入墨鱼丸历史 97 段 videoDrafts 与 151 条已完成老成片
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export class VideoStudioStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this._initPragmasAndSchema();
    this._prepareStatements();
  }

  _initPragmasAndSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS segment_drafts (
        workspace_id TEXT NOT NULL,
        drama_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        doc_id TEXT NOT NULL DEFAULT '',
        chapter_num INTEGER NOT NULL,
        seg_num INTEGER NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        provider_id TEXT NOT NULL DEFAULT '',
        model_id TEXT NOT NULL DEFAULT '',
        ratio TEXT NOT NULL DEFAULT '',
        resolution TEXT NOT NULL DEFAULT '',
        duration_sec INTEGER NOT NULL DEFAULT 0,
        duration_locked INTEGER NOT NULL DEFAULT 0,
        prefix_id TEXT NOT NULL DEFAULT 'none',
        tail_frame_enabled INTEGER NOT NULL DEFAULT 0,
        storyboard_ref_enabled INTEGER NOT NULL DEFAULT 0,
        storyboard_media_rel TEXT NOT NULL DEFAULT '',
        purify_mode INTEGER NOT NULL DEFAULT 1,
        selected_asset_ids_json TEXT NOT NULL DEFAULT '[]',
        excluded_asset_ids_json TEXT NOT NULL DEFAULT '[]',
        added_asset_ids_json TEXT NOT NULL DEFAULT '[]',
        excluded_audio_ids_json TEXT NOT NULL DEFAULT '[]',
        prompt_override TEXT NOT NULL DEFAULT '',
        continuity_issue INTEGER NOT NULL DEFAULT 0,
        active_version_id TEXT NOT NULL DEFAULT '',
        legacy_imported INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, drama_id, video_id)
      );

      CREATE INDEX IF NOT EXISTS idx_drafts_episode
        ON segment_drafts (workspace_id, drama_id, chapter_num, seg_num);

      CREATE TABLE IF NOT EXISTS video_versions (
        version_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        drama_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        chapter_num INTEGER NOT NULL,
        seg_num INTEGER NOT NULL,
        version_no INTEGER NOT NULL DEFAULT 1,
        source_kind TEXT NOT NULL DEFAULT 'generated',
        label TEXT NOT NULL DEFAULT '',
        media_id TEXT NOT NULL DEFAULT '',
        media_rel_path TEXT NOT NULL DEFAULT '',
        duration_sec REAL NOT NULL DEFAULT 0,
        width INTEGER NOT NULL DEFAULT 0,
        height INTEGER NOT NULL DEFAULT 0,
        prompt_hash TEXT NOT NULL DEFAULT '',
        is_stale_prompt INTEGER NOT NULL DEFAULT 0,
        snapshot_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_versions_video
        ON video_versions (workspace_id, drama_id, video_id, version_no DESC);

      CREATE TABLE IF NOT EXISTS video_jobs (
        job_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        drama_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        chapter_num INTEGER NOT NULL,
        seg_num INTEGER NOT NULL,
        job_type TEXT NOT NULL DEFAULT 'full',
        status TEXT NOT NULL DEFAULT 'queued',
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        depends_on_video_id TEXT NOT NULL DEFAULT '',
        prompt_hash TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        retake_meta_json TEXT NOT NULL DEFAULT '{}',
        remote_token TEXT NOT NULL DEFAULT '',
        relay_429_count INTEGER NOT NULL DEFAULT 0,
        poll_attempts INTEGER NOT NULL DEFAULT 0,
        estimated_credits REAL NOT NULL DEFAULT 0,
        error_msg TEXT NOT NULL DEFAULT '',
        result_version_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        started_at TEXT NOT NULL DEFAULT '',
        completed_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status
        ON video_jobs (status, created_at ASC);

      CREATE INDEX IF NOT EXISTS idx_jobs_drama_ep
        ON video_jobs (workspace_id, drama_id, chapter_num, seg_num);

      CREATE TABLE IF NOT EXISTS upload_url_cache (
        provider_id TEXT NOT NULL,
        file_sha256 TEXT NOT NULL,
        remote_url TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT '',
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (provider_id, file_sha256)
      );

      CREATE TABLE IF NOT EXISTS chapter_locked_assets (
        workspace_id TEXT NOT NULL,
        drama_id TEXT NOT NULL,
        chapter_num INTEGER NOT NULL,
        asset_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, drama_id, chapter_num, asset_id)
      );

      CREATE TABLE IF NOT EXISTS character_voice_overrides (
        workspace_id TEXT NOT NULL,
        drama_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        voice_file TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        duration_sec REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, drama_id, asset_id)
      );

      CREATE TABLE IF NOT EXISTS marked_video_exports (
        workspace_id TEXT NOT NULL,
        drama_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        job_id TEXT NOT NULL DEFAULT '',
        chapter_num INTEGER NOT NULL,
        seg_num INTEGER NOT NULL,
        export_filename TEXT NOT NULL DEFAULT '',
        synced_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, drama_id, video_id)
      );

      CREATE TABLE IF NOT EXISTS queue_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );
    `);

    // 幂等兼容老库：补充临时参考图、自定义锁定尾帧字段与队列优先级字段
    const cols = this.db.prepare(`PRAGMA table_info(segment_drafts)`).all().map((c) => c.name);
    if (!cols.includes("custom_refs_json")) {
      this.db.exec(`ALTER TABLE segment_drafts ADD COLUMN custom_refs_json TEXT NOT NULL DEFAULT '[]'`);
    }
    if (!cols.includes("custom_tail_frame_rel")) {
      this.db.exec(`ALTER TABLE segment_drafts ADD COLUMN custom_tail_frame_rel TEXT NOT NULL DEFAULT ''`);
    }
    const jobCols = this.db.prepare(`PRAGMA table_info(video_jobs)`).all().map((c) => c.name);
    if (!jobCols.includes("priority")) {
      this.db.exec(`ALTER TABLE video_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`);
    }
  }

  _prepareStatements() {
    this.stmts = {
      upsertDraft: this.db.prepare(`
        INSERT INTO segment_drafts (
          workspace_id, drama_id, video_id, doc_id, chapter_num, seg_num, title,
          provider_id, model_id, ratio, resolution, duration_sec, duration_locked,
          prefix_id, tail_frame_enabled, storyboard_ref_enabled, storyboard_media_rel,
          purify_mode, selected_asset_ids_json, excluded_asset_ids_json,
          added_asset_ids_json, excluded_audio_ids_json, prompt_override,
          continuity_issue, active_version_id, legacy_imported,
          custom_refs_json, custom_tail_frame_rel, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?
        )
        ON CONFLICT (workspace_id, drama_id, video_id) DO UPDATE SET
          doc_id = excluded.doc_id,
          chapter_num = excluded.chapter_num,
          seg_num = excluded.seg_num,
          title = excluded.title,
          provider_id = excluded.provider_id,
          model_id = excluded.model_id,
          ratio = excluded.ratio,
          resolution = excluded.resolution,
          duration_sec = excluded.duration_sec,
          duration_locked = excluded.duration_locked,
          prefix_id = excluded.prefix_id,
          tail_frame_enabled = excluded.tail_frame_enabled,
          storyboard_ref_enabled = excluded.storyboard_ref_enabled,
          storyboard_media_rel = excluded.storyboard_media_rel,
          purify_mode = excluded.purify_mode,
          selected_asset_ids_json = excluded.selected_asset_ids_json,
          excluded_asset_ids_json = excluded.excluded_asset_ids_json,
          added_asset_ids_json = excluded.added_asset_ids_json,
          excluded_audio_ids_json = excluded.excluded_audio_ids_json,
          prompt_override = excluded.prompt_override,
          continuity_issue = excluded.continuity_issue,
          active_version_id = CASE WHEN excluded.active_version_id != '' THEN excluded.active_version_id ELSE segment_drafts.active_version_id END,
          custom_refs_json = excluded.custom_refs_json,
          custom_tail_frame_rel = excluded.custom_tail_frame_rel,
          updated_at = excluded.updated_at
      `),
      getDraft: this.db.prepare(`
        SELECT * FROM segment_drafts WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
      `),
      getEpisodeDrafts: this.db.prepare(`
        SELECT * FROM segment_drafts
        WHERE workspace_id = ? AND drama_id = ? AND chapter_num = ?
        ORDER BY seg_num ASC
      `),
      getEpisodeVersions: this.db.prepare(`
        SELECT * FROM video_versions
        WHERE workspace_id = ? AND drama_id = ? AND chapter_num = ?
        ORDER BY seg_num ASC, version_no DESC, created_at DESC
      `),
      getVideoVersions: this.db.prepare(`
        SELECT * FROM video_versions
        WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
        ORDER BY version_no DESC, created_at DESC
      `),
      insertVersion: this.db.prepare(`
        INSERT OR REPLACE INTO video_versions (
          version_id, workspace_id, drama_id, video_id, chapter_num, seg_num,
          version_no, source_kind, label, media_id, media_rel_path,
          duration_sec, width, height, prompt_hash, is_stale_prompt, snapshot_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      maxVersionNo: this.db.prepare(`
        SELECT COALESCE(MAX(version_no), 0) AS max_no FROM video_versions
        WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
      `),
      setActiveVersion: this.db.prepare(`
        UPDATE segment_drafts SET active_version_id = ?, updated_at = ?
        WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
      `),
      insertJob: this.db.prepare(`
        INSERT INTO video_jobs (
          job_id, workspace_id, drama_id, video_id, chapter_num, seg_num,
          job_type, status, provider_id, model_id, depends_on_video_id,
          prompt_hash, payload_json, retake_meta_json, remote_token,
          relay_429_count, poll_attempts, estimated_credits, error_msg,
          result_version_id, created_at, started_at, completed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getJob: this.db.prepare(`SELECT * FROM video_jobs WHERE job_id = ?`),
      listActiveJobsForVideo: this.db.prepare(`
        SELECT * FROM video_jobs
        WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
          AND status IN ('queued', 'waiting_prev_tail', 'submitting', 'relay_wait_429', 'polling', 'downloading')
        ORDER BY created_at DESC
      `),
      listJobsByStatuses: this.db.prepare(`
        SELECT * FROM video_jobs WHERE status = ? ORDER BY priority DESC, created_at ASC
      `),
      listRecentJobs: this.db.prepare(`
        SELECT * FROM video_jobs
        WHERE (? = '' OR workspace_id = ?) AND (? = '' OR drama_id = ?)
        ORDER BY created_at DESC LIMIT ?
      `),
      getCachedUpload: this.db.prepare(`
        SELECT remote_url FROM upload_url_cache
        WHERE provider_id = ? AND file_sha256 = ? AND expires_at > ?
      `),
      setCachedUpload: this.db.prepare(`
        INSERT OR REPLACE INTO upload_url_cache (provider_id, file_sha256, remote_url, mime_type, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `),
    };
  }

  backupSnapshot(targetBackupPath) {
    fs.mkdirSync(path.dirname(targetBackupPath), { recursive: true });
    const escaped = targetBackupPath.replace(/'/g, "''");
    if (fs.existsSync(targetBackupPath)) fs.unlinkSync(targetBackupPath);
    this.db.exec(`VACUUM INTO '${escaped}'`);
    return targetBackupPath;
  }

  getDraft(workspaceId, dramaId, videoId) {
    const row = this.stmts.getDraft.get(workspaceId, dramaId, videoId);
    return row ? this._hydrateDraft(row) : null;
  }

  saveDraft(draft) {
    const now = new Date().toISOString();
    this.stmts.upsertDraft.run(
      draft.workspaceId,
      draft.dramaId,
      draft.videoId,
      draft.docId || "",
      Number(draft.chapterNum || 1),
      Number(draft.segNum || 1),
      draft.title || `第${String(draft.segNum || 1).padStart(2, "0")}段`,
      draft.providerId || "",
      draft.modelId || "",
      draft.ratio || "",
      draft.resolution || "",
      Number(draft.durationSec || 0),
      draft.durationLocked ? 1 : 0,
      draft.prefixId || "none",
      draft.tailFrameEnabled ? 1 : 0,
      draft.storyboardRefEnabled ? 1 : 0,
      draft.storyboardMediaRel || "",
      draft.purifyMode === false ? 0 : 1,
      JSON.stringify(draft.selectedAssetIds || []),
      JSON.stringify(draft.excludedAssetIds || []),
      JSON.stringify(draft.addedAssetIds || []),
      JSON.stringify(draft.excludedAudioIds || []),
      draft.promptOverride || "",
      draft.continuityIssue ? 1 : 0,
      draft.activeVersionId || "",
      draft.legacyImported ? 1 : 0,
      JSON.stringify(draft.customRefs || []),
      draft.customTailFrameRel || "",
      now
    );
    return this.getDraft(draft.workspaceId, draft.dramaId, draft.videoId);
  }

  _hydrateDraft(row) {
    return {
      workspaceId: row.workspace_id,
      dramaId: row.drama_id,
      videoId: row.video_id,
      docId: row.doc_id,
      chapterNum: row.chapter_num,
      segNum: row.seg_num,
      title: row.title,
      providerId: row.provider_id,
      modelId: row.model_id,
      ratio: row.ratio,
      resolution: row.resolution,
      durationSec: row.duration_sec,
      durationLocked: Boolean(row.duration_locked),
      prefixId: row.prefix_id,
      tailFrameEnabled: Boolean(row.tail_frame_enabled),
      storyboardRefEnabled: Boolean(row.storyboard_ref_enabled),
      storyboardMediaRel: row.storyboard_media_rel,
      purifyMode: Boolean(row.purify_mode),
      selectedAssetIds: JSON.parse(row.selected_asset_ids_json || "[]"),
      excludedAssetIds: JSON.parse(row.excluded_asset_ids_json || "[]"),
      addedAssetIds: JSON.parse(row.added_asset_ids_json || "[]"),
      excludedAudioIds: JSON.parse(row.excluded_audio_ids_json || "[]"),
      promptOverride: row.prompt_override,
      continuityIssue: Boolean(row.continuity_issue),
      activeVersionId: row.active_version_id,
      legacyImported: Boolean(row.legacy_imported),
      customRefs: JSON.parse(row.custom_refs_json || "[]"),
      customTailFrameRel: row.custom_tail_frame_rel || "",
      updatedAt: row.updated_at,
    };
  }

  getChapterLockedAssetIds(workspaceId, dramaId, chapterNum) {
    const rows = this.db.prepare(`
      SELECT asset_id FROM chapter_locked_assets
      WHERE workspace_id = ? AND drama_id = ? AND chapter_num = ?
    `).all(workspaceId, dramaId, Number(chapterNum));
    return new Set(rows.map((r) => r.asset_id));
  }

  setChapterAssetLock(workspaceId, dramaId, chapterNum, assetId, locked = true) {
    if (locked) {
      this.db.prepare(`
        INSERT OR REPLACE INTO chapter_locked_assets (workspace_id, drama_id, chapter_num, asset_id, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(workspaceId, dramaId, Number(chapterNum), assetId, new Date().toISOString());
    } else {
      this.db.prepare(`
        DELETE FROM chapter_locked_assets
        WHERE workspace_id = ? AND drama_id = ? AND chapter_num = ? AND asset_id = ?
      `).run(workspaceId, dramaId, Number(chapterNum), assetId);
    }
    return [...this.getChapterLockedAssetIds(workspaceId, dramaId, chapterNum)];
  }

  getVoiceOverridesMap(workspaceId, dramaId) {
    const rows = this.db.prepare(`
      SELECT * FROM character_voice_overrides WHERE workspace_id = ? AND drama_id = ?
    `).all(workspaceId, dramaId);
    const map = new Map();
    for (const r of rows) {
      map.set(r.asset_id, {
        assetId: r.asset_id,
        voiceFile: r.voice_file,
        label: r.label,
        durationSec: r.duration_sec,
        updatedAt: r.updated_at,
      });
    }
    return map;
  }

  setCharacterVoiceOverride({ workspaceId, dramaId, assetId, voiceFile, label = "", durationSec = 0 }) {
    this.db.prepare(`
      INSERT OR REPLACE INTO character_voice_overrides (
        workspace_id, drama_id, asset_id, voice_file, label, duration_sec, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(workspaceId, dramaId, assetId, voiceFile, label, Number(durationSec || 0), new Date().toISOString());
  }

  listMarkedExports(workspaceId, dramaId) {
    const rows = this.db.prepare(`
      SELECT * FROM marked_video_exports
      WHERE workspace_id = ? AND drama_id = ?
      ORDER BY chapter_num ASC, seg_num ASC
    `).all(workspaceId, dramaId);
    return rows.map((r) => ({
      workspaceId: r.workspace_id,
      dramaId: r.drama_id,
      videoId: r.video_id,
      versionId: r.version_id,
      jobId: r.job_id || "",
      chapterNum: Number(r.chapter_num),
      segNum: Number(r.seg_num),
      exportFilename: r.export_filename || "",
      syncedAt: r.synced_at || "",
      createdAt: r.created_at || "",
    }));
  }

  getMarkedExportMap(workspaceId, dramaId) {
    const map = new Map();
    for (const item of this.listMarkedExports(workspaceId, dramaId)) {
      map.set(item.videoId, item);
    }
    return map;
  }

  upsertMarkedExport({
    workspaceId,
    dramaId,
    videoId,
    versionId,
    jobId = "",
    chapterNum,
    segNum,
    exportFilename = "",
    syncedAt = "",
  }) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO marked_video_exports (
        workspace_id, drama_id, video_id, version_id, job_id,
        chapter_num, seg_num, export_filename, synced_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, drama_id, video_id) DO UPDATE SET
        version_id = excluded.version_id,
        job_id = excluded.job_id,
        chapter_num = excluded.chapter_num,
        seg_num = excluded.seg_num,
        export_filename = CASE WHEN excluded.export_filename != '' THEN excluded.export_filename ELSE marked_video_exports.export_filename END,
        synced_at = CASE WHEN excluded.synced_at != '' THEN excluded.synced_at ELSE marked_video_exports.synced_at END
    `).run(
      workspaceId,
      dramaId,
      videoId,
      versionId,
      jobId || "",
      Number(chapterNum || 1),
      Number(segNum || 1),
      exportFilename || "",
      syncedAt || "",
      now
    );
    return this.getMarkedExportMap(workspaceId, dramaId).get(videoId) || null;
  }

  removeMarkedExport(workspaceId, dramaId, videoId) {
    const res = this.db.prepare(`
      DELETE FROM marked_video_exports WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
    `).run(workspaceId, dramaId, videoId);
    return Number(res.changes || 0) > 0;
  }

  updateVersionMediaFile(versionId, newMediaId, newMediaRelPath) {
    this.db.prepare(`
      UPDATE video_versions SET media_id = ?, media_rel_path = ? WHERE version_id = ?
    `).run(newMediaId, newMediaRelPath, versionId);
  }

  getAllChapterProgress(workspaceId, dramaId) {
    const segRows = this.db.prepare(`
      SELECT d.chapter_num AS ch,
             COUNT(*) AS total_cnt,
             SUM(CASE WHEN EXISTS (
               SELECT 1 FROM video_versions v
               WHERE v.workspace_id = d.workspace_id AND v.drama_id = d.drama_id AND v.video_id = d.video_id
             ) THEN 1 ELSE 0 END) AS done_cnt,
             SUM(CASE WHEN EXISTS (
               SELECT 1 FROM video_jobs j
               WHERE j.workspace_id = d.workspace_id AND j.drama_id = d.drama_id AND j.video_id = d.video_id
                 AND j.status IN ('queued','waiting_prev_tail','submitting','relay_wait_429','polling','downloading')
             ) THEN 1 ELSE 0 END) AS active_cnt
      FROM segment_drafts d
      WHERE d.workspace_id = ? AND d.drama_id = ?
      GROUP BY d.chapter_num
      ORDER BY d.chapter_num ASC
    `).all(workspaceId, dramaId);

    return segRows.map((r) => {
      const total = Number(r.total_cnt || 0);
      const done = Number(r.done_cnt || 0);
      const active = Number(r.active_cnt || 0);
      const statusDot = total > 0 && done >= total ? "green" : (done > 0 || active > 0 ? "yellow" : "gray");
      return {
        chapterNum: Number(r.ch),
        totalCount: total,
        completedCount: done,
        activeCount: active,
        statusDot,
      };
    });
  }

  addVersion({
    versionId,
    workspaceId,
    dramaId,
    videoId,
    chapterNum,
    segNum,
    sourceKind = "generated",
    label = "",
    mediaId = "",
    mediaRelPath = "",
    durationSec = 0,
    width = 0,
    height = 0,
    promptHash = "",
    isStalePrompt = false,
    snapshot = {},
    createdAt = new Date().toISOString(),
    makeActive = true,
  }) {
    const nextNo = Number(this.stmts.maxVersionNo.get(workspaceId, dramaId, videoId)?.max_no || 0) + 1;
    const vid = versionId || `ver_${crypto.randomUUID()}`;
    const finalLabel = label || `第 ${nextNo} 版${sourceKind === "retake_splice" ? " (局部补拍拼回)" : sourceKind === "moyuwan_legacy" ? " (墨鱼丸历史)" : ""}`;
    this.stmts.insertVersion.run(
      vid,
      workspaceId,
      dramaId,
      videoId,
      Number(chapterNum),
      Number(segNum),
      nextNo,
      sourceKind,
      finalLabel,
      mediaId,
      mediaRelPath,
      Number(durationSec || 0),
      Number(width || 0),
      Number(height || 0),
      promptHash,
      isStalePrompt ? 1 : 0,
      JSON.stringify(snapshot || {}),
      createdAt
    );
    if (makeActive) {
      this.stmts.setActiveVersion.run(vid, new Date().toISOString(), workspaceId, dramaId, videoId);
    }
    return vid;
  }

  getVideoVersions(workspaceId, dramaId, videoId) {
    return this.stmts.getVideoVersions.all(workspaceId, dramaId, videoId).map((r) => ({
      versionId: r.version_id,
      videoId: r.video_id,
      chapterNum: r.chapter_num,
      segNum: r.seg_num,
      versionNo: r.version_no,
      sourceKind: r.source_kind,
      label: r.label,
      mediaId: r.media_id,
      mediaRelPath: r.media_rel_path,
      durationSec: r.duration_sec,
      width: r.width,
      height: r.height,
      promptHash: r.prompt_hash,
      isStalePrompt: Boolean(r.is_stale_prompt),
      snapshot: JSON.parse(r.snapshot_json || "{}"),
      createdAt: r.created_at,
    }));
  }

  getEpisodeView(workspaceId, dramaId, chapterNum) {
    const drafts = this.stmts.getEpisodeDrafts.all(workspaceId, dramaId, Number(chapterNum)).map((r) => this._hydrateDraft(r));
    const verRows = this.stmts.getEpisodeVersions.all(workspaceId, dramaId, Number(chapterNum));
    const versionsByVid = new Map();
    for (const r of verRows) {
      const list = versionsByVid.get(r.video_id) || [];
      let snap = {};
      try { snap = JSON.parse(r.snapshot_json || "{}"); } catch {}
      list.push({
        versionId: r.version_id,
        videoId: r.video_id,
        versionNo: r.version_no,
        sourceKind: r.source_kind,
        label: r.label,
        mediaId: r.media_id,
        mediaRelPath: r.media_rel_path,
        durationSec: r.duration_sec,
        promptHash: r.prompt_hash || "",
        isStalePrompt: Boolean(r.is_stale_prompt),
        snapshotPrompt: snap.rawPrompt || snap.prompt || "",
        createdAt: r.created_at,
      });
      versionsByVid.set(r.video_id, list);
    }
    const epJobs = this.db.prepare(`
      SELECT * FROM video_jobs
      WHERE workspace_id = ? AND drama_id = ? AND chapter_num = ?
      ORDER BY created_at DESC
    `).all(workspaceId, dramaId, Number(chapterNum));
    const latestJobByVid = new Map();
    for (const j of epJobs) {
      if (!latestJobByVid.has(j.video_id)) latestJobByVid.set(j.video_id, this._hydrateJob(j));
    }

    return drafts.map((d) => ({
      ...d,
      versions: versionsByVid.get(d.videoId) || [],
      latestJob: latestJobByVid.get(d.videoId) || null,
    }));
  }

  /**
   * 一次性无损导入墨鱼丸现有 292 段 videos、97 段手工调过的 videoDrafts、以及 151 条历史已完成成片
   * 幂等安全：已导入过的段不覆盖用户在审片台的新修改
   */
  importMoyuwanLegacyData({
    workspaceId,
    dramaId,
    projectMeta = {},
    videos = [],
    videoDrafts = {},
    completedVideoJobs = [],
    assets = [],
  }) {
    const defaultProviderId = projectMeta?.routing?.video?.providerId || "";
    const defaultModelId = projectMeta?.routing?.video?.model || "happywan";
    const defaultRatio = projectMeta?.videoGeneration?.defaultRatio || "16:9";
    const defaultRes = projectMeta?.videoGeneration?.defaultResolution || "480P";
    const autoTail = Boolean(projectMeta?.videoGeneration?.autoTailFrame);

    // Map asset keys ("asset:<id>" or raw assetId or name) -> assetId
    const assetById = new Map();
    const assetByName = new Map();
    for (const a of assets) {
      assetById.set(a.id, a.id);
      if (a.name) assetByName.set(a.name, a.id);
    }
    const normalizeRefKeyToAssetId = (key) => {
      if (!key || typeof key !== "string") return null;
      const stripped = key.replace(/^(asset|character|scene|prop|voice):/, "");
      if (assetById.has(stripped)) return stripped;
      if (assetByName.has(stripped)) return assetByName.get(stripped);
      return null;
    };

    // Group historical completed video jobs by videoId (oldest -> newest so version_no increments naturally)
    // 同时救援因历史重导分镜导致旧 docId 变更而失联的孤儿成片（按 "第X章 · 视频Y · 第Z段" 自动重绑回对应集段！）
    const currentVideoIds = new Set(videos.map((v) => v.id));
    const vidByChapSeg = new Map();
    for (const v of videos) {
      const ch = Number(v.chapterNumber || 1);
      const sg = Number(v.number || String(v.id).split(":")[1] || 1);
      vidByChapSeg.set(`${ch}:${sg}`, v.id);
    }

    const jobsByVid = new Map();
    const sortedJobs = [...completedVideoJobs]
      .filter((j) => j.kind === "video" && j.status === "completed" && Array.isArray(j.result) && j.result.length > 0)
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

    for (const j of sortedJobs) {
      let vid = j.assetId || j.videoId || "";
      if (!currentVideoIds.has(vid)) {
        const nameMatch = /第\s*(\d+)\s*[章集][^\n]*?(?:第\s*0*(\d+)\s*段|视频\s*0*(\d+))/.exec(String(j.name || ""));
        if (nameMatch) {
          const ch = Number(nameMatch[1]);
          const sg = Number(nameMatch[2] || nameMatch[3]);
          const rebound = vidByChapSeg.get(`${ch}:${sg}`);
          if (rebound) vid = rebound;
        }
      }
      if (!vid) continue;
      const arr = jobsByVid.get(vid) || [];
      arr.push(j);
      jobsByVid.set(vid, arr);
    }

    let importedDrafts = 0;
    let importedVersions = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const v of videos) {
        // 过滤墨鱼丸「手动分镜.md」等无章节且无正文的空白占位卡，防止其误混入第 1 章开头
        if (!v.chapterNumber && !String(v.content || "").trim()) {
          this.db.prepare(`DELETE FROM segment_drafts WHERE workspace_id = ? AND drama_id = ? AND video_id = ?`).run(
            workspaceId,
            dramaId,
            v.id
          );
          continue;
        }
        const existing = this.getDraft(workspaceId, dramaId, v.id);
        const rawDraft = videoDrafts[v.id] || {};
        const segNum = Number(v.number || String(v.id).split(":")[1] || 1);
        const chapterNum = Number(v.chapterNumber || 1);

        const orderedIds = [...new Set((rawDraft.referenceOrder || []).map(normalizeRefKeyToAssetId).filter(Boolean))];
        const excludedIds = [...new Set([
          ...(rawDraft.excludedReferences || []),
          ...(rawDraft.removedReferenceKeys || []),
        ].map(normalizeRefKeyToAssetId).filter(Boolean))];
        const addedIds = [...new Set([
          ...(rawDraft.addedReferenceKeys || []),
          ...(rawDraft.linkedAssetIds || []),
        ].map(normalizeRefKeyToAssetId).filter(Boolean))];
        const excludedAudioIds = [...new Set((rawDraft.excludedAudioReferences || []).map(normalizeRefKeyToAssetId).filter(Boolean))];

        if (!existing) {
          const rawDurNum = Number(rawDraft.duration || 0);
          const autoDurNum = Number(v.duration || 0);
          this.saveDraft({
            workspaceId,
            dramaId,
            videoId: v.id,
            docId: v.docId || "",
            chapterNum,
            segNum,
            title: v.title || `第${String(segNum).padStart(2, "0")}段`,
            providerId: rawDraft.route?.providerId || defaultProviderId,
            modelId: rawDraft.route?.model || defaultModelId,
            ratio: rawDraft.ratio || defaultRatio,
            resolution: rawDraft.resolution || defaultRes,
            durationSec: Number(rawDurNum || autoDurNum || 0),
            durationLocked: Boolean(rawDurNum > 0 && autoDurNum > 0 && rawDurNum !== autoDurNum),
            prefixId: rawDraft.prefixId || "none",
            tailFrameEnabled: rawDraft.tailFrameEnabled !== undefined ? Boolean(rawDraft.tailFrameEnabled) : (autoTail && segNum > 1),
            storyboardRefEnabled: Boolean(rawDraft.storyboardReferenceEnabled),
            purifyMode: true,
            selectedAssetIds: orderedIds,
            excludedAssetIds: excludedIds,
            addedAssetIds: addedIds,
            excludedAudioIds: excludedAudioIds,
            promptOverride: "",
            continuityIssue: Boolean(rawDraft.continuityIssue),
            activeVersionId: "",
            legacyImported: true,
          });
          importedDrafts++;
        } else if (existing.legacyImported && !existing.promptOverride && existing.createdAt === existing.updatedAt) {
          // 若导演尚未在审片台单独改动过本段，自动增量同步墨鱼丸侧最新的参考卡增删与路由变更（保持 created_at = updated_at 不破解锁）
          const nextTail = rawDraft.tailFrameEnabled !== undefined ? Boolean(rawDraft.tailFrameEnabled) : existing.tailFrameEnabled;
          const sameArr = (a = [], b = []) => a.length === b.length && a.every((x, idx) => x === b[idx]);
          if (
            !sameArr(existing.selectedAssetIds, orderedIds) ||
            !sameArr(existing.excludedAssetIds, excludedIds) ||
            !sameArr(existing.addedAssetIds, addedIds) ||
            !sameArr(existing.excludedAudioIds, excludedAudioIds) ||
            existing.tailFrameEnabled !== nextTail
          ) {
            this.db.prepare(`
              UPDATE segment_drafts SET
                selected_asset_ids = ?, excluded_asset_ids = ?, added_asset_ids = ?, excluded_audio_ids = ?,
                tail_frame_enabled = ?
              WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
            `).run(
              JSON.stringify(orderedIds),
              JSON.stringify(excludedIds),
              JSON.stringify(addedIds),
              JSON.stringify(excludedAudioIds),
              nextTail ? 1 : 0,
              workspaceId,
              dramaId,
              v.id
            );
          }
        }

        // Import historical completed video versions idempotently
        const vJobs = jobsByVid.get(v.id) || [];
        let activeVerId = "";
        for (const j of vJobs) {
          for (const resItem of j.result || []) {
            if (!resItem?.id) continue;
            const verId = `legacy_${resItem.id}`;
            const existsVer = this.db.prepare(`SELECT version_id FROM video_versions WHERE version_id = ?`).get(verId);
            if (!existsVer) {
              this.addVersion({
                versionId: verId,
                workspaceId,
                dramaId,
                videoId: v.id,
                chapterNum,
                segNum,
                sourceKind: "moyuwan_legacy",
                mediaId: resItem.id,
                mediaRelPath: `moyuwan-media/${resItem.id}`,
                createdAt: j.completedAt || j.createdAt || new Date().toISOString(),
                snapshot: {
                  legacyJobId: j.id,
                  model: j.model || defaultModelId,
                  providerId: j.providerId || defaultProviderId,
                },
                makeActive: false,
              });
              importedVersions++;
            }
            if (rawDraft.activeResultId && resItem.id === rawDraft.activeResultId) {
              activeVerId = verId;
            } else if (!activeVerId) {
              activeVerId = verId; // fallback to latest
            }
            if (!rawDraft.activeResultId) {
              activeVerId = verId; // latest wins when no explicit activeResultId
            }
          }
        }
        // Also handle manually uploaded activeResultId in Moyuwan that had no job entry
        if (rawDraft.activeResultId && !activeVerId) {
          const verId = `legacy_${rawDraft.activeResultId}`;
          const existsVer = this.db.prepare(`SELECT version_id FROM video_versions WHERE version_id = ?`).get(verId);
          if (!existsVer) {
            this.addVersion({
              versionId: verId,
              workspaceId,
              dramaId,
              videoId: v.id,
              chapterNum,
              segNum,
              sourceKind: "manual_upload",
              mediaId: rawDraft.activeResultId,
              mediaRelPath: `moyuwan-media/${rawDraft.activeResultId}`,
              makeActive: false,
            });
            importedVersions++;
          }
          activeVerId = verId;
        }

        const currentDraft = this.getDraft(workspaceId, dramaId, v.id);
        if (activeVerId && (!currentDraft?.activeVersionId)) {
          this.stmts.setActiveVersion.run(activeVerId, new Date().toISOString(), workspaceId, dramaId, v.id);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { importedDrafts, importedVersions };
  }

  // ==================== 队列与两阶段防双扣费状态机 ====================

  enqueueJob({
    workspaceId,
    dramaId,
    videoId,
    chapterNum,
    segNum,
    jobType = "full",
    providerId,
    modelId,
    dependsOnVideoId = "",
    promptHash = "",
    payload = {},
    retakeMeta = {},
    estimatedCredits = 0,
  }) {
    // 防连点防抖：如果同一段已有活跃排队或提交中任务，直接返回已有任务绝不双入队
    const existingActive = this.stmts.listActiveJobsForVideo.all(workspaceId, dramaId, videoId);
    const sameTypeActive = existingActive.find((x) => x.job_type === jobType);
    if (sameTypeActive) {
      return { deduplicated: true, job: this._hydrateJob(sameTypeActive) };
    }

    const jobId = `vjob_${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const initialStatus = dependsOnVideoId ? "waiting_prev_tail" : "queued";

    this.stmts.insertJob.run(
      jobId,
      workspaceId,
      dramaId,
      videoId,
      Number(chapterNum),
      Number(segNum),
      jobType,
      initialStatus,
      providerId,
      modelId,
      dependsOnVideoId,
      promptHash,
      JSON.stringify(payload || {}),
      JSON.stringify(retakeMeta || {}),
      "",
      0,
      0,
      Number(estimatedCredits || 0),
      "",
      "",
      now,
      "",
      "",
      now
    );
    return { deduplicated: false, job: this.getJob(jobId) };
  }

  getJob(jobId) {
    const r = this.stmts.getJob.get(jobId);
    return r ? this._hydrateJob(r) : null;
  }

  updateJobState(jobId, patch = {}) {
    const current = this.stmts.getJob.get(jobId);
    if (!current) return null;
    const now = new Date().toISOString();
    const nextStatus = patch.status ?? current.status;
    const nextPayload = patch.payload !== undefined ? JSON.stringify(patch.payload) : current.payload_json;
    const nextToken = patch.remoteToken ?? current.remote_token;
    const nextRelay = patch.relay429Count ?? current.relay_429_count;
    const nextPoll = patch.pollAttempts ?? current.poll_attempts;
    const nextErr = patch.errorMsg ?? current.error_msg;
    const nextVer = patch.resultVersionId ?? current.result_version_id;
    const nextProvider = patch.providerId ?? current.provider_id;
    const nextModel = patch.modelId ?? current.model_id;
    const nextStarted = patch.startedAt ?? current.started_at;
    const nextCompleted = patch.completedAt ?? current.completed_at;

    this.db.prepare(`
      UPDATE video_jobs SET
        status = ?, provider_id = ?, model_id = ?, payload_json = ?,
        remote_token = ?, relay_429_count = ?, poll_attempts = ?,
        error_msg = ?, result_version_id = ?, started_at = ?,
        completed_at = ?, updated_at = ?
      WHERE job_id = ?
    `).run(
      nextStatus,
      nextProvider,
      nextModel,
      nextPayload,
      nextToken,
      nextRelay,
      nextPoll,
      nextErr,
      nextVer,
      nextStarted,
      nextCompleted,
      now,
      jobId
    );
    return this.getJob(jobId);
  }

  /**
   * 原子抢占两阶段锁：Queued -> Submitting
   * 一旦进入 Submitting 落盘，若进程崩溃未拿到 remote_token，重启时自动转为 unconfirmed_manual 严禁自动重扣费！
   */
  claimNextQueuedJob(jobId) {
    const now = new Date().toISOString();
    const res = this.db.prepare(`
      UPDATE video_jobs
      SET status = 'submitting', started_at = CASE WHEN started_at = '' THEN ? ELSE started_at END, updated_at = ?
      WHERE job_id = ? AND status = 'queued'
    `).run(now, now, jobId);
    return res.changes === 1 ? this.getJob(jobId) : null;
  }

  /**
   * 服务启动恢复 (Boot Resume + 防双扣费保护):
   * 1. 所有停在 submitting (无 remote_token) 的中断任务 -> 转入 unconfirmed_manual (标黄人工确认，绝不擅自重发扣二次钱)
   * 2. 返回所有已拿 remote_token 处于 polling / downloading 的任务以无缝续领成片
   */
  recoverOnBoot() {
    const now = new Date().toISOString();
    const lockedRes = this.db.prepare(`
      UPDATE video_jobs
      SET status = 'unconfirmed_manual',
          error_msg = '提交途中连接中断，为防重复扣积分已暂停自动重发，请核对云端任务列表后决定重试',
          updated_at = ?
      WHERE status = 'submitting' AND remote_token = ''
    `).run(now);

    // 若 submitting 其实已经写下 remote_token，则直接安全转入 polling 续领
    this.db.prepare(`
      UPDATE video_jobs SET status = 'polling', updated_at = ?
      WHERE status = 'submitting' AND remote_token != ''
    `).run(now);

    // 下载途中中断但有 remote_token 的也可安全回到 polling 重新拉取下载链接
    this.db.prepare(`
      UPDATE video_jobs SET status = 'polling', updated_at = ?
      WHERE status = 'downloading' AND remote_token != ''
    `).run(now);

    const resumable = this.db.prepare(`
      SELECT * FROM video_jobs WHERE status = 'polling' ORDER BY created_at ASC
    `).all().map((r) => this._hydrateJob(r));

    return {
      fencedSubmittingCount: Number(lockedRes.changes || 0),
      resumablePollingJobs: resumable,
    };
  }

  getSetting(key, fallback = null) {
    try {
      const row = this.db.prepare(`SELECT value_json FROM queue_settings WHERE key = ?`).get(String(key));
      if (!row) return fallback;
      return JSON.parse(row.value_json);
    } catch {
      return fallback;
    }
  }

  setSetting(key, value) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO queue_settings (key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(String(key), JSON.stringify(value ?? null), now);
    return value;
  }

  /**
   * 排队任务一键优先插队 + 安全锁 #3（尾帧前后依赖链自动保护）：
   * - 仅允许对未发车任务 (queued / relay_wait_429 / waiting_prev_tail) 插队；
   * - 若目标任务依赖上一段尾帧 (depends_on_video_id)，自动将尚未完成的祖先依赖段排到它更前面，绝不破坏首尾衔接！
   */
  prioritizePendingJob(jobId) {
    const target = this.getJob(jobId);
    const pendingStatuses = new Set(["queued", "relay_wait_429", "waiting_prev_tail"]);
    if (!target) return { ok: false, error: "未找到该任务" };
    if (!pendingStatuses.has(target.status)) {
      return { ok: false, error: "仅支持对未发车的排队/429等位任务进行优先插队" };
    }

    // 反向回溯尾帧依赖链（最多 20 层防环），确保最先需要出片的祖先段拿最高优先级
    const chain = [target];
    const visitedVids = new Set([target.videoId]);
    let cur = target;
    for (let hop = 0; hop < 20 && cur.dependsOnVideoId; hop++) {
      const depVid = cur.dependsOnVideoId;
      if (visitedVids.has(depVid)) break;
      visitedVids.add(depVid);
      const depRow = this.db.prepare(`
        SELECT * FROM video_jobs
        WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
          AND status IN ('queued', 'relay_wait_429', 'waiting_prev_tail')
        ORDER BY created_at DESC LIMIT 1
      `).get(target.workspaceId, target.dramaId, depVid);
      if (!depRow) break;
      const depJob = this._hydrateJob(depRow);
      chain.unshift(depJob); // 祖先排在最前面！
      cur = depJob;
    }

    const maxRow = this.db.prepare(`SELECT COALESCE(MAX(priority), 0) AS mp FROM video_jobs`).get();
    let nextPrio = Number(maxRow?.mp || 0) + chain.length;
    const now = new Date().toISOString();
    const promotedJobIds = [];

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of chain) {
        const nextStatus = item.status === "relay_wait_429" ? "queued" : item.status;
        this.db.prepare(`
          UPDATE video_jobs
          SET priority = ?, status = ?, error_msg = CASE WHEN status = 'relay_wait_429' THEN '' ELSE error_msg END, updated_at = ?
          WHERE job_id = ? AND status IN ('queued', 'relay_wait_429', 'waiting_prev_tail')
        `).run(nextPrio, nextStatus, now, item.jobId);
        promotedJobIds.push(item.jobId);
        nextPrio--;
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }

    return {
      ok: true,
      promotedJobIds,
      chainLength: chain.length,
      protectedDependencies: chain.slice(0, -1).map((x) => `第${x.chapterNum}章·第${String(x.segNum).padStart(2, "0")}段`),
    };
  }

  /**
   * 灵活排队切线（支持：单条 jobId / 勾选多条 jobIds / 按整章 chapterNum / 全部未发车）：
   * 安全锁 #1：SQL 严格限定仅更新尚未发车扣费 (queued / relay_wait_429 / waiting_prev_tail) 的任务，绝不动在途扣费任务！
   */
  switchPendingJobsProvider({
    workspaceId = "",
    dramaId = "",
    newProviderId,
    newModelId,
    jobIds = null,
    chapterNum = 0,
  }) {
    const now = new Date().toISOString();
    const targetIds = Array.isArray(jobIds) && jobIds.length > 0 ? jobIds.map(String) : null;
    const chFilter = Number(chapterNum || 0);

    let candidates = this.db.prepare(`
      SELECT * FROM video_jobs
      WHERE status IN ('queued', 'relay_wait_429', 'waiting_prev_tail')
        AND (? = '' OR workspace_id = ?)
        AND (? = '' OR drama_id = ?)
        AND (? = 0 OR chapter_num = ?)
    `).all(workspaceId, workspaceId, dramaId, dramaId, chFilter, chFilter);

    if (targetIds) {
      const idSet = new Set(targetIds);
      candidates = candidates.filter((r) => idSet.has(r.job_id));
    }

    const switchedJobIds = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const updStmt = this.db.prepare(`
        UPDATE video_jobs
        SET provider_id = ?, model_id = ?, payload_json = ?,
            status = CASE WHEN status = 'relay_wait_429' THEN 'queued' ELSE status END,
            error_msg = '', updated_at = ?
        WHERE job_id = ? AND status IN ('queued', 'relay_wait_429', 'waiting_prev_tail')
      `);
      for (const r of candidates) {
        let nextPayloadStr = r.payload_json || "{}";
        try {
          const pj = JSON.parse(nextPayloadStr);
          if (pj && typeof pj === "object") {
            pj.model = newModelId || pj.model;
            nextPayloadStr = JSON.stringify(pj);
          }
        } catch {}
        const info = updStmt.run(newProviderId, newModelId, nextPayloadStr, now, r.job_id);
        if (Number(info.changes || 0) > 0) switchedJobIds.push(r.job_id);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }

    return {
      switched: switchedJobIds.length,
      switchedJobIds,
    };
  }

  /**
   * 取消任务防呆：
   * - 未扣费状态 (queued / waiting_prev_tail / relay_wait_429): 0 积分直接取消
   * - 已扣费状态 (submitting / polling / downloading): 默认拒绝误点并提示 requireForce=true
   */
  cancelJob(jobId, { force = false } = {}) {
    const job = this.getJob(jobId);
    if (!job) return { ok: false, reason: "not_found" };
    if (["queued", "waiting_prev_tail", "relay_wait_429"].includes(job.status)) {
      const updated = this.updateJobState(jobId, {
        status: "cancelled",
        errorMsg: "已取消排队（未提交云端，0 积分损耗）",
        completedAt: new Date().toISOString(),
      });
      return { ok: true, charged: false, job: updated };
    }
    if (["submitting", "polling", "downloading"].includes(job.status)) {
      if (!force) {
        return {
          ok: false,
          requireForce: true,
          charged: true,
          reason: "该任务已提交至云端并计费，终止后云端不退还积分！建议等待成片领回，若仍要放弃请二次确认。",
          job,
        };
      }
      const updated = this.updateJobState(jobId, {
        status: "cancelled",
        errorMsg: "用户已强制放弃云端轮询领片",
        completedAt: new Date().toISOString(),
      });
      return { ok: true, charged: true, job: updated };
    }
    return { ok: false, reason: `当前状态 ${job.status} 无需取消`, job };
  }

  listJobs({ workspaceId = "", dramaId = "", limit = 100 } = {}) {
    return this.stmts.listRecentJobs.all(workspaceId, workspaceId, dramaId, dramaId, limit).map((r) => this._hydrateJob(r));
  }

  deleteFinishedJob(jobId) {
    const res = this.db.prepare(`
      DELETE FROM video_jobs
      WHERE job_id = ? AND status IN ('completed', 'failed', 'cancelled', 'unconfirmed_manual')
    `).run(jobId);
    return Number(res.changes || 0) > 0;
  }

  clearFinishedJobs({ workspaceId = "", dramaId = "", includeFailed = false } = {}) {
    const statuses = includeFailed
      ? "('completed', 'cancelled', 'failed', 'unconfirmed_manual')"
      : "('completed', 'cancelled')";
    const res = this.db.prepare(`
      DELETE FROM video_jobs
      WHERE status IN ${statuses}
        AND (? = '' OR workspace_id = ?)
        AND (? = '' OR drama_id = ?)
    `).run(workspaceId, workspaceId, dramaId, dramaId);
    return Number(res.changes || 0);
  }

  cancelAllPendingJobs({ workspaceId = "", dramaId = "", forceCharged = false } = {}) {
    const now = new Date().toISOString();
    const resPending = this.db.prepare(`
      UPDATE video_jobs
      SET status = 'cancelled',
          error_msg = '已一键终止排队（未提交云端，0 积分损耗）',
          completed_at = ?,
          updated_at = ?
      WHERE status IN ('queued', 'waiting_prev_tail', 'relay_wait_429')
        AND (? = '' OR workspace_id = ?)
        AND (? = '' OR drama_id = ?)
    `).run(now, now, workspaceId, workspaceId, dramaId, dramaId);

    let cancelledCharged = 0;
    if (forceCharged) {
      const resCharged = this.db.prepare(`
        UPDATE video_jobs
        SET status = 'cancelled',
            error_msg = '用户已强制放弃云端轮询领片',
            completed_at = ?,
            updated_at = ?
        WHERE status IN ('submitting', 'polling', 'downloading')
          AND (? = '' OR workspace_id = ?)
          AND (? = '' OR drama_id = ?)
      `).run(now, now, workspaceId, workspaceId, dramaId, dramaId);
      cancelledCharged = Number(resCharged.changes || 0);
    }

    const activeChargedRow = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM video_jobs
      WHERE status IN ('submitting', 'polling', 'downloading')
        AND (? = '' OR workspace_id = ?)
        AND (? = '' OR drama_id = ?)
    `).get(workspaceId, workspaceId, dramaId, dramaId);

    return {
      cancelledPending: Number(resPending.changes || 0),
      cancelledCharged,
      activeChargedRemaining: Number(activeChargedRow?.cnt || 0),
    };
  }

  listJobsByStatus(status) {
    return this.stmts.listJobsByStatuses.all(status).map((r) => this._hydrateJob(r));
  }

  getCachedUploadUrl(providerId, fileSha256) {
    const row = this.stmts.getCachedUpload.get(providerId, fileSha256, Date.now());
    return row ? row.remote_url : null;
  }

  setCachedUploadUrl(providerId, fileSha256, remoteUrl, mimeType = "", ttlMs = 12 * 3600 * 1000) {
    const now = Date.now();
    this.stmts.setCachedUpload.run(providerId, fileSha256, remoteUrl, mimeType, now + ttlMs, now);
  }

  _hydrateJob(r) {
    return {
      jobId: r.job_id,
      workspaceId: r.workspace_id,
      dramaId: r.drama_id,
      videoId: r.video_id,
      chapterNum: r.chapter_num,
      segNum: r.seg_num,
      jobType: r.job_type,
      status: r.status,
      providerId: r.provider_id,
      modelId: r.model_id,
      dependsOnVideoId: r.depends_on_video_id,
      promptHash: r.prompt_hash,
      payload: JSON.parse(r.payload_json || "{}"),
      retakeMeta: JSON.parse(r.retake_meta_json || "{}"),
      remoteToken: r.remote_token,
      relay429Count: r.relay_429_count,
      pollAttempts: r.poll_attempts,
      priority: Number(r.priority || 0),
      estimatedCredits: r.estimated_credits,
      errorMsg: r.error_msg,
      resultVersionId: r.result_version_id,
      createdAt: r.created_at,
      startedAt: r.started_at,
      completedAt: r.completed_at,
      updatedAt: r.updated_at,
    };
  }

  close() {
    this.db.close();
  }
}
