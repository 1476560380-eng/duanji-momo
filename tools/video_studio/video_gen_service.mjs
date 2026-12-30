/**
 * 导演审片台 2.0 · ④ 视频生成 业务编排服务层 (Sandbox Verified Edition)
 *
 * - 对墨鱼丸目录 100% 只读零侵入：快速分片读取 project.json + project-parts/{assets,videos,videoDrafts,jobs}
 * - 实时热同步 settings.json (13家厂商与模型) 及本地 03_分镜成品/*.md 最新分镜稿
 * - 提供完整的：按集秒查、单段引卡增删改、服装变体一键纠偏、0积分发包干跑对账、整集红绿灯总检、批量入队、0积分首尾微裁切
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  buildAssetLabelMatcher,
  analyzeAndAssembleSegment,
  computePromptHash,
  pickCanonicalAssetImage,
  stripReferenceAnnotations,
  inferVideoDurationFromPrompt,
  sumExplicitShotDurations,
  syncPromptDurationHeaders,
} from "./prompt_assembler.mjs";
import {
  probeLocalVideoFile,
  allocateCleanVideoFilename,
  formatCanonicalVideoBaseName,
} from "./queue_worker.mjs";
import { resolveMediaBin } from "./adapter_runner.mjs";
import {
  getDefaultUnifiedExportDir,
  collectUnifiedVideoCandidates,
  appendSingleClipIfAbsent,
  syncUnifiedDesktopFolder,
  inspectUnifiedExportFolder,
} from "./unified_export.mjs";

const execFileAsync = promisify(execFile);

/**
 * 极速只读加载墨鱼丸分片剧目数据（无需启动 Electron，不加载 42MB 冗余 providerSnapshot）
 */
export function loadMoyuwanDramaReadOnly(dramaDir) {
  const projPath = path.join(dramaDir, "project.json");
  const projectMeta = JSON.parse(fs.readFileSync(projPath, "utf8"));
  const partsDir = path.join(dramaDir, "project-parts");

  const pfields = projectMeta?._projectStorage?.fields || {};
  const readShards = (prefix, isObjectMap = false) => {
    if (!fs.existsSync(partsDir)) {
      return isObjectMap ? (projectMeta[prefix] || {}) : (projectMeta[prefix] || []);
    }
    const declaredParts = Array.isArray(pfields?.[prefix]?.parts)
      ? pfields[prefix].parts.filter((f) => fs.existsSync(path.join(partsDir, f)))
      : [];
    let files = declaredParts;
    if (!files.length) {
      // 兜底：若无 _projectStorage 清单，同一分片序号 (如 assets-2-<hash>.json) 仅取最新 mtime 的那一份，严防旧残片混入！
      const allMatched = fs
        .readdirSync(partsDir)
        .filter((f) => f.startsWith(`${prefix}-`) && f.endsWith(".json"));
      const latestBySlot = new Map();
      for (const f of allMatched) {
        const slotM = /^([a-zA-Z]+-\d+)-/.exec(f);
        const slotKey = slotM ? slotM[1] : f;
        const mt = fs.statSync(path.join(partsDir, f)).mtimeMs;
        const prev = latestBySlot.get(slotKey);
        if (!prev || mt >= prev.mt) latestBySlot.set(slotKey, { f, mt });
      }
      files = [...latestBySlot.values()].map((x) => x.f).sort();
    }
    if (!files.length) {
      return isObjectMap ? (projectMeta[prefix] || {}) : (projectMeta[prefix] || []);
    }
    if (isObjectMap) {
      const merged = {};
      for (const f of files) {
        const chunk = JSON.parse(fs.readFileSync(path.join(partsDir, f), "utf8"));
        Object.assign(merged, chunk?.items && !Array.isArray(chunk.items) ? chunk.items : chunk);
      }
      return merged;
    }
    const arr = [];
    const seenIdxById = new Map();
    for (const f of files) {
      const chunk = JSON.parse(fs.readFileSync(path.join(partsDir, f), "utf8"));
      const items = Array.isArray(chunk) ? chunk : (chunk.items || []);
      for (const it of items) {
        if (it && it.id) {
          if (seenIdxById.has(it.id)) {
            arr[seenIdxById.get(it.id)] = it;
          } else {
            seenIdxById.set(it.id, arr.length);
            arr.push(it);
          }
        } else {
          arr.push(it);
        }
      }
    }
    return arr;
  };

  const assets = readShards("assets", false);
  const videos = readShards("videos", false);
  const documents = readShards("documents", false);
  const videoDrafts = readShards("videoDrafts", true);

  // 只抽取 jobs 与 archivedVideoJobs 里的轻量元数据（剥离 69KB providerSnapshot 避免占内存！）
  const rawJobs = readShards("jobs", false);
  const rawArchivedJobs = [
    ...(Array.isArray(projectMeta?.archivedVideoJobs) ? projectMeta.archivedVideoJobs : []),
    ...readShards("archivedVideoJobs", false),
  ];
  const mergedJobMap = new Map();
  for (const j of [...rawArchivedJobs, ...rawJobs]) {
    if (j && j.id && j.kind === "video") {
      mergedJobMap.set(j.id, j);
    }
  }

  const slimCompletedVideoJobs = [];
  const slimAllVideoJobs = [];
  const activeExternalVideoIds = new Set();
  const seenCompletedMediaIds = new Set();
  let activeExternalVideoCount = 0;

  for (const j of mergedJobMap.values()) {
    const vid = j.assetId || j.videoId || "";
    if (["running", "queued", "pending", "submitting"].includes(j.status)) {
      activeExternalVideoCount++;
      if (vid) activeExternalVideoIds.add(vid);
    }
    const firstMediaId = Array.isArray(j.result) && j.result[0]?.id ? j.result[0].id : (j.resultId || "");
    slimAllVideoJobs.push({
      id: j.id,
      name: j.name || "",
      assetId: j.assetId || "",
      videoId: j.videoId || "",
      kind: "video",
      status: j.status || "unknown",
      remoteId: j.remoteId || "",
      model: j.model || "",
      providerId: j.providerId || "",
      creditCost: j.creditCost,
      message: j.message || j.error || "",
      resultId: firstMediaId,
      result: Array.isArray(j.result) ? j.result : [],
      createdAt: j.createdAt || "",
      completedAt: j.completedAt || "",
    });
    if (j.status === "completed" && Array.isArray(j.result) && j.result.length > 0) {
      for (const r of j.result) {
        if (r?.id) seenCompletedMediaIds.add(r.id);
      }
      slimCompletedVideoJobs.push({
        id: j.id,
        name: j.name || "",
        assetId: j.assetId,
        videoId: j.videoId,
        kind: "video",
        status: "completed",
        model: j.model,
        providerId: j.providerId,
        result: j.result,
        createdAt: j.createdAt,
        completedAt: j.completedAt,
      });
    }
  }

  // 兜底救援：若 video-originals.json 中登记了已生成的原片 mediaId，但对应任务曾被清理，自动补齐成片记录防丢失！
  const voPath = path.join(dramaDir, "video-originals.json");
  if (fs.existsSync(voPath)) {
    try {
      const vo = JSON.parse(fs.readFileSync(voPath, "utf8"));
      const entries = Array.isArray(vo?.entries) ? vo.entries : Object.values(vo?.entries || {});
      for (const ent of entries) {
        if (!ent?.mediaId || seenCompletedMediaIds.has(ent.mediaId)) continue;
        seenCompletedMediaIds.add(ent.mediaId);
        const chapSegM = /^(\d+)-(\d+)\./.exec(String(ent.filename || ""));
        const synName = chapSegM ? `第${chapSegM[1]}章 · 视频${chapSegM[2].padStart(2, "0")} · 第${chapSegM[2].padStart(2, "0")}段` : "";
        const synJob = {
          id: `vo_${ent.mediaId}`,
          name: synName,
          assetId: ent.videoId || "",
          videoId: ent.videoId || "",
          kind: "video",
          status: "completed",
          model: projectMeta?.routing?.video?.model || "happywan",
          providerId: projectMeta?.routing?.video?.providerId || "",
          resultId: ent.mediaId,
          result: [{ id: ent.mediaId, kind: "video" }],
          createdAt: "",
          completedAt: "",
        };
        slimCompletedVideoJobs.push(synJob);
        slimAllVideoJobs.push(synJob);
      }
    } catch {}
  }

  return {
    dramaId: projectMeta.dramaId || path.basename(dramaDir),
    name: projectMeta.name || "未命名剧目",
    projectMeta,
    assets,
    videos,
    documents,
    videoDrafts,
    slimCompletedVideoJobs,
    slimAllVideoJobs,
    activeExternalVideoIds: [...activeExternalVideoIds],
    activeExternalVideoCount,
  };
}

export function stripInfoAudioLines(text = "") {
  return String(text || "")
    .replace(/^[ \t]*【信息音频(?:】\s*[：:]|[：:])[^\n]*(?:\r?\n|$)/gm, "")
    .trim();
}

/**
 * 将 ③ 精审时间线上拖拽调整的镜头秒数 (shotDurationOverrides) 实时折射到视频提示词与总时长标题中
 */
export function applyReviewTimelineDurationOverrides(promptText = "", shotDurationOverrides = null) {
  if (!shotDurationOverrides || typeof shotDurationOverrides !== "object") {
    return { text: promptText, appliedTags: [] };
  }
  const entries = Object.entries(shotDurationOverrides).filter(([, v]) => Number.isFinite(Number(v)) && Number(v) > 0);
  if (!entries.length) return { text: promptText, appliedTags: [] };

  let next = String(promptText || "");
  const appliedTags = [];
  for (const [shotNoStr, newDurRaw] of entries.sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const sNo = Number(shotNoStr);
    const newDur = Number(Number(newDurRaw).toFixed(1));
    const re = new RegExp(`(\\[\\s*镜头\\s*0*${sNo}\\s*\\]\\s*)([\\d.]+)(s|秒)`, "i");
    const m = re.exec(next);
    if (m) {
      const oldDur = Number(m[2]);
      if (Math.abs(oldDur - newDur) >= 0.05) {
        const fmt = Number.isInteger(newDur) ? `${newDur}.0` : String(newDur);
        next = next.replace(re, `$1${fmt}$3`);
        appliedTags.push(`镜${sNo} 时长 ${m[2]}s→${fmt}s`);
      }
    }
  }

  if (appliedTags.length > 0) {
    let sum = 0;
    let count = 0;
    const allShotRe = /\[\s*镜头\s*\d+\s*\]\s*([\d.]+)\s*(?:s|秒)\b/gi;
    let sm;
    while ((sm = allShotRe.exec(next)) !== null) {
      sum += Number(sm[1]);
      count++;
    }
    if (count > 0) {
      const totalRounded = Math.max(2, Math.round(sum));
      next = next
        .replace(/^(\s*#{1,6}[^\n]*?[（(]\s*)\d+(?:\.\d+)?(\s*(?:秒|s|sec)\s*[）)])/im, `$1${totalRounded}$2`)
        .replace(/(【总时长】\s*)\d+(?:\.\d+)?(\s*秒)/i, `$1${totalRounded}$2`);
    }
  }
  return { text: next, appliedTags };
}

/**
 * 逐镜比对「二审真源最新词」与「墨鱼丸旧缓存词」的具体改动标签（台词/动作/运镜/特效/时长）
 */
export function computePromptShotDiffTags(latestTxt = "", baselineTxt = "") {
  const norm = (s) => stripInfoAudioLines(s).replace(/\r\n/g, "\n").replace(/^\s*##\s+([^\n]+)/, "## $1").trim();
  const aNorm = norm(latestTxt);
  const bNorm = norm(baselineTxt);
  if (!bNorm || aNorm === bNorm) return [];

  const parseShots = (txt) => {
    const map = new Map();
    const re = /\[镜头(\d+)\]\s*([\d.]+)(?:s|秒)\s*\|\s*([^|\n]+?)\s*\|\s*([^\n]+)\n([\s\S]*?)(?=\n\[镜头\d+\]|\n【负面|$)/g;
    let m;
    while ((m = re.exec(txt)) !== null) {
      const no = Number(m[1]);
      const body = m[5] || "";
      const getF = (k) => {
        const fm = body.match(new RegExp(`【${k}】[：:]([^\\n]+)`));
        return fm ? fm[1].trim() : "";
      };
      map.set(no, {
        dur: Number(m[2]),
        title: m[3].trim(),
        cam: m[4].trim(),
        action: getF("极速动势与拆招与肢体表演"),
        vfx: getF("锚定特效与碰撞"),
        reaction: getF("受击反馈与对手反应"),
        dialogue: getF("台词"),
      });
    }
    return map;
  };

  const loc = parseShots(aNorm);
  const liv = parseShots(bNorm);
  const nums = [...new Set([...loc.keys(), ...liv.keys()])].sort((x, y) => x - y);
  const tags = [];

  for (const n of nums) {
    const a = loc.get(n);
    const b = liv.get(n);
    if (a && !b) { tags.push(`镜${n} 新增`); continue; }
    if (!a && b) { tags.push(`镜${n} 已删`); continue; }
    const parts = [];
    if (Math.abs((a.dur || 0) - (b.dur || 0)) >= 0.05) parts.push(`时长 ${b.dur}s→${a.dur}s`);
    if (a.dialogue !== b.dialogue) parts.push("台词已改");
    if (a.action !== b.action || a.title !== b.title) parts.push("动作已改");
    if (a.cam !== b.cam) parts.push("运镜已改");
    if (a.vfx !== b.vfx) parts.push("特效已改");
    if (parts.length) tags.push(`镜${n} ${parts.join("/")}`);
  }
  if (!tags.length && aNorm !== bNorm) {
    tags.push("段头锚点/角色设定已更新");
  }
  return tags.slice(0, 10);
}

/**
 * 解析本地 03_分镜成品/第XX集.md 的各段正文（若存在则优先作为审片台唯一真源，否则回退墨鱼丸 videos.content）
 * - 自动剥离外层 Markdown「场景布局/人物状态」与 ```text 围栏，只提取与墨鱼丸 100% 同构的纯净视频提示词
 */
export function parseLocalEpisodeMarkdownSegments(mdFilePath) {
  if (!mdFilePath || !fs.existsSync(mdFilePath)) return new Map();
  const text = fs.readFileSync(mdFilePath, "utf8");
  const map = new Map(); // segNum (int) -> clean video prompt text
  // 扫描所有一级/二级标题，遇到文末 "## 本集新增资产汇总" 等附录章节时精确截断，严防附录资产列表污染最后一段分镜！
  const allH2Re = /^#{1,2}\s+([^\n]*)$/gm;
  const allHeadings = [...text.matchAll(allH2Re)];
  for (let i = 0; i < allHeadings.length; i++) {
    const titleLine = (allHeadings[i][1] || "").trim();
    const segMatch = /第\s*(\d+)\s*段/.exec(titleLine);
    if (!segMatch) continue;
    const segNum = Number(segMatch[1]);
    const start = allHeadings[i].index;
    const end = i + 1 < allHeadings.length ? allHeadings[i + 1].index : text.length;
    const chunk = text.slice(start, end).replace(/\n---\s*$/, "").trim();
    if (segNum > 0 && chunk) {
      const fenceMatch = /```(?:text)?\s*\r?\n([\s\S]*?)\r?\n```/.exec(chunk);
      if (fenceMatch) {
        const cleanBody = stripInfoAudioLines(fenceMatch[1]);
        map.set(segNum, `## ${titleLine}\n\n${cleanBody}`);
      } else {
        map.set(segNum, stripInfoAudioLines(chunk));
      }
    }
  }
  return map;
}

export class VideoStudioService {
  constructor({
    workspaceId,
    dramaDir,
    localStoryboardDir = "",
    localReviewDir = "",
    moyuwanMediaDir,
    store,
    adapterHost,
    worker,
    exportConfigPath = "",
    markedExportBaseDirOverride = "",
  }) {
    this.workspaceId = workspaceId;
    this.dramaDir = dramaDir;
    this.localStoryboardDir = localStoryboardDir;
    this.localReviewDir = localReviewDir || (localStoryboardDir ? path.join(path.dirname(localStoryboardDir), "05_审片复盘") : "");
    this.moyuwanMediaDir = moyuwanMediaDir;
    this.store = store;
    this.adapterHost = adapterHost;
    this.worker = worker;
    this.exportConfigPath = exportConfigPath;
    this.markedExportBaseDirOverride = markedExportBaseDirOverride;

    this.dramaSnapshot = null;
    this.assetMatcher = null;
    this.videoTextByVideoId = new Map();
    this.moyuwanTextByVideoId = new Map();
    this.timelineOverrideTagsByVideoId = new Map();
    this.episodeMdMetaByChapter = new Map(); // ch -> { fileName, mtimeMs, updatedAtStr, exists }
    this.reviewDraftMtimeMs = 0;
    this.reviewSegStateByVideoId = new Map(); // 来自审片台 05_审片复盘/drafts/<dramaId>.json 的九宫格分镜图与审片状态
    this.moyuwanHistoryByVideoId = new Map(); // videoId -> 全量墨鱼丸原本生成记录（含 jobs / archivedVideoJobs / video-originals / 永久台账）
    this.activeExternalVideoIds = new Set();  // 墨鱼丸侧当前正在排队/生成的分段 videoId
    this.chapters = [];
    this._lastDramaMtimeMs = 0;

    this.reloadDramaMetadata();
    this.migrateLegacyGeneratedFilenames();
  }

  _getMoyuwanLedgerCachePath() {
    if (!this.store || !this.store.dbPath || this.store.dbPath === ":memory:") return "";
    return path.join(path.dirname(this.store.dbPath), "moyuwan-shot-ledger.json");
  }

  /**
   * 接收墨鱼丸桌面端推送的 myw_shot_gen_ledger_v1 永久分镜生成台账（存储在审片台侧，对墨鱼丸 data/ 0 写入）
   */
  ingestMoyuwanShotLedger(payload = {}) {
    const fp = this._getMoyuwanLedgerCachePath();
    if (!fp) return { saved: false, recordCount: 0 };
    const dramaId = this.dramaSnapshot?.dramaId || "";
    const incoming = payload && typeof payload === "object"
      ? (dramaId && payload[dramaId] && typeof payload[dramaId] === "object" ? payload[dramaId] : payload)
      : {};
    let existing = {};
    if (fs.existsSync(fp)) {
      try { existing = JSON.parse(fs.readFileSync(fp, "utf8")) || {}; } catch {}
    }
    const compactRemoteId = (rid) => {
      const s = String(rid || "");
      if (s.length <= 96) return s;
      if (s.startsWith("cli:")) {
        try {
          const b64 = s.slice(4).replace(/-/g, "+").replace(/_/g, "/");
          const obj = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
          return `cli:${obj.nodeId || obj.submitId || s.slice(4, 24)}`;
        } catch {}
      }
      return s.slice(0, 80);
    };
    const merged = { ...existing };
    let recordCount = 0;
    for (const [assetKey, jobsMap] of Object.entries(incoming)) {
      if (!jobsMap || typeof jobsMap !== "object") continue;
      const cleanJobs = { ...(merged[assetKey] || {}) };
      for (const [jid, it] of Object.entries(jobsMap)) {
        if (!it || typeof it !== "object") continue;
        cleanJobs[jid] = {
          id: it.id || jid,
          assetId: it.assetId || assetKey,
          shotKey: it.shotKey || "",
          name: it.name || "",
          status: it.status || "unknown",
          remoteId: compactRemoteId(it.remoteId),
          createdAt: it.createdAt || "",
          model: it.model || "",
          providerId: it.providerId || "",
          creditCost: it.creditCost,
          message: String(it.message || "").slice(0, 300),
          resultId: it.resultId || "",
        };
      }
      merged[assetKey] = cleanJobs;
      recordCount += Object.keys(cleanJobs).length;
    }
    const tmp = `${fp}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
    fs.renameSync(tmp, fp);
    this._rebuildMoyuwanHistoryIndex();
    return { saved: true, recordCount };
  }

  _rebuildMoyuwanHistoryIndex() {
    this.moyuwanHistoryByVideoId.clear();
    const liveActiveSet = new Set(this.dramaSnapshot?.activeExternalVideoIds || []);
    this.activeExternalVideoIds = new Set();
    const videos = this.dramaSnapshot?.videos || [];
    const currentVideoIds = new Set(videos.map((v) => v.id));
    const vidByChapSeg = new Map();
    for (const v of videos) {
      const ch = Number(v.chapterNumber || 1);
      const sg = Number(v.number || String(v.id).split(":")[1] || 1);
      vidByChapSeg.set(`${ch}:${sg}`, v.id);
    }

    const resolveVid = (rawAssetId, rawName = "", rawShotKey = "") => {
      if (rawAssetId && currentVideoIds.has(rawAssetId)) return rawAssetId;
      if (rawShotKey && vidByChapSeg.has(rawShotKey)) return vidByChapSeg.get(rawShotKey);
      const m = /第\s*(\d+)\s*[章集][^\n]*?(?:第\s*0*(\d+)\s*段|视频\s*0*(\d+))/.exec(String(rawName || ""));
      if (m) {
        const ch = Number(m[1]);
        const sg = Number(m[2] || m[3]);
        if (vidByChapSeg.has(`${ch}:${sg}`)) return vidByChapSeg.get(`${ch}:${sg}`);
      }
      if (m && rawAssetId) {
        const tailM = /:0*(\d+)$/.exec(String(rawAssetId));
        if (tailM && vidByChapSeg.has(`${Number(m[1])}:${Number(tailM[1])}`)) {
          return vidByChapSeg.get(`${Number(m[1])}:${Number(tailM[1])}`);
        }
      }
      return "";
    };

    const compactRemoteId = (rid) => {
      const s = String(rid || "");
      if (s.length <= 96) return s;
      if (s.startsWith("cli:")) {
        try {
          const b64 = s.slice(4).replace(/-/g, "+").replace(/_/g, "/");
          const obj = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
          return `cli:${obj.nodeId || obj.submitId || s.slice(4, 24)}`;
        } catch {}
      }
      return s.slice(0, 80);
    };

    for (const rawActiveVid of liveActiveSet) {
      const resolved = resolveVid(rawActiveVid, "", "");
      if (resolved) this.activeExternalVideoIds.add(resolved);
    }

    const byVidMap = new Map(); // videoId -> Map(jobId -> record)
    const addRec = (vid, rec, isLiveJobShard = false) => {
      if (!vid || !rec?.id) return;
      if (!byVidMap.has(vid)) byVidMap.set(vid, new Map());
      const m = byVidMap.get(vid);
      const prev = m.get(rec.id);
      let normStatus = rec.status;
      if (!isLiveJobShard && ["running", "queued", "pending", "submitting"].includes(normStatus) && !this.activeExternalVideoIds.has(vid)) {
        normStatus = "interrupted";
      }
      if (isLiveJobShard && ["running", "queued", "pending", "submitting"].includes(normStatus)) {
        this.activeExternalVideoIds.add(vid);
      }
      const nextRec = {
        ...(prev || {}),
        ...rec,
        status: isLiveJobShard ? normStatus : (prev?.status || normStatus),
        remoteId: compactRemoteId(rec.remoteId || prev?.remoteId || ""),
        creditCost: rec.creditCost ?? prev?.creditCost,
      };
      m.set(rec.id, nextRec);
    };

    // 1) 来自墨鱼丸本地留档台账 (myw_shot_gen_ledger_v1 镜像，含历史积分与曾中断/重跑记录)
    const ledgerFp = this._getMoyuwanLedgerCachePath();
    if (ledgerFp && fs.existsSync(ledgerFp)) {
      try {
        const ledger = JSON.parse(fs.readFileSync(ledgerFp, "utf8")) || {};
        for (const [assetKey, jobsObj] of Object.entries(ledger)) {
          if (!jobsObj || typeof jobsObj !== "object") continue;
          for (const item of Object.values(jobsObj)) {
            if (!item || !item.id) continue;
            const vid = resolveVid(item.assetId || assetKey, item.name, item.shotKey);
            addRec(vid, {
              id: item.id,
              source: "moyuwan_ledger",
              status: item.status || "unknown",
              remoteId: item.remoteId || "",
              model: item.model || "",
              providerId: item.providerId || "",
              creditCost: item.creditCost,
              message: item.message || "",
              resultId: item.resultId || "",
              createdAt: typeof item.createdAt === "number" ? new Date(item.createdAt).toISOString() : (item.createdAt || ""),
            }, false);
          }
        }
      } catch {}
    }

    // 2) 来自墨鱼丸 project-parts/jobs-*.json + archivedVideoJobs + video-originals.json
    for (const j of this.dramaSnapshot?.slimAllVideoJobs || []) {
      const vid = resolveVid(j.assetId || j.videoId, j.name, "");
      addRec(vid, {
        id: j.id,
        source: "moyuwan_job",
        status: j.status || "unknown",
        remoteId: j.remoteId || "",
        model: j.model || "",
        providerId: j.providerId || "",
        creditCost: j.creditCost,
        message: j.message || "",
        resultId: j.resultId || "",
        createdAt: typeof j.createdAt === "number" ? new Date(j.createdAt).toISOString() : (j.createdAt || ""),
        completedAt: j.completedAt || "",
      }, true);
    }

    for (const [vid, recMap] of byVidMap.entries()) {
      const list = [...recMap.values()].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      this.moyuwanHistoryByVideoId.set(vid, list);
    }
  }

  /**
   * 统一计算【墨鱼丸全部数据分片】+【审片台 03_分镜成品/*.md】+【审片台 05_审片复盘/drafts】联合变更签名
   * 任何一边（墨鱼丸 或 审片台精审页）发生改动，0 秒感知并自动热同步！
   */
  _computeDramaFilesSignature() {
    let maxMtime = 0;
    const bump = (fp) => {
      try {
        if (fp && fs.existsSync(fp)) maxMtime = Math.max(maxMtime, fs.statSync(fp).mtimeMs);
      } catch {}
    };

    bump(path.join(this.dramaDir, "project.json"));
    const partsDir = path.join(this.dramaDir, "project-parts");
    if (fs.existsSync(partsDir)) {
      for (const f of fs.readdirSync(partsDir)) {
        if (/^(assets|videos|videoDrafts|jobs)-.*\.json$/.test(f)) {
          bump(path.join(partsDir, f));
        }
      }
    }
    if (this.localStoryboardDir && fs.existsSync(this.localStoryboardDir)) {
      for (const f of fs.readdirSync(this.localStoryboardDir)) {
        if (f.endsWith(".md")) bump(path.join(this.localStoryboardDir, f));
      }
    }
    if (this.localReviewDir) {
      const dId = this.dramaSnapshot?.dramaId || path.basename(this.dramaDir);
      bump(path.join(this.localReviewDir, "drafts", `${dId}.json`));
    }
    const ledgerFp = this._getMoyuwanLedgerCachePath();
    if (ledgerFp) bump(ledgerFp);
    if (this.moyuwanMediaDir) {
      bump(this.moyuwanMediaDir);
    }
    return maxMtime;
  }

  ensureFreshMoyuwanSync() {
    const sig = this._computeDramaFilesSignature();
    if (sig > this._lastDramaMtimeMs) {
      this.reloadDramaMetadata();
      return true;
    }
    return false;
  }

  reloadDramaMetadata() {
    const snap = loadMoyuwanDramaReadOnly(this.dramaDir);
    this.dramaSnapshot = snap;
    // 同步墨鱼丸 project.json 中用户调节的视频并发数设置！
    const mywVideoConc = Number(snap.projectMeta?.queueConcurrencyByKind?.video || 0);
    if (mywVideoConc > 0 && this.worker) {
      this.worker.setMaxConcurrency(mywVideoConc);
    }
    this.assetMatcher = buildAssetLabelMatcher(snap.assets);

    // 同步审片台 05_审片复盘/drafts/<dramaId>.json 中的九宫格分镜图 (storyboardImages) 与本段审片状态
    this.reviewSegStateByVideoId.clear();
    this.reviewDraftMtimeMs = 0;
    if (this.localReviewDir) {
      const reviewDraftFile = path.join(this.localReviewDir, "drafts", `${snap.dramaId}.json`);
      if (fs.existsSync(reviewDraftFile)) {
        try {
          this.reviewDraftMtimeMs = fs.statSync(reviewDraftFile).mtimeMs;
          const rDraft = JSON.parse(fs.readFileSync(reviewDraftFile, "utf8"));
          const segState = rDraft?.segmentState || {};
          for (const [vid, st] of Object.entries(segState)) {
            if (st && typeof st === "object") this.reviewSegStateByVideoId.set(vid, st);
          }
        } catch {}
      }
    }

    this.videoTextByVideoId.clear();
    this.moyuwanTextByVideoId.clear();
    this.timelineOverrideTagsByVideoId.clear();
    this.episodeMdMetaByChapter.clear();
    const localEpCache = new Map();
    const chapterSet = new Set();

    for (const v of snap.videos) {
      if (!v.chapterNumber && !String(v.content || "").trim()) continue;
      const ch = Number(v.chapterNumber || 1);
      const seg = Number(v.number || String(v.id).split(":")[1] || 1);
      chapterSet.add(ch);

      const moyuwanPrompt = stripInfoAudioLines(v.content || "");
      this.moyuwanTextByVideoId.set(v.id, moyuwanPrompt);

      let promptText = moyuwanPrompt;
      if (this.localStoryboardDir) {
        if (!localEpCache.has(ch)) {
          const fn = `第${String(ch).padStart(2, "0")}集.md`;
          const epFile = path.join(this.localStoryboardDir, fn);
          const exists = fs.existsSync(epFile);
          const mtimeMs = exists ? fs.statSync(epFile).mtimeMs : 0;
          this.episodeMdMetaByChapter.set(ch, {
            fileName: fn,
            exists,
            mtimeMs,
            updatedAtStr: mtimeMs ? new Date(mtimeMs).toLocaleTimeString("zh-CN", { hour12: false }) : "",
          });
          localEpCache.set(ch, parseLocalEpisodeMarkdownSegments(epFile));
        }
        const epMap = localEpCache.get(ch);
        if (epMap?.has(seg)) {
          promptText = epMap.get(seg);
        }
      }

      // 若导演在 ③ 精审时间线上拖动调整过某镜秒数 (shotDurationOverrides)，实时叠加到提示词上！
      const segSt = this.reviewSegStateByVideoId.get(v.id);
      if (segSt?.shotDurationOverrides && Object.keys(segSt.shotDurationOverrides).length > 0) {
        const applied = applyReviewTimelineDurationOverrides(promptText, segSt.shotDurationOverrides);
        promptText = applied.text;
        if (applied.appliedTags.length > 0) {
          this.timelineOverrideTagsByVideoId.set(v.id, applied.appliedTags);
        }
      }

      this.videoTextByVideoId.set(v.id, promptText);
    }

    this.chapters = [...chapterSet].sort((a, b) => a - b);
    this._lastDramaMtimeMs = this._computeDramaFilesSignature();

    // 幂等导入历史数据进 SQLite
    const importStats = this.store.importMoyuwanLegacyData({
      workspaceId: this.workspaceId,
      dramaId: snap.dramaId,
      projectMeta: snap.projectMeta,
      videos: snap.videos,
      videoDrafts: snap.videoDrafts,
      completedVideoJobs: snap.slimCompletedVideoJobs,
      assets: snap.assets,
    });

    this._rebuildMoyuwanHistoryIndex();

    return importStats;
  }

  getActiveExternalCount() {
    return this.dramaSnapshot?.activeExternalVideoCount || 0;
  }

  getRawPromptForVideo(videoId, draft = null) {
    const d = draft || this.store.getDraft(this.workspaceId, this.dramaSnapshot.dramaId, videoId);
    const reviewText = this.videoTextByVideoId.get(videoId) || "";
    if (d?.promptOverride && d.promptOverride.trim()) {
      const ovNorm = stripInfoAudioLines(d.promptOverride).replace(/\r\n/g, "\n").trim();
      const rvNorm = stripInfoAudioLines(reviewText).replace(/\r\n/g, "\n").trim();
      const epMeta = this.episodeMdMetaByChapter.get(Number(d.chapterNum || 1));
      const latestReviewMtime = Math.max(epMeta?.mtimeMs || 0, this.reviewDraftMtimeMs || 0);
      const draftUpdatedMs = Date.parse(d.updatedAt || "") || 0;

      // 关键防挡机制：
      // 1) 若手改词其实与二审最新词完全一致，或
      // 2) 二审真源 (03_分镜成品/第XX集.md) 在本页手改之后又发生了更新 (epMeta.mtimeMs > draftUpdatedMs + 500)
      // -> 自动让二审最新定稿接管生效，绝不让旧的框内缓存挡住二审新改稿！
      if (ovNorm === rvNorm || ((epMeta?.mtimeMs || 0) > 0 && draftUpdatedMs > 0 && (epMeta.mtimeMs > draftUpdatedMs + 500))) {
        this.store.db.prepare(`
          UPDATE segment_drafts SET prompt_override = '' WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
        `).run(this.workspaceId, this.dramaSnapshot.dramaId, videoId);
        d.promptOverride = "";
        return reviewText;
      }
      void latestReviewMtime;
      return d.promptOverride;
    }
    return reviewText;
  }

  getPromptSyncInfo(videoId, draft, activeVer = null) {
    const ch = Number(draft?.chapterNum || 1);
    const epMeta = this.episodeMdMetaByChapter.get(ch) || { fileName: `第${String(ch).padStart(2, "0")}集.md`, exists: false, mtimeMs: 0, updatedAtStr: "" };
    const reviewText = this.videoTextByVideoId.get(videoId) || "";
    const moyuwanText = this.moyuwanTextByVideoId.get(videoId) || "";
    const timelineTags = this.timelineOverrideTagsByVideoId.get(videoId) || [];
    const activeText = this.getRawPromptForVideo(videoId, draft);
    const currentHash = computePromptHash(activeText);
    const hashShort = currentHash.slice(0, 8);

    // 0) 输入中尚未失焦落盘的瞬态缓冲（鼠标失焦或发车时会自动无损写回 第XX集.md 回归唯一真源）
    const hasStudioOverride = Boolean(draft?.promptOverride && draft.promptOverride.trim());
    if (hasStudioOverride) {
      const studioDiffs = computePromptShotDiffTags(activeText, reviewText);
      return {
        mode: "editing_buffer",
        badgeText: "✏️ 待失焦同步真源",
        sourceFile: epMeta.fileName,
        sourceUpdatedAt: epMeta.updatedAtStr,
        promptFingerprint: hashShort,
        diffTags: studioDiffs.length ? studioDiffs : ["框内编辑中"],
        timelineTags,
        videoOutdatedByReview: false,
      };
    }

    // 1) 尚未生成任何视频的段落 -> 安静清爽显示「✓ 二审最新」（不抢视线，加入未生成视频时自动跑最新词）
    if (!activeVer) {
      const mdDiffs = computePromptShotDiffTags(reviewText, moyuwanText);
      return {
        mode: "unborn_synced",
        badgeText: "✓ 二审最新",
        sourceFile: epMeta.fileName,
        sourceUpdatedAt: epMeta.updatedAtStr,
        promptFingerprint: hashShort,
        diffTags: [...new Set([...timelineTags, ...mdDiffs])],
        timelineTags,
        videoOutdatedByReview: false,
      };
    }

    // 2) 已有成片视频 -> 按「当前二审词指纹 vs 当前激活成片生成时的词指纹」做真正有亮有灭的闭环判定！
    let versionPromptHash = activeVer.promptHash || "";
    let versionBaselineText = activeVer.snapshotPrompt || "";
    if (!versionPromptHash && activeVer.sourceKind === "moyuwan_legacy" && moyuwanText) {
      versionPromptHash = computePromptHash(moyuwanText);
      versionBaselineText = moyuwanText;
    }

    const isHashMismatch = Boolean(versionPromptHash && versionPromptHash !== currentHash);
    if (isHashMismatch || (activeVer.isStalePrompt && activeVer.promptHash !== currentHash)) {
      const verDiffs = versionBaselineText
        ? computePromptShotDiffTags(activeText, versionBaselineText)
        : computePromptShotDiffTags(reviewText, moyuwanText);
      const mergedDiffs = [...new Set([...timelineTags, ...verDiffs])];
      return {
        mode: "video_outdated_by_review",
        badgeText: "🔄 二审已改稿 · 待重跑",
        sourceFile: epMeta.fileName,
        sourceUpdatedAt: epMeta.updatedAtStr,
        promptFingerprint: hashShort,
        diffTags: mergedDiffs.length ? mergedDiffs : ["二审提示词已更新"],
        timelineTags,
        videoOutdatedByReview: true,
      };
    }

    // 3) 已有成片且成片指纹与当前二审最新词 100% 匹配（重跑出新片后自动从橙蓝恢复为此绿色闭环态！）
    return {
      mode: "video_up_to_date",
      badgeText: "✓ 最新词成片",
      sourceFile: epMeta.fileName,
      sourceUpdatedAt: epMeta.updatedAtStr,
      promptFingerprint: hashShort,
      diffTags: [],
      timelineTags: [],
      videoOutdatedByReview: false,
    };
  }

  getCurrentPromptHashForJob(job) {
    const txt = this.getRawPromptForVideo(job.videoId);
    return computePromptHash(txt);
  }

  getBootstrap() {
    this.ensureFreshMoyuwanSync();
    const rawProviders = this.adapterHost.loadProviders();
    const providers = this.adapterHost.listEnabledVideoProviders().map((p) => {
      const full = rawProviders.find((x) => x.id === p.id);
      const auth = this.adapterHost.resolveProviderAuthInfo(full);
      return {
        ...p,
        authSource: auth.source,
        authLabel: auth.label,
        hasKeyConfigured: auth.ready,
      };
    });
    const prefixes = this.dramaSnapshot.projectMeta?.videoGeneration?.prefixes || [];
    const rawRoutingVideo = this.dramaSnapshot.projectMeta?.routing?.video || {};
    const resolvedDefault = this.adapterHost.resolveActiveVideoProvider(
      rawRoutingVideo.providerId,
      rawRoutingVideo.model
    );
    const routingVideo = {
      ...rawRoutingVideo,
      providerId: resolvedDefault.provider?.id || rawRoutingVideo.providerId || "",
      model: resolvedDefault.modelId || rawRoutingVideo.model || "",
      ...(resolvedDefault.migratedFrom ? { migratedFrom: resolvedDefault.migratedFrom } : {}),
    };
    const allDrafts = this.store.db.prepare(`
      SELECT chapter_num, seg_num, video_id, title FROM segment_drafts
      WHERE workspace_id = ? AND drama_id = ? AND continuity_issue = 1
      ORDER BY chapter_num ASC, seg_num ASC
    `).all(this.workspaceId, this.dramaSnapshot.dramaId);

    return {
      workspaceId: this.workspaceId,
      dramaId: this.dramaSnapshot.dramaId,
      dramaName: this.dramaSnapshot.name,
      chapters: this.chapters,
      totalSegments: this.dramaSnapshot.videos.length,
      totalAssets: this.dramaSnapshot.assets.length,
      imagedAssets: this.dramaSnapshot.assets.filter((a) => pickCanonicalAssetImage(a, this.moyuwanMediaDir).hasImage).length,
      lastMoyuwanSyncAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      dramaSignatureMs: this._lastDramaMtimeMs,
      defaultRoute: routingVideo,
      defaultRatio: this.dramaSnapshot.projectMeta?.videoGeneration?.defaultRatio || "16:9",
      defaultResolution: this.dramaSnapshot.projectMeta?.videoGeneration?.defaultResolution || "480P",
      autoTailFrame: Boolean(this.dramaSnapshot.projectMeta?.videoGeneration?.autoTailFrame),
      markedContinuitySegments: allDrafts.map((r) => ({
        chapterNum: r.chapter_num,
        segNum: r.seg_num,
        videoId: r.video_id,
        title: r.title,
      })),
      prefixes: [{ id: "none", name: "无前缀" }, ...prefixes.map((p) => ({ id: p.id, name: p.name }))],
      providers,
      imageModels: this.adapterHost.listEnabledImageModels(),
      chapterProgress: this.store.getAllChapterProgress(this.workspaceId, this.dramaSnapshot.dramaId),
      markedExport: this.getMarkedExportSummary(),
      queue: this.worker.getQueueSummary({
        workspaceId: this.workspaceId,
        dramaId: this.dramaSnapshot.dramaId,
      }),
    };
  }

  applyBatchSettings({ chapterNum = 0, onlyUngenerated = false, providerId, modelId, ratio, resolution, prefixId, autoTailFrame, resetExcluded }) {
    const dramaId = this.dramaSnapshot.dramaId;
    const rows = chapterNum > 0
      ? this.store.getEpisodeView(this.workspaceId, dramaId, Number(chapterNum))
      : this.store.db.prepare(`SELECT * FROM segment_drafts WHERE workspace_id = ? AND drama_id = ?`)
          .all(this.workspaceId, dramaId)
          .map((r) => this.store._hydrateDraft(r));

    let completedVids = null;
    if (onlyUngenerated) {
      const verRows = this.store.db.prepare(`
        SELECT DISTINCT video_id FROM video_versions WHERE workspace_id = ? AND drama_id = ?
      `).all(this.workspaceId, dramaId);
      completedVids = new Set(verRows.map((x) => x.video_id));
      for (const mj of this.dramaSnapshot.slimCompletedVideoJobs || []) {
        const vid = mj.assetId || mj.videoId;
        if (vid) completedVids.add(vid);
      }
    }

    let updatedCount = 0;
    let skippedCompletedCount = 0;
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) {
        if (completedVids && completedVids.has(r.videoId)) {
          skippedCompletedCount++;
          continue;
        }
        this.store.saveDraft({
          ...r,
          providerId: providerId ?? r.providerId,
          modelId: modelId ?? r.modelId,
          ratio: ratio ?? r.ratio,
          resolution: resolution ?? r.resolution,
          prefixId: prefixId ?? r.prefixId,
          tailFrameEnabled: autoTailFrame !== undefined ? (Boolean(autoTailFrame) && r.segNum > 1) : r.tailFrameEnabled,
          excludedAssetIds: resetExcluded ? [] : r.excludedAssetIds,
        });
        updatedCount++;
      }
      this.store.db.exec("COMMIT");
    } catch (e) {
      this.store.db.exec("ROLLBACK");
      throw e;
    }
    return { updatedCount, skippedCompletedCount };
  }

  /**
   * 安全锁 #2（纯内存 <0.05ms 零网络请求）：切通道前自动校验目标模型的最大支持时长，防长秒数段落报错或被截断！
   */
  checkDurationCompatibilityForModel(pendingJobs = [], targetProviderId, targetModelId) {
    const provs = this.adapterHost.listEnabledVideoProviders();
    const prov = provs.find((p) => p.id === targetProviderId);
    const mdl = prov?.videoModels?.find((m) => m.id === targetModelId);
    let maxDuration = null;
    if (mdl) {
      const explicitMax = Number(mdl.maxDuration || 0);
      const ticks = Array.isArray(mdl.durationTicks)
        ? mdl.durationTicks.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0)
        : [];
      const tickMax = ticks.length ? Math.max(...ticks) : 0;
      const resolvedMax = Math.max(explicitMax, tickMax);
      if (resolvedMax > 0) maxDuration = resolvedMax;
    }
    const incompatible = [];
    const compatibleIds = [];
    for (const j of pendingJobs || []) {
      const dur = Number(j.payload?.duration || 0) || Number(this.store.getDraft(this.workspaceId, this.dramaSnapshot.dramaId, j.videoId)?.durationSec || 0);
      if (maxDuration && dur > maxDuration) {
        incompatible.push({
          jobId: j.jobId,
          chapterNum: j.chapterNum,
          segNum: j.segNum,
          durationSec: dur,
          maxDuration,
          label: `第${j.chapterNum}章·第${String(j.segNum).padStart(2, "0")}段 (${dur}秒)`,
        });
      } else {
        compatibleIds.push(j.jobId);
      }
    }
    return {
      maxDuration,
      targetProviderName: prov?.name || targetProviderId,
      targetModelName: mdl?.name || targetModelId,
      incompatible,
      compatibleIds,
    };
  }

  clearAllContinuityMarks() {
    const res = this.store.db.prepare(`
      UPDATE segment_drafts SET continuity_issue = 0, updated_at = ?
      WHERE workspace_id = ? AND drama_id = ? AND continuity_issue = 1
    `).run(new Date().toISOString(), this.workspaceId, this.dramaSnapshot.dramaId);
    return Number(res.changes || 0);
  }

  retryAllContinuityMarked() {
    const marked = this.store.db.prepare(`
      SELECT chapter_num, video_id FROM segment_drafts
      WHERE workspace_id = ? AND drama_id = ? AND continuity_issue = 1
      ORDER BY chapter_num ASC, seg_num ASC
    `).all(this.workspaceId, this.dramaSnapshot.dramaId);

    const byChap = new Map();
    for (const r of marked) {
      const list = byChap.get(r.chapter_num) || [];
      list.push(r.video_id);
      byChap.set(r.chapter_num, list);
    }
    const allEnqueued = [];
    const allSkipped = [];
    for (const [ch, vids] of byChap.entries()) {
      const out = this.enqueueEpisodeOrSegments({ chapterNum: ch, videoIds: vids, skipRedBlocked: true });
      allEnqueued.push(...out.enqueued);
      allSkipped.push(...out.skippedRed);
    }
    return { enqueued: allEnqueued, skippedRed: allSkipped };
  }

  _resolveReviewStoryboardBoard(videoId, segNum, draft = null) {
    const st = this.reviewSegStateByVideoId.get(videoId);
    const hasUnderlyingReviewBoard = Boolean((st?.storyboardImages || []).length || Object.keys(st?.shotImages || {}).length);

    // 0. 用户手动点了「清除」时，暂时隐藏分镜图（并提供一键恢复审片台原图入口，不删磁盘原图）
    if (draft?.storyboardMediaRel === "__cleared__") {
      return {
        fileName: "",
        absPath: "",
        studioUrl: null,
        httpUrl: "",
        sourceLabel: "",
        shotFrameUrls: [],
        canRestoreReviewBoard: hasUnderlyingReviewBoard,
        reviewStatus: st?.status || "",
      };
    }

    // 1. 优先检查在本页右侧「生成镜头分镜 / 重新生成」产出的最新分镜图（沙盒0积分目录）
    if (draft?.storyboardMediaRel && draft.storyboardMediaRel.startsWith("sandbox-board/")) {
      const fname = path.basename(draft.storyboardMediaRel.slice("sandbox-board/".length));
      const sbDir = this.sandboxStoryboardsDir || path.join(path.dirname(this.store.dbPath === ":memory:" ? "." : this.store.dbPath), "sandbox-storyboards");
      const abs = path.join(sbDir, fname);
      if (fname && fs.existsSync(abs)) {
        return {
          fileName: fname,
          absPath: abs,
          studioUrl: `studio-media://local/${fname}`,
          httpUrl: `/api/videogen/sandbox-board/${encodeURIComponent(fname)}`,
          sourceLabel: "本页生成 (沙盒0积分)",
          shotFrameUrls: [],
          canRestoreReviewBoard: hasUnderlyingReviewBoard,
          reviewStatus: st?.status || "",
        };
      }
    }

    // 2. 审片台 05_审片复盘/drafts/<dramaId>.json 中已生成的九宫格多格分镜整图（review_server 最新图在数组首项 boards[0]）
    const boards = Array.isArray(st?.storyboardImages) ? st.storyboardImages : [];
    for (const candidate of boards) {
      if (!candidate) continue;
      const fname = candidate.absPath
        ? path.basename(candidate.absPath)
        : path.basename(decodeURIComponent(String(candidate.url || "")));
      if (fname && this.localReviewDir) {
        const abs = path.join(this.localReviewDir, "storyboards", fname);
        if (fs.existsSync(abs)) {
          return {
            fileName: fname,
            absPath: abs,
            studioUrl: `studio-media://local/${fname}`,
            httpUrl: `/api/videogen/review-board/${encodeURIComponent(fname)}`,
            sourceLabel: candidate.model || "审片台九宫格分镜图",
            shotFrameUrls: [],
            canRestoreReviewBoard: false,
            reviewStatus: st?.status || "",
          };
        }
      }
    }

    // 3. 若该段存有逐镜独立分镜画面（shotImages: 镜1..镜N -> 05_审片复盘/frames/），直接拼出逐镜图片分镜头列表在右侧直接展示！
    const shotMap = st?.shotImages && typeof st.shotImages === "object" ? st.shotImages : {};
    const shotFrameUrls = [];
    for (const [shotNo, item] of Object.entries(shotMap).sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const rawUrl = typeof item === "string" ? item : (item?.url || item?.absPath || "");
      const fname = path.basename(decodeURIComponent(String(rawUrl || "")));
      if (fname && this.localReviewDir) {
        const abs = path.join(this.localReviewDir, "frames", fname);
        if (fs.existsSync(abs)) {
          shotFrameUrls.push({
            shotNo: String(shotNo),
            fileName: fname,
            absPath: abs,
            url: `/api/videogen/review-frame/${encodeURIComponent(fname)}`,
          });
        }
      }
    }
    if (shotFrameUrls.length > 0) {
      return {
        fileName: shotFrameUrls[0].fileName,
        absPath: shotFrameUrls[0].absPath,
        studioUrl: `studio-media://local/${shotFrameUrls[0].fileName}`,
        httpUrl: "",
        sourceLabel: `逐镜分镜图 (${shotFrameUrls.length}镜)`,
        shotFrameUrls,
        canRestoreReviewBoard: false,
        reviewStatus: st?.status || "",
      };
    }

    return {
      fileName: "",
      absPath: "",
      studioUrl: null,
      httpUrl: "",
      sourceLabel: "",
      shotFrameUrls: [],
      canRestoreReviewBoard: false,
      reviewStatus: st?.status || "",
    };
  }

  /**
   * 沙盒 0 积分生成 / 重新生成 16:9 九宫格镜头分镜预览图（不花 1 分钱真实积分，自动嵌入本段已启用参考卡缩略图拼成九宫格）
   */
  async generateSandboxStoryboard({ videoId, modelKey = "", withRefs = false }) {
    this.ensureFreshMoyuwanSync();
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);

    const sbDir = this.sandboxStoryboardsDir || path.join(path.dirname(this.store.dbPath === ":memory:" ? "." : this.store.dbPath), "sandbox-storyboards");
    fs.mkdirSync(sbDir, { recursive: true });
    const outName = `sb_ch${String(draft.chapterNum).padStart(2, "0")}_seg${String(draft.segNum).padStart(2, "0")}_${Date.now()}.png`;
    const outPath = path.join(sbDir, outName);

    // 若勾选了「带参考图」且本段有已出图启用资产，取参考图与分镜格拼成真实 16:9 九宫格预览板；否则生成干净 16:9 九宫格分镜网格图
    const rawPrompt = this.getRawPromptForVideo(videoId, draft);
    const provider = this.adapterHost.getProvider(draft.providerId) || this.adapterHost.loadProviders()[0];
    const analysis = analyzeAndAssembleSegment({
      rawPrompt,
      assets: this.dramaSnapshot.assets,
      matcher: this.assetMatcher,
      draft,
      provider,
      projectMeta: this.dramaSnapshot.projectMeta,
      moyuwanMediaDir: this.moyuwanMediaDir,
      previousSegmentHasCompletedVideo: false,
    });

    const refFiles = (withRefs ? analysis.boundCards : [])
      .filter((c) => c.enabled && c.hasImage && c.imageId)
      .map((c) => path.join(this.moyuwanMediaDir, c.imageId))
      .filter((fp) => fs.existsSync(fp));

    if (refFiles.length >= 1) {
      // 用 ffmpeg 把参考图铺成 3x2 / 3x3 16:9 九宫格分镜板 (1280x720)
      const slots = Array.from({ length: 6 }, (_, i) => refFiles[i % refFiles.length]);
      const args = ["-hide_banner", "-loglevel", "error", "-y"];
      for (const fp of slots) args.push("-i", fp);
      const filter =
        slots.map((_, i) => `[${i}:v]scale=420:352:force_original_aspect_ratio=increase,crop=420:352[v${i}]`).join(";") +
        `;[v0][v1][v2]hstack=inputs=3[top];[v3][v4][v5]hstack=inputs=3[bot];[top][bot]vstack=inputs=2,pad=1280:720:10:8:color=0x0f172a`;
      args.push("-filter_complex", filter, "-frames:v", "1", outPath);
      await execFileAsync(resolveMediaBin("ffmpeg"), args, { timeout: 20000 });
    } else {
      await execFileAsync(
        resolveMediaBin("ffmpeg"),
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=0x1e293b:s=1280x720:d=0.1",
          "-vf",
          "drawgrid=w=426:h=240:t=4:c=0x64748b",
          "-frames:v",
          "1",
          outPath,
        ],
        { timeout: 15000 }
      );
    }

    const updated = this.store.saveDraft({
      ...draft,
      storyboardMediaRel: `sandbox-board/${outName}`,
    });
    return {
      ok: true,
      videoId,
      modelKey,
      url: `/api/videogen/sandbox-board/${encodeURIComponent(outName)}`,
      absPath: outPath,
      draft: updated,
    };
  }

  clearOrRestoreStoryboard({ videoId, restore = false }) {
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);
    return this.store.saveDraft({
      ...draft,
      storyboardMediaRel: restore ? "" : "__cleared__",
    });
  }

  _buildUnifiedShotHistory(row, moyuwanRecs = [], studioJobRows = []) {
    const provLookup = (pid) => {
      if (!pid) return "";
      return this.adapterHost.getProvider(pid)?.name || pid;
    };
    const records = [];
    const seenIds = new Set();
    const seenCompletedMedia = new Set();

    // 1) 审片台本机 SQLite 任务流水
    for (const j of studioJobRows) {
      const id = j.job_id;
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      let verMediaId = "";
      if (j.result_version_id) {
        const hitVer = (row.versions || []).find((v) => v.versionId === j.result_version_id);
        if (hitVer?.mediaId) {
          verMediaId = hitVer.mediaId;
          seenCompletedMedia.add(verMediaId);
        }
      }
      records.push({
        id,
        source: "studio",
        sourceLabel: "审片台生成",
        status: j.status,
        model: j.model_id || "",
        providerId: j.provider_id || "",
        providerName: provLookup(j.provider_id),
        credits: j.estimated_credits || 0,
        remoteId: j.remote_token || "",
        message: j.error_msg || "",
        mediaId: verMediaId,
        createdAt: j.created_at || "",
        completedAt: j.completed_at || "",
      });
    }

    // 2) 墨鱼丸原本生成记录（jobs + archivedVideoJobs + video-originals + 永久台账）
    for (const m of moyuwanRecs) {
      const id = m.id;
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      if (m.status === "completed" && m.resultId) {
        seenCompletedMedia.add(m.resultId);
      }
      records.push({
        id,
        source: m.source === "moyuwan_ledger" ? "moyuwan_ledger" : "moyuwan",
        sourceLabel: m.source === "moyuwan_ledger" ? "墨鱼丸永久留档" : "墨鱼丸原记录",
        status: m.status,
        model: m.model || "",
        providerId: m.providerId || "",
        providerName: provLookup(m.providerId),
        credits: m.creditCost,
        remoteId: m.remoteId || "",
        message: m.message || "",
        mediaId: m.resultId || "",
        createdAt: m.createdAt || "",
        completedAt: m.completedAt || "",
      });
    }

    // 3) 补充手动上传 / 微裁精修等独立成片版本（无对应 job 行时也不漏计次数）
    for (const v of row.versions || []) {
      if (v.mediaId && seenCompletedMedia.has(v.mediaId)) continue;
      if (v.mediaId) seenCompletedMedia.add(v.mediaId);
      records.push({
        id: v.versionId,
        source: v.sourceKind === "moyuwan_legacy" ? "moyuwan" : "studio_version",
        sourceLabel: v.sourceKind === "moyuwan_legacy" ? "墨鱼丸原成片" : (v.sourceKind === "trimmed" ? "0积分微裁版" : "手动上传成片"),
        status: "completed",
        model: "",
        providerId: "",
        providerName: "",
        credits: 0,
        remoteId: "",
        message: v.label || "",
        mediaId: v.mediaId || "",
        createdAt: v.createdAt || "",
        completedAt: v.createdAt || "",
      });
    }

    records.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

    const completedRecCnt = records.filter((r) => r.status === "completed").length;
    const completedCount = Math.max((row.versions || []).length, completedRecCnt);
    const nonCompletedCnt = records.filter((r) => r.status !== "completed").length;
    const totalAttempts = completedCount + nonCompletedCnt;
    const resumableRemoteCount = records.filter(
      (r) => r.remoteId && ["interrupted", "unconfirmed_manual"].includes(r.status)
    ).length;
    const moyuwanCompletedCount = records.filter(
      (r) => (r.source === "moyuwan" || r.source === "moyuwan_ledger") && r.status === "completed"
    ).length;
    const moyuwanAttemptCount = records.filter(
      (r) => r.source === "moyuwan" || r.source === "moyuwan_ledger"
    ).length;
    const activeInMoyuwan = this.activeExternalVideoIds.has(row.videoId);

    let pillKind = "none";
    let pillText = "";
    if (completedCount > 0) {
      pillKind = "completed";
      pillText = totalAttempts > completedCount
        ? `✓ 出片 ${completedCount}/${totalAttempts}`
        : `✓ 已生成 ${completedCount} 次`;
    } else if (resumableRemoteCount > 0) {
      pillKind = "remote_warn";
      pillText = `⚠ 有远端记录 ${resumableRemoteCount} · 勿重提`;
    } else if (totalAttempts > 0) {
      pillKind = "attempts";
      pillText = `◷ 曾跑 ${totalAttempts} 次`;
    }

    return {
      completedCount,
      totalAttempts,
      moyuwanCompletedCount,
      moyuwanAttemptCount,
      resumableRemoteCount,
      activeInMoyuwan,
      pillKind,
      pillText,
      records,
    };
  }

  getEpisodeCards(chapterNum) {
    this.ensureFreshMoyuwanSync();
    const t0 = performance.now();
    const dramaId = this.dramaSnapshot.dramaId;
    const chNum = Number(chapterNum);
    const rows = this.store.getEpisodeView(this.workspaceId, dramaId, chNum);
    const chapterLockedSet = this.store.getChapterLockedAssetIds(this.workspaceId, dramaId, chNum);
    const voiceOverridesMap = this.store.getVoiceOverridesMap(this.workspaceId, dramaId);
    const effectiveMarks = this.getEffectiveMarkedMap();
    const epStudioJobs = this.store.db.prepare(`
      SELECT * FROM video_jobs
      WHERE workspace_id = ? AND drama_id = ? AND chapter_num = ?
      ORDER BY created_at DESC
    `).all(this.workspaceId, dramaId, chNum);
    const studioJobsByVid = new Map();
    for (const j of epStudioJobs) {
      const arr = studioJobsByVid.get(j.video_id) || [];
      arr.push(j);
      studioJobsByVid.set(j.video_id, arr);
    }

    const cards = rows.map((row, idx) => {
      const prevRow = idx > 0 ? rows[idx - 1] : null;
      const resolveExistingFile = (ver) => {
        const fp = ver ? (this.worker?._resolveVersionLocalFile(ver) || "") : "";
        return fp && fs.existsSync(fp) ? fp : "";
      };
      const prevHasVideo = Boolean(prevRow && (prevRow.versions || []).some((v) => Boolean(resolveExistingFile(v))));
      const resolvedProv = this.adapterHost.resolveActiveVideoProvider(
        row.providerId || this.dramaSnapshot.projectMeta?.routing?.video?.providerId,
        row.modelId || this.dramaSnapshot.projectMeta?.routing?.video?.model
      );
      const provider = resolvedProv.provider;
      const effectiveRow = resolvedProv.migratedFrom
        ? { ...row, providerId: provider?.id || row.providerId, modelId: resolvedProv.modelId || row.modelId }
        : row;

      const boardInfo = this._resolveReviewStoryboardBoard(row.videoId, row.segNum, row);
      let activeVer = row.versions?.find((v) => v.versionId === row.activeVersionId) || row.versions?.[0] || null;
      let rawVideoFile = resolveExistingFile(activeVer);
      if (!rawVideoFile && Array.isArray(row.versions)) {
        const fallbackVer = row.versions.find((v) => Boolean(resolveExistingFile(v)));
        if (fallbackVer) {
          activeVer = fallbackVer;
          rawVideoFile = resolveExistingFile(fallbackVer);
        }
      }
      const markInfo = effectiveMarks.get(row.videoId) || null;
      const isMarkedActive = Boolean(
        markInfo &&
        activeVer &&
        rawVideoFile &&
        (markInfo.source === "moyuwan" || !markInfo.versionId || markInfo.versionId === activeVer.versionId)
      );
      const hasOtherVersionMarked = Boolean(markInfo && activeVer && markInfo.versionId && markInfo.versionId !== activeVer.versionId);
      const activeVideoLocalPath = activeVer && rawVideoFile
        ? this.resolveBestRevealFilePath(activeVer, row, isMarkedActive ? markInfo : null)
        : "";
      const promptSync = this.getPromptSyncInfo(row.videoId, row, activeVer);
      const shotHistory = this._buildUnifiedShotHistory(
        row,
        this.moyuwanHistoryByVideoId.get(row.videoId) || [],
        studioJobsByVid.get(row.videoId) || []
      );
      const rawPrompt = this.getRawPromptForVideo(row.videoId, row);
      const preInferredDur = inferVideoDurationFromPrompt(stripReferenceAnnotations(rawPrompt));
      // 自愈冗余时长锁：若历史导入或旧下拉曾将 durationLocked 置为 1，但锁定的秒数其实等于当前分镜自动累加时长，
      // 自动释放该冗余死锁，确保后续在提示词框或二审改镜头秒数时总时长与报价立即自动联动！
      if (row.durationLocked && Number(row.durationSec) === Number(preInferredDur)) {
        try {
          this.store.db.prepare(`
            UPDATE segment_drafts SET duration_locked = 0 WHERE workspace_id = ? AND drama_id = ? AND video_id = ?
          `).run(this.workspaceId, dramaId, row.videoId);
          row.durationLocked = false;
        } catch {}
      }
      const customTailUrl = row.customTailFrameRel
        ? `studio-media://local/${path.basename(row.customTailFrameRel)}`
        : null;

      const analysis = analyzeAndAssembleSegment({
        rawPrompt,
        assets: this.dramaSnapshot.assets,
        matcher: this.assetMatcher,
        draft: effectiveRow,
        provider,
        projectMeta: this.dramaSnapshot.projectMeta,
        moyuwanMediaDir: this.moyuwanMediaDir,
        previousSegmentHasCompletedVideo: prevHasVideo,
        previousTailFrameStudioUrl: customTailUrl,
        storyboardStudioUrl: boardInfo.studioUrl,
        chapterLockedAssetIds: chapterLockedSet,
        voiceOverridesByAssetId: voiceOverridesMap,
        extractedVoicesDir: this.extractedVoicesDir || "",
        customRefsDir: this.customRefsDir || "",
      });

      return {
        ...row,
        prevVideoId: prevRow?.videoId || "",
        prevHasVideo,
        activeVideoLocalPath,
        isMarked: isMarkedActive,
        hasOtherVersionMarked,
        markedVersionId: markInfo?.versionId || "",
        markedSource: markInfo?.source || "",
        markedExportPath: markInfo?.existsOnDisk ? markInfo.absPath : "",
        customTailFrameUrl: row.customTailFrameRel
          ? `/api/videogen/tail-media/${encodeURIComponent(path.basename(row.customTailFrameRel))}`
          : "",
        rawPrompt,
        promptSync,
        shotHistory,
        reviewBoardUrl: boardInfo.httpUrl,
        reviewBoardAbsPath: boardInfo.absPath,
        reviewBoardSource: boardInfo.sourceLabel,
        shotFrameUrls: boardInfo.shotFrameUrls,
        canRestoreReviewBoard: boardInfo.canRestoreReviewBoard,
        reviewStatus: boardInfo.reviewStatus,
        generatedDurationSec: row.versions?.length ? (row.analysis?.duration || row.durationSec || analysis.duration) : 0,
        analysis: {
          overallLight: analysis.overallLight,
          purifyMode: analysis.purifyMode,
          promptHash: analysis.promptHash,
          inferredDuration: analysis.inferredDuration,
          duration: analysis.duration,
          ratio: analysis.ratio,
          resolution: analysis.resolution,
          modelId: analysis.modelId,
          providerId: analysis.providerId,
          providerProtocol: analysis.providerProtocol,
          cliService: analysis.cliService,
          quoteSupported: analysis.quoteSupported,
          audioRefCount: analysis.audioRefCount,
          videoRefCount: analysis.videoRefCount,
          prefixId: row.prefixId || "none",
          blackVideoWillUpload: Boolean(
            analysis.finalReferencesDetailed?.some((r) => r.role === "black_pad_video")
          ),
          refTotalMax: analysis.refTotalMax,
          totalImageCount: analysis.totalImageCount,
          useTailFrame: analysis.useTailFrame,
          waitingForPrevVideo: analysis.waitingForPrevVideo,
          estimatedCredits: analysis.estimatedCredits,
          boundCards: analysis.boundCards,
          disabledCards: analysis.disabledCards,
          allDisplayCards: analysis.allDisplayCards,
          filteredMentions: analysis.filteredMentions,
          warnings: analysis.warnings,
          errors: analysis.errors,
        },
      };
    });

    const elapsedMs = Number((performance.now() - t0).toFixed(2));
    const completedDurationSec = cards
      .filter((c) => c.versions && c.versions.length > 0)
      .reduce((s, c) => s + (c.analysis.duration || 0), 0);
    const epMeta = this.episodeMdMetaByChapter.get(chNum) || {
      fileName: `第${String(chNum).padStart(2, "0")}集.md`,
      exists: false,
      mtimeMs: 0,
      updatedAtStr: "",
    };
    const hasOnDiskVideo = (c) => Boolean(c.versions && c.versions.length > 0 && c.activeVideoLocalPath);
    const completedSegmentCount = cards.filter(hasOnDiskVideo).length;
    const activeGeneratingCount = cards.filter((c) =>
      !hasOnDiskVideo(c) &&
      ((c.latestJob && ["queued", "waiting_prev_tail", "relay_wait_429", "submitting", "polling", "downloading"].includes(c.latestJob.status)) ||
       c.shotHistory?.activeInMoyuwan)
    ).length;
    const ungeneratedCount = Math.max(0, cards.length - completedSegmentCount - activeGeneratingCount);

    return {
      chapterNum: Number(chapterNum),
      queryMs: elapsedMs,
      segmentCount: cards.length,
      completedSegmentCount,
      activeGeneratingCount,
      ungeneratedCount,
      totalDurationSec: cards.reduce((s, c) => s + (c.analysis.duration || 0), 0),
      completedDurationSec,
      markedCount: cards.filter((c) => c.continuityIssue).length,
      exportMarkedCount: cards.filter((c) => c.isMarked).length,
      totalEstimatedCredits: null,
      reviewSyncMeta: {
        fileName: epMeta.fileName,
        exists: epMeta.exists,
        updatedAtStr: epMeta.updatedAtStr,
        outdatedVideoCount: cards.filter((c) => c.promptSync?.mode === "video_outdated_by_review").length,
        upToDateVideoCount: cards.filter((c) => c.promptSync?.mode === "video_up_to_date").length,
        unbornSyncedCount: cards.filter((c) => c.promptSync?.mode === "unborn_synced").length,
      },
      lights: {
        green: cards.filter((c) => c.analysis.overallLight === "green").length,
        yellow: cards.filter((c) => c.analysis.overallLight === "yellow").length,
        red: cards.filter((c) => c.analysis.overallLight === "red").length,
      },
      chapterLockedAssets: [...chapterLockedSet].map((aid) => {
        const a = this.dramaSnapshot.assets.find((x) => x.id === aid);
        return { assetId: aid, name: a?.name || aid, code: a?.code || "" };
      }),
      cards,
    };
  }

  /**
   * 0 积分发包干跑检查器（同时返回「智能净化模式」与「1:1 原生模式」对比差异，一目了然！）
   */
  previewSegmentDryRun(videoId) {
    this.ensureFreshMoyuwanSync();
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);

    const epRows = this.store.getEpisodeView(this.workspaceId, dramaId, draft.chapterNum);
    const idx = epRows.findIndex((x) => x.videoId === videoId);
    const prevRow = idx > 0 ? epRows[idx - 1] : null;
    const prevHasVideo = Boolean(prevRow && prevRow.versions?.length > 0);

    const resolvedProv = this.adapterHost.resolveActiveVideoProvider(
      draft.providerId || this.dramaSnapshot.projectMeta?.routing?.video?.providerId,
      draft.modelId || this.dramaSnapshot.projectMeta?.routing?.video?.model
    );
    const provider = resolvedProv.provider;
    const effectiveDraft = resolvedProv.migratedFrom
      ? { ...draft, providerId: provider?.id || draft.providerId, modelId: resolvedProv.modelId || draft.modelId }
      : draft;
    const rawPrompt = this.getRawPromptForVideo(videoId, draft);
    const chapterLockedSet = this.store.getChapterLockedAssetIds(this.workspaceId, dramaId, draft.chapterNum);
    const voiceOverridesMap = this.store.getVoiceOverridesMap(this.workspaceId, dramaId);
    const boardInfo = this._resolveReviewStoryboardBoard(draft.videoId, draft.segNum, draft);
    const customTailUrl = draft.customTailFrameRel
      ? `studio-media://local/${path.basename(draft.customTailFrameRel)}`
      : null;

    const currentRun = analyzeAndAssembleSegment({
      rawPrompt,
      assets: this.dramaSnapshot.assets,
      matcher: this.assetMatcher,
      draft: effectiveDraft,
      provider,
      projectMeta: this.dramaSnapshot.projectMeta,
      moyuwanMediaDir: this.moyuwanMediaDir,
      previousSegmentHasCompletedVideo: prevHasVideo,
      previousTailFrameStudioUrl: customTailUrl,
      storyboardStudioUrl: boardInfo.studioUrl,
      chapterLockedAssetIds: chapterLockedSet,
      voiceOverridesByAssetId: voiceOverridesMap,
      extractedVoicesDir: this.extractedVoicesDir || "",
      customRefsDir: this.customRefsDir || "",
    });

    const nativeRun = analyzeAndAssembleSegment({
      rawPrompt,
      assets: this.dramaSnapshot.assets,
      matcher: this.assetMatcher,
      draft: { ...effectiveDraft, purifyMode: false },
      provider,
      projectMeta: this.dramaSnapshot.projectMeta,
      moyuwanMediaDir: this.moyuwanMediaDir,
      previousSegmentHasCompletedVideo: prevHasVideo,
    });

    return {
      videoId,
      title: draft.title,
      chapterNum: draft.chapterNum,
      segNum: draft.segNum,
      providerId: provider?.id || draft.providerId || "",
      providerName: provider?.name || "未选厂商",
      providerProtocol: currentRun.providerProtocol,
      cliService: currentRun.cliService,
      quoteSupported: currentRun.quoteSupported,
      activeMode: draft.purifyMode !== false ? "purified" : "native_1to1",
      activePayload: currentRun.submissionInput,
      referencesDetailed: currentRun.finalReferencesDetailed,
      filteredMentions: currentRun.filteredMentions,
      warnings: currentRun.warnings,
      errors: currentRun.errors,
      estimatedCredits: currentRun.estimatedCredits,
      comparisonWithNative: {
        purifiedImageCount: currentRun.totalImageCount,
        nativeImageCount: nativeRun.totalImageCount,
        removedGhostCards: currentRun.filteredMentions.map((f) => `${f.name} (${f.reason})`),
      },
    };
  }

  /**
   * 单段草稿微调：踢卡(×)、补卡(+)、一键纠正变体服装、开关尾帧、开关净化模式、切换模型/清晰度、写回分镜真源
   */
  updateSegmentDraft(videoId, actionPatch = {}) {
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);

    const excluded = new Set(draft.excludedAssetIds || []);
    const added = new Set(draft.addedAssetIds || []);
    let selectedOrder = [...(draft.selectedAssetIds || [])];

    if (actionPatch.resetExcluded) {
      excluded.clear();
    }
    if (actionPatch.kickAssetId) {
      excluded.add(actionPatch.kickAssetId);
      added.delete(actionPatch.kickAssetId);
      selectedOrder = selectedOrder.filter((id) => id !== actionPatch.kickAssetId);
    }
    if (actionPatch.addAssetId) {
      excluded.delete(actionPatch.addAssetId);
      added.add(actionPatch.addAssetId);
      if (!selectedOrder.includes(actionPatch.addAssetId)) selectedOrder.push(actionPatch.addAssetId);
    }
    if (actionPatch.replaceVariant && actionPatch.replaceVariant.fromId && actionPatch.replaceVariant.toId) {
      const { fromId, toId } = actionPatch.replaceVariant;
      excluded.add(fromId);
      added.delete(fromId);
      excluded.delete(toId);
      added.add(toId);
      const pos = selectedOrder.indexOf(fromId);
      if (pos !== -1) selectedOrder[pos] = toId;
      else selectedOrder.push(toId);
    }
    if (Array.isArray(actionPatch.reorderAssetIds)) {
      selectedOrder = [...new Set(actionPatch.reorderAssetIds)];
    }

    const prevPromptBeforePatch = this.getRawPromptForVideo(videoId, draft);
    const prevInferredDur = inferVideoDurationFromPrompt(stripReferenceAnnotations(prevPromptBeforePatch));
    let promptEditedInPatch = false;

    // 支持一键放弃本页微调恢复二审原稿，或把本页微调无损写回二审真源 03_分镜成品/第XX集.md
    if (actionPatch.resetToReviewSource) {
      draft.promptOverride = "";
      promptEditedInPatch = true;
    } else if (actionPatch.commitOverrideToSource && this.localStoryboardDir) {
      let toWrite = typeof actionPatch.promptText === "string" ? actionPatch.promptText : (draft.promptOverride || "");
      if (toWrite.trim()) {
        const shotSum = sumExplicitShotDurations(stripReferenceAnnotations(toWrite));
        if (shotSum.count > 0) toWrite = syncPromptDurationHeaders(toWrite, shotSum.roundedSec);
        this._syncSegmentPromptToEpisodeMarkdown(draft.chapterNum, draft.segNum, toWrite);
        this.reloadDramaMetadata();
        draft.promptOverride = "";
        promptEditedInPatch = true;
      }
    } else if (typeof actionPatch.promptText === "string") {
      let nextPromptText = actionPatch.promptText;
      const shotSum = sumExplicitShotDurations(stripReferenceAnnotations(nextPromptText));
      if (shotSum.count > 0 && shotSum.roundedSec !== prevInferredDur) {
        nextPromptText = syncPromptDurationHeaders(nextPromptText, shotSum.roundedSec);
      }
      const reviewNow = (this.videoTextByVideoId.get(videoId) || "").trim();
      if (nextPromptText.trim() === reviewNow) {
        draft.promptOverride = "";
      } else {
        draft.promptOverride = nextPromptText;
      }
      if (actionPatch.syncToSourceMarkdown && this.localStoryboardDir) {
        this._syncSegmentPromptToEpisodeMarkdown(draft.chapterNum, draft.segNum, nextPromptText);
        this.reloadDramaMetadata();
        draft.promptOverride = "";
      }
      promptEditedInPatch = true;
    }

    const nextPromptAfterPatch = this.getRawPromptForVideo(videoId, draft);
    const nextInferredDur = inferVideoDurationFromPrompt(stripReferenceAnnotations(nextPromptAfterPatch));

    let nextDurationSec = draft.durationSec;
    let nextDurationLocked = draft.durationLocked;
    if (actionPatch.durationSec !== undefined) {
      nextDurationSec = Number(actionPatch.durationSec);
      nextDurationLocked =
        actionPatch.durationLocked !== undefined
          ? (Boolean(actionPatch.durationLocked) && nextDurationSec !== nextInferredDur)
          : (nextDurationSec !== nextInferredDur);
    } else if (actionPatch.durationLocked !== undefined) {
      nextDurationLocked = Boolean(actionPatch.durationLocked);
      if (!nextDurationLocked) nextDurationSec = nextInferredDur;
    } else if (promptEditedInPatch && nextInferredDur !== prevInferredDur) {
      // 导演在提示词框或简要说明里改了镜头秒数 -> 自动释放旧时长锁并实时跟随新秒数！
      nextDurationSec = nextInferredDur;
      nextDurationLocked = false;
    }

    const nextDraft = this.store.saveDraft({
      ...draft,
      providerId: actionPatch.providerId ?? draft.providerId,
      modelId: actionPatch.modelId ?? draft.modelId,
      ratio: actionPatch.ratio ?? draft.ratio,
      resolution: actionPatch.resolution ?? draft.resolution,
      durationSec: nextDurationSec,
      durationLocked: nextDurationLocked,
      prefixId: actionPatch.prefixId ?? draft.prefixId,
      tailFrameEnabled: actionPatch.tailFrameEnabled !== undefined ? Boolean(actionPatch.tailFrameEnabled) : draft.tailFrameEnabled,
      storyboardRefEnabled: actionPatch.storyboardRefEnabled !== undefined ? Boolean(actionPatch.storyboardRefEnabled) : draft.storyboardRefEnabled,
      purifyMode: actionPatch.purifyMode !== undefined ? Boolean(actionPatch.purifyMode) : draft.purifyMode,
      continuityIssue: actionPatch.continuityIssue !== undefined ? Boolean(actionPatch.continuityIssue) : draft.continuityIssue,
      activeVersionId: actionPatch.activeVersionId ?? draft.activeVersionId,
      selectedAssetIds: selectedOrder,
      excludedAssetIds: [...excluded],
      addedAssetIds: [...added],
    });

    return nextDraft;
  }

  _syncSegmentPromptToEpisodeMarkdown(chapterNum, segNum, newSegText) {
    const epFile = path.join(this.localStoryboardDir, `第${String(chapterNum).padStart(2, "0")}集.md`);
    if (!fs.existsSync(epFile)) return false;
    const orig = fs.readFileSync(epFile, "utf8");
    const allH2Re = /^#{1,2}\s+([^\n]*)$/gm;
    const allHeadings = [...orig.matchAll(allH2Re)];
    const targetIdx = allHeadings.findIndex((m) => {
      const sm = /第\s*(\d+)\s*段/.exec(m[1] || "");
      return sm && Number(sm[1]) === Number(segNum);
    });
    if (targetIdx === -1) return false;

    const start = allHeadings[targetIdx].index;
    const end = targetIdx + 1 < allHeadings.length ? allHeadings[targetIdx + 1].index : orig.length;
    const origChunk = orig.slice(start, end);
    const bakDir = path.join(path.dirname(this.store.dbPath === ":memory:" ? epFile : this.store.dbPath), "prompt_backups");
    fs.mkdirSync(bakDir, { recursive: true });

    // 备份节流：同一集同一段 60 秒内至多保留 1 份备份，总备份上限 30 份，高频改词零磁盘垃圾
    this._lastBakAtMap = this._lastBakAtMap || new Map();
    const bakKey = `${chapterNum}:${segNum}`;
    const nowMs = Date.now();
    if (nowMs - (this._lastBakAtMap.get(bakKey) || 0) > 60000) {
      this._lastBakAtMap.set(bakKey, nowMs);
      fs.writeFileSync(path.join(bakDir, `ep${chapterNum}_seg${segNum}_${nowMs}.md.bak`), origChunk, "utf8");
      try {
        const baks = fs.readdirSync(bakDir).filter((f) => f.endsWith(".md.bak")).sort();
        while (baks.length > 30) {
          fs.unlinkSync(path.join(bakDir, baks.shift()));
        }
      } catch {}
    }

    // 无损写回：若原 .md 段内包含外层「场景/人物/道具」元数据 + ```text ... ``` 围栏，严密保留外层元数据仅更新标题与围栏正文！
    const fenceRe = /(```(?:text)?\s*\r?\n)([\s\S]*?)(\r?\n```)/;
    let replacementChunk = newSegText.trim();
    if (fenceRe.test(origChunk)) {
      const headLineMatch = /^\s*(##\s+[^\n]+)\n+([\s\S]*)$/.exec(newSegText.trim());
      const nextHeadLine = headLineMatch ? headLineMatch[1].trim() : "";
      const nextInnerBody = (headLineMatch ? headLineMatch[2] : newSegText).trim();
      let patched = origChunk;
      if (nextHeadLine) {
        patched = patched.replace(/^#{1,2}\s+[^\n]+/, nextHeadLine);
      }
      patched = patched.replace(fenceRe, (_m, openFence, _oldInner, closeFence) => `${openFence}${nextInnerBody}${closeFence}`);
      replacementChunk = patched.trim();
    }

    const updated = orig.slice(0, start) + replacementChunk + "\n\n" + orig.slice(end).replace(/^\s+/, "");
    // 原子替换写盘（tmp + renameSync），严防高并发读写或 fs.watch 读到半截残损文件！
    const tmpEpFile = `${epFile}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 6)}`;
    fs.writeFileSync(tmpEpFile, updated, "utf8");
    fs.renameSync(tmpEpFile, epFile);
    return true;
  }

  /**
   * 批量或单段发车入队（支持 onlyUngenerated 防重扣已有片、支持 onlyReviewOutdated 一键精准重跑二审改稿段）
   */
  enqueueEpisodeOrSegments({
    chapterNum,
    videoIds = null,
    skipRedBlocked = true,
    onlyUngenerated = false,
    onlyReviewOutdated = false,
  }) {
    // 发车前自动把本章任何尚未失焦落盘的框内缓冲刷入唯一真源 .md，确保绝对单脑一致
    const preRows = this.store.getEpisodeView(this.workspaceId, this.dramaSnapshot.dramaId, Number(chapterNum));
    for (const r of preRows) {
      if (r.promptOverride && r.promptOverride.trim() && this.localStoryboardDir) {
        this._syncSegmentPromptToEpisodeMarkdown(r.chapterNum, r.segNum, r.promptOverride);
        this.store.saveDraft({ ...r, promptOverride: "" });
      }
    }
    if (this.localStoryboardDir) this.reloadDramaMetadata();

    const epView = this.getEpisodeCards(chapterNum);
    let targetCards = Array.isArray(videoIds) && videoIds.length
      ? epView.cards.filter((c) => videoIds.includes(c.videoId))
      : epView.cards;

    if (onlyReviewOutdated) {
      targetCards = targetCards.filter((c) => c.promptSync?.mode === "video_outdated_by_review");
    }

    const enqueued = [];
    const skippedRed = [];
    const skippedAlreadyGenerated = [];
    const deduplicated = [];

    // 记录本次入队集合，以便第 02 段若开了尾帧且第 01 段也在排队/未出片，自动挂载 dependsOnVideoId！
    const queuedVideoSet = new Set();

    for (const card of targetCards) {
      const hasRealDiskVideo = Boolean(card.versions && card.versions.length > 0 && card.activeVideoLocalPath);
      if (onlyUngenerated && (hasRealDiskVideo || card.shotHistory?.activeInMoyuwan)) {
        skippedAlreadyGenerated.push({
          videoId: card.videoId,
          title: card.title,
          reason: card.shotHistory?.activeInMoyuwan ? "墨鱼丸正在生成中" : "已有成片",
        });
        continue;
      }
      if (card.analysis.overallLight === "red") {
        if (skipRedBlocked) {
          skippedRed.push({
            videoId: card.videoId,
            title: card.title,
            errors: card.analysis.errors,
          });
          continue;
        }
        throw new Error(`${card.title} 存在阻断错误: ${card.analysis.errors.map((e) => e.message).join("; ")}`);
      }

      const dry = this.previewSegmentDryRun(card.videoId);
      const payloadWithSnap = {
        ...(dry.activePayload || {}),
        _rawPromptSnapshot: card.rawPrompt,
      };
      let dependsOnVideoId = "";
      if (card.analysis.useTailFrame && card.prevVideoId) {
        if (!card.prevHasVideo || queuedVideoSet.has(card.prevVideoId)) {
          dependsOnVideoId = card.prevVideoId;
        }
      }

      const res = this.store.enqueueJob({
        workspaceId: this.workspaceId,
        dramaId: this.dramaSnapshot.dramaId,
        videoId: card.videoId,
        chapterNum: card.chapterNum,
        segNum: card.segNum,
        jobType: "full",
        providerId: card.analysis.providerId,
        modelId: card.analysis.modelId,
        dependsOnVideoId,
        promptHash: card.analysis.promptHash,
        payload: payloadWithSnap,
        estimatedCredits: card.analysis.estimatedCredits,
      });

      queuedVideoSet.add(card.videoId);
      if (res.deduplicated) deduplicated.push(res.job);
      else enqueued.push(res.job);
    }

    if (enqueued.length > 0) {
      this.worker.kick();
    }

    return { enqueued, skippedRed, skippedAlreadyGenerated, deduplicated };
  }

  /**
   * 0 积分首尾微裁剪（救活最后 0.5~1s 崩坏帧，不用花积分重跑！）
   */
  async trimVersionZeroCredit({ videoId, versionId, startSec = 0, endSec }) {
    const dramaId = this.dramaSnapshot.dramaId;
    const versions = this.store.getVideoVersions(this.workspaceId, dramaId, videoId);
    const targetVer = versions.find((v) => v.versionId === versionId) || versions[0];
    if (!targetVer) throw new Error("未找到可裁剪的成片版本");

    const srcFile = this.worker._resolveVersionLocalFile(targetVer);
    if (!srcFile || !fs.existsSync(srcFile)) throw new Error("未找到本地视频源文件");

    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    const outName = allocateCleanVideoFilename(this.worker.mediaOutputDir, {
      chapterNum: draft?.chapterNum || targetVer.chapterNum || 1,
      segNum: draft?.segNum || targetVer.segNum || 1,
      tag: "微裁版",
      ext: ".mp4",
    });
    const outPath = path.join(this.worker.mediaOutputDir, outName);
    const s = Math.max(0, Number(startSec || 0));
    const dur = Number(endSec) - s;
    if (!(dur >= 0.5)) throw new Error("裁剪后有效时长需至少 0.5 秒");

    await execFileAsync(
      resolveMediaBin("ffmpeg"),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        s.toFixed(3),
        "-i",
        srcFile,
        "-t",
        dur.toFixed(3),
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-c:a",
        "aac",
        outPath,
      ],
      { timeout: 60000 }
    );

    const probe = await probeLocalVideoFile(outPath);
    const newVerId = this.store.addVersion({
      workspaceId: this.workspaceId,
      dramaId,
      videoId,
      chapterNum: draft.chapterNum,
      segNum: draft.segNum,
      sourceKind: "trimmed",
      label: `微裁精修版 (${s.toFixed(1)}s~${Number(endSec).toFixed(1)}s · 0积分)`,
      mediaId: outName,
      mediaRelPath: `generated-videos/${outName}`,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      makeActive: true,
    });

    return { versionId: newVerId, durationSec: probe.durationSec, filePath: outPath };
  }

  searchAssets(query = "", typeFilter = "") {
    this.ensureFreshMoyuwanSync();
    const q = String(query || "").trim().toLowerCase();
    const voiceOverridesMap = this.store.getVoiceOverridesMap(this.workspaceId, this.dramaSnapshot.dramaId);
    const baseByName = new Map(
      this.dramaSnapshot.assets
        .filter((x) => x && x.type === "character" && x.name && !String(x.name).includes("·"))
        .map((x) => [String(x.name).trim(), x])
    );
    return this.dramaSnapshot.assets
      .filter((a) => {
        if (typeFilter && a.type !== typeFilter) return false;
        if (!q) return true;
        return (
          String(a.name || "").toLowerCase().includes(q) ||
          String(a.code || "").toLowerCase().includes(q) ||
          (a.aliases || []).some((al) => String(al).toLowerCase().includes(q))
        );
      })
      .slice(0, 80)
      .map((a) => {
        const picked = pickCanonicalAssetImage(a, this.moyuwanMediaDir);
        let hasVoice = Boolean(a.voice?.id || a.voice?.url || voiceOverridesMap.has(a.id));
        if (!hasVoice && a.type === "character" && String(a.name || "").includes("·")) {
          const base = baseByName.get(String(a.name).split("·", 1)[0].trim());
          if (base && (base.voice?.id || base.voice?.url || voiceOverridesMap.has(base.id))) {
            hasVoice = true;
          }
        }
        return {
          id: a.id,
          code: a.code || "",
          name: a.name,
          type: a.type,
          hasImage: picked.hasImage,
          imageId: picked.imageId,
          hasVoice,
        };
      });
  }

  /**
   * 为「5x5 宫格选集小窗口」提供全剧各章「资产缺图统计 (区分常规资产 vs UI面板)」+「视频成片进度 + 二审待重跑提示」
   */
  getChapterGridStats() {
    this.ensureFreshMoyuwanSync();
    const assets = this.dramaSnapshot.assets || [];
    const videos = this.dramaSnapshot.videos || [];
    const dramaId = this.dramaSnapshot.dramaId;
    const progMap = new Map(
      (this.store.getAllChapterProgress(this.workspaceId, dramaId) || []).map((p) => [Number(p.chapterNum), p])
    );

    const imgOkById = new Map();
    for (const a of assets) {
      imgOkById.set(a.id, pickCanonicalAssetImage(a, this.moyuwanMediaDir).hasImage);
    }

    const docIdsByChap = new Map();
    const segCountByChap = new Map();
    for (const v of videos) {
      if (!v.chapterNumber && !String(v.content || "").trim()) continue;
      const ch = Number(v.chapterNumber || 1);
      if (!docIdsByChap.has(ch)) docIdsByChap.set(ch, new Set());
      if (v.docId) docIdsByChap.get(ch).add(v.docId);
      segCountByChap.set(ch, (segCountByChap.get(ch) || 0) + 1);
    }

    const chapters = {};
    for (const ch of this.chapters) {
      const dSet = docIdsByChap.get(ch) || new Set();
      const linked = assets.filter((a) =>
        (a.refs || []).some((r) => (r.docId && dSet.has(r.docId)) || Number(r.chapterNumber) === ch)
      );
      let missingCore = 0;
      let missingUi = 0;
      for (const a of linked) {
        if (!imgOkById.get(a.id)) {
          if (String(a.name || "").startsWith("UI·") || a.uiRole) missingUi++;
          else missingCore++;
        }
      }
      const prog = progMap.get(ch);
      const epRows = this.store.getEpisodeView(this.workspaceId, dramaId, ch);
      let outdatedVideos = 0;
      for (const r of epRows) {
        const activeVer = r.versions?.find((v) => v.versionId === r.activeVersionId) || r.versions?.[0] || null;
        if (activeVer && this.getPromptSyncInfo(r.videoId, r, activeVer).mode === "video_outdated_by_review") {
          outdatedVideos++;
        }
      }
      chapters[ch] = {
        chapter: ch,
        segments: prog?.totalCount || segCountByChap.get(ch) || epRows.length || 0,
        completedVideos: prog?.completedCount || 0,
        outdatedVideos,
        totalLinked: linked.length,
        missingAll: missingCore + missingUi,
        missingCore,
        missingUi,
      };
    }

    return {
      ok: true,
      dramaId,
      dramaName: this.dramaSnapshot.name,
      totalAssets: assets.length,
      chapters,
    };
  }

  /**
   * 强制重扫墨鱼丸分片与 media 目录，执行 100% 资产图对账审计（核验零破损、零漏图）
   */
  getAssetSyncAudit({ forceReload = true } = {}) {
    if (forceReload) this.reloadDramaMetadata();
    else this.ensureFreshMoyuwanSync();

    const assets = this.dramaSnapshot.assets || [];
    const byType = { character: { total: 0, imaged: 0 }, scene: { total: 0, imaged: 0 }, prop: { total: 0, imaged: 0 } };
    const ungeneratedInMoyuwan = [];
    const brokenOnDisk = [];

    for (const a of assets) {
      const t = byType[a.type] ? a.type : "prop";
      byType[t].total++;
      const declaredId = a.videoImageId || (Array.isArray(a.images) && a.images.length ? a.images[a.images.length - 1]?.id : "");
      const picked = pickCanonicalAssetImage(a, this.moyuwanMediaDir);
      if (picked.hasImage) {
        byType[t].imaged++;
      } else if (declaredId) {
        brokenOnDisk.push({ id: a.id, code: a.code || "", name: a.name, type: a.type, declaredId });
      } else {
        ungeneratedInMoyuwan.push({ id: a.id, code: a.code || "", name: a.name, type: a.type });
      }
    }

    return {
      ok: true,
      syncedAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      dramaName: this.dramaSnapshot.name,
      totalAssets: assets.length,
      imagedAssets: assets.length - ungeneratedInMoyuwan.length - brokenOnDisk.length,
      brokenCount: brokenOnDisk.length,
      ungeneratedCount: ungeneratedInMoyuwan.length,
      byType,
      brokenOnDisk,
      ungeneratedInMoyuwan,
    };
  }

  /**
   * 失败 / 已取消 / 待确认任务一键重新生成（自动拉取最新分镜词与最新资产图重新入队）
   */
  retryQueueJob(jobId) {
    this.ensureFreshMoyuwanSync();
    const oldJob = this.store.getJob(jobId);
    if (!oldJob) throw new Error("未找到该任务记录");
    if (["submitting", "polling", "downloading"].includes(oldJob.status)) {
      throw new Error("该任务正在云端生成中，无需重复重试");
    }
    if (["failed", "cancelled", "unconfirmed_manual"].includes(oldJob.status)) {
      this.store.deleteFinishedJob(jobId);
    }
    const out = this.enqueueEpisodeOrSegments({
      chapterNum: oldJob.chapterNum,
      videoIds: [oldJob.videoId],
      skipRedBlocked: false,
      onlyUngenerated: false,
    });
    return {
      ok: true,
      enqueued: out.enqueued,
      deduplicated: out.deduplicated,
    };
  }

  /* ==================== 导演实战 6 大高价值精修能力 ==================== */

  /**
   * 1) 📷 尾帧肉眼验帧 + 往前微调 (-0.1s ~ -2.0s) 换干净睁眼帧 + 一键锁定供下段衔接
   */
  async inspectOrLockTailFrame({
    videoId,
    sourceMode = "self",
    offsetFromEndSec = 0.15,
    lockForNext = false,
  }) {
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);

    const epRows = this.store.getEpisodeView(this.workspaceId, dramaId, draft.chapterNum);
    const idx = epRows.findIndex((x) => x.videoId === videoId);
    const sourceRow = sourceMode === "prev" ? (idx > 0 ? epRows[idx - 1] : null) : epRows[idx];
    const consumerRow = sourceMode === "prev" ? epRows[idx] : (idx + 1 < epRows.length ? epRows[idx + 1] : null);

    if (!sourceRow || !sourceRow.versions?.length) {
      throw new Error(sourceMode === "prev" ? "上一段暂无已生成成片，无法提取衔接尾帧" : "本段暂无已生成成片，无法提取尾帧");
    }

    const activeVer = sourceRow.versions.find((v) => v.versionId === sourceRow.activeVersionId) || sourceRow.versions[0];
    const srcMp4 = this.worker._resolveVersionLocalFile(activeVer);
    if (!srcMp4 || !fs.existsSync(srcMp4)) throw new Error("未找到成片本地视频文件");

    const cleanOffset = Math.max(0.05, Math.min(4.0, Number(offsetFromEndSec) || 0.15));
    const tailDir = this.worker.tailCacheDir;
    fs.mkdirSync(tailDir, { recursive: true });
    const outName = `tail_ch${draft.chapterNum}_seg${sourceRow.segNum}_off${Math.round(cleanOffset * 100)}_${Date.now()}.png`;
    const outPath = path.join(tailDir, outName);

    await execFileAsync(
      resolveMediaBin("ffmpeg"),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-sseof",
        `-${cleanOffset.toFixed(2)}`,
        "-i",
        srcMp4,
        "-vf",
        "reverse",
        "-frames:v",
        "1",
        outPath,
      ],
      { timeout: 15000 }
    );

    let lockedConsumerVideoId = "";
    if (lockForNext && consumerRow) {
      this.store.saveDraft({
        ...consumerRow,
        tailFrameEnabled: true,
        customTailFrameRel: `tail-frames/${outName}`,
      });
      lockedConsumerVideoId = consumerRow.videoId;
    }

    return {
      ok: true,
      sourceVideoId: sourceRow.videoId,
      sourceTitle: sourceRow.title,
      consumerVideoId: consumerRow?.videoId || "",
      consumerTitle: consumerRow?.title || "",
      lockedConsumerVideoId,
      offsetFromEndSec: cleanOffset,
      fileName: outName,
      absPath: outPath,
      url: `/api/videogen/tail-media/${encodeURIComponent(outName)}`,
    };
  }

  /**
   * 2) + 上传本地视频 / ↑ 替换成片（保留全部旧版本在历史中，自动测时长分辨率并同步导出夹、供下段抽尾帧）
   */
  async uploadLocalVideoForSegment({ videoId, srcFilePath, originalFileName = "external.mp4" }) {
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);
    if (!srcFilePath || !fs.existsSync(srcFilePath)) throw new Error("上传的临时视频文件不存在");

    const ext = path.extname(originalFileName || ".mp4") || ".mp4";
    const outName = allocateCleanVideoFilename(this.worker.mediaOutputDir, {
      chapterNum: draft.chapterNum,
      segNum: draft.segNum,
      tag: "上传版",
      ext,
    });
    fs.mkdirSync(this.worker.mediaOutputDir, { recursive: true });
    const destPath = path.join(this.worker.mediaOutputDir, outName);
    fs.copyFileSync(srcFilePath, destPath);

    const probe = await probeLocalVideoFile(destPath);
    const verId = this.store.addVersion({
      workspaceId: this.workspaceId,
      dramaId,
      videoId,
      chapterNum: draft.chapterNum,
      segNum: draft.segNum,
      sourceKind: "manual_upload",
      label: `本地上传版 (${path.basename(originalFileName).slice(0, 20)} · ${probe.durationSec.toFixed(1)}s)`,
      mediaId: outName,
      mediaRelPath: `generated-videos/${outName}`,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      makeActive: true,
    });

    if (this.worker.desktopExportDir) {
      const dramaSub = path.join(this.worker.desktopExportDir, this.workspaceId || dramaId);
      fs.mkdirSync(dramaSub, { recursive: true });
      const expName = `${Number(draft.chapterNum)}-${Number(draft.segNum)}${ext}`;
      fs.copyFileSync(destPath, path.join(dramaSub, expName));
    }

    return {
      ok: true,
      versionId: verId,
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
      filePath: destPath,
    };
  }

  /**
   * 3) 🔊 从成片指定区间截取音频并一键绑定为角色固定音色（全剧含该角色所有换装/戴帽变体自动生效！）
   */
  async extractVoiceAndBindCharacter({ videoId, versionId = "", startSec = 0, endSec = 3, bindAssetId = "" }) {
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);

    const versions = this.store.getVideoVersions(this.workspaceId, dramaId, videoId);
    const targetVer = versions.find((v) => v.versionId === versionId) || versions[0];
    if (!targetVer) throw new Error("本段暂无成片，无法提取音色");

    const srcMp4 = this.worker._resolveVersionLocalFile(targetVer);
    if (!srcMp4 || !fs.existsSync(srcMp4)) throw new Error("未找到本地成片源文件");

    const s = Math.max(0, Number(startSec || 0));
    const dur = Number(endSec) - s;
    if (!(dur >= 0.4 && dur <= 30)) throw new Error("音色截取区间建议在 0.5 ~ 30 秒之间");

    const voiceDir = this.extractedVoicesDir || path.join(path.dirname(this.worker.mediaOutputDir), "extracted-voices");
    fs.mkdirSync(voiceDir, { recursive: true });
    const outName = `voice_ch${draft.chapterNum}_s${draft.segNum}_${crypto.randomUUID().slice(0, 8)}.mp3`;
    const outPath = path.join(voiceDir, outName);

    await execFileAsync(
      resolveMediaBin("ffmpeg"),
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        s.toFixed(3),
        "-i",
        srcMp4,
        "-t",
        dur.toFixed(3),
        "-vn",
        "-acodec",
        "libmp3lame",
        "-q:a",
        "2",
        outPath,
      ],
      { timeout: 25000 }
    );

    let boundAssetName = "";
    if (bindAssetId) {
      const targetAsset = this.dramaSnapshot.assets.find((a) => a.id === bindAssetId);
      boundAssetName = targetAsset?.name || bindAssetId;
      this.store.setCharacterVoiceOverride({
        workspaceId: this.workspaceId,
        dramaId,
        assetId: bindAssetId,
        voiceFile: outName,
        label: `第${draft.chapterNum}章${draft.title} (${s.toFixed(1)}s~${Number(endSec).toFixed(1)}s)`,
        durationSec: dur,
      });
    }

    return {
      ok: true,
      voiceFile: outName,
      absPath: outPath,
      url: `/api/videogen/voice-media/${encodeURIComponent(outName)}`,
      durationSec: dur,
      boundAssetId: bindAssetId,
      boundAssetName,
    };
  }

  /**
   * 4) 🔒 本集上锁/解锁素材（整章自动屏蔽或恢复）
   */
  toggleChapterAssetLock({ chapterNum, assetId, locked = true }) {
    const lockedIds = this.store.setChapterAssetLock(
      this.workspaceId,
      this.dramaSnapshot.dramaId,
      Number(chapterNum),
      assetId,
      Boolean(locked)
    );
    return { ok: true, chapterNum: Number(chapterNum), lockedAssetIds: lockedIds };
  }

  /**
   * 5) 📥 一键按集段标准顺序导出本章全部当前选定成片（直通剪映/PR目录）
   */
  exportEpisodeVideos({ chapterNum }) {
    const ch = Number(chapterNum);
    const dramaId = this.dramaSnapshot.dramaId;
    const rows = this.store.getEpisodeView(this.workspaceId, dramaId, ch);
    const baseExport = this.worker.desktopExportDir || path.join(path.dirname(this.worker.mediaOutputDir), "desktop-export");
    const epDir = path.join(baseExport, `第${String(ch).padStart(2, "0")}集_成片汇总`);
    fs.mkdirSync(epDir, { recursive: true });

    const exported = [];
    const missingSegNums = [];

    for (const r of rows) {
      const activeVer = r.versions?.find((v) => v.versionId === r.activeVersionId) || r.versions?.[0];
      const src = activeVer ? this.worker._resolveVersionLocalFile(activeVer) : "";
      if (src && fs.existsSync(src)) {
        const ext = path.extname(src) || ".mp4";
        const destName = `第${String(ch).padStart(2, "0")}集_第${String(r.segNum).padStart(2, "0")}段${ext}`;
        const destPath = path.join(epDir, destName);
        fs.copyFileSync(src, destPath);
        exported.push({ segNum: r.segNum, fileName: destName, absPath: destPath });
      } else {
        missingSegNums.push(r.segNum);
      }
    }

    return {
      ok: true,
      chapterNum: ch,
      totalSegments: rows.length,
      exportedCount: exported.length,
      missingSegNums,
      exportDir: epDir,
      files: exported,
    };
  }

  /**
   * 6) 拖拽 / ⌘V 粘贴临时参考图片·音频·视频到当前分段
   */
  addCustomReferenceFile({ videoId, srcFilePath, originalName = "pasted.png", mimeType = "image/png" }) {
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);
    if (!srcFilePath || !fs.existsSync(srcFilePath)) throw new Error("粘贴/拖入的临时素材不存在");

    const cDir = this.customRefsDir || path.join(path.dirname(this.worker.mediaOutputDir), "custom-refs");
    fs.mkdirSync(cDir, { recursive: true });
    const ext = path.extname(originalName) || (mimeType.startsWith("audio/") ? ".mp3" : mimeType.startsWith("video/") ? ".mp4" : ".png");
    const kind = mimeType.startsWith("audio/") || /\.(mp3|wav|m4a)$/i.test(ext)
      ? "audio"
      : (mimeType.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(ext) ? "video" : "image");
    const id = `cref_${crypto.randomUUID().slice(0, 8)}`;
    const outName = `${id}${ext}`;
    const destPath = path.join(cDir, outName);
    fs.copyFileSync(srcFilePath, destPath);

    const nextRefs = [
      ...(draft.customRefs || []),
      {
        id,
        name: path.basename(originalName, path.extname(originalName)).slice(0, 18) || "临时素材",
        kind,
        fileName: outName,
        mimeType,
      },
    ];
    const updated = this.store.saveDraft({ ...draft, customRefs: nextRefs });
    return { ok: true, added: nextRefs[nextRefs.length - 1], draft: updated };
  }

  removeCustomReferenceFile({ videoId, customRefId }) {
    const dramaId = this.dramaSnapshot.dramaId;
    const draft = this.store.getDraft(this.workspaceId, dramaId, videoId);
    if (!draft) throw new Error(`未找到分段: ${videoId}`);
    const nextRefs = (draft.customRefs || []).filter((x) => x.id !== customRefId);
    const updated = this.store.saveDraft({ ...draft, customRefs: nextRefs });
    return { ok: true, draft: updated };
  }

  /**
   * 7) 轻量按需查余量 / 通道状态（直连即梦 CLI、Updream CLI 与墨鱼丸本机桥实时查询，零后台轮询卡顿）
   */
  async checkProvidersAccountStatus({ force = false } = {}) {
    return await this.adapterHost.queryProvidersLiveBalance({ force });
  }

  /* ==================== 8) 无乱码中文命名迁移 & 墨鱼丸同款「标记定稿 -> 桌面文件夹自动同步」闭环 ==================== */

  sanitizeExportSegment(s, fb = "未命名剧目") {
    const cleaned = String(s || "")
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_")
      .trim();
    return cleaned || fb;
  }

  /**
   * 自动无损迁移旧版以 36 位剧目 UUID 开头的乱码视频文件（如 00000000-...--ep15-seg01-d611688a.mp4）
   * -> 重命名为干净可读的「第15章 · 视频01 · 第01段.mp4」，并同步更新 SQLite 与 06_成片导出
   */
  migrateLegacyGeneratedFilenames() {
    if (!this.worker?.mediaOutputDir || !this.dramaSnapshot?.dramaId) {
      return { migratedCount: 0, migrated: [] };
    }
    const dramaId = this.dramaSnapshot.dramaId;
    const rows = this.store.db.prepare(`
      SELECT version_id, video_id, chapter_num, seg_num, version_no, source_kind, media_id, media_rel_path
      FROM video_versions
      WHERE workspace_id = ? AND drama_id = ? AND media_rel_path LIKE 'generated-videos/%'
      ORDER BY chapter_num ASC, seg_num ASC, version_no ASC, created_at ASC
    `).all(this.workspaceId, dramaId);

    const uuidPrefixRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}--/i;
    const migrated = [];

    for (const r of rows) {
      const oldName = String(r.media_id || path.basename(r.media_rel_path || ""));
      if (!oldName || !uuidPrefixRe.test(oldName)) continue;
      const oldAbs = path.join(this.worker.mediaOutputDir, path.basename(oldName));
      if (!fs.existsSync(oldAbs)) continue;

      const ext = path.extname(oldName) || ".mp4";
      const tag = r.source_kind === "trimmed" ? "微裁版" : (r.source_kind === "manual_upload" ? "上传版" : "");
      const newName = allocateCleanVideoFilename(this.worker.mediaOutputDir, {
        chapterNum: r.chapter_num,
        segNum: r.seg_num,
        tag,
        ext,
      });
      const newAbs = path.join(this.worker.mediaOutputDir, newName);
      try {
        fs.renameSync(oldAbs, newAbs);
        this.store.updateVersionMediaFile(r.version_id, newName, `generated-videos/${newName}`);

        if (this.worker.desktopExportDir) {
          const expSub = path.join(this.worker.desktopExportDir, this.workspaceId || dramaId);
          fs.mkdirSync(expSub, { recursive: true });
          const cleanShort = Number(r.version_no || 1) > 1
            ? `${Number(r.chapter_num)}-${Number(r.seg_num)}-${Number(r.version_no)}${ext}`
            : `${Number(r.chapter_num)}-${Number(r.seg_num)}${ext}`;
          const shortTarget = path.join(expSub, cleanShort);
          if (!fs.existsSync(shortTarget)) {
            fs.copyFileSync(newAbs, shortTarget);
          }
          const legacyEpSeg = path.join(
            expSub,
            `EP${String(r.chapter_num).padStart(2, "0")}_SEG${String(r.seg_num).padStart(2, "0")}_v${Number(r.version_no || 1)}${ext}`
          );
          if (fs.existsSync(legacyEpSeg) && fs.existsSync(shortTarget)) {
            try { fs.unlinkSync(legacyEpSeg); } catch {}
          }
        }
        migrated.push({ versionId: r.version_id, from: oldName, to: newName });
      } catch {}
    }
    return { migratedCount: migrated.length, migrated };
  }

  /**
   * 智能定位本地视频路径（绝不跳向 UUID 乱码文件！）：
   * 1) 若该段已标记导出至桌面「墨鱼丸已标记视频/<剧名>/第X章 · 视频XX · 第XX段.mp4」且文件存在 -> 优先定位桌面干净定稿文件
   * 2) 若是墨鱼丸早期历史成片 (moyuwan-media/) 且墨鱼丸「视频原件/14-1.mp4」存在 -> 定位干净的 14-1.mp4
   * 3) 否则定位审片台干净中文名的 generated-videos/第15章 · 视频01 · 第01段.mp4
   */
  resolveBestRevealFilePath(ver, draft, markInfo = null) {
    if (!ver) return "";
    if (markInfo?.existsOnDisk && markInfo.absPath && fs.existsSync(markInfo.absPath)) {
      return markInfo.absPath;
    }
    if (String(ver.mediaRelPath || "").startsWith("moyuwan-media/") && this.dramaDir && draft) {
      const cleanOrig = path.join(this.dramaDir, "视频原件", `${Number(draft.chapterNum)}-${Number(draft.segNum)}.mp4`);
      if (fs.existsSync(cleanOrig)) return cleanOrig;
    }
    return this.worker?._resolveVersionLocalFile(ver) || "";
  }

  getMarkedExportConfig() {
    const defaultBaseDir = path.join(os.homedir(), "Desktop", "墨鱼丸已标记视频");
    if (this.markedExportBaseDirOverride) {
      const dramaFolder = this.sanitizeExportSegment(this.dramaSnapshot?.name || "未命名剧目");
      return {
        baseDir: this.markedExportBaseDirOverride,
        defaultBaseDir,
        isCustom: this.markedExportBaseDirOverride !== defaultBaseDir,
        dramaFolder,
        targetDir: path.join(this.markedExportBaseDirOverride, dramaFolder),
      };
    }

    let customBaseDir = "";
    let unmarkExternalMap = {};
    if (this.exportConfigPath && fs.existsSync(this.exportConfigPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(this.exportConfigPath, "utf8")) || {};
        if (typeof cfg.baseDir === "string" && cfg.baseDir.trim()) customBaseDir = cfg.baseDir.trim();
        if (cfg.unmarkedExternalByDrama && typeof cfg.unmarkedExternalByDrama === "object") {
          unmarkExternalMap = cfg.unmarkedExternalByDrama;
        }
      } catch {}
    }

    // 自动兼容墨鱼丸桌面端的 myw-marked-export-config.json 自定义导出根目录
    if (!customBaseDir) {
      const mywCandidates = [
        this.moyuwanMediaDir ? path.join(path.dirname(this.moyuwanMediaDir), "myw-marked-export-config.json") : "",
        path.join(os.homedir(), "Library", "Application Support", "墨鱼丸工作台", "myw-marked-export-config.json"),
      ].filter(Boolean);
      for (const fp of mywCandidates) {
        if (fs.existsSync(fp)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fp, "utf8")) || {};
            if (typeof parsed.baseDir === "string" && parsed.baseDir.trim()) {
              customBaseDir = parsed.baseDir.trim();
              break;
            }
          } catch {}
        }
      }
    }

    const baseDir = customBaseDir || defaultBaseDir;
    const dramaFolder = this.sanitizeExportSegment(this.dramaSnapshot?.name || "未命名剧目");
    return {
      baseDir,
      defaultBaseDir,
      isCustom: baseDir !== defaultBaseDir,
      dramaFolder,
      targetDir: path.join(baseDir, dramaFolder),
      unmarkedExternalRelPaths: new Set(unmarkExternalMap[this.dramaSnapshot?.dramaId || ""] || []),
    };
  }

  _saveExportConfigPatch(mutator) {
    if (!this.exportConfigPath) return;
    let cur = {};
    if (fs.existsSync(this.exportConfigPath)) {
      try { cur = JSON.parse(fs.readFileSync(this.exportConfigPath, "utf8")) || {}; } catch {}
    }
    mutator(cur);
    fs.mkdirSync(path.dirname(this.exportConfigPath), { recursive: true });
    const tmp = `${this.exportConfigPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), "utf8");
    fs.renameSync(tmp, this.exportConfigPath);
  }

  setMarkedExportBaseDir(newBaseDir = "") {
    const clean = String(newBaseDir || "").trim();
    if (this.markedExportBaseDirOverride) {
      this.markedExportBaseDirOverride = clean || this.markedExportBaseDirOverride;
    } else {
      this._saveExportConfigPatch((cfg) => {
        if (clean) cfg.baseDir = clean;
        else delete cfg.baseDir;
      });
    }
    const syncRes = this.syncMarkedVideosToFolder();
    return {
      ok: true,
      ...this.getMarkedExportSummary(),
      syncResult: syncRes,
    };
  }

  /**
   * 合并「审片台已标记记录」与「桌面文件夹内墨鱼丸历史已标记成片（如第2~4章 34 条）」
   * 确保老片在分镜卡上也能识别出已标记，且同步时 100% 增量保护绝不误删老片！
   */
  getEffectiveMarkedMap() {
    const dramaId = this.dramaSnapshot.dramaId;
    const cfg = this.getMarkedExportConfig();
    const map = new Map(); // videoId -> { videoId, versionId, jobId, chapterNum, segNum, source, relPath, absPath, existsOnDisk }

    // 建立 (chapterNum:segNum) -> videoId 快速反查表
    const vidByChapSeg = new Map();
    const allDraftRows = this.store.db.prepare(`
      SELECT video_id, chapter_num, seg_num FROM segment_drafts WHERE workspace_id = ? AND drama_id = ?
    `).all(this.workspaceId, dramaId);
    for (const d of allDraftRows) {
      vidByChapSeg.set(`${Number(d.chapter_num)}:${Number(d.seg_num)}`, d.video_id);
    }

    // 1) 先读取桌面文件夹中墨鱼丸早期导出的 .myw-marked-export.json（非 review-studio 托管项）
    const manifestPath = path.join(cfg.targetDir, ".myw-marked-export.json");
    if (fs.existsSync(manifestPath)) {
      try {
        const mf = JSON.parse(fs.readFileSync(manifestPath, "utf8")) || {};
        for (const entry of mf.entries || []) {
          if (!entry || entry.managedBy === "review-studio") continue;
          const relPath = String(entry.relPath || "");
          if (!relPath || cfg.unmarkedExternalRelPaths?.has(relPath)) continue;
          const m = /^第\s*(\d+)\s*章\s*·\s*视频\s*0*(\d+)\s*·\s*第\s*0*(\d+)\s*段/i.exec(relPath);
          if (!m) continue;
          const ch = Number(m[1]);
          const sg = Number(m[3] || m[2]);
          const vid = vidByChapSeg.get(`${ch}:${sg}`);
          if (!vid) continue;
          const absPath = path.join(cfg.targetDir, relPath);
          if (fs.existsSync(absPath)) {
            map.set(vid, {
              videoId: vid,
              versionId: "",
              jobId: entry.jobId || "",
              chapterNum: ch,
              segNum: sg,
              source: "moyuwan",
              relPath,
              absPath,
              existsOnDisk: true,
            });
          }
        }
      } catch {}
    }

    // 2) 叠加审片台自身的 marked_video_exports（同段以审片台最新标记为准）
    for (const item of this.store.listMarkedExports(this.workspaceId, dramaId)) {
      const relPath = item.exportFilename || `${formatCanonicalVideoBaseName(item.chapterNum, item.segNum)}.mp4`;
      const absPath = path.join(cfg.targetDir, relPath);
      map.set(item.videoId, {
        videoId: item.videoId,
        versionId: item.versionId,
        jobId: item.jobId || "",
        chapterNum: item.chapterNum,
        segNum: item.segNum,
        source: "studio",
        relPath,
        absPath,
        existsOnDisk: fs.existsSync(absPath),
      });
    }

    return map;
  }

  getMarkedExportSummary() {
    const cfg = this.getMarkedExportConfig();
    const eff = this.getEffectiveMarkedMap();
    let studioMarkedCount = 0;
    let moyuwanKeptCount = 0;
    let syncedOnDiskCount = 0;
    for (const info of eff.values()) {
      if (info.source === "studio") studioMarkedCount++;
      else moyuwanKeptCount++;
      if (info.existsOnDisk) syncedOnDiskCount++;
    }
    let totalMp4InFolder = 0;
    if (fs.existsSync(cfg.targetDir)) {
      try {
        totalMp4InFolder = fs
          .readdirSync(cfg.targetDir)
          .filter((f) => !f.startsWith(".") && /\.(mp4|mov|webm|mkv|m4v)$/i.test(f)).length;
      } catch {}
    }
    return {
      baseDir: cfg.baseDir,
      defaultBaseDir: cfg.defaultBaseDir,
      isCustom: cfg.isCustom,
      dramaFolder: cfg.dramaFolder,
      targetDir: cfg.targetDir,
      totalMarkedCount: eff.size,
      studioMarkedCount,
      moyuwanKeptCount,
      syncedOnDiskCount,
      totalMp4InFolder,
    };
  }

  /**
   * 切换或指定某条任务 / 分段版本的「⚑ 已标记」状态，并 0.1 秒自动增量同步进桌面文件夹！
   */
  toggleMarkVideo({ videoId = "", versionId = "", jobId = "", marked = undefined } = {}) {
    const dramaId = this.dramaSnapshot.dramaId;
    let targetVideoId = String(videoId || "").trim();
    let targetVersionId = String(versionId || "").trim();
    let targetJobId = String(jobId || "").trim();

    if (targetJobId && !targetVideoId) {
      const job = this.store.getJob(targetJobId);
      if (!job) throw new Error("未找到对应的视频任务记录");
      targetVideoId = job.videoId;
      if (!targetVersionId) targetVersionId = job.resultVersionId || "";
    }
    if (!targetVideoId) throw new Error("缺少分段 videoId");

    const draft = this.store.getDraft(this.workspaceId, dramaId, targetVideoId);
    if (!draft) throw new Error(`未找到分段: ${targetVideoId}`);

    const versions = this.store.getVideoVersions(this.workspaceId, dramaId, targetVideoId);
    const chosenVer =
      (targetVersionId && versions.find((v) => v.versionId === targetVersionId)) ||
      (draft.activeVersionId && versions.find((v) => v.versionId === draft.activeVersionId)) ||
      versions[0] ||
      null;

    const effMap = this.getEffectiveMarkedMap();
    const prevMark = effMap.get(targetVideoId) || null;
    const currentlyMarkedThisVer = Boolean(
      prevMark &&
      (prevMark.source === "moyuwan" || !chosenVer || !prevMark.versionId || prevMark.versionId === chosenVer.versionId)
    );
    const shouldMark = marked !== undefined ? Boolean(marked) : !currentlyMarkedThisVer;

    if (shouldMark) {
      if (!chosenVer) throw new Error("该分段尚未生成成片视频，暂无法标记定稿");
      const localSrc = this.worker._resolveVersionLocalFile(chosenVer);
      if (!localSrc || !fs.existsSync(localSrc)) {
        throw new Error("未找到该版本的本地视频文件，无法标记导出");
      }
      if (!targetJobId) {
        const hitJob = this.store.db.prepare(`
          SELECT job_id FROM video_jobs
          WHERE workspace_id = ? AND drama_id = ? AND video_id = ? AND result_version_id = ?
          ORDER BY created_at DESC LIMIT 1
        `).get(this.workspaceId, dramaId, targetVideoId, chosenVer.versionId);
        targetJobId = hitJob?.job_id || "";
      }
      const ext = path.extname(localSrc) || ".mp4";
      const exportFilename = `${formatCanonicalVideoBaseName(draft.chapterNum, draft.segNum)}${ext}`;

      // 若此前曾手动取消过同名的墨鱼丸老标记，现重新标记时清除忽略名单
      if (this.exportConfigPath) {
        this._saveExportConfigPatch((cfg) => {
          const list = cfg.unmarkedExternalByDrama?.[dramaId];
          if (Array.isArray(list)) {
            cfg.unmarkedExternalByDrama[dramaId] = list.filter((x) => x !== exportFilename);
          }
        });
      }

      this.store.upsertMarkedExport({
        workspaceId: this.workspaceId,
        dramaId,
        videoId: targetVideoId,
        versionId: chosenVer.versionId,
        jobId: targetJobId,
        chapterNum: draft.chapterNum,
        segNum: draft.segNum,
        exportFilename,
      });
    } else {
      this.store.removeMarkedExport(this.workspaceId, dramaId, targetVideoId);
      // 若取消的是墨鱼丸早期导出的桌面文件（非 studio 记录），安全移出该文件并记入已取消名单
      if (prevMark && prevMark.source === "moyuwan" && prevMark.relPath) {
        if (this.exportConfigPath) {
          this._saveExportConfigPatch((cfg) => {
            if (!cfg.unmarkedExternalByDrama) cfg.unmarkedExternalByDrama = {};
            const set = new Set(cfg.unmarkedExternalByDrama[dramaId] || []);
            set.add(prevMark.relPath);
            cfg.unmarkedExternalByDrama[dramaId] = [...set];
          });
        }
        if (prevMark.absPath && fs.existsSync(prevMark.absPath)) {
          try { fs.unlinkSync(prevMark.absPath); } catch {}
        }
      }
    }

    const syncResult = this.syncMarkedVideosToFolder();
    return {
      ok: true,
      videoId: targetVideoId,
      versionId: chosenVer?.versionId || "",
      jobId: targetJobId,
      marked: shouldMark,
      markedSummary: this.getMarkedExportSummary(),
      syncResult,
    };
  }

  /**
   * 一键标记（或取消标记）本章所有已出成片分段，并立即同步至桌面文件夹（支持第7~14章老视频与新章节统一归拢！）
   */
  batchMarkEpisodeVideos({ chapterNum, marked = true } = {}) {
    const ch = Number(chapterNum || 1);
    const dramaId = this.dramaSnapshot.dramaId;
    const rows = this.store.getEpisodeView(this.workspaceId, dramaId, ch);
    let affected = 0;

    for (const r of rows) {
      const activeVer = r.versions?.find((v) => v.versionId === r.activeVersionId) || r.versions?.[0] || null;
      const src = activeVer ? this.worker._resolveVersionLocalFile(activeVer) : "";
      if (marked) {
        if (!activeVer || !src || !fs.existsSync(src)) continue;
        const ext = path.extname(src) || ".mp4";
        const exportFilename = `${formatCanonicalVideoBaseName(ch, r.segNum)}${ext}`;
        const hitJob = this.store.db.prepare(`
          SELECT job_id FROM video_jobs
          WHERE workspace_id = ? AND drama_id = ? AND video_id = ? AND result_version_id = ?
          ORDER BY created_at DESC LIMIT 1
        `).get(this.workspaceId, dramaId, r.videoId, activeVer.versionId);
        this.store.upsertMarkedExport({
          workspaceId: this.workspaceId,
          dramaId,
          videoId: r.videoId,
          versionId: activeVer.versionId,
          jobId: hitJob?.job_id || "",
          chapterNum: ch,
          segNum: r.segNum,
          exportFilename,
        });
        affected++;
      } else {
        if (this.store.removeMarkedExport(this.workspaceId, dramaId, r.videoId)) {
          affected++;
        }
      }
    }

    const syncResult = this.syncMarkedVideosToFolder();
    return {
      ok: true,
      chapterNum: ch,
      marked: Boolean(marked),
      affected,
      markedSummary: this.getMarkedExportSummary(),
      syncResult,
    };
  }

  /**
   * 跨端防误删增量同步引擎：
   * - 将审片台所有已标记成片按「第15章 · 视频01 · 第01段.mp4」同步至 桌面/墨鱼丸已标记视频/<剧名>/
   * - 100% 保留墨鱼丸之前导出的老章节条目（managedBy !== "review-studio"），绝不误删那 34 条历史视频！
   * - 仅在审片台取消某条审片台自身标记时，精准清理审片台对应的旧文件。
   */
  syncMarkedVideosToFolder() {
    const dramaId = this.dramaSnapshot.dramaId;
    const cfg = this.getMarkedExportConfig();
    const targetDir = cfg.targetDir;
    fs.mkdirSync(targetDir, { recursive: true });

    const manifestPath = path.join(targetDir, ".myw-marked-export.json");
    let prevEntries = [];
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) || {};
        if (Array.isArray(parsed.entries)) prevEntries = parsed.entries;
      } catch {}
    }

    const studioMarks = this.store.listMarkedExports(this.workspaceId, dramaId);
    const studioDesiredByRel = new Map();
    let copied = 0;
    let skipped = 0;
    let removed = 0;
    const missing = [];
    const nowIso = new Date().toISOString();

    for (const item of studioMarks) {
      const versions = this.store.getVideoVersions(this.workspaceId, dramaId, item.videoId);
      const ver = versions.find((v) => v.versionId === item.versionId) || versions[0] || null;
      const srcPath = ver ? this.worker._resolveVersionLocalFile(ver) : "";
      const ext = (srcPath ? path.extname(srcPath) : "") || ".mp4";
      const relPath = item.exportFilename || `${formatCanonicalVideoBaseName(item.chapterNum, item.segNum)}${ext}`;

      if (!ver || !srcPath || !fs.existsSync(srcPath)) {
        missing.push(relPath);
        continue;
      }

      const destPath = path.join(targetDir, relPath);
      const srcStat = fs.statSync(srcPath);
      let same = false;
      if (fs.existsSync(destPath)) {
        try {
          const dstStat = fs.statSync(destPath);
          const prevHit = prevEntries.find((e) => e && e.relPath === relPath);
          if (
            dstStat.size === srcStat.size &&
            prevHit &&
            (prevHit.versionId === ver.versionId || prevHit.mediaId === ver.mediaId)
          ) {
            same = true;
          }
        } catch {}
      }

      if (same) {
        skipped++;
      } else {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.copyFileSync(srcPath, destPath);
        copied++;
      }

      this.store.upsertMarkedExport({
        ...item,
        versionId: ver.versionId,
        exportFilename: relPath,
        syncedAt: nowIso,
      });

      studioDesiredByRel.set(relPath, {
        relPath,
        mediaId: ver.mediaId,
        versionId: ver.versionId,
        videoId: item.videoId,
        jobId: item.jobId || "",
        size: srcStat.size,
        managedBy: "review-studio",
      });
    }

    // 保留所有墨鱼丸原本导出的非冲突条目（除非被审片台同段新版接管或显式取消）
    const preservedExternalEntries = [];
    for (const prev of prevEntries) {
      if (!prev || typeof prev.relPath !== "string") continue;
      const rp = prev.relPath;
      if (path.isAbsolute(rp) || rp.startsWith("..")) continue;

      if (prev.managedBy === "review-studio") {
        if (!studioDesiredByRel.has(rp)) {
          const oldAbs = path.join(targetDir, rp);
          if (fs.existsSync(oldAbs)) {
            try {
              fs.unlinkSync(oldAbs);
              removed++;
            } catch {}
          }
        }
      } else {
        if (cfg.unmarkedExternalRelPaths?.has(rp)) continue;
        if (!studioDesiredByRel.has(rp)) {
          preservedExternalEntries.push(prev);
        }
      }
    }

    const mergedEntries = [...preservedExternalEntries, ...studioDesiredByRel.values()];
    const tmpManifest = `${manifestPath}.tmp.${process.pid}`;
    fs.writeFileSync(
      tmpManifest,
      JSON.stringify({ updatedAt: nowIso, entries: mergedEntries }, null, 2),
      "utf8"
    );
    fs.renameSync(tmpManifest, manifestPath);

    return {
      ok: true,
      targetDir,
      copied,
      skipped,
      removed,
      missing,
      studioSyncedCount: studioDesiredByRel.size,
      moyuwanPreservedCount: preservedExternalEntries.length,
      totalManagedCount: mergedEntries.length,
    };
  }

  // ==================== 桌面统一原件总汇夹（APFS 0 空间克隆 + 旧版自动备份） ====================

  getUnifiedExportTargetDir() {
    const title = this.dramaSnapshot?.name || this.workspaceId || "未命名剧目";
    return getDefaultUnifiedExportDir(title);
  }

  getUnifiedExportSummary() {
    return inspectUnifiedExportFolder(this.getUnifiedExportTargetDir());
  }

  autoAppendUnifiedClip({ chapterNum, segNum, srcPath } = {}) {
    return appendSingleClipIfAbsent({
      targetDir: this.getUnifiedExportTargetDir(),
      chapterNum,
      segNum,
      srcPath,
      source: "studio_auto",
    });
  }

  syncUnifiedDesktopFolder({ overwriteChanged = true, targetDirOverride = "" } = {}) {
    const dramaId = this.dramaSnapshot.dramaId;
    const targetDir = targetDirOverride || this.getUnifiedExportTargetDir();

    // 1) 审片台显式标记的成片
    const studioMarkedClips = [];
    for (const item of this.store.listMarkedExports(this.workspaceId, dramaId)) {
      const versions = this.store.getVideoVersions(this.workspaceId, dramaId, item.videoId);
      const ver = versions.find((v) => v.versionId === item.versionId) || versions[0] || null;
      const srcPath = ver ? this.worker._resolveVersionLocalFile(ver) : "";
      if (srcPath && fs.existsSync(srcPath)) {
        studioMarkedClips.push({
          chapterNum: Number(item.chapterNum),
          segNum: Number(item.segNum),
          srcPath,
        });
      }
    }

    // 2) 全剧 SQLite 当前生效版本（拆分为审片台生成 vs 墨鱼丸底库 media/，补齐第5~6章等全章节）
    const studioActiveClips = [];
    const moyuwanMediaClips = [];
    const draftRows = this.store.db.prepare(`
      SELECT video_id, chapter_num, seg_num, active_version_id
      FROM segment_drafts
      WHERE workspace_id = ? AND drama_id = ?
    `).all(this.workspaceId, dramaId);

    for (const d of draftRows) {
      const versions = this.store.getVideoVersions(this.workspaceId, dramaId, d.video_id);
      if (!versions.length) continue;
      const activeVer = versions.find((v) => v.versionId === d.active_version_id) || versions[0];
      const srcPath = activeVer ? this.worker._resolveVersionLocalFile(activeVer) : "";
      if (!srcPath || !fs.existsSync(srcPath)) continue;
      const entry = {
        chapterNum: Number(d.chapter_num),
        segNum: Number(d.seg_num),
        srcPath,
      };
      if (String(activeVer.mediaRelPath || "").startsWith("generated-videos/")) {
        studioActiveClips.push(entry);
      } else {
        moyuwanMediaClips.push(entry);
      }
    }

    // 3) 三个只读源文件夹路径（100% 只读，绝不挪动/修改任何源文件）
    const markedCfg = this.getMarkedExportConfig();
    const moyuwanMarkedDir = markedCfg?.targetDir || "";
    const moyuwanOrigDir = this.dramaDir ? path.join(this.dramaDir, "视频原件") : "";
    const studioGeneratedDir = this.worker?.mediaOutputDir || "";

    const candidates = collectUnifiedVideoCandidates({
      studioMarkedClips,
      studioActiveClips,
      moyuwanMarkedDir,
      moyuwanOrigDir,
      studioGeneratedDir,
      moyuwanMediaClips,
    });

    return syncUnifiedDesktopFolder({
      targetDir,
      candidates,
      overwriteChanged,
    });
  }
}
