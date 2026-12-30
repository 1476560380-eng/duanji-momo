#!/usr/bin/env node
/**
 * 导演对标审片台 V1 本地服务（零外部依赖）
 * - 只读接入 墨鱼丸工作台.app 剧目/视频/资产图
 * - 读写仅限 duanji-momo/05_审片复盘/（实时草稿、上传视频、分镜图、参考片切片、涂鸦截帧、审片包）
 */

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  REPO_ROOT,
  MOYUWAN_DATA_DIR,
  SCRIPT_DIR,
  STORYBOARD_DIR,
  REVIEW_DIR,
  listDramas,
  loadDramaData,
  loadTasteFiles,
  resolveMoyuwanMediaPath,
  parseShotsFromContent,
} from "./moyuwan_adapter.mjs";
import {
  probeVideo,
  detectSceneCuts,
  buildRetakeRecommendation,
  spliceRetakeVideo,
  RetakeStore,
  resolveActiveDramaId,
  resolveWorkspaceDirForDrama,
  getRetakeStorePath,
  readDramaStrictFast,
  buildMarkedAndRetakesView,
} from "./retake_engine.mjs";
import {
  getCurrentToolVersion,
  loadToolManifest,
  createToolSnapshot,
  rollbackToolVersion,
} from "./version_manager.mjs";
import { createVideoGenHandler } from "./video_studio/videogen_router.mjs";
import {
  resolveAntigravityConfig,
  getAntigravityEngineInfo,
  probeAntigravityEngineInfo,
  updateAntigravityConfig,
  createDefaultProject,
  listCreationProjects,
  loadCreationProject,
  getProjectFileMeta,
  saveCreationProject,
  deleteCreationProject,
  analyzeClipCuts,
  trimMarkClip,
  extractClipWaveform,
  listAvailableSourceScripts,
  readAvailableSourceScript,
  dispatchCreationToAntigravity,
  pollAntigravityStatus,
  applyCreationAiPushback,
  exportCreationDownstream,
  extractDramaCastForCreation,
  resolveReviewMediaAbs,
} from "./creation_studio.mjs";
import {
  getNovelStatus,
  indexNovelDirectory,
  saveUploadedNovelFile,
  readNovelChapterText,
  loadEpisodeMap,
  upsertEpisodeMapping,
  resolveEpisodeOverflow,
  loadAdaptationLedger,
  appendAdaptationLedgerEntry,
  getClipTranscript,
  saveClipTranscript,
  importSrtTranscript,
  extractClipAudioForAi,
  runLocalGeminiCliAnalyze,
  listTechniqueLibrary,
  saveTechniqueLibraryItem,
  deleteTechniqueLibraryItem,
  getCliEngineStatus,
  loadEpisodeHandoff,
  saveEpisodeHandoffNote,
  getDualDeckContext,
} from "./adaptation_engine.mjs";
import {
  getNovelOverview,
  getNovelChapters,
  searchNovel,
  upsertNovelMark,
  deleteNovelMark,
  saveNovelDossier,
  saveUnitOutlineApproval,
  buildStage1ScriptFromUnitPrompt,
  buildNovelReviewSliceBlock,
  buildNextEpisodePrompt,
  buildDossierGenPrompt,
} from "./novel_studio.mjs";
import {
  saveCustomMode,
  deleteCustomMode,
  listMethodologyDocs,
  readMethodologyDoc,
  saveCustomMethodologyDoc,
  deleteCustomMethodologyDoc,
} from "./methodology_library.mjs";
import {
  TOOL_ROOT,
  listWorkspaces,
  createOrRegisterWorkspace,
  removeWorkspaceRegistration,
  runWithWorkspace,
  getWs,
  resolveReviewMediaFile,
  listSharedPowerBinMedia,
} from "./workspace_context.mjs";
import {
  getStatus as getFtStatus,
  searchLibrary as searchFtLibrary,
  getAnimationSequence as getFtAnimationSequence,
  fetchDepthMap as fetchFtDepthMap,
  listCachedQueries as listFtCachedQueries,
  listBindings as listFtBindings,
  saveBinding as saveFtBinding,
  deleteBinding as deleteFtBinding,
} from "./framethrower_client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "review_ui");
const PORT = Number(process.env.REVIEW_PORT || 3890);

// v2.4.8: 导演拍板交棒队列 —— 审片台按钮 → 05_审片复盘/gate_queue.json → 总控 AI（scripts/wait_gate.py 监听）直接接力下一步
function gateQueuePath(wsCur) {
  return path.join(wsCur.reviewDir, "gate_queue.json");
}
function controllerHeartbeatPath(wsCur) {
  return path.join(wsCur.reviewDir, "controller_heartbeat.json");
}
function isControllerListening(wsCur) {
  try {
    const hb = JSON.parse(fs.readFileSync(controllerHeartbeatPath(wsCur), "utf8"));
    return Boolean(hb?.ts && Date.now() - Number(hb.ts) < 20_000);
  } catch {
    return false;
  }
}
function enqueueGateEvent(wsCur, evt) {
  const p = gateQueuePath(wsCur);
  let q = { events: [] };
  try {
    q = JSON.parse(fs.readFileSync(p, "utf8")) || { events: [] };
  } catch {}
  if (!Array.isArray(q.events)) q.events = [];
  const item = {
    id: `gate_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
    status: "pending",
    createdAt: new Date().toISOString(),
    ...evt,
  };
  q.events.push(item);
  q.events = q.events.slice(-50);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(q, null, 2), "utf8");
  return item;
}
function readGateQueue(wsCur) {
  try {
    const q = JSON.parse(fs.readFileSync(gateQueuePath(wsCur), "utf8"));
    return Array.isArray(q?.events) ? q.events : [];
  } catch {
    return [];
  }
}

// v2.4.7: 每工作区轻量文件监听池（防抖 800ms，最后一名 SSE 客户端断开自动释放）
const _wsEventHubs = new Map();
function subscribeWorkspaceEvents(wsCur, onEvent) {
  const key = wsCur.root;
  let hub = _wsEventHubs.get(key);
  if (!hub) {
    hub = { clients: new Set(), watchers: [], timer: null, pending: null };
    const watchTargets = [
      { scope: "script", dir: wsCur.scriptDir },
      { scope: "storyboard", dir: wsCur.storyboardDir },
      { scope: "assets", dir: wsCur.assetsDir },
      { scope: "novel", dir: path.join(wsCur.root, "01_原著小说") },
    ];
    for (const t of watchTargets) {
      if (!t.dir) continue;
      try {
        fs.mkdirSync(t.dir, { recursive: true });
        const w = fs.watch(t.dir, (_ev, fileName) => {
          const fn = String(fileName || "");
          // 忽略隐藏文件 / 临时文件 / 下划线开头的自动索引与草稿（如 _novel_index.json），防自写入回环刷新
          if (!fn || fn.startsWith(".") || fn.startsWith("_") || fn.endsWith(".tmp") || fn.endsWith("~")) return;
          hub.pending = { scope: t.scope, file: fn, wsId: wsCur.id, ts: Date.now() };
          if (hub.timer) clearTimeout(hub.timer);
          hub.timer = setTimeout(() => {
            const payload = hub.pending;
            hub.pending = null;
            if (!payload) return;
            for (const cb of hub.clients) {
              try { cb(payload); } catch {}
            }
          }, 800);
        });
        hub.watchers.push(w);
      } catch {}
    }
    _wsEventHubs.set(key, hub);
  }
  hub.clients.add(onEvent);
  return {
    unsubscribe() {
      hub.clients.delete(onEvent);
      if (hub.clients.size === 0) {
        if (hub.timer) clearTimeout(hub.timer);
        for (const w of hub.watchers) {
          try { w.close(); } catch {}
        }
        _wsEventHubs.delete(key);
      }
    },
  };
}

function emitWorkspaceEvent(wsCur, eventName, payload = {}) {
  const hub = _wsEventHubs.get(wsCur?.root);
  if (!hub || !hub.clients.size) return;
  const wrapped = { ...payload, _sseEvent: eventName, ts: Date.now() };
  for (const cb of hub.clients) {
    try { cb(wrapped); } catch {}
  }
}
const HOST = "127.0.0.1";

// Dynamic workspace-scoped SUBDIRS proxy (100% concurrency-safe via AsyncLocalStorage)
const SUBDIRS = new Proxy(
  {},
  {
    get(_target, prop) {
      const ws = getWs();
      return ws.subdirs[String(prop)];
    },
  }
);

// Ensure default workspace directories exist at boot
runWithWorkspace("default", () => {});

// === Gemini 图片 API 本地额度账本（严格仅允许图片模型，严禁视频模型） ===
const GEMINI_API_BIN = [
  (process.env.GEMINI_API_BIN || "").trim(),
  path.join(os.homedir(), ".local", "bin", "gemini-api"),
  "/opt/homebrew/bin/gemini-api",
  "/usr/local/bin/gemini-api",
  "gemini-api",
].filter(Boolean).find((p) => (p === "gemini-api" ? true : fs.existsSync(p)));
const GEMINI_LEDGER_PATH = path.join(__dirname, ".gemini_image_ledger.json");
const GEMINI_IMAGE_MODELS = {
  "gemini-nano-banana-2.1": {
    label: "Nano Banana 2.1（推荐·1K锁角色）",
    standard: { "1K": 0.0336, "2K": 0.0504, "4K": 0.113 },
    inputPerM: 1.5,
    textOutPerM: 7.5,
    estTextOutTok: 50,
  },
  "gemini-3.1-flash-lite-image": {
    label: "Nano Banana 2 Lite（最快最省·仅1K）",
    standard: { "1K": 0.0336 },
    inputPerM: 0.25,
    textOutPerM: 1.5,
    estTextOutTok: 40,
  },
  "gemini-nano-banana-3": {
    label: "Nano Banana 3（画质旗舰）",
    standard: { "1K": 0.0336, "2K": 0.0504, "4K": 0.113 },
    inputPerM: 1.5,
    textOutPerM: 7.5,
    estTextOutTok: 150,
  },
};
const GEMINI_VIDEO_BLOCK_RE = /omni|veo|genie|video|lyria/i;

function getCurrentMonthStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function loadGeminiLedger() {
  const defaults = {
    config: {
      monthly_budget_usd: 100.0,
      hard_cap_usd: 95.0,
      warn_pct: 80.0,
      default_model: "gemini-nano-banana-2.1",
      default_size: "1K",
    },
    entries: [],
  };
  try {
    if (!fs.existsSync(GEMINI_LEDGER_PATH)) return defaults;
    const raw = JSON.parse(fs.readFileSync(GEMINI_LEDGER_PATH, "utf8"));
    return {
      config: { ...defaults.config, ...(raw?.config || {}) },
      entries: Array.isArray(raw?.entries) ? raw.entries : [],
    };
  } catch {
    return defaults;
  }
}

function saveGeminiLedger(ledger) {
  const tmp = `${GEMINI_LEDGER_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), "utf8");
  fs.renameSync(tmp, GEMINI_LEDGER_PATH);
}

function estimateGeminiImageCost(model, size, prompt, numInputs) {
  if (GEMINI_VIDEO_BLOCK_RE.test(String(model || ""))) {
    throw new Error(`已拦截非图片模型: ${model}`);
  }
  const info = GEMINI_IMAGE_MODELS[model] || GEMINI_IMAGE_MODELS["gemini-nano-banana-2.1"];
  const sizeKey = String(size || "1K").toUpperCase();
  const imgOut = info.standard[sizeKey] ?? info.standard["1K"];
  const estPromptTok = Math.max(16, Math.floor(String(prompt || "").length / 2));
  const estRefTok = Number(numInputs || 0) * 560;
  const inputUsd = ((estPromptTok + estRefTok) / 1_000_000) * info.inputPerM;
  const textOutUsd = (info.estTextOutTok / 1_000_000) * info.textOutPerM;
  return Number((imgOut + inputUsd + textOutUsd).toFixed(6));
}

function getGeminiQuotaSummary(monthStr = getCurrentMonthStr()) {
  const ledger = loadGeminiLedger();
  const cfg = ledger.config;
  const entries = ledger.entries.filter((e) => e && e.month === monthStr);
  const spent = Number(entries.reduce((acc, e) => acc + Number(e.cost_usd || 0), 0).toFixed(6));
  const imageCount = entries.filter((e) => (e.kind || "image") === "image").length;
  const byModel = {};
  for (const e of entries) {
    if ((e.kind || "image") !== "image") continue;
    const m = e.model || "unknown";
    if (!byModel[m]) byModel[m] = { count: 0, usd: 0 };
    byModel[m].count += 1;
    byModel[m].usd = Number((byModel[m].usd + Number(e.cost_usd || 0)).toFixed(6));
  }
  const budget = Number(cfg.monthly_budget_usd || 100);
  const hardCap = Number(cfg.hard_cap_usd || 95);
  const warnPct = Number(cfg.warn_pct || 80);
  const pct = budget > 0 ? Number(((spent / budget) * 100).toFixed(2)) : 0;
  return {
    month: monthStr,
    spentUsd: spent,
    budgetUsd: budget,
    hardCapUsd: hardCap,
    warnPct,
    pct,
    remainingUsd: Number(Math.max(0, budget - spent).toFixed(4)),
    remainingCapUsd: Number(Math.max(0, hardCap - spent).toFixed(4)),
    imageCount,
    defaultModel: GEMINI_IMAGE_MODELS[cfg.default_model] ? cfg.default_model : "gemini-nano-banana-2.1",
    defaultSize: "1K",
    cliAvailable: fs.existsSync(GEMINI_API_BIN),
    byModel,
    models: Object.entries(GEMINI_IMAGE_MODELS).map(([id, m]) => ({ id, label: m.label, price1K: m.standard["1K"] })),
    recent: entries.slice(-8).reverse(),
  };
}

function appendGeminiLedgerEntry(entry) {
  const ledger = loadGeminiLedger();
  ledger.entries.push(entry);
  saveGeminiLedger(ledger);
}

function runGeminiImageCli({ model, size, prompt, refImages, outPath }) {
  if (GEMINI_VIDEO_BLOCK_RE.test(String(model || ""))) {
    return Promise.reject(new Error(`已拦截非图片模型: ${model}`));
  }
  const args = ["image", prompt, "-m", model, "--image-size", size, "--aspect-ratio", "16:9", "--out", outPath, "-o", "json"];
  for (const ref of refImages || []) {
    if (ref && fs.existsSync(ref)) args.push("-i", ref);
  }
  return new Promise((resolve, reject) => {
    execFile(GEMINI_API_BIN, args, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(String(stderr || stdout || err.message || "gemini-api 调用失败").trim().slice(0, 320)));
        return;
      }
      try {
        resolve(JSON.parse(String(stdout || "{}").trim()));
      } catch {
        resolve({ path: String(stdout || "").trim() });
      }
    });
  });
}

// === 全局 Gemini 图片 FIFO 后台排队队列（跨镜/跨段/跨剧自由提交，绝不覆盖、绝不撞限流） ===
const geminiQueue = [];
const geminiActiveKeys = new Set(); // 已入队或正在生成中的 `${wsId}::${dramaId}::${videoId}::${shotNo}`
const geminiActiveShotKeys = new Set(); // 供前端判断某单镜是否在队列中 `${videoId}::${shotNo}`
let geminiWorkersRunning = 0;
let geminiQueueState = {
  id: "",
  state: "idle", // idle | running | done | cancelled
  engine: "gemini_queue",
  totalCount: 0,
  completedCount: 0,
  failedCount: 0,
  failedShots: [],
  currentSegTitle: "",
  cancelled: false,
  updatedAt: "",
  completedAt: "",
};

function getGeminiQueueSnapshot() {
  return {
    id: geminiQueueState.id,
    state: geminiQueueState.state,
    engine: geminiQueueState.engine,
    totalCount: geminiQueueState.totalCount,
    completedCount: geminiQueueState.completedCount,
    failedCount: geminiQueueState.failedCount,
    pendingCount: geminiQueue.length + geminiWorkersRunning,
    queuedCount: geminiQueue.length,
    runningWorkers: geminiWorkersRunning,
    currentSegTitle: geminiQueueState.currentSegTitle,
    failedShots: geminiQueueState.failedShots.slice(-15),
    activeShotKeys: Array.from(geminiActiveShotKeys),
    cancelled: geminiQueueState.cancelled,
    updatedAt: geminiQueueState.updatedAt,
    completedAt: geminiQueueState.completedAt,
  };
}

function saveGeminiShotToDraft(item, actualFileName, chosenModel) {
  try {
    runWithWorkspace(item.workspaceId, () => {
      const draft = loadDraft(item.dramaId);
      if (!draft.segmentState) draft.segmentState = {};
      const segSt = draft.segmentState[item.videoId] || {};
      segSt.preferStaticBoard = false;
      segSt.shotImages = {
        ...(segSt.shotImages || {}),
        [String(item.shotNo)]: {
          url: `/api/review-media/frames/${encodeURIComponent(actualFileName)}`,
          engine: chosenModel,
          updatedAt: new Date().toISOString(),
        },
      };
      if (item.shotHash) {
        segSt.shotImageHashes = { ...(segSt.shotImageHashes || {}), [String(item.shotNo)]: item.shotHash };
      }
      if (segSt.invalidatedShots && segSt.invalidatedShots[String(item.shotNo)]) {
        delete segSt.invalidatedShots[String(item.shotNo)];
      }
      draft.segmentState[item.videoId] = segSt;
      saveDraft(item.dramaId, draft);
    });
  } catch {}
}

function saveGeminiBoardToDraft(item, actualFileName, actualPath, chosenModel) {
  try {
    runWithWorkspace(item.workspaceId, () => {
      const draft = loadDraft(item.dramaId);
      if (!draft.segmentState) draft.segmentState = {};
      const segSt = draft.segmentState[item.videoId] || {};
      const list = Array.isArray(segSt.storyboardImages) ? segSt.storyboardImages : [];
      const entry = {
        id: `board_${Date.now().toString(36)}`,
        name: `${item.segTitle || "本段"} 完整分镜整图`,
        url: `/api/review-media/storyboards/${encodeURIComponent(actualFileName)}`,
        absPath: actualPath || "",
        engine: chosenModel,
        isGrid: true,
        staticBoard: true,
        shotCount: item.boardShotCount || 0,
        createdAt: new Date().toISOString(),
      };
      segSt.storyboardImages = [entry, ...list.filter((x) => x.url !== entry.url)];
      segSt.preferStaticBoard = true;
      draft.segmentState[item.videoId] = segSt;
      saveDraft(item.dramaId, draft);
    });
  } catch {}
}

function buildGeminiBoardPrompt(resolvedStyleHint, shots, useRefs) {
  const n = Math.max(1, shots.length);
  const gridDesc =
    n <= 4
      ? "2列×2行（4格）"
      : n <= 6
        ? "3列×2行（6格）"
        : n <= 9
          ? "3列×3行（9格）"
          : n <= 12
            ? "4列×3行（12格）"
            : "4列×4行（16格）";
  const panelLines = shots.slice(0, 16).map((s, idx) => {
    const no = s.shotNo || idx + 1;
    const cam = s.camera ? `[${String(s.camera).slice(0, 40)}] ` : "";
    const body = String(s.action || s.title || "").replace(/\s+/g, " ").trim().slice(0, 140);
    return `第${no}格：${cam}${body}`;
  });
  return [
    resolvedStyleHint,
    `请生成一张完整的 16:9 电影级分镜头故事板整图（Storyboard Contact Sheet），采用整齐的${gridDesc}网格排布，按从左到右、从上到下的顺序依次绘制本段全部 ${n} 个镜头。`,
    `每个分镜格之间用极细黑色边框清晰分隔，仅在每格左上角标注极小编号（1、2、3…），画面内不要出现对白字幕、水印或多余说明文字。`,
    useRefs.length
      ? `请严格保持参考图中主要角色的外貌、发型、服装与整体美术风格在所有格子中高度统一。`
      : `请保持所有格子中角色形象、服装、光影氛围与画风高度连贯统一。`,
    `各镜头画面内容：\n${panelLines.join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function syncGeminiStatusToFile(frameReqFile) {
  if (!frameReqFile) return;
  try {
    const snap = getGeminiQueueSnapshot();
    const cur = fs.existsSync(frameReqFile) ? JSON.parse(fs.readFileSync(frameReqFile, "utf8")) : {};
    Object.assign(cur, {
      id: snap.id || cur.id,
      state: snap.state,
      engine: snap.engine,
      dispatched: true,
      totalCount: snap.totalCount,
      completedCount: snap.completedCount,
      shotCount: snap.completedCount,
      failedCount: snap.failedCount,
      failedShots: snap.failedShots,
      currentSegTitle: snap.currentSegTitle,
      cancelled: snap.cancelled,
      completedAt: snap.completedAt || undefined,
    });
    fs.writeFileSync(frameReqFile, JSON.stringify(cur, null, 2), "utf8");
  } catch {}
}

function startGeminiQueueWorkers() {
  const MAX_CONCURRENCY = 2;
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  while (geminiWorkersRunning < MAX_CONCURRENCY && geminiQueue.length > 0 && !geminiQueueState.cancelled) {
    geminiWorkersRunning++;
    (async () => {
      try {
        while (geminiQueue.length > 0 && !geminiQueueState.cancelled) {
          const item = geminiQueue.shift();
          if (!item) break;
          const remainAfter = geminiQueue.length;
          geminiQueueState.currentSegTitle = item.isFullBoard
            ? `${item.segTitle} · 完整分镜整图${remainAfter > 0 ? `（排队 ${remainAfter}）` : ""}`
            : `${item.segTitle} · 镜${item.shotNo}${remainAfter > 0 ? `（排队 ${remainAfter}）` : ""}`;
          geminiQueueState.updatedAt = new Date().toISOString();
          syncGeminiStatusToFile(item.frameReqFile);

          const estCost = estimateGeminiImageCost(item.model, item.size, item.prompt, item.useRefs.length);
          const qCheck = getGeminiQuotaSummary();
          if (qCheck.spentUsd + estCost > qCheck.hardCapUsd) {
            geminiQueueState.failedShots.push({ segTitle: item.segTitle, shotNo: item.shotNo, error: `达到本地硬上限 $${qCheck.hardCapUsd.toFixed(2)}，已停止` });
            geminiQueueState.failedCount = geminiQueueState.failedShots.length;
            geminiQueueState.cancelled = true;
            geminiQueue.length = 0;
            geminiActiveKeys.delete(item.key);
            geminiActiveShotKeys.delete(item.shotKey);
            syncGeminiStatusToFile(item.frameReqFile);
            break;
          }

          let ok = false;
          let lastErr = "";
          try {
            const targetDir = item.isFullBoard ? item.storyboardsDir : item.framesDir;
            fs.mkdirSync(targetDir, { recursive: true });
            const outTarget = item.isFullBoard
              ? path.join(targetDir, `${item.reqId}_${item.safeSegTag}_board.png`)
              : path.join(targetDir, `${item.reqId}_${item.safeSegTag}_shot_${item.padNo}.png`);
            for (let attempt = 0; attempt < 3; attempt++) {
              if (geminiQueueState.cancelled) break;
              try {
                const meta = await runGeminiImageCli({
                  model: item.model,
                  size: item.size,
                  prompt: item.prompt,
                  refImages: item.useRefs,
                  outPath: outTarget,
                });
                const actualPath = meta?.path && fs.existsSync(meta.path) ? meta.path : outTarget;
                if (!fs.existsSync(actualPath)) throw new Error("未找到输出图片文件");
                const actualFileName = path.basename(actualPath);
                appendGeminiLedgerEntry({
                  timestamp: new Date().toISOString(),
                  month: getCurrentMonthStr(),
                  kind: "image",
                  mode: item.isFullBoard ? "full_board" : "standard",
                  model: item.model,
                  size: item.size,
                  aspect_ratio: "16:9",
                  num_inputs: item.useRefs.length,
                  cost_usd: estCost,
                  output_path: actualPath,
                  response_id: meta?.response_id || "",
                  prompt_preview: item.isFullBoard
                    ? `${item.segTitle} 完整分镜整图 (${item.boardShotCount || 0}镜)`
                    : `${item.segTitle} 镜${item.shotNo}: ${String(item.shotTitle || item.prompt || "").slice(0, 60)}`,
                });
                if (item.isFullBoard) {
                  saveGeminiBoardToDraft(item, actualFileName, actualPath, item.model);
                } else {
                  saveGeminiShotToDraft(item, actualFileName, item.model);
                }
                geminiQueueState.completedCount++;
                ok = true;
                break;
              } catch (err) {
                lastErr = err?.message || String(err);
                if (/429|RESOURCE_EXHAUSTED|503|UNAVAILABLE|quota/i.test(lastErr) && attempt < 2) {
                  await sleepMs(3000 * (attempt + 1));
                  continue;
                }
                if (attempt < 1) await sleepMs(1500);
              }
            }
          } finally {
            geminiActiveKeys.delete(item.key);
            geminiActiveShotKeys.delete(item.shotKey);
          }

          if (!ok && !geminiQueueState.cancelled) {
            geminiQueueState.failedShots.push({ segTitle: item.segTitle, shotNo: item.shotNo, error: lastErr });
            geminiQueueState.failedCount = geminiQueueState.failedShots.length;
          }
          geminiQueueState.updatedAt = new Date().toISOString();
          syncGeminiStatusToFile(item.frameReqFile);
          if (geminiQueue.length > 0 && !geminiQueueState.cancelled) await sleepMs(350);
        }
      } finally {
        geminiWorkersRunning--;
        if (geminiWorkersRunning === 0 && (geminiQueue.length === 0 || geminiQueueState.cancelled)) {
          geminiQueueState.state = geminiQueueState.cancelled ? "cancelled" : "done";
          geminiQueueState.completedAt = new Date().toISOString();
          geminiQueueState.updatedAt = geminiQueueState.completedAt;
          if (geminiQueueState.cancelled) {
            geminiQueue.length = 0;
            geminiActiveKeys.clear();
            geminiActiveShotKeys.clear();
          }
        }
      }
    })();
  }
}

const FFMPEG_BIN = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"].find((p) => {
  if (p === "ffmpeg") return true;
  return fs.existsSync(p);
});

const EDGE_TTS_CANDIDATES = [
  path.join(os.homedir(), ".local/bin/edge-tts"),
  "/opt/homebrew/bin/edge-tts",
  "/usr/local/bin/edge-tts",
];
function getEdgeTtsBin() {
  for (const p of EDGE_TTS_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const NEURAL_VOICES = [
  { id: "zh-CN-XiaoyiNeural", label: "晓伊 · 清冷知性女声（女主推荐）", gender: "female" },
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓 · 温柔清澈女声（女配/通用）", gender: "female" },
  { id: "zh-TW-HsiaoChenNeural", label: "晓臻 · 温柔偶像剧女声（韩剧/台剧风）", gender: "female" },
  { id: "zh-TW-HsiaoYuNeural", label: "晓雨 · 清甜灵动女声（助理/甜系）", gender: "female" },
  { id: "zh-CN-YunxiNeural", label: "云希 · 清朗年轻男声（顶流/少年）", gender: "male" },
  { id: "zh-TW-YunJheNeural", label: "云哲 · 温柔暖男声线（韩剧男二风）", gender: "male" },
  { id: "zh-CN-YunjianNeural", label: "云健 · 沉稳醇厚男声（门卫/大叔/反派）", gender: "male" },
  { id: "zh-CN-YunyangNeural", label: "云扬 · 干练精英男声（职场/旁白）", gender: "male" },
  { id: "zh-CN-YunxiaNeural", label: "云夏 · 清脆童声/系统音（系统音轨推荐）", gender: "child" },
  { id: "zh-CN-liaoning-XiaobeiNeural", label: "晓北 · 爽朗带感女声（东北喜剧腔）", gender: "female" },
  { id: "zh-CN-shaanxi-XiaoniNeural", label: "晓妮 · 自然特色女声（方言配角）", gender: "female" },
  { id: "zh-HK-HiuGaaiNeural", label: "晓佳 · 港风温柔女声（粤语）", gender: "female" },
  { id: "zh-HK-HiuMaanNeural", label: "晓曼 · 港风干练女声（粤语）", gender: "female" },
  { id: "zh-HK-WanLungNeural", label: "云龙 · 港风沉稳男声（粤语）", gender: "male" },
];

// v2.4.9: 按当前项目剧本「## 二、角色资产」自动推断角色性别/年龄并分配不撞车的声线（防新剧角色全落女声）
const _voiceProfileCache = new Map();
function getProjectVoiceProfile() {
  let ws;
  try {
    ws = getWs();
  } catch {
    return {};
  }
  const dir = ws?.scriptDir;
  if (!dir || !fs.existsSync(dir)) return {};
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !f.startsWith("_")).sort();
  const sig = files.map((f) => `${f}:${fs.statSync(path.join(dir, f)).mtimeMs}`).join("|");
  const hit = _voiceProfileCache.get(dir);
  if (hit && hit.sig === sig) return hit.profile;
  const profile = {};
  const maleYoung = [
    { voice: "zh-CN-YunxiNeural", rate: "+4%", pitch: "+0Hz" },
    { voice: "zh-CN-YunyangNeural", rate: "+4%", pitch: "+0Hz" },
    { voice: "zh-TW-YunJheNeural", rate: "+6%", pitch: "+2Hz" },
    { voice: "zh-CN-YunxiNeural", rate: "+10%", pitch: "+6Hz" },
    { voice: "zh-CN-YunyangNeural", rate: "+8%", pitch: "-3Hz" },
  ];
  const female = [
    { voice: "zh-CN-XiaoyiNeural", rate: "+2%", pitch: "+0Hz" },
    { voice: "zh-CN-XiaoxiaoNeural", rate: "+4%", pitch: "+0Hz" },
    { voice: "zh-TW-HsiaoYuNeural", rate: "+4%", pitch: "+0Hz" },
  ];
  let mi = 0;
  let fi = 0;
  for (const f of files) {
    const raw = fs.readFileSync(path.join(dir, f), "utf8");
    const re = /^-\s+\*\*`?C\d+(?:-\d+)?\s*[·\-]\s*([^`*（(]+?)`?\s*(?:[（(][^）)]*[）)])?`?\*\*\s*[：:]\s*(.+)$/gm;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const name = m[1].trim().split("·")[0].trim();
      const desc = m[2];
      if (!name || profile[name]) continue;
      if (/系统|音轨|AI|电子/.test(name)) continue;
      if (/女|少女|姑娘|妹|姐|妈|母亲|她|太太|夫人/.test(desc)) {
        profile[name] = female[fi++ % female.length];
      } else if (/老者|老人|苍老|老年|大爷|爷爷|老头|驼背|沙哑/.test(desc)) {
        profile[name] = { voice: "zh-CN-YunjianNeural", rate: "-6%", pitch: "-8Hz" };
      } else if (/大叔|中年|壮汉|经理|老板/.test(desc)) {
        profile[name] = { voice: "zh-CN-YunjianNeural", rate: "+4%", pitch: "-2Hz" };
      } else {
        profile[name] = maleYoung[mi++ % maleYoung.length];
      }
    }
  }
  _voiceProfileCache.set(dir, { sig, profile });
  return profile;
}

function resolveNeuralVoice(speaker = "", tone = "", voiceOverride = "", rateOverride = "", pitchOverride = "") {
  const sp = String(speaker || "").trim();
  const tn = String(tone || "").trim();
  let voice = voiceOverride || "";
  let rate = rateOverride || "";
  let pitch = pitchOverride || "";

  if (!voice && !/系统|音轨|电子|童声|AI|提示/.test(`${sp} ${tn}`)) {
    const prof = getProjectVoiceProfile()[sp.replace(/[（(].*$/, "").split("·")[0].trim()];
    if (prof) {
      voice = prof.voice;
      if (!rate) rate = prof.rate;
      if (!pitch) pitch = prof.pitch;
    }
  }

  if (!voice) {
    if (/系统|音轨|电子|童声|AI|提示/.test(`${sp} ${tn}`)) {
      voice = "zh-CN-YunxiaNeural";
      if (!pitch) pitch = "+10Hz";
      if (!rate) rate = "+4%";
    } else if (/老|门卫|叔|爷|爸|金主|老板|保安|大叔|反派|经理/.test(sp)) {
      voice = "zh-CN-YunjianNeural";
      if (!pitch) pitch = "-4Hz";
      if (!rate) rate = "+4%";
    } else if (/胡浩|男|哥|弟|少|警|医|导/.test(sp)) {
      voice = "zh-CN-YunxiNeural";
      if (!rate) rate = "+4%";
    } else if (/夜长晴/.test(sp)) {
      voice = "zh-CN-XiaoyiNeural";
      if (!pitch) pitch = "-2Hz";
      if (!rate) rate = "+2%";
    } else if (/宋|戴|姐|妈|助理|女|妹|闺/.test(sp)) {
      voice = "zh-CN-XiaoxiaoNeural";
      if (!rate) rate = "+4%";
    } else {
      voice = "zh-CN-XiaoyiNeural";
      if (!rate) rate = "+2%";
    }
  }

  // Subtle tone adaptation when user didn't force rate/pitch
  if (!rate) {
    if (/急|气急败坏|快|连珠/.test(tn)) rate = "+12%";
    else if (/慢|低缓|沉静|轻缓/.test(tn)) rate = "-4%";
    else rate = "+4%";
  }
  if (!pitch) {
    if (/冷|反讽|压低|低声|阴沉/.test(tn)) pitch = "-3Hz";
    else if (/清脆|稚嫩|童/.test(tn)) pitch = "+10Hz";
    else pitch = "+0Hz";
  }

  return { voice, rate, pitch };
}

function synthesizeEdgeTts({ text, voice, rate = "+0%", pitch = "+0Hz" }) {
  return new Promise((resolve, reject) => {
    const bin = getEdgeTtsBin();
    if (!bin) return reject(new Error("未检测到 edge-tts，请稍后重试"));
    const cleanText = String(text || "").trim();
    if (!cleanText) return reject(new Error("空台词"));

    const hash = crypto
      .createHash("sha1")
      .update(`${voice}|${rate}|${pitch}|${cleanText}`)
      .digest("hex")
      .slice(0, 20);
    const fileName = `tts_${hash}.mp3`;
    const outPath = path.join(SUBDIRS.tts, fileName);
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 256) {
      return resolve({
        url: `/api/review-media/tts/${fileName}`,
        fileName,
        voice,
        rate,
        pitch,
        cached: true,
      });
    }

    const args = [
      "--voice",
      voice,
      `--rate=${rate}`,
      `--pitch=${pitch}`,
      "--text",
      cleanText,
      "--write-media",
      outPath,
    ];
    execFile(bin, args, { timeout: 25000 }, (err, _stdout, stderr) => {
      if (err || !fs.existsSync(outPath) || fs.statSync(outPath).size < 128) {
        try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
        return reject(new Error(stderr || err?.message || "edge-tts 合成失败"));
      }
      resolve({
        url: `/api/review-media/tts/${fileName}`,
        fileName,
        voice,
        rate,
        pitch,
        cached: false,
      });
    });
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4v": "video/x-m4v",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".svg": "image/svg+xml",
};

function safeId(str) {
  return String(str || "default")
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, "_")
    .slice(0, 80);
}

function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Workspace, X-Bridge-Token",
  });
  res.end(buf);
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(new Error("无效 JSON 数据"));
      }
    });
    req.on("error", reject);
  });
}

function saveRawUpload(req, targetPath, maxBytes = 500 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(targetPath);
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        ws.destroy();
        try { fs.unlinkSync(targetPath); } catch {}
        reject(new Error("上传文件超过 500MB 限制"));
        req.destroy();
        return;
      }
      ws.write(chunk);
    });
    req.on("end", () => {
      ws.end(() => resolve(total));
    });
    req.on("error", (err) => {
      ws.destroy();
      try { fs.unlinkSync(targetPath); } catch {}
      reject(err);
    });
  });
}

function streamMediaFile(req, res, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || "application/octet-stream";
  const range = req.headers.range;

  if (range) {
    const m = range.match(/bytes=(\d+)-(\d*)/);
    if (!m) {
      res.writeHead(416);
      res.end();
      return;
    }
    const start = Number(m[1]);
    const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || end < start) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Type": contentType,
      "Cache-Control": "no-cache",
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      "Content-Length": stat.size,
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-cache",
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

function getDraftPath(dramaId) {
  return path.join(SUBDIRS.drafts, `${safeId(dramaId)}.json`);
}

function getAiStatusPath(dramaId) {
  return path.join(SUBDIRS.drafts, `${safeId(dramaId)}__ai_status.json`);
}

function loadAiStatus(dramaId) {
  const p = getAiStatusPath(dramaId);
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {}
  }
  return {
    dramaId,
    state: "idle", // idle | queued | processing | done
    stage: "",
    message: "",
    targetAnnIds: [],
    startedAt: null,
    updatedAt: null,
  };
}

function saveAiStatus(dramaId, statusObj) {
  const p = getAiStatusPath(dramaId);
  const next = {
    ...loadAiStatus(dramaId),
    ...statusObj,
    dramaId,
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, p);
  return next;
}

function loadDraft(dramaId) {
  const p = getDraftPath(dramaId);
  if (fs.existsSync(p)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      if (parsed && typeof parsed === "object") {
        if (!Number.isFinite(Number(parsed.draftRev))) parsed.draftRev = 0;
        return parsed;
      }
    } catch {}
  }
  return {
    dramaId,
    draftRev: 0,
    updatedAt: null,
    segmentState: {},
    referenceLibrary: [],
    annotations: [],
    positives: [],
    exportCount: 0,
  };
}

function computeSegTitleHash(v) {
  if (!v || typeof v !== "object") return "";
  const shots = Array.isArray(v.shots) ? v.shots : [];
  const sig = shots.length
    ? shots.slice(0, 4).map((s) => String(s?.title || "").trim()).join("|")
    : String(v.title || "").trim();
  if (!sig) return "";
  return crypto.createHash("sha256").update(sig).digest("hex").slice(0, 12);
}

function segHasVisualAssets(st) {
  if (!st || typeof st !== "object") return false;
  if (Array.isArray(st.storyboardImages) && st.storyboardImages.some((x) => x && x.url)) return true;
  if (st.shotImages && typeof st.shotImages === "object" && Object.keys(st.shotImages).length > 0) return true;
  if (Array.isArray(st.uploadedVideos) && st.uploadedVideos.length > 0) return true;
  return false;
}

function rebindAndStampDraft(dramaId, draft, drama) {
  if (!draft || typeof draft !== "object" || !drama || !Array.isArray(drama.videos)) {
    return { draft, changed: false, reboundCount: 0 };
  }
  if (!draft.segmentState || typeof draft.segmentState !== "object") draft.segmentState = {};
  if (!Array.isArray(draft.annotations)) draft.annotations = [];

  const liveByVid = new Map();
  const liveByDocName = new Map();
  const liveDocIds = new Set();
  for (const v of drama.videos) {
    if (!v?.id || !v?.docName) continue;
    const vid = String(v.id);
    const docId = vid.includes(":") ? vid.split(":")[0] : "";
    const segNum = Number(v.segNum || (vid.includes(":") ? Number(vid.split(":")[1]) : 0)) || 0;
    if (!docId || !segNum) continue;
    liveDocIds.add(docId);
    const titleHash = computeSegTitleHash(v);
    liveByVid.set(vid, { docName: v.docName, docId, segNum, titleHash });
    if (!liveByDocName.has(v.docName)) {
      liveByDocName.set(v.docName, { docName: v.docName, docId, segs: new Map(), byHash: new Map() });
    }
    const entry = liveByDocName.get(v.docName);
    entry.segs.set(segNum, { vid, segNum, titleHash });
    if (titleHash && !entry.byHash.has(titleHash)) entry.byHash.set(titleHash, { vid, segNum });
  }

  let changed = false;
  let reboundCount = 0;
  const nowIso = new Date().toISOString();

  // 1) Safe deterministic auto-rebind: ONLY for orphaned old docIds explicitly stamped with matching _docName
  const orphansByDocName = new Map(); // docName -> Map<oldDocId, { latestAt, segs: [{oldVid, segNum, titleHash, st}] }>
  for (const [vid, st] of Object.entries(draft.segmentState)) {
    if (!st || typeof st !== "object" || !vid.includes(":")) continue;
    const oldDocId = vid.split(":")[0];
    if (liveDocIds.has(oldDocId)) continue;
    const dName = String(st._docName || "").trim();
    if (!dName || !liveByDocName.has(dName)) continue;
    const segNum = Number(st._segNum || Number(vid.split(":")[1]) || 0);
    if (!segNum) continue;
    if (!orphansByDocName.has(dName)) orphansByDocName.set(dName, new Map());
    const byOld = orphansByDocName.get(dName);
    if (!byOld.has(oldDocId)) byOld.set(oldDocId, { oldDocId, latestAt: "", segs: [] });
    const grp = byOld.get(oldDocId);
    const ts = String(st._anchorAt || st.lastApprovedAt || "");
    if (ts > grp.latestAt) grp.latestAt = ts;
    grp.segs.push({ oldVid: vid, segNum, titleHash: String(st._segTitleHash || ""), st });
  }

  for (const [docName, liveDoc] of liveByDocName.entries()) {
    const byOld = orphansByDocName.get(docName);
    if (!byOld || byOld.size === 0) continue;
    // Skip if current live docId already has visual assets; do NOT skip solely because post-audit created annotations on the new docId
    let liveHasVisualAssets = false;
    for (const { vid } of liveDoc.segs.values()) {
      if (segHasVisualAssets(draft.segmentState[vid])) {
        liveHasVisualAssets = true;
        break;
      }
    }
    const orphanHasVisualAssets = [...byOld.values()].some((g) => g.segs.some((x) => segHasVisualAssets(x.st)));
    let liveHasData = liveHasVisualAssets;
    if (!liveHasData && !orphanHasVisualAssets) {
      liveHasData = draft.annotations.some((a) => String(a?.videoId || "").startsWith(`${liveDoc.docId}:`));
    }
    if (liveHasData) continue;

    // Pick newest stamped orphan group that actually has visual assets or annotations
    const candidates = [...byOld.values()]
      .filter(
        (g) =>
          g.segs.some((x) => segHasVisualAssets(x.st)) ||
          draft.annotations.some((a) => String(a?.videoId || "").startsWith(`${g.oldDocId}:`))
      )
      .sort((a, b) => String(b.latestAt).localeCompare(String(a.latestAt)));
    if (!candidates.length) continue;
    const best = candidates[0];
    const oldToNewVid = new Map();
    const sameSegLayout =
      best.segs.length === liveDoc.segs.size && best.segs.every((x) => liveDoc.segs.has(x.segNum));

    if (sameSegLayout) {
      for (const item of best.segs) {
        const target = liveDoc.segs.get(item.segNum);
        if (target) oldToNewVid.set(item.oldVid, target.vid);
      }
    } else {
      // Segment count changed: strictly match by exact _segTitleHash to guarantee zero misbind
      const claimed = new Set();
      for (const item of best.segs) {
        if (!item.titleHash) continue;
        const hit = liveDoc.byHash.get(item.titleHash);
        if (hit && !claimed.has(hit.vid)) {
          oldToNewVid.set(item.oldVid, hit.vid);
          claimed.add(hit.vid);
        }
      }
    }

    if (oldToNewVid.size > 0) {
      for (const [oldVid, newVid] of oldToNewVid.entries()) {
        if (!draft.segmentState[newVid] || !segHasVisualAssets(draft.segmentState[newVid])) {
          const oldSt = draft.segmentState[oldVid] || {};
          const curSt = draft.segmentState[newVid] || {};
          draft.segmentState[newVid] = {
            ...oldSt,
            ...curSt,
            storyboardImages:
              Array.isArray(curSt.storyboardImages) && curSt.storyboardImages.length
                ? curSt.storyboardImages
                : oldSt.storyboardImages || [],
            uploadedVideos:
              Array.isArray(curSt.uploadedVideos) && curSt.uploadedVideos.length
                ? curSt.uploadedVideos
                : oldSt.uploadedVideos || [],
            ...(oldSt.shotImages && (!curSt.shotImages || !Object.keys(curSt.shotImages).length)
              ? { shotImages: oldSt.shotImages }
              : {}),
            ...(oldSt.shotImageHashes && (!curSt.shotImageHashes || !Object.keys(curSt.shotImageHashes).length)
              ? { shotImageHashes: oldSt.shotImageHashes }
              : {}),
            ...(curSt.preferStaticBoard === undefined && oldSt.preferStaticBoard !== undefined
              ? { preferStaticBoard: oldSt.preferStaticBoard }
              : {}),
            _reboundFrom: oldVid,
            _reboundAt: nowIso,
          };
          delete draft.segmentState[oldVid];
          reboundCount++;
          changed = true;
        }
      }
      for (const a of draft.annotations) {
        if (!a || !a.videoId) continue;
        const mapped = oldToNewVid.get(a.videoId);
        if (mapped) {
          a.videoId = mapped;
          const liveInfo = liveByVid.get(mapped);
          if (liveInfo) {
            a._docName = liveInfo.docName;
            a._segNum = liveInfo.segNum;
            if (a.targetSegNum) a.targetSegNum = liveInfo.segNum;
          }
          changed = true;
        }
      }
    }
  }

  // 2) Stamp stable anchors on all live segmentState entries & annotations for future docId resilience
  for (const [vid, info] of liveByVid.entries()) {
    const st = draft.segmentState[vid];
    if (st && typeof st === "object") {
      if (st._docName !== info.docName || st._segNum !== info.segNum || st._segTitleHash !== info.titleHash) {
        st._docName = info.docName;
        st._segNum = info.segNum;
        st._segTitleHash = info.titleHash;
        st._anchorAt = nowIso;
        changed = true;
      }
    }
  }
  for (const a of draft.annotations) {
    if (!a || !a.videoId) continue;
    const info = liveByVid.get(a.videoId);
    if (info && (a._docName !== info.docName || a._segNum !== info.segNum)) {
      a._docName = info.docName;
      a._segNum = info.segNum;
      changed = true;
    }
  }

  if (changed) {
    saveDraft(dramaId, draft);
  }
  return { draft, changed, reboundCount };
}

function saveDraft(dramaId, draftObj, opts = {}) {
  const p = getDraftPath(dramaId);
  const disk = fs.existsSync(p) ? loadDraft(dramaId) : null;
  const diskRev = Number(disk?.draftRev || 0);
  const incomingRev = Number(draftObj?.draftRev || 0);
  let merged = false;

  // Optimistic guard: prevent stale browser auto-save from clobbering newer server-rebound images or audit cards
  if (opts.fromClient && disk && diskRev > incomingRev) {
    merged = true;
    if (!draftObj.segmentState || typeof draftObj.segmentState !== "object") draftObj.segmentState = {};
    for (const [vid, diskSt] of Object.entries(disk.segmentState || {})) {
      if (!diskSt || typeof diskSt !== "object") continue;
      const clientSt = draftObj.segmentState[vid];
      if (!clientSt && segHasVisualAssets(diskSt)) {
        draftObj.segmentState[vid] = diskSt;
      } else if (clientSt && segHasVisualAssets(diskSt) && !segHasVisualAssets(clientSt)) {
        draftObj.segmentState[vid] = { ...clientSt, ...diskSt };
      } else if (clientSt && diskSt._docName && !clientSt._docName) {
        clientSt._docName = diskSt._docName;
        clientSt._segNum = diskSt._segNum;
        clientSt._segTitleHash = diskSt._segTitleHash;
        clientSt._anchorAt = diskSt._anchorAt;
      }
      if (draftObj.segmentState[vid] && diskSt._durOverridesClearedAt && diskSt._durOverridesClearedAt !== draftObj.segmentState[vid]._durOverridesClearedAt) {
        draftObj.segmentState[vid].shotDurationOverrides = diskSt.shotDurationOverrides || {};
        draftObj.segmentState[vid]._durOverridesClearedAt = diskSt._durOverridesClearedAt;
      }
    }
    if (!Array.isArray(draftObj.annotations)) draftObj.annotations = [];
    const clientAnnById = new Map();
    draftObj.annotations.forEach((a, i) => {
      if (a?.id) clientAnnById.set(a.id, i);
    });
    for (const da of disk.annotations || []) {
      if (!da?.id) continue;
      if (!clientAnnById.has(da.id)) {
        draftObj.annotations.push(da);
      } else {
        const ci = clientAnnById.get(da.id);
        const ca = draftObj.annotations[ci];
        // Prevent stale browser auto-save from rolling back server AI responses, approvals, or autoApplied cards
        const diskHasAi = Boolean(da.aiResponse);
        const clientHasAi = Boolean(ca?.aiResponse);
        const diskRespAt = Date.parse(da.aiResponse?.respondedAt || da.aiResponse?.updatedAt || "") || 0;
        const clientRespAt = Date.parse(ca?.aiResponse?.respondedAt || ca?.aiResponse?.updatedAt || "") || 0;
        const shouldKeepDisk =
          (diskHasAi && !clientHasAi) ||
          (diskHasAi && da.aiStatus === "done" && ca?.aiStatus === "processing") ||
          (diskHasAi && clientHasAi && diskRespAt > clientRespAt) ||
          (da.aiResponse?.autoApplied && ca?.aiResponse?.status === "proposed") ||
          (da.aiResponse?.status === "approved" && ca?.aiResponse?.status === "proposed");
        if (shouldKeepDisk) {
          draftObj.annotations[ci] = da;
        }
      }
    }
  }

  if (opts.fromClient && disk?.episodeAuditState && typeof disk.episodeAuditState === "object") {
    draftObj.episodeAuditState = disk.episodeAuditState;
  }

  draftObj.draftRev = Math.max(diskRev, incomingRev) + 1;
  draftObj.updatedAt = new Date().toISOString();
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(draftObj, null, 2), "utf8");
  fs.renameSync(tmp, p);
  return opts.returnMeta ? { saved: draftObj, merged } : draftObj;
}

function computeEpisodeAuditDigest(docVideos, draft) {
  const sorted = [...(docVideos || [])].sort((a, b) => Number(a.segNum || 0) - Number(b.segNum || 0));
  const payload = sorted.map((v) => {
    const segSt = draft?.segmentState?.[v.id] || {};
    const rawOv = segSt.shotDurationOverrides && typeof segSt.shotDurationOverrides === "object" ? segSt.shotDurationOverrides : {};
    const normOv = Object.keys(rawOv)
      .sort((a, b) => Number(a) - Number(b))
      .map((k) => [String(k), Number(rawOv[k])]);
    const shots = (v.shots || []).map((s) => [
      Number(s.shotNo || 0),
      Number(s.duration || 0),
      String(s.camera || ""),
      String(s.action || ""),
      String(s.vfx || ""),
      String(s.reaction || ""),
      String(s.env || ""),
      String(s.sfx || ""),
      String(s.dialogue || ""),
    ]);
    return [Number(v.segNum || 0), shots, normOv];
  });
  return crypto.createHash("sha1").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function reconcileEpisodeAuditSummary(dramaId, drama, draft, opts = {}) {
  const docs = (drama?.documents || [])
    .map((d) => (typeof d === "string" ? d : d?.name || ""))
    .filter(Boolean);
  const videosByDoc = new Map();
  const vidToDoc = new Map();
  for (const v of drama?.videos || []) {
    if (!v?.docName) continue;
    vidToDoc.set(v.id, v.docName);
    if (!videosByDoc.has(v.docName)) videosByDoc.set(v.docName, []);
    videosByDoc.get(v.docName).push(v);
  }
  if (!draft.episodeAuditState || typeof draft.episodeAuditState !== "object") {
    draft.episodeAuditState = {};
  }
  const auditAnnsByDoc = new Map();
  for (const a of draft.annotations || []) {
    const isAudit = Boolean(
      a?.auditKind === "fix" ||
        a?.auditKind === "upgrade" ||
        String(a?.id || "").startsWith("ann_audit_") ||
        a?.aiResponse?.autoApplied
    );
    if (!isAudit) continue;
    const dn = a._docName || vidToDoc.get(a.videoId) || "";
    if (!dn) continue;
    if (!auditAnnsByDoc.has(dn)) auditAnnsByDoc.set(dn, []);
    auditAnnsByDoc.get(dn).push(a);
  }

  let dirty = false;
  for (const dn of docs) {
    if (draft.episodeAuditState[dn] !== undefined) continue;
    const list = auditAnnsByDoc.get(dn);
    if (!list || !list.length) continue;
    const fixCount = list.filter((a) => a.auditKind === "fix").length;
    const upgradeCount = list.filter((a) => a.auditKind === "upgrade").length;
    let latestTs = "";
    for (const a of list) {
      const ts = String(a?.aiResponse?.autoAppliedAt || a?.createdAt || "");
      if (ts > latestTs) latestTs = ts;
    }
    const digest = computeEpisodeAuditDigest(videosByDoc.get(dn) || [], draft);
    draft.episodeAuditState[dn] = {
      status: "done",
      completedAt: latestTs || new Date().toISOString(),
      fixCount,
      upgradeCount,
      stage: "历史总检记录自动回填",
      digest,
      manual: false,
      backfilled: true,
    };
    dirty = true;
  }
  if (dirty && !opts.readonly) {
    saveDraft(dramaId, draft);
  }

  const aiStatus = loadAiStatus(dramaId);
  const aiBusy = aiStatus?.state === "running" || aiStatus?.state === "queued" || aiStatus?.state === "processing";
  const nowMs = Date.now();
  const summary = {};
  for (const dn of docs) {
    const entry = draft.episodeAuditState[dn];
    const docVids = videosByDoc.get(dn) || [];
    const hasDurOverrides = docVids.some(
      (v) => Object.keys(draft?.segmentState?.[v.id]?.shotDurationOverrides || {}).length > 0
    );
    if (!entry || entry.cleared || entry.status === "none") {
      summary[dn] = { state: "none", hasDurOverrides };
      continue;
    }
    if (entry.status === "running") {
      const startedMs = entry.startedAt ? Date.parse(entry.startedAt) : 0;
      const expired = startedMs > 0 && nowMs - startedMs > 2 * 60 * 60 * 1000 && !aiBusy;
      if (!expired) {
        summary[dn] = {
          state: "running",
          startedAt: entry.startedAt || null,
          completedAt: entry.prevCompletedAt || null,
          fixCount: Number(entry.prevFixCount || 0),
          upgradeCount: Number(entry.prevUpgradeCount || 0),
          stage: entry.stage || "整集总检进行中…",
          manual: false,
          hasDurOverrides,
        };
        continue;
      }
      if (entry.prevStatus === "done") {
        const curDigest = computeEpisodeAuditDigest(docVids, draft);
        const digestChanged = Boolean(entry.prevDigest && curDigest && entry.prevDigest !== curDigest);
        summary[dn] = {
          state: digestChanged || hasDurOverrides ? "stale" : "done",
          completedAt: entry.prevCompletedAt || null,
          fixCount: Number(entry.prevFixCount || 0),
          upgradeCount: Number(entry.prevUpgradeCount || 0),
          stage: entry.prevStage || "",
          manual: Boolean(entry.prevManual),
          hasDurOverrides,
          digestChanged,
        };
        continue;
      }
      summary[dn] = { state: "none", hasDurOverrides };
      continue;
    }
    if (entry.status === "done") {
      const curDigest = computeEpisodeAuditDigest(docVids, draft);
      const digestChanged = Boolean(entry.digest && curDigest && entry.digest !== curDigest);
      summary[dn] = {
        state: digestChanged ? "stale" : "done",
        startedAt: entry.startedAt || null,
        completedAt: entry.completedAt || null,
        fixCount: Number(entry.fixCount || 0),
        upgradeCount: Number(entry.upgradeCount || 0),
        stage: entry.stage || "",
        manual: Boolean(entry.manual),
        hasDurOverrides,
        digestChanged,
      };
      continue;
    }
    summary[dn] = { state: "none", hasDurOverrides };
  }
  return summary;
}

function getDiscussStorePath(dramaId) {
  return path.join(SUBDIRS.drafts, `${safeId(dramaId || "default")}__discuss.json`);
}

function sanitizeDiscussMessages(list) {
  if (!Array.isArray(list)) return [];
  const cleaned = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const role = raw.role === "user" || raw.role === "assistant" || raw.role === "divider" ? raw.role : null;
    if (!role) continue;
    const item = {
      id: String(raw.id || `${role}_${cleaned.length}_${Date.now()}`),
      role,
      content: String(raw.content ?? ""),
      createdAt: raw.createdAt ? String(raw.createdAt) : new Date().toISOString(),
    };
    if (raw.shotHint) item.shotHint = String(raw.shotHint);
    if (raw.model) item.model = String(raw.model);
    if (raw.ttftMs != null && Number.isFinite(Number(raw.ttftMs))) item.ttftMs = Number(raw.ttftMs);
    if (raw.streaming === true) item.streaming = true;
    cleaned.push(item);
  }
  return cleaned.length > 60 ? cleaned.slice(-60) : cleaned;
}

function mergeDiscussMessageLists(baseList, incomingList) {
  const map = new Map();
  let seq = 0;
  const upsert = (m) => {
    const existing = map.get(m.id);
    if (!existing) {
      map.set(m.id, { item: m, seq: seq++ });
      return;
    }
    const prev = existing.item;
    const prevDone = !prev.streaming;
    const nextDone = !m.streaming;
    if ((!prevDone && nextDone) || (prevDone === nextDone && m.content.length > prev.content.length)) {
      existing.item = m;
    }
  };
  for (const m of sanitizeDiscussMessages(baseList)) upsert(m);
  for (const m of sanitizeDiscussMessages(incomingList)) upsert(m);
  const merged = Array.from(map.values())
    .sort((a, b) => {
      const ta = Date.parse(a.item.createdAt || "") || 0;
      const tb = Date.parse(b.item.createdAt || "") || 0;
      if (ta !== tb) return ta - tb;
      return a.seq - b.seq;
    })
    .map((x) => x.item);
  return merged.length > 60 ? merged.slice(-60) : merged;
}

function loadDiscussStoreFile(dramaId) {
  const id = String(dramaId || "default");
  const p = getDiscussStorePath(id);
  if (fs.existsSync(p)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      const rawThreads = parsed && typeof parsed.threads === "object" && parsed.threads ? parsed.threads : {};
      const threads = {};
      for (const [k, v] of Object.entries(rawThreads)) {
        threads[k] = sanitizeDiscussMessages(v);
      }
      return {
        dramaId: id,
        updatedAt: parsed?.updatedAt || null,
        threads,
      };
    } catch {}
  }
  return {
    dramaId: id,
    updatedAt: null,
    threads: {},
  };
}

function saveDiscussStoreFile(dramaId, threadsObj) {
  const id = String(dramaId || "default");
  const p = getDiscussStorePath(id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const threads = {};
  for (const [k, v] of Object.entries(threadsObj || {})) {
    threads[k] = sanitizeDiscussMessages(v);
  }
  const payload = {
    dramaId: id,
    updatedAt: new Date().toISOString(),
    threads,
  };
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(tmp, p);
  return payload;
}

function trimWithFfmpeg(inputPath, outputPath, startSec, endSec) {
  return new Promise((resolve, reject) => {
    const duration = Math.max(0.5, Number(endSec) - Number(startSec));
    const args = [
      "-y",
      "-ss",
      String(Math.max(0, Number(startSec)).toFixed(2)),
      "-i",
      inputPath,
      "-t",
      String(duration.toFixed(2)),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      outputPath,
    ];
    execFile(FFMPEG_BIN, args, { timeout: 60000 }, (err) => {
      if (err) reject(err);
      else resolve(outputPath);
    });
  });
}

function formatSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(s / 60);
  const rem = (s % 60).toFixed(1).padStart(4, "0");
  return `${String(mins).padStart(2, "0")}:${rem}`;
}

function buildWorkspaceContextMap(wsCur, docName = "") {
  const root = wsCur.root;
  const epMatch = String(docName || "").match(/第\s*0*(\d+)\s*集/);
  const epNum = epMatch ? Number(epMatch[1]) : null;
  const epPad = epNum != null ? String(epNum).padStart(2, "0") : "";

  let storyboardFile = "";
  if (docName) {
    const p = path.join(wsCur.storyboardDir, path.basename(docName));
    if (fs.existsSync(p)) storyboardFile = p;
  }
  if (!storyboardFile && fs.existsSync(wsCur.storyboardDir)) {
    const files = fs.readdirSync(wsCur.storyboardDir).filter((f) => f.endsWith(".md") && !f.startsWith("_"));
    const hit = epNum != null ? files.find((f) => new RegExp(`第0*${epNum}集`).test(f)) : files[0];
    if (hit) storyboardFile = path.join(wsCur.storyboardDir, hit);
  }

  let scriptFile = "";
  if (fs.existsSync(wsCur.scriptDir)) {
    const files = fs.readdirSync(wsCur.scriptDir).filter((f) => f.endsWith(".md") && !f.startsWith("_"));
    const hit =
      (epNum != null && files.find((f) => new RegExp(`第0*${epNum}集|第${epPad}集`).test(f))) ||
      files.find((f) => docName && f === path.basename(docName)) ||
      files[0];
    if (hit) scriptFile = path.join(wsCur.scriptDir, hit);
  }

  let assetsFile = "";
  for (const cand of [
    path.join(root, "context_and_assets", "assets_and_progress.md"),
    path.join(wsCur.assetsDir, "出卡结果.md"),
    path.join(wsCur.assetsDir, "assets_and_progress.md"),
  ]) {
    if (fs.existsSync(cand)) {
      assetsFile = cand;
      break;
    }
  }

  const ledgerFiles = [];
  for (const cand of [
    path.join(wsCur.reviewDir, "adaptation_ledger.md"),
    path.join(wsCur.reviewDir, "episode_handoff.json"),
  ]) {
    if (fs.existsSync(cand) && !ledgerFiles.includes(cand)) ledgerFiles.push(cand);
  }
  // 项目级品味库优先完全覆盖全局默认品味库（彻底防止跨剧目风格串戏）
  for (const tasteName of ["taste_script.md", "taste_storyboard.md"]) {
    const projTaste = path.join(root, "rules_and_guides", tasteName);
    const globalTaste = path.join(TOOL_ROOT, "rules_and_guides", tasteName);
    const picked = fs.existsSync(projTaste) ? projTaste : fs.existsSync(globalTaste) ? globalTaste : "";
    if (picked && !ledgerFiles.includes(picked)) ledgerFiles.push(picked);
  }

  let novelFile = "";
  let macroMapFile = "";
  const novelDir = path.join(root, "01_原著小说");
  const isExcludeNovel = (f) => /原著情报卡|宏观图谱|全书图谱|审片|复盘|大纲|分镜|提示词/.test(f) || /^(readme|changelog|license)\./i.test(f);
  if (fs.existsSync(novelDir)) {
    const entries = fs.readdirSync(novelDir);
    const mapHit = entries.find((f) => /全书宏观图谱\.md$|宏观图谱.*\.md$|全书图谱.*\.md$/i.test(f));
    if (mapHit) macroMapFile = path.join(novelDir, mapHit);
    const novelCands = entries
      .filter((f) => /\.(txt|md)$/i.test(f) && !f.startsWith("_") && !f.startsWith(".") && !isExcludeNovel(f))
      .map((f) => {
        const full = path.join(novelDir, f);
        let size = 0;
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) return null;
          size = st.size;
        } catch {
          return null;
        }
        return { full, isTxt: /\.txt$/i.test(f), size };
      })
      .filter(Boolean)
      .sort((a, b) => Number(b.isTxt) - Number(a.isTxt) || b.size - a.size);
    if (novelCands.length) novelFile = novelCands[0].full;
  }
  if (!novelFile && fs.existsSync(root)) {
    const hit = fs.readdirSync(root).find((f) => /\.txt$/i.test(f) && !f.startsWith("_") && !isExcludeNovel(f) && fs.statSync(path.join(root, f)).size > 20000);
    if (hit) novelFile = path.join(root, hit);
  }

  return { storyboardFile, scriptFile, assetsFile, ledgerFiles: ledgerFiles.slice(0, 4), novelFile, macroMapFile };
}

function detectMacroCreativeIntent(anns = []) {
  const joined = (anns || [])
    .map((a) => `${a?.note || ""} ${a?.targetLabel || ""} ${a?.episodeAction || ""}`)
    .join("\n");
  const isMacroCreative =
    (anns || []).some((a) => a?.scopeMode === "episode" || a?.episodeAction === "insert_segment") ||
    /整篇|整本|全书|整个小说|全剧|全局|开场|开头|楔子|人物小传|小传|人物揭示|人物底色|更好.{0,4}节奏|找.{0,6}节奏|有意思的点|换个角度|换个思路|跳出.{0,6}几集|前几集|这几集|三四集|3[～~-]?4集|宏观/.test(
      joined
    );
  const isRejectingPriorDraft =
    /还是不行|不行|重来|推翻|扣着外面|困在|不对|太碎|别照搬|不要刚才|换一版|彻底重写|不是我要的/.test(joined);
  const wantsLessNarration =
    /口述|阐述|旁白|解释|说明书|留白|让观众.{0,4}思考|不要每.{0,4}说|少说话|画外音/.test(joined);
  return { isMacroCreative, isRejectingPriorDraft, wantsLessNarration };
}

function isAnnotationPendingForAi(a) {
  if (!a) return false;
  if (a.aiResponse) {
    return a.aiResponse.status === "rejected";
  }
  return a.aiStatus !== "processing";
}

function extractSegmentHeaderFromStoryboard(storyboardFile, segNum) {
  if (!storyboardFile || !segNum) return "";
  try {
    if (!fs.existsSync(storyboardFile)) return "";
    const raw = fs.readFileSync(storyboardFile, "utf8");
    const pad = String(segNum).padStart(2, "0");
    const re = new RegExp(`##\\s*第\\d+集\\s*·\\s*第(?:${pad}|${Number(segNum)})段[^\\n]*\\n([\\s\\S]*?)(?=\\n---\\n|\\n##\\s*第\\d+集|$)`);
    const m = raw.match(re);
    if (!m) return "";
    const body = m[1] || "";
    const out = [];
    for (const line of body.split(/\r?\n/)) {
      const t = line.trim();
      if (/^(场景|场景布局|人物|人物状态|道具)[:：]/.test(t)) out.push(t);
    }
    const anchorM = body.match(/【统一时间与光影锚点】\s*\r?\n([^\r\n]+)/);
    if (anchorM) out.push(`【统一时间与光影锚点】${anchorM[1].trim()}`);
    const roleM = body.match(/【出场角色与音色锚点】\s*\r?\n([\s\S]*?)(?=\r?\n【|\r?\n\[镜头|$)/);
    if (roleM) {
      const roleLines = roleM[1]
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 6);
      if (roleLines.length) out.push(`【出场角色与音色锚点】${roleLines.join(" ｜ ")}`);
    }
    return out.join("\n");
  } catch {
    return "";
  }
}

function buildEmbeddedReviewSlices({ targetVideos, anns, ctxMap }) {
  const hasEpisodeAnn = anns.some((a) => a.scopeMode === "episode");
  const hasAutoAnn = anns.some((a) => a.scopeMode === "auto");
  const touchedIds = new Set(anns.map((a) => a.videoId).filter(Boolean));
  // 智能直说模式：根据导演口述中的段号/人物/场景关键词自动抓取可能提到的段落全文，确保跨段口述也有完整分镜依据
  if (hasAutoAnn && targetVideos.length) {
    const cnDigitMap = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    for (const a of anns) {
      if (a.scopeMode !== "auto") continue;
      const note = String(a.note || "");
      // 1) 匹配明确段号（如 第4段 / 第04段 / 段四 / 开头 / 结尾）
      if (/开头|开篇|楔子|第一段|第0?1段|段一/.test(note) && targetVideos[0]) touchedIds.add(targetVideos[0].id);
      if (/结尾|集尾|最后一段|末段/.test(note) && targetVideos[targetVideos.length - 1]) {
        touchedIds.add(targetVideos[targetVideos.length - 1].id);
      }
      for (const m of note.matchAll(/第\s*0?(\d+)\s*段/g)) {
        const hit = targetVideos.find((v) => Number(v.segNum) === Number(m[1]));
        if (hit) touchedIds.add(hit.id);
      }
      for (const m of note.matchAll(/第([一二三四五六七八九十])段|段([一二三四五六七八九十])/g)) {
        const n = cnDigitMap[m[1] || m[2]];
        const hit = n ? targetVideos.find((v) => Number(v.segNum) === n) : null;
        if (hit) touchedIds.add(hit.id);
      }
      // 2) 用滑动 2/3 字词组打分匹配本集各段的场景、人物、动作与台词（避免贪婪正则把“方泽/直播间/快递”切碎！）
      const stopWords = new Set([
        "这个", "那个", "觉得", "可以", "一下", "不能", "能不", "这里", "那里", "前面", "后面", "里面", "外面",
        "镜头", "段落", "节奏", "有点", "比较", "非常", "感觉", "调整", "修改", "删掉", "删除", "增加", "加上",
        "加个", "加一", "一个", "一段", "台词", "画面", "动作", "特写", "微距", "顺手", "一下", "或者", "然后",
        "就是", "还是", "不要", "直接", "他们", "我们", "你们", "自己", "什么", "怎么", "为什么", "应该", "可以",
      ]);
      const zhRuns = note.match(/[\u4e00-\u9fa5]{2,}/g) || [];
      const grams = new Set();
      for (const run of zhRuns) {
        for (let i = 0; i <= run.length - 2; i++) {
          const g2 = run.slice(i, i + 2);
          if (!stopWords.has(g2)) grams.add(g2);
          if (i <= run.length - 3) {
            const g3 = run.slice(i, i + 3);
            if (!stopWords.has(g3)) grams.add(g3);
          }
        }
      }
      if (grams.size) {
        const scored = targetVideos
          .map((v) => {
            const segBlob = [
              v.title || "",
              v.scene || "",
              v.characters || "",
              (v.boundAssets || []).map((x) => x.name || "").join(" "),
              (v.shots || []).map((s) => `${s.title || ""} ${s.speaker || ""} ${s.action || ""} ${s.dialogue || ""}`).join(" "),
            ].join(" ");
            let score = 0;
            for (const g of grams) {
              if (segBlob.includes(g)) score += g.length >= 3 ? 3 : 1;
            }
            return { v, score };
          })
          .filter((x) => x.score >= 2)
          .sort((a, b) => b.score - a.score);
        for (const item of scored.slice(0, 2)) {
          touchedIds.add(item.v.id);
        }
      }
    }
  }
  const touchedSegs = touchedIds.size
    ? targetVideos.filter((v) => touchedIds.has(v.id))
    : hasEpisodeAnn || hasAutoAnn
    ? targetVideos.slice(0, 2)
    : [];
  if (!touchedSegs.length && !hasEpisodeAnn && !hasAutoAnn) return [];

  const out = [];
  out.push(`## 〇·切片、 本轮涉及段落的精准内嵌上下文（已预切好，常规修改无需重复翻文件）`);
  out.push(`> **严禁猜时间/猜服装**：每段顶头已强制内嵌「全集鸟瞰目录」「统一时间与光影锚点」「人物状态（含是否脱衣/摘镜）」「完整分镜」「绑定资产卡」「原著章号范围」与「品味库红线」。`);
  out.push("");

  // 永远附带轻量全集鸟瞰目录 + 每段首尾锚点（无论导演停在哪个按钮，AI 始终拥有整集视野！）
  if (targetVideos.length) {
    out.push(`### 🎬 本集全段鸟瞰目录与首尾锚点（AI 自主定位目标段 + 自动前瞻后顾必读）`);
    for (const seg of targetVideos) {
      const shs = seg.shots || [];
      const firstS = shs[0];
      const lastS = shs[shs.length - 1];
      const fTxt = firstS ? `首镜1(${firstS.camera || ""}：${String(firstS.action || "").slice(0, 44)})` : "无首镜";
      const lTxt = lastS ? `尾镜${lastS.shotNo}(${lastS.camera || ""}：${String(lastS.action || "").slice(0, 44)})` : "无尾镜";
      out.push(`- **${seg.title}**（${seg.duration || 0}s · ${shs.length}镜）｜${fTxt} → ${lTxt}`);
    }
    out.push("");
  }

  // 1. Touched segments verbatim time/lighting/state header + full shot breakdown
  for (const v of touchedSegs.slice(0, 4)) {
    const shots = v.shots || [];
    const totalSec = shots.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
    out.push(`### 📽️ ${v.title} 完整分镜原文（${shots.length} 镜 · 当前总时长 ${Number(totalSec.toFixed(1))}s）`);
    const hdr = extractSegmentHeaderFromStoryboard(ctxMap.storyboardFile, v.segNum);
    if (hdr) {
      out.push(`**⚠️ 本段强制光影时间与人物状态锚点（严禁白天改黑夜 / 严禁把已脱服装穿回去）**：`);
      for (const hl of hdr.split("\n")) out.push(`- ${hl}`);
    }
    for (const s of shots) {
      const act = String(s.action || "").replace(/\s+/g, " ").trim();
      const vfx = String(s.vfx || "无特效与碰撞").replace(/\s+/g, " ").trim();
      const react = String(s.reaction || "").replace(/\s+/g, " ").trim();
      const env = String(s.env || "").replace(/\s+/g, " ").trim();
      const sfx = String(s.sfx || "").replace(/\s+/g, " ").trim();
      const dlg = s.dialogue && s.dialogue !== "无对白" ? String(s.dialogue).replace(/\s+/g, " ").trim() : "无对白";
      const extraParts = [
        `特效：${vfx}`,
        react && react !== "无" ? `反馈：${react}` : "",
        env && env !== "无" ? `环境：${env}` : "",
        sfx ? `音效：${sfx}` : "",
      ].filter(Boolean);
      out.push(`- **镜${s.shotNo}（${s.duration}s）**｜运镜：${s.camera || "未标"}｜动作：${act}｜${extraParts.join("｜")}｜台词：${dlg}`);
    }
    out.push("");
  }

  // 2. Bound asset cards for touched segments (plus exact lines from assetsFile)
  const assetNames = [];
  const assetCodeSet = new Set();
  for (const v of touchedSegs) {
    for (const a of v.boundAssets || []) {
      const nm = String(a?.name || "").trim();
      if (nm && !assetNames.includes(nm)) assetNames.push(nm);
      const m = nm.match(/^([A-Za-z]+\d+)/);
      if (m) assetCodeSet.add(m[1].toUpperCase());
    }
  }
  const assetLines = [];
  if (ctxMap.assetsFile && fs.existsSync(ctxMap.assetsFile)) {
    try {
      const raw = fs.readFileSync(ctxMap.assetsFile, "utf8");
      const allLines = raw.split(/\r?\n/);
      for (const line of allLines) {
        const t = line.trim();
        if (!t) continue;
        const hitCode = [...assetCodeSet].some((c) => t.toUpperCase().includes(c));
        const hitName = assetNames.some((n) => {
          const clean = n.replace(/^[A-Za-z]+\d+[·\-:\s]*/, "").trim();
          return clean.length >= 2 && t.includes(clean);
        });
        if (hitCode || hitName) {
          assetLines.push(t.slice(0, 220));
          if (assetLines.join("\n").length > 1500) break;
        }
      }
    } catch {}
  }
  if (assetLines.length || assetNames.length) {
    out.push(`### 🎭 本段绑定资产锁（严禁改换脸/服装/建筑锚点）`);
    if (assetLines.length) {
      for (const l of assetLines.slice(0, 12)) out.push(`- ${l}`);
    } else {
      out.push(`- 本段绑定资产：${assetNames.join("、")}`);
    }
    out.push("");
  }

  // 3. Matching outline lines + original chapter range from 02_拆段大纲
  if (ctxMap.scriptFile && fs.existsSync(ctxMap.scriptFile)) {
    try {
      const raw = fs.readFileSync(ctxMap.scriptFile, "utf8");
      const allOutlineLines = raw.split(/\r?\n/);
      const chapLine = allOutlineLines.find((l) => /改编原著范围|原著范围|对应章节/.test(l));
      const touchedNums = new Set(touchedSegs.map((v) => Number(v.segNum)).filter(Boolean));
      const matched = [];
      for (const line of allOutlineLines) {
        const t = line.trim();
        if (!t) continue;
        const m = t.match(/第0*(\d+)段/);
        const n = m ? Number(m[1]) : 0;
        if (n && (touchedNums.has(n) || touchedNums.has(n - 1) || touchedNums.has(n + 1))) {
          matched.push(t.slice(0, 280));
          if (matched.join("\n").length > 1400) break;
        }
      }
      const charMissionSec = raw.match(/##\s+[^\n]*(?:人物与任务|人物清单|角色任务)[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || "";
      const charMissionLines = charMissionSec
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("|") && !/^\|\s*:?-{2,}/.test(l) && !/^\|\s*角色/.test(l))
        .slice(0, 8);
      if (chapLine || matched.length || charMissionLines.length) {
        out.push(`### 📜 本集大纲、人物任务与原著定位（\`${path.basename(ctxMap.scriptFile)}\`）`);
        if (chapLine) out.push(`- **原著定位**：${chapLine.replace(/^>\s*/, "").trim()}`);
        for (const m of matched.slice(0, 10)) out.push(`- ${m}`);
        if (charMissionLines.length) {
          out.push(`- **本集出场人物动机与任务（防 OOC）**：`);
          for (const cm of charMissionLines) out.push(`  - ${cm.slice(0, 260)}`);
        }
        out.push("");
      }
    } catch {}
  }

  // 3.5 Novel Studio full-book macro map, world rules, open foreshadowing & director ⭐ must-keep marks
  try {
    const epM = String(ctxMap.scriptFile || ctxMap.storyboardFile || "").match(/第\s*0*(\d+)\s*集/);
    const epNum = epM ? Number(epM[1]) : 0;
    const intent = detectMacroCreativeIntent(anns);
    const novelLines = buildNovelReviewSliceBlock(epNum, {
      macroMode: Boolean(intent.isMacroCreative || intent.isRejectingPriorDraft),
    });
    if (novelLines.length) out.push(...novelLines);
  } catch {}

  // 4. Compact taste red-lines (top rules from taste_*.md)
  const tasteBullets = [];
  for (const lf of ctxMap.ledgerFiles || []) {
    if (!/taste_/i.test(path.basename(lf))) continue;
    try {
      const raw = fs.readFileSync(lf, "utf8");
      const picked = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^([-*]|\d+\.)\s+/.test(l) && l.length > 8)
        .slice(0, 12)
        .map((l) => l.slice(0, 220));
      if (picked.length) {
        tasteBullets.push(`- **${path.basename(lf)}**：${picked.join("；")}`);
      }
    } catch {}
  }
  if (tasteBullets.length) {
    out.push(`### 🛡️ 导演品味库核心红线速查`);
    for (const tb of tasteBullets) out.push(tb);
    out.push("");
  }

  return out;
}

function buildReviewPackMarkdown({ drama, docName, draft, roundNo, targetAnnIds = null }) {
  const segById = new Map();
  for (const v of drama.videos || []) segById.set(v.id, v);

  const targetVideos = docName
    ? (drama.videos || []).filter((v) => v.docName === docName)
    : drama.videos || [];
  const targetIds = new Set(targetVideos.map((v) => v.id));

  const docAnns = (draft.annotations || []).filter((a) => !docName || targetIds.has(a.videoId));
  const anns = targetAnnIds
    ? docAnns.filter((a) => targetAnnIds.has(a.id))
    : docAnns.filter(isAnnotationPendingForAi);
  const posList = (draft.positives || []).filter((p) => !docName || targetIds.has(p.videoId));

  const wsCur = getWs();
  const wsParamEnc = encodeURIComponent(wsCur.id || "default");
  const statusUrl = `http://${HOST}:${PORT}/api/ai-status/${encodeURIComponent(drama.id)}?ws=${wsParamEnc}`;
  const pushbackUrl = `http://${HOST}:${PORT}/api/ai-response/${encodeURIComponent(drama.id)}?ws=${wsParamEnc}`;
  const ctxMap = buildWorkspaceContextMap(wsCur, docName);
  const creativeIntent = detectMacroCreativeIntent(anns);
  const locatePyPath = path.join(TOOL_ROOT, "scripts", "locate_chapters.py");

  const lines = [];
  lines.push(`# 导演对标审片包 · ${drama.name}（${docName || "全剧"} · 第 ${roundNo} 轮）`);
  lines.push("");
  lines.push(`> 生成时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`);
  lines.push(`> 当前工作区：**${wsCur.name || wsCur.id}** (\`${wsCur.root}\`)`);
  lines.push(`> **AI 强制执行协议（全书视野选材 + 5件套溯源 + 多镜联动回写 + 审片台可视化验收）**：`);
  lines.push(`> 1. **先立全书视野，严禁被当前 1～4 集困死**：按下方「〇、工作区上下文路径地图」先看全书宏观图谱与本集 5 件套；**凡涉及开场设计、人物小传/人物揭示、长线节奏重构、核心母题，或导演指出“别只看眼前几集”时，必须从整本小说制高点选材**——用 \`locate_chapters.py --search / --toc / --extract\` 跨全书抽读中后期关键章原文，把整本书真正迷人的反差与人物魂魄化用进来（绝不限于前 1～4 集，也绝不把前几集设定当说明书提前念完）；`);
  lines.push(`> 2. **视觉留白与反说明书旁白（让观众去思考）**：严禁“每个场面都配旁白/口述把画面演什么直白阐述一遍”！旁白只用来做反差刺点、情绪留钩或悬念发问，必须留足无对白纯视听呼吸与未说破的暗味，让观众自己观察、好奇和思考；`);
  lines.push(`> 3. **读图与看片核验**：如有附带的现片视频 / 参考图 / Depth 深度图 / 三色涂鸦图，先用 \`read_file\` 核验真实细节（图例：🔴红笔=问题要改｜🟡黄箭头=运镜与动作方向｜🟢绿框=保留别动）；`);
  lines.push(`> 4. **严守保护锁与不直接改原稿**：先回写方案等导演拍板；参考图带 \`🛡️防穿帮\` 严禁换脸/换衣/换景，带 \`🔗查前后镜\` 必须顺带核对前后镜过渡；`);
  lines.push(`> 5. **带 \`?ws=\` 实时回写审片台**：进度推送 \`POST ${statusUrl}\`；方案回写 \`POST ${pushbackUrl}\`（**多镜联动如 镜1+镜2+镜3 必须填完整 \`multiShotChanges\` 数组**，需动剧本填 \`scriptPatch\`）；`);
  lines.push(`> 6. 导演拍板确认后自动落盘；标有 \`★ 沉淀品味库\` 与 \`👍 黄金正例\` 的条目同步沉淀至品味库。`);
  lines.push("");

  lines.push(`## 〇、 工作区全书视野与 5 件套上下文路径地图（破除局部盲区 / 防改偏原著）`);
  lines.push(`- **① 本集分镜稿**：${ctxMap.storyboardFile ? `\`${ctxMap.storyboardFile}\`` : "（未找到同名分镜文件，请核查 03_分镜成品/）"}`);
  lines.push(`- **② 本集剧本 / 拆段大纲**：${ctxMap.scriptFile ? `\`${ctxMap.scriptFile}\`` : "（未找到同集号剧本，若需改剧情请查 02_拆段大纲/）"}`);
  lines.push(`- **③ 资产与进度总表**：${ctxMap.assetsFile ? `\`${ctxMap.assetsFile}\`` : "（未找到资产总表）"}`);
  lines.push(`- **④ 改编账本 / 交接卡 / 品味库**：${ctxMap.ledgerFiles.length ? ctxMap.ledgerFiles.map((p) => `\`${p}\``).join("、") : "（无）"}`);
  lines.push(
    `- **⑤-A 全书宏观图谱（整本小说大脉络、人物完整弧光与高光索引，做开场/人物小传/节奏必读）**：${
      ctxMap.macroMapFile ? `\`${ctxMap.macroMapFile}\`` : "（尚未建 01_原著小说/全书宏观图谱.md，请先用下方 --toc / --search 跨全书摸底）"
    }`
  );
  lines.push(
    `- **⑤-B 原著小说跨全书检索与定向抽读（支持全书 500+ 章任意抽查，严禁只看前 1～5 章！）**：${
      ctxMap.novelFile
        ? `\`${ctxMap.novelFile}\`\n` +
          `  - 跨全书关键词检索（按人物/母题/伏笔均匀覆盖全书）：\`python3 "${locatePyPath}" --workspace "${wsCur.root}" --search "角色名|核心词"\`\n` +
          `  - 全书章节总目录鸟瞰：\`python3 "${locatePyPath}" --workspace "${wsCur.root}" --toc\`\n` +
          `  - 定向抽读任意章节原文（含中后期高光章）：\`python3 "${locatePyPath}" --workspace "${wsCur.root}" --extract 257\``
        : "（未检测到原著 .txt）"
    }`
  );
  lines.push("");

  const priorHistory = docAnns.filter(
    (a) => a.aiResponse && (a.aiResponse.status === "approved" || a.aiResponse.status === "rejected")
  );
  if (priorHistory.length) {
    const canOverridePrior = Boolean(creativeIntent.isRejectingPriorDraft || creativeIntent.isMacroCreative);
    const activeVideoIds = new Set(anns.map((a) => String(a.videoId || "")).filter(Boolean));
    lines.push(
      canOverridePrior
        ? `## 〇·续、 本集前序轮次历史记录（⚠️ 本轮导演已提出新方向/重构要求，以下旧版仅作反面参考，允许并鼓励彻底跳出旧框架重构，严禁把多轮旧要求硬叠进同一段！）`
        : `## 〇·续、 本集前序轮次参考记录（同段迭代可推翻旧版，严禁叠补丁；其他未改动段保持连戏，共 ${priorHistory.length} 条）`
    );
    priorHistory.slice(-6).forEach((a, i) => {
      const v = segById.get(a.videoId);
      const isSameSegOrFree = !a.videoId || activeVideoIds.has(String(a.videoId || "")) || a.freeDirect;
      const stLbl =
        a.aiResponse.status === "approved"
          ? canOverridePrior || isSameSegOrFree
            ? "📜同段/前序历史（本轮可完全推翻，勿叠补丁）"
            : "✅其他段已落盘（保持连戏）"
          : "✏️导演退回纠偏（避坑）";
      const shiftHint = a.originShotNo && a.shotNo && Number(a.originShotNo) !== Number(a.shotNo) ? `（原镜${a.originShotNo}因拆镜顺延为现镜${a.shotNo}）` : "";
      lines.push(
        `${i + 1}. **[${stLbl}] ${a.targetLabel || `${v ? v.title : a.videoId}${a.shotNo ? ` · 镜${a.shotNo}` : ""}`}${shiftHint}**：原意见「${(a.note || "").slice(0, 60)}」${a.aiResponse.rejectNote ? ` → 退回原因：「${a.aiResponse.rejectNote}」` : ""}`
      );
    });
    lines.push("");
  }

  const embeddedSliceLines = buildEmbeddedReviewSlices({ targetVideos, anns, ctxMap });
  if (embeddedSliceLines.length) {
    lines.push(...embeddedSliceLines);
  }

  // 1. P0 Summary
  const p0s = anns.filter((a) => a.p0);
  lines.push(`## 一、 🔥 P0 核心必改总览（共 ${p0s.length} 条）`);
  if (!p0s.length) {
    lines.push("- （本轮未标记特殊 P0，按常规优先级逐条处理）");
  } else {
    p0s.forEach((a, idx) => {
      const v = segById.get(a.videoId);
      const segLabel = v ? `${v.title}` : a.videoId;
      lines.push(
        `${idx + 1}. **[${a.track}] ${segLabel}${a.shotNo ? ` · 镜${a.shotNo}` : ""}**（${a.timeLabel || ""}）：${a.note || "（见截图）"}${a.tags?.length ? ` 〔标签：${a.tags.join(" / ")}〕` : ""}`
      );
    });
  }
  lines.push("");

  // 2. Reference Reel & Director Vision per segment
  lines.push(`## 二、 参考样片对标与导演阐述区`);
  let hasRef = false;
  for (const v of targetVideos) {
    const st = (draft.segmentState || {})[v.id] || {};
    const hasVision = Boolean((st.directorVision || "").trim());
    const refObj = (draft.referenceLibrary || []).find((r) => r.id === st.activeRefId);
    const hasDurOverrides = st.shotDurationOverrides && Object.keys(st.shotDurationOverrides).length > 0;
    const hasLockedShots = Array.isArray(st.lockedShots) && st.lockedShots.length > 0;
    if (!hasVision && !refObj && !st.patch?.enabled && !st.bgm?.url && !hasDurOverrides && !hasLockedShots) continue;
    hasRef = true;
    lines.push(`### ${v.title}（${v.duration}秒 · 状态：${st.status || "待审"}）`);
    // Active rendered video path for AI direct viewing
    const uploadedVid = st.uploadedVideos?.[0];
    const moyuwanVid = v.moyuwanVideos?.find((m) => m.id === v.activeMoyuwanVideoId) || v.moyuwanVideos?.[0];
    if (uploadedVid?.absPath) {
      lines.push(`- **当前默认成片视频（本地上传接管）**：\`${uploadedVid.absPath}\``);
    } else if (moyuwanVid?.id) {
      const mp = resolveMoyuwanMediaPath(moyuwanVid.id);
      if (mp) lines.push(`- **当前默认成片视频（墨鱼丸）**：\`${mp}\``);
    }
    if (st.storyboardImages?.length) {
      lines.push(`- **分镜初审图**：${st.storyboardImages.map((img) => `\`${img.absPath}\``).join("、")}`);
    }
    if (refObj) {
      const refPath = st.trimmedRefPath || refObj.absPath;
      lines.push(`- **参考样片**：${refObj.name} → \`${refPath}\``);
      if (st.refIn != null && st.refOut != null && st.refOut > st.refIn) {
        lines.push(`- **框选精华区间**：\`${formatSec(st.refIn)} ~ ${formatSec(st.refOut)}\`${st.trimmedRefPath ? "（已自动切出精华小段）" : ""}`);
      }
      if (st.extractDims?.length) {
        lines.push(`- **指定提取维度（只吸这些，绝不抄原片剧情与造型）**：${st.extractDims.join("、")}`);
      }
    }
    if (hasVision) {
      lines.push(`- **导演阐述（想要的感觉）**：${st.directorVision.trim()}`);
    }
    if (st.bgm?.url) {
      lines.push(`- **🎵 BGM 音乐轨与节奏打点**：${st.bgm.name}（起播偏移 \`${formatSec(st.bgm.offsetSec || 0)}\`）`);
      if (st.bgm.beats?.length) {
        lines.push(`  - **关键音乐踩点（切镜/爆点请优先对齐这些秒数）**：${st.bgm.beats.map((b) => `\`${formatSec(b)}\``).join("、")}`);
      }
    }
    if (st.lockedShots?.length) {
      lines.push(`- **🔒 导演绿标锁定保留的镜头（严禁改动）**：${st.lockedShots.map((n) => `镜${n}`).join("、")}`);
    }
    if (st.shotDurationOverrides && Object.keys(st.shotDurationOverrides).length) {
      const pairs = Object.entries(st.shotDurationOverrides).map(([shotNo, dur]) => {
        const orig = (v.shots || []).find((s) => String(s.shotNo) === String(shotNo))?.duration;
        return `镜${shotNo}（原 ${orig ?? "?"}s → 导演试调目标 **${dur}s**）`;
      });
      lines.push(`- **⏱️ 导演在时间线上试调后的理想镜头节奏**：${pairs.join("、")}`);
    }
    const editedSymbols = Object.entries(st.aiShotOverrides || {}).filter(([, ov]) => ov?.symbols?.userEdited);
    if (editedSymbols.length) {
      lines.push(`- **📐 导演在画面上直接拖拽微调过的分镜符号坐标（1600×900 基准）**：`);
      for (const [sNo, ov] of editedSymbols) {
        lines.push(`  - 镜${sNo}：\`${JSON.stringify(ov.symbols)}\``);
      }
    }
    if (st.patch?.enabled) {
      const keepSec = Number(st.patch.cutSec || 0);
      const patchSec = Math.max(4, Math.round(Math.max(0, (v.duration || 20) - keepSec)));
      const savedPct = v.duration ? Math.round((keepSec / v.duration) * 100) : 0;
      lines.push(`- **✂️ 锁前重后省积分补拍指令**：`);
      lines.push(`  - 锁定保留前半段：\`00:00.0 ~ ${formatSec(keepSec)}\`（切点前镜头保持原样不动，预计节省约 **${savedPct}%** 积分）；`);
      lines.push(`  - 仅重做后半段补丁：约 **${patchSec} 秒**（严格不重排后续整集段号）；`);
      lines.push(`  - 接缝模式：**${st.patch.mode === "tail" ? "🔗 垫尾帧无缝续生" : "✂️ 硬切反打独立补拍"}**；`);
      if (st.patch.tailFramePath) {
        lines.push(`  - 切点尾帧参考图：\`${st.patch.tailFramePath}\``);
      }
    }
    lines.push("");
  }
  if (!hasRef) {
    lines.push("- （本轮未附加参考样片或锁前重后补拍指令）\n");
  }

  // 3. Director Chat Instructions (Natural dictation + Scope Lock + Smart Pill References + Adaptive Continuity Anchors)
  const chatAnns = anns.filter((a) => a.track === "导演口述");
  if (chatAnns.length) {
    lines.push(`## 三、 🎤 导演聊天改稿指令（AI 自动判断改分镜/微调台词 · 含参考图、保护锁与跨段接缝锚点，共 ${chatAnns.length} 条）`);
    lines.push(`> **跨段自适应连戏铁律（导演创意永远第一，绝不死板卡人）**：`);
    lines.push(`> - 若导演**未要求改地点/时间/去向**（仅调表演/节奏/衔接）→ 严丝合缝接住下方「入口/出口锚点」，严禁无故瞬移穿帮；`);
    lines.push(`> - 若导演**明确要求改地点/结局/状态**（例：把本段结尾改到悬崖）→ **100% 优先执行导演新意**，绝不拿防穿帮拒绝，而是将 \`continuityCheck.status\` 标为 \`"ripple_adapt"\` 并主动附带 \`neighborPatch\`（邻段过渡补丁），随导演一起顺滑联动！`);
    const fmtAnchorShot = (seg, isLast) => {
      const shList = seg?.shots || [];
      if (!shList.length) return `${seg?.title || "邻段"}（无分镜明细）`;
      const sh = isLast ? shList[shList.length - 1] : shList[0];
      const act = String(sh.action || "").replace(/\s+/g, " ").slice(0, 110);
      const dlg = sh.dialogue && sh.dialogue !== "无对白" ? `｜台词：「${String(sh.dialogue).slice(0, 40)}」` : "";
      return `${seg.title} · 镜${sh.shotNo}（${sh.camera || ""}）${act}${dlg}`;
    };
    chatAnns.forEach((a, idx) => {
      const v = segById.get(a.videoId);
      const segLabel = v ? v.title : a.videoId;
      const scopeDesc = a.targetLabel || `${segLabel}${a.shotNo ? ` · 镜${a.shotNo}` : " · 整段"}`;
      lines.push(`${idx + 1}. **${scopeDesc}**${a.timeLabel ? `（${a.timeLabel}）` : ""} \`[annId:${a.id}]\``);
      if (a.scopeMode === "auto") {
        const pc = a.passiveContext || {};
        lines.push(
          `   - ✨ **导演自由直说模式（无强锁 · 请 AI 自主定位与裁决）**：导演看完后直接口述，**未强制锁定任何镜头或操作**！`
        );
        lines.push(
          `     - 弱参考背景：口述时界面停留在「${pc.segTitle || segLabel}${pc.playheadShotNo ? ` · 镜${pc.playheadShotNo}` : ""}」——**仅当口述使用“这里/这镜/刚才”等模糊指代时才参考；若口述指向了本集其他段落/开头/结尾/某角色情节，100% 按口述内容自主定位目标段与镜号（并在 \`autoJudgment.targetSegNum\` 标明最终定位段号）！**`
        );
        lines.push(
          `     - 自主裁决要求：① 自己判断应采用「单镜微调 / \`shotOps\` 段内前插·后插·删·拆 / \`insertSegment\` 插独立新段（若两条路都成立请主动给 \`variants\` 双版 PK）」；② **自动前瞻后顾检查紧邻前后镜、相邻段首尾与后文伏笔**（无需导演提醒，如需顺接请一并给出衔接修改，无需动则明说其余未动）；③ 必须填完整 \`autoJudgment\` 判断书置顶汇报！`
        );
        if (creativeIntent.isMacroCreative || creativeIntent.isRejectingPriorDraft || creativeIntent.wantsLessNarration) {
          lines.push(
            `     - 🌐 **全书上帝视角与破锚指令（最高优先级）**：本轮导演明确在要求跳出前几集/做宏观构思/人物小传/留白节奏——**① 立即跳出上一版旧稿与当前 1～4 集的局部思维**，先读上方「🌍 全书宏观视野与长线节奏总图谱」并用 \`locate_chapters.py --search / --extract\` 跨全书抽读中后期最迷人的母题与人物真底色，站在整本小说高度选材；**② 反说明书留白铁律**：严禁每个场面都配旁白把画面演什么直白解释一遍，旁白必须极度克制且有刺点/反差，留足无对白视听呼吸，让观众自己去好奇与思考！`
          );
        }
      } else if (a.scopeMode === "episode") {
        const epAct = a.episodeAction || "review_all";
        if (epAct === "insert_segment") {
          const insAt = Number(a.insertAtSegNum || 1);
          lines.push(
            `   - 🎬 **整集插段指令（\`insertSegment\`）**：请在 **第${String(insAt).padStart(2, "0")}段位置** 插入 1 个独立完整新段${insAt === 1 ? "（加楔子 / 新开头，原第01段及后续顺延）" : "（该位置及后续段顺延）"}！必须同时给出新段大纲、剧本、完整分镜列表（15～45s、每镜 ≤4.8s），并在 \`bridgePlan\` 说明如何与后续段落埋伏笔/顺滑衔接。`
          );
        } else if (epAct === "delete_segment") {
          lines.push(
            `   - 🗑️ **整集删段指令（\`deleteSegment\`）**：导演要求删除 **第${String(Number(a.targetSegNum || v?.segNum || 1)).padStart(2, "0")}段**，请核验删除后前后段是否断戏，并在 \`deleteSegment\` 中返回删段与接缝说明（如需修补相邻段首/尾镜可附 \`neighborPatch\`）。`
          );
        } else if (epAct === "cover") {
          lines.push(`   - 🖼️ **整集封面 / 新建资产母图指令**：不锁原镜限制，直接输出高张力封面/母图提示词与构图方案。`);
        } else {
          lines.push(`   - 🌐 **整集全局审校指令**：请通盘审视本集全部段落的节奏、伏笔呼应与人设弧光（不插段）。`);
        }
      }
      if (a.shotIntent && a.shotIntent !== "edit_split") {
        const intentMap = {
          insert_before: `➕ **导演明确指令：在 镜${a.shotNo || 1} 前方新增插入镜头**（请使用 \`shotOps: [{op:"insert", position:"before", anchorShotNo:${a.shotNo || 1}, shot:{...}}]\`，严禁挤占原有正常镜秒数！）`,
          insert_after: `➕ **导演明确指令：在 镜${a.shotNo || 1} 后方新增插入镜头**（请使用 \`shotOps: [{op:"insert", position:"after", anchorShotNo:${a.shotNo || 1}, shot:{...}}]\`，严禁挤占原有正常镜秒数！）`,
          delete_shot: `🗑️ **导演明确指令：删除 ${(a.shotNos?.length ? a.shotNos : [a.shotNo || 1]).map((n) => `镜${n}`).join("、")}**（请使用 \`shotOps: [{op:"delete", shotNo:...}]\` 并核对删后前后镜衔接，必要时同批附 \`update\` 微调接缝镜）`,
        };
        if (intentMap[a.shotIntent]) lines.push(`   - ${intentMap[a.shotIntent]}`);
      }
      if (Array.isArray(a.shotNos) && a.shotNos.length) {
        lines.push(`   - 锁定镜号：${a.shotNos.map((n) => `镜${n}`).join("、")}`);
      }
      if (v) {
        const vIdx = targetVideos.findIndex((x) => x.id === v.id);
        const prevV = vIdx > 0 ? targetVideos[vIdx - 1] : null;
        const nextV = vIdx >= 0 && vIdx < targetVideos.length - 1 ? targetVideos[vIdx + 1] : null;
        if (prevV) lines.push(`   - ⬅️ 入口锚点（上一段尾镜）：${fmtAnchorShot(prevV, true)}`);
        if (nextV) lines.push(`   - ➡️ 出口锚点（下一段首镜）：${fmtAnchorShot(nextV, false)}`);
      }
      if (a.ioRange && a.ioRange.inSec != null && a.ioRange.outSec != null) {
        lines.push(`   - 锁定 I/O 划段：\`${formatSec(a.ioRange.inSec)} ~ ${formatSec(a.ioRange.outSec)}\``);
      }
      if (a.note) lines.push(`   - 导演口述原话：${a.note}`);
      if (a.wantTwoVariants) {
        lines.push(
          `   - 🔀 **导演要求出 2 版 PK（质量零稀释 · 严禁凑数伪版本）**：请按导演具体需求在 \`variants\` 数组中提供 **方案A** 与 **方案B** 两套有实质差异（表演路线/景别调度/台词风格/单镜vs拆镜/节奏取向明显不同）的完整满血方案，每版各自完整给出 \`label / diffSummary / pacingBudget / howToRealize / avoided / proposedChanges / splitShot / multiShotChanges\`，并用 \`recommendedIdx\`（0或1）标明你最推荐的一版。`
        );
      }
      if (a.frameAbsPath) lines.push(`   - 三色涂鸦标注截帧图：\`${a.frameAbsPath}\``);
      if (a.attachedRef) {
        const r = a.attachedRef;
        const isVidRef = r.kind === "video" || /\.(mp4|mov|webm|m4v)$/i.test(r.localVideoAbsPath || r.localThumbAbsPath || r.title || "");
        if (isVidRef) {
          lines.push(
            `   - 🎬 **挂载参考影片（请先用 \`read_file\` 真实观片提取运镜/剪辑/表演节奏，严禁抄原片造型）**：**${r.title || "参考影片"}**${r.durationSec ? `（时长约 ${Number(r.durationSec).toFixed(1)}s）` : ""}`
          );
          if (r.localVideoAbsPath || r.localThumbAbsPath) {
            lines.push(`     - 本地参考影片路径：\`${r.localVideoAbsPath || r.localThumbAbsPath}\``);
          }
          if (r.posterAbsPath) {
            lines.push(`     - 影片封面首帧路径：\`${r.posterAbsPath}\``);
          }
          if (r.lockAsset) lines.push(`     - 保护锁：🛡️ 锁死我方已定角色/场景资产（只学参考影片的节奏/动作/镜头感，严禁换脸换衣换景）`);
        } else {
          lines.push(`   - 📌 挂载参考图（外挂层）：**${r.title || "参考图"}**${r.year ? ` (${r.year})` : ""} [${r.source || "framethrower"}]`);
          if (r.subjects?.length) lines.push(`     - 作用主体：${r.subjects.join("、")}`);
          if (r.borrows?.length) lines.push(`     - 借鉴维度：${r.borrows.join("、")}`);
          if (r.actionLabel) lines.push(`     - 执行目标：${r.actionLabel}`);
          const locks = [];
          if (r.lockAsset) locks.push("🛡️ 锁死我方已定角色/场景资产（严禁换脸/换衣/换景）");
          if (r.lockTrans) locks.push("🔗 单镜调光/改构图时必须顺带检查前后镜过渡防跳戏");
          if (locks.length) lines.push(`     - 保护锁：${locks.join("；")}`);
          if (r.palette?.length) lines.push(`     - 精确色板：${r.palette.join(", ")}`);
          if (r.craftTags?.length) lines.push(`     - 摄影参数：${r.craftTags.join(" / ")}`);
          if (r.localThumbAbsPath) lines.push(`     - 本地参考图路径：\`${r.localThumbAbsPath}\``);
          if (r.localDepthAbsPath) lines.push(`     - 本地 Depth 深度图路径：\`${r.localDepthAbsPath}\``);
        }
      }
      if (a.targetDialogue) lines.push(`   - 关联原台词：${a.targetDialogue}`);
    });
    lines.push("");
  }

  // 4. Four-track categorized annotations (legacy fine-grained form)
  const tracks = [
    { key: "剧本", title: "三、 ① 剧本层面改进点（故事 / 台词 / 人设 / 结构）" },
    { key: "分镜", title: "四、 ② 分镜设计改进点（景别 / 运镜 / 节奏 / 光影 / 表演）" },
    { key: "资产底图", title: "五、 ③ 资产底图改进点（角色图 / 场景图 / 道具图源头修正）" },
    { key: "纯重抽", title: "六、 ④ 🎲 纯抽卡重摇清单（词没错，无需 AI 改稿，仅墨鱼丸重抽）" },
  ];

  for (const t of tracks) {
    const list = anns.filter((a) => a.track === t.key);
    lines.push(`## ${t.title}（共 ${list.length} 条）`);
    if (!list.length) {
      lines.push("- （无）\n");
      continue;
    }
    list.forEach((a, idx) => {
      const v = segById.get(a.videoId);
      const segLabel = v ? v.title : a.videoId;
      const flags = [];
      if (a.p0) flags.push("🔥P0必改");
      if (a.saveToTaste) flags.push("★沉淀进品味库");
      if (a.wantPreviewImage) flags.push("🎨请求生成单镜改后分镜图");
      if (a.mode === "storyboard") flags.push("🖼️分镜图初审");
      const scopeMap = {
        storyboard_only: "🟢仅改分镜·剧本一字不动",
        allow_micro_script: "🟡分镜为主·允许微调剧本",
        rewrite_script_first: "🔴先改剧本再重排分镜",
      };
      if (a.scriptScope && scopeMap[a.scriptScope]) flags.push(scopeMap[a.scriptScope]);
      const flagStr = flags.length ? ` 【${flags.join("｜")}】` : "";
      lines.push(
        `${idx + 1}. **${segLabel}${a.shotNo ? ` · 镜${a.shotNo}` : ""}${a.assetName ? ` · 资产「${a.assetName}」` : ""}**${a.timeLabel ? `（${a.timeLabel}）` : ""}${flagStr} \`[annId:${a.id}]\``
      );
      if (a.tags?.length) lines.push(`   - 快捷问题标签：${a.tags.join("、")}`);
      if (a.note) lines.push(`   - 导演意见：${a.note}`);
      if (a.frameAbsPath) lines.push(`   - 三色涂鸦标注截帧图：\`${a.frameAbsPath}\``);
      if (a.targetDialogue) lines.push(`   - 关联原台词：${a.targetDialogue}`);
    });
    lines.push("");
  }

  // 4. Golden Positives
  lines.push(`## 七、 👍 黄金正例收藏（写入品味库正向配方，共 ${posList.length} 条）`);
  if (!posList.length) {
    lines.push("- （无）\n");
  } else {
    posList.forEach((p, idx) => {
      const v = segById.get(p.videoId);
      lines.push(`${idx + 1}. **${v ? v.title : p.videoId}${p.shotNo ? ` · 镜${p.shotNo}` : ""}**（${p.timeLabel || ""}）：${p.note || "导演点赞高光画面"}`);
      if (p.frameAbsPath) lines.push(`   - 正例截帧：\`${p.frameAbsPath}\``);
    });
    lines.push("");
  }

  return lines.join("\n");
}

const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".m4v"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"]);
const recentFileRegistry = new Map(); // token -> { absPath, name, kind, ext, sourceDir, mtimeMs, bytes }

function scanRecentLocalMedia(limit = 36) {
  const dirs = [
    { label: "下载", dir: path.join(os.homedir(), "Downloads") },
    { label: "桌面", dir: path.join(os.homedir(), "Desktop") },
  ];
  const items = [];
  for (const entry of dirs) {
    if (!fs.existsSync(entry.dir)) continue;
    let names = [];
    try {
      names = fs.readdirSync(entry.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const ext = path.extname(name).toLowerCase();
      const isVid = VIDEO_EXTS.has(ext);
      const isImg = IMAGE_EXTS.has(ext);
      const isAud = AUDIO_EXTS.has(ext);
      if (!isVid && !isImg && !isAud) continue;
      const absPath = path.join(entry.dir, name);
      try {
        const st = fs.statSync(absPath);
        if (!st.isFile()) continue;
        const token = crypto.createHash("sha1").update(absPath).digest("hex").slice(0, 16);
        const rec = {
          token,
          name,
          kind: isVid ? "video" : isImg ? "image" : "audio",
          ext,
          sourceDir: entry.label,
          absPath,
          mtimeMs: st.mtimeMs,
          bytes: st.size,
          previewUrl: `/api/recent-media/${token}`,
        };
        recentFileRegistry.set(token, rec);
        items.push(rec);
      } catch {
        // ignore unreadable entries
      }
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, limit).map(({ absPath, ...pub }) => pub);
}

function listContentSnapshots(dramaId) {
  const dir = path.join(SUBDIRS.snapshots, safeId(dramaId));
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort((a, b) => b.localeCompare(a));
  const out = [];
  for (const f of files) {
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      out.push({
        id: obj.id,
        label: obj.label,
        note: obj.note || "",
        createdAt: obj.createdAt,
        docName: obj.docName || "",
        scriptFileName: obj.scriptFileName || "",
        annotationCount: (obj.draft?.annotations || []).length,
      });
    } catch {}
  }
  return out;
}

async function createContentSnapshot(dramaId, docName, note = "") {
  const drama = await loadDramaData(dramaId);
  const draft = loadDraft(dramaId);
  const dir = path.join(SUBDIRS.snapshots, safeId(dramaId));
  fs.mkdirSync(dir, { recursive: true });

  const id = `snap_${Date.now()}`;
  const existing = listContentSnapshots(dramaId);
  const label = `内容 v${existing.length + 1}`;
  let storyboardText = null;
  let scriptFileName = null;
  let scriptText = null;

  if (docName) {
    const sbPath = path.join(getWs().storyboardDir, path.basename(docName));
    if (fs.existsSync(sbPath)) storyboardText = fs.readFileSync(sbPath, "utf8");
    const firstVid = (drama.videos || []).find((v) => v.docName === docName);
    if (firstVid?.scriptFileName) {
      scriptFileName = firstVid.scriptFileName;
      const scPath = path.join(getWs().scriptDir, path.basename(scriptFileName));
      if (fs.existsSync(scPath)) scriptText = fs.readFileSync(scPath, "utf8");
    }
  }

  const record = {
    id,
    label,
    note: note || "手动保存剧目内容快照",
    createdAt: new Date().toISOString(),
    dramaId,
    docName: docName || "",
    scriptFileName: scriptFileName || "",
    draft,
    storyboardText,
    scriptText,
  };
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record, null, 2), "utf8");
  return record;
}

async function rollbackContentSnapshot(dramaId, snapId) {
  const dir = path.join(SUBDIRS.snapshots, safeId(dramaId));
  const snapFile = path.join(dir, `${path.basename(snapId)}.json`);
  if (!fs.existsSync(snapFile)) throw new Error(`找不到内容快照: ${snapId}`);
  const snap = JSON.parse(fs.readFileSync(snapFile, "utf8"));

  // Safety backup before restoring
  await createContentSnapshot(dramaId, snap.docName, `回滚至 ${snap.label} 前的自动安全备份`);

  if (snap.draft) saveDraft(dramaId, snap.draft);
  if (snap.docName && typeof snap.storyboardText === "string") {
    fs.writeFileSync(path.join(getWs().storyboardDir, path.basename(snap.docName)), snap.storyboardText, "utf8");
  }
  if (snap.scriptFileName && typeof snap.scriptText === "string") {
    fs.writeFileSync(path.join(getWs().scriptDir, path.basename(snap.scriptFileName)), snap.scriptText, "utf8");
  }
  return snap;
}

const videoGenHandler = createVideoGenHandler({
  moyuwanDataDir: MOYUWAN_DATA_DIR,
  toolsDir: path.dirname(fileURLToPath(import.meta.url)),
});

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Workspace, X-Bridge-Token",
      "Access-Control-Max-Age": "600",
    });
    res.end();
    return;
  }
  const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
  let refererWs = "";
  if (req.headers.referer) {
    try {
      refererWs = new URL(req.headers.referer).searchParams.get("ws") || "";
    } catch {}
  }
  const wsParam = String(req.headers["x-workspace"] || urlObj.searchParams.get("ws") || refererWs || "default").trim();
  runWithWorkspace(wsParam, async () => {
    try {
      const pathname = decodeURIComponent(urlObj.pathname);
      if (pathname === "/favicon.ico") {
        res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
        res.end();
        return;
      }
      const ws = getWs();

      // ④ 视频生成独立队列与可视化资产速查模块（100% 多工作区隔离 + 只读热同步墨鱼丸）
      if (pathname === "/videogen" || pathname.startsWith("/api/videogen/")) {
        const handled = await videoGenHandler.handleRequest(req, res, urlObj, ws);
        if (handled) return;
      }

      // -1. Multi-Workspace & Global Power Bin API
      if (pathname === "/api/workspaces" && req.method === "GET") {
        sendJson(res, 200, {
          ok: true,
          port: PORT,
          current: {
            id: ws.id,
            name: ws.name,
            root: ws.root,
            color: ws.color,
            moyuwanDramaId: ws.moyuwanDramaId,
            moyuwanDramaName: ws.moyuwanDramaName,
            activeMarksFile: ws.activeMarksFile,
            stylePreset: ws.stylePreset || "",
            styleName: ws.styleName || "",
            styleHint: ws.styleHint || "",
            quickTags: ws.quickTags || null,
            isDefault: Boolean(ws.isDefault),
          },
          workspaces: listWorkspaces(),
        });
        return;
      }

      if (pathname === "/api/workspaces" && req.method === "POST") {
        const body = await readJsonBody(req);
        const created = createOrRegisterWorkspace(body || {});
        sendJson(res, 200, { ok: true, workspace: created, workspaces: listWorkspaces() });
        return;
      }

      if (pathname.startsWith("/api/workspaces/") && req.method === "DELETE") {
        const targetId = pathname.slice("/api/workspaces/".length);
        const out = removeWorkspaceRegistration(targetId);
        sendJson(res, 200, { ok: true, ...out, workspaces: listWorkspaces() });
        return;
      }

      if (pathname === "/api/shared-media" && req.method === "GET") {
        sendJson(res, 200, { ok: true, files: listSharedPowerBinMedia() });
        return;
      }

      // -0.6 Moyuwan Real-Time Sync Status (compares local 03_分镜成品/*.md vs Moyuwan project-parts + videoDrafts)
      if (pathname === "/api/moyuwan/sync-status" && req.method === "GET") {
        const targetDramaId = String(urlObj.searchParams.get("dramaId") || ws.moyuwanDramaId || "").trim();
        if (!targetDramaId) {
          sendJson(res, 200, { ok: true, bound: false, bridgeOnline: false, episodes: {}, outdatedEpisodes: [], checkedAt: new Date().toISOString() });
          return;
        }
        const bridgePath = path.join(MOYUWAN_DATA_DIR, ".runtime-bridge.json");
        let bridgeOnline = false;
        try {
          if (fs.existsSync(bridgePath)) {
            const raw = JSON.parse(fs.readFileSync(bridgePath, "utf8"));
            if (raw?.port && raw?.pid) {
              process.kill(Number(raw.pid), 0);
              bridgeOnline = true;
            }
          }
        } catch {
          bridgeOnline = false;
        }
        const dramaDir = path.join(MOYUWAN_DATA_DIR, "dramas", targetDramaId);
        const partsDir = path.join(dramaDir, "project-parts");
        const projPath = path.join(dramaDir, "project.json");
        let pjson = {};
        try {
          if (fs.existsSync(projPath)) pjson = JSON.parse(fs.readFileSync(projPath, "utf8"));
        } catch {}
        const pfields = pjson?._projectStorage?.fields || {};
        const loadShardedWithMtime = (field, prefix) => {
          const parts = pfields?.[field]?.parts || [];
          const files = parts.length
            ? parts.map((pn) => path.join(partsDir, pn)).filter((fp) => fs.existsSync(fp))
            : (() => {
                try {
                  const matched = fs
                    .readdirSync(partsDir)
                    .filter((fn) => fn.startsWith(`${prefix}-`) && fn.endsWith(".json"))
                    .map((fn) => path.join(partsDir, fn))
                    .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
                  return matched.length ? [matched[matched.length - 1]] : [];
                } catch {
                  return [];
                }
              })();
          const items = [];
          for (const fp of files) {
            try {
              const mt = fs.statSync(fp).mtimeMs;
              const arr = JSON.parse(fs.readFileSync(fp, "utf8"));
              const list = Array.isArray(arr) ? arr : Array.isArray(arr?.[field]) ? arr[field] : [];
              for (const it of list) {
                items.push({ item: it, partMtimeMs: mt });
              }
            } catch {}
          }
          return items;
        };
        const videoEntries = loadShardedWithMtime("videos", "videos");
        const docEntries = loadShardedWithMtime("documents", "documents");
        const resultEntries = pfields?.results ? loadShardedWithMtime("results", "results") : [];
        const mediaVidSet = new Set();
        for (const { item } of resultEntries) {
          if (item?.videoId && (item?.url || item?.videoUrl || item?.filePath || item?.status === "completed")) {
            mediaVidSet.add(String(item.videoId));
          }
        }
        const docIdByName = new Map();
        for (const { item } of docEntries) {
          if (item?.name && item?.id) docIdByName.set(String(item.name), String(item.id));
        }
        const videoDrafts = pjson?.videoDrafts && typeof pjson.videoDrafts === "object" ? pjson.videoDrafts : {};
        const pendingStaging = fs.existsSync(path.join(dramaDir, "revisions", "pending_staging.json"));

        // 读取审片台最近一次改动闭环（approved 批注 + aiStatus）
        const reviewDraft = loadDraft(targetDramaId) || {};
        const reviewAiStatus = loadAiStatus(targetDramaId) || null;
        const approvedAnns = (Array.isArray(reviewDraft.annotations) ? reviewDraft.annotations : []).filter(
          (a) => a?.aiResponse?.status === "approved" || a?.appliedToDisk
        );

        const stripInfoAudio = (s) =>
          String(s || "").replace(/^[ \t]*【信息音频(?:】\s*[：:]|[：:])[^\n]+\r?\n/gm, "").trim();
        const stripLiveHeading = (s) =>
          stripInfoAudio(s).replace(/^\s*##\s+第\d+集[^\n]*\n+/, "").trim();
        const parseDurFromBlock = (txt) => {
          const m = String(txt || "").match(/【总时长】\s*([\d.]+)\s*秒/);
          return m ? Number(m[1]) : null;
        };
        const parseShotsForDiff = (txt) => {
          const map = new Map();
          const re = /\[镜头(\d+)\]\s*([\d.]+)s\s*\|\s*([^|\n]+?)\s*\|\s*([^\n]+)\n([\s\S]*?)(?=\n\[镜头\d+\]|\n【负面提示】|$)/g;
          let m;
          while ((m = re.exec(String(txt || ""))) !== null) {
            const no = Number(m[1]);
            const body = m[5] || "";
            const getF = (k) => {
              const fm = body.match(new RegExp(`【${k}】[：:]([^\\n]+)`));
              return fm ? fm[1].trim() : "";
            };
            map.set(no, {
              shotNo: no,
              dur: Number(m[2]),
              title: m[3].trim(),
              cam: m[4].trim(),
              action: getF("极速动势与拆招与肢体表演"),
              vfx: getF("锚定特效与碰撞"),
              dialogue: getF("台词"),
            });
          }
          return map;
        };
        const computeShotDiffs = (localTxt, liveTxt) => {
          const loc = parseShotsForDiff(localTxt);
          const liv = parseShotsForDiff(liveTxt);
          const nums = Array.from(new Set([...loc.keys(), ...liv.keys()])).sort((a, b) => a - b);
          const diffs = [];
          for (const n of nums) {
            const a = loc.get(n);
            const b = liv.get(n);
            if (!a && b) {
              diffs.push({ shotNo: n, tags: ["本地已删镜"] });
              continue;
            }
            if (a && !b) {
              diffs.push({ shotNo: n, tags: [`本地新增 (${a.dur}s)`] });
              continue;
            }
            const tags = [];
            if (Math.abs((a.dur || 0) - (b.dur || 0)) > 0.01) tags.push(`时长 ${b.dur}s→${a.dur}s`);
            if (a.dialogue !== b.dialogue) tags.push("台词已改");
            if (a.cam !== b.cam) tags.push("运镜已改");
            if (a.vfx !== b.vfx) tags.push("特效已改");
            if (a.action !== b.action) tags.push("动作已改");
            if (tags.length) {
              const entry = { shotNo: n, tags };
              if (a.dialogue !== b.dialogue) {
                const trimD = (s) => (s.length > 42 ? s.slice(0, 42) + "…" : s);
                entry.liveDlg = trimD(b.dialogue || "无对白");
                entry.localDlg = trimD(a.dialogue || "无对白");
              }
              diffs.push(entry);
            }
          }
          if (!diffs.length && localTxt !== liveTxt) {
            diffs.push({ shotNo: 0, tags: ["段头锚点 / 设定文字微调"] });
          }
          return diffs.slice(0, 12);
        };

        const sbDir = ws.storyboardDir || path.join(ws.root, "03_分镜成品");
        let sbFiles = [];
        try {
          sbFiles = fs
            .readdirSync(sbDir)
            .filter((fn) => fn.endsWith(".md") && !fn.startsWith("_"))
            .sort();
        } catch {}

        const episodes = {};
        const outdatedEpisodes = [];
        for (const fn of sbFiles) {
          const fp = path.join(sbDir, fn);
          let src = "";
          let localMtimeMs = 0;
          try {
            localMtimeMs = fs.statSync(fp).mtimeMs;
            src = fs.readFileSync(fp, "utf8");
          } catch {
            continue;
          }
          const did = docIdByName.get(fn) || "";
          const liveByNum = new Map();
          if (did) {
            for (const { item, partMtimeMs } of videoEntries) {
              if (item?.docId === did) {
                const n = Number(item.number || 0);
                if (n > 0) liveByNum.set(n, { video: item, partMtimeMs });
              }
            }
          }
          const localSegs = [];
          const blockRe = /##\s+第\d+集\s*·\s*第0?(\d+)段（([\d.]+)秒）[\s\S]*?```text\s*\n([\s\S]*?)\n```/g;
          let bm;
          while ((bm = blockRe.exec(src)) !== null) {
            const segNum = Number(bm[1]);
            const localDur = Number(bm[2]);
            const rawBlock = bm[3];
            if (!rawBlock.includes("全局核心要求")) continue;
            localSegs.push({ segNum, localDur, localText: stripInfoAudio(rawBlock) });
          }

          let syncedCount = 0;
          let outdatedCount = 0;
          let missingCount = 0;
          let draftCount = 0;
          let localTotalSec = 0;
          let liveTotalSec = 0;
          let maxMoyuwanMtimeMs = 0;
          const outdatedSegs = [];
          const missingSegs = [];
          const draftSegs = [];
          const segments = [];

          for (const ls of localSegs) {
            localTotalSec += Number.isFinite(ls.localDur) ? ls.localDur : 0;
            const hit = liveByNum.get(ls.segNum);
            if (!did || !hit) {
              missingCount += 1;
              missingSegs.push(ls.segNum);
              segments.push({
                segNum: ls.segNum,
                videoId: did ? `${did}:${String(ls.segNum).padStart(2, "0")}` : "",
                status: "missing",
                localDur: ls.localDur,
                liveDur: null,
                hasDraft: false,
                moyuwanMtimeMs: 0,
              });
              continue;
            }
            const v = hit.video;
            const liveText = stripLiveHeading(v.content || "");
            const liveDur = parseDurFromBlock(v.content || "") ?? (Number(v.duration) || null);
            if (Number.isFinite(liveDur)) liveTotalSec += liveDur;
            const vMtime = Number(v.updatedAt ? Date.parse(v.updatedAt) : 0) || hit.partMtimeMs || 0;
            if (vMtime > maxMoyuwanMtimeMs) maxMoyuwanMtimeMs = vMtime;
            const draftObj = v.id ? videoDrafts[v.id] : null;
            const hasDraft = Boolean(
              draftObj &&
              typeof draftObj === "object" &&
              typeof draftObj.prompt === "string" &&
              draftObj.prompt.trim().length > 0 &&
              stripLiveHeading(draftObj.prompt) !== ls.localText
            );
            const hasGeneratedMedia = Boolean(draftObj?.activeResultId || (v.id && mediaVidSet.has(String(v.id))));
            let st = "synced";
            let diffShots = [];
            if (liveText !== ls.localText) {
              st = "outdated";
              outdatedCount += 1;
              outdatedSegs.push(ls.segNum);
              diffShots = computeShotDiffs(ls.localText, liveText);
            } else if (hasDraft) {
              st = "draft_shadow";
              draftCount += 1;
              draftSegs.push(ls.segNum);
              diffShots = computeShotDiffs(ls.localText, stripLiveHeading(draftObj.prompt));
            } else {
              syncedCount += 1;
            }
            segments.push({
              segNum: ls.segNum,
              videoId: String(v.id || ""),
              status: st,
              localDur: ls.localDur,
              liveDur,
              hasDraft,
              hasGeneratedMedia,
              diffShots,
              moyuwanMtimeMs: vMtime,
            });
          }

          let epStatus = "synced";
          if (!did || (localSegs.length > 0 && missingCount === localSegs.length)) epStatus = "missing";
          else if (outdatedCount > 0 || missingCount > 0) epStatus = "outdated";
          else if (draftCount > 0) epStatus = "draft_shadow";

          // 本集最近改动闭环摘要
          const epApproved = did
            ? approvedAnns.filter((a) => String(a.videoId || "").startsWith(`${did}:`))
            : [];
          const epShort = fn.replace(/\.md$/i, "");
          let latestNote = "";
          let latestAt = 0;
          if (
            reviewAiStatus?.stage &&
            (String(reviewAiStatus.stage).includes(epShort) || String(reviewAiStatus.conversationTitle || "").includes(epShort))
          ) {
            latestNote = String(reviewAiStatus.stage);
            latestAt = Date.parse(reviewAiStatus.updatedAt || "") || 0;
          }
          if (epApproved.length) {
            const sorted = [...epApproved].sort(
              (a, b) => (Date.parse(b.updatedAt || b.createdAt || "") || 0) - (Date.parse(a.updatedAt || a.createdAt || "") || 0)
            );
            const top = sorted[0];
            const topAt = Date.parse(top.updatedAt || top.createdAt || "") || 0;
            if (topAt >= latestAt || !latestNote) {
              latestAt = topAt || localMtimeMs;
              const sample = String(top.note || "").replace(/\s+/g, " ").slice(0, 36);
              latestNote = `已拍板 ${epApproved.length} 处修改（最近：${sample}${sample.length >= 36 ? "…" : ""}）`;
            }
          }

          episodes[fn] = {
            docName: fn,
            docId: did,
            status: epStatus,
            totalSegs: localSegs.length,
            syncedCount,
            outdatedCount,
            missingCount,
            draftCount,
            outdatedSegs,
            missingSegs,
            draftSegs,
            localTotalSec: Math.round(localTotalSec * 10) / 10,
            liveTotalSec: Math.round(liveTotalSec * 10) / 10,
            localMtimeMs,
            moyuwanMtimeMs: maxMoyuwanMtimeMs,
            recentTrail: latestNote ? { note: latestNote, atMs: latestAt || localMtimeMs, approvedCount: epApproved.length } : null,
            segments,
          };
          if (epStatus !== "synced") {
            outdatedEpisodes.push({
              docName: fn,
              status: epStatus,
              outdatedSegs,
              missingSegs,
              draftSegs,
            });
          }
        }

        sendJson(res, 200, {
          ok: true,
          bound: true,
          dramaId: targetDramaId,
          bridgeOnline,
          pendingStaging,
          checkedAt: new Date().toISOString(),
          episodes,
          outdatedEpisodes,
        });
        return;
      }

      if (pathname === "/api/moyuwan/touch-sync" && req.method === "POST") {
        const body = (await readJsonBody(req)) || {};
        const safeName = path.basename(String(body.docName || "").trim());
        if (!safeName || !safeName.endsWith(".md")) {
          sendJson(res, 400, { ok: false, error: "请提供有效的分镜文件名（*.md）" });
          return;
        }
        const sbDir = ws.storyboardDir || path.join(ws.root, "03_分镜成品");
        const fp = path.join(sbDir, safeName);
        if (!fs.existsSync(fp)) {
          sendJson(res, 404, { ok: false, error: `未找到分镜文件：${safeName}` });
          return;
        }
        const now = new Date();
        fs.utimesSync(fp, now, now);
        sendJson(res, 200, { ok: true, docName: safeName, touchedAt: now.toISOString() });
        return;
      }

      // -0.45 Moyuwan Character Variant / Costume Hub API (universal across all dramas; never duplicates voice!)
      const isSafeDramaId = (id) => /^[a-zA-Z0-9_-]{4,80}$/.test(String(id || ""));
      const isSameVoice = (v1, v2) =>
        Boolean(
          v1 &&
            v2 &&
            ((v1.id && v2.id && v1.id === v2.id) || (v1.url && v2.url && v1.url === v2.url))
        );

      if (pathname === "/api/moyuwan/variants-summary" && req.method === "GET") {
        const libPath = path.join(MOYUWAN_DATA_DIR, "drama-library.json");
        if (!fs.existsSync(libPath)) {
          sendJson(res, 404, { ok: false, error: "未找到墨鱼丸剧库 drama-library.json" });
          return;
        }
        const lib = JSON.parse(fs.readFileSync(libPath, "utf8"));
        const reqDramaId = String(urlObj.searchParams.get("dramaId") || "").trim();
        const targetDramaId = reqDramaId || lib.activeId || ws.moyuwanDramaId || "";
        if (!isSafeDramaId(targetDramaId)) {
          sendJson(res, 400, { ok: false, error: "非法 dramaId 参数" });
          return;
        }
        const dramaMeta = (lib.dramas || []).find((d) => d.id === targetDramaId) || null;
        const dramaDir = path.join(MOYUWAN_DATA_DIR, "dramas", targetDramaId);
        const projPath = path.join(dramaDir, "project.json");
        if (!fs.existsSync(projPath)) {
          sendJson(res, 404, { ok: false, error: "未找到当前激活剧目数据" });
          return;
        }
        const loadSharded = (projObj, field) => {
          const parts = projObj?._projectStorage?.fields?.[field]?.parts || [];
          const items = [];
          const specs = [];
          if (parts.length > 0) {
            for (const pn of parts) {
              const fp = path.join(dramaDir, "project-parts", pn);
              if (!fs.existsSync(fp)) continue;
              const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
              const isList = Array.isArray(raw);
              const arr = isList ? raw : Array.isArray(raw?.[field]) ? raw[field] : [];
              specs.push({ path: fp, isList, raw, arr });
              items.push(...arr);
            }
            return { items, specs };
          }
          const inline = Array.isArray(projObj?.[field]) ? projObj[field] : [];
          return { items: inline, specs: [] };
        };
        const pickImgUrl = (asset) => {
          const imgs = Array.isArray(asset?.images) ? asset.images : [];
          if (!imgs.length) return "";
          const chosen = imgs.find((im) => im && im.id === asset.videoImageId) || imgs[0];
          return chosen?.url || "";
        };
        const projObj = JSON.parse(fs.readFileSync(projPath, "utf8"));
        const { items: assets } = loadSharded(projObj, "assets");
        const { items: jobs } = loadSharded(projObj, "jobs");
        const activeJobAssetIds = new Set(
          jobs
            .filter((j) => j && j.kind === "image" && ["running", "queued", "pending", "submitting", "processing"].includes(String(j.status || "").toLowerCase()))
            .map((j) => j.assetId)
        );
        const charAssets = assets.filter((a) => a && a.type === "character" && a.name);
        const charByName = new Map();
        for (const a of charAssets) charByName.set(String(a.name).trim(), a);

        const baseMap = new Map();
        const variants = [];
        const outfitCounts = new Map();
        let dupVoiceCount = 0;

        for (const a of charAssets) {
          const nm = String(a.name).trim();
          const dotIdx = nm.indexOf("·");
          if (dotIdx <= 0) continue;
          const baseName = nm.slice(0, dotIdx).trim();
          const outfit = nm.slice(dotIdx + 1).trim();
          const baseAsset = charByName.get(baseName);
          if (!baseAsset) continue;

          if (!baseMap.has(baseAsset.id)) {
            const bImg = pickImgUrl(baseAsset);
            baseMap.set(baseAsset.id, {
              id: baseAsset.id,
              code: baseAsset.code || "",
              name: baseName,
              imageUrl: bImg,
              hasImage: Boolean(bImg),
              hasVoice: Boolean(baseAsset.voice && baseAsset.voice.id),
              variantCount: 0,
              variantsReady: 0,
              variantsDone: 0,
            });
          }
          const bEntry = baseMap.get(baseAsset.id);
          bEntry.variantCount += 1;

          const imgUrl = pickImgUrl(a);
          const refImgs = Array.isArray(a.referenceImages) ? a.referenceImages : [];
          const refUrl = refImgs[0]?.url || "";
          const hasRef = refImgs.length > 0;
          const hasImg = Boolean(imgUrl);
          const isGenerating = activeJobAssetIds.has(a.id);
          const stage = hasImg ? "done" : hasRef ? "ready" : "need_base";
          if (hasImg) bEntry.variantsDone += 1;
          if (hasRef && !hasImg) bEntry.variantsReady += 1;

          const hasDuplicateVoice = isSameVoice(a.voice, baseAsset.voice);
          if (hasDuplicateVoice) dupVoiceCount += 1;

          outfitCounts.set(outfit, (outfitCounts.get(outfit) || 0) + 1);
          variants.push({
            id: a.id,
            code: a.code || "",
            name: nm,
            baseId: baseAsset.id,
            baseName,
            outfit,
            refsCount: Array.isArray(a.refs) ? a.refs.length : 0,
            imageUrl: imgUrl,
            refImageUrl: refUrl || bEntry.imageUrl,
            hasRefImage: hasRef,
            hasImage: hasImg,
            isGenerating,
            hasDuplicateVoice,
            hasPrompt: Boolean(String(a.prompt || "").trim()),
            description: String(a.description || "").slice(0, 140),
            stage,
          });
        }

        const bases = Array.from(baseMap.values());
        const outfits = Array.from(outfitCounts.entries()).map(([name, count]) => ({ name, count }));
        const stats = {
          basesTotal: bases.length,
          basesReady: bases.filter((b) => b.hasImage).length,
          variantsTotal: variants.length,
          done: variants.filter((v) => v.stage === "done").length,
          ready: variants.filter((v) => v.stage === "ready").length,
          needBase: variants.filter((v) => v.stage === "need_base").length,
          dupVoiceCount,
          activeJobs: activeJobAssetIds.size,
        };
        sendJson(res, 200, {
          ok: true,
          dramaId: targetDramaId,
          dramaName: dramaMeta?.name || "",
          bases,
          variants,
          outfits,
          stats,
        });
        return;
      }

      if (pathname === "/api/moyuwan/variants-apply-refs" && req.method === "POST") {
        const body = (await readJsonBody(req)) || {};
        const libPath = path.join(MOYUWAN_DATA_DIR, "drama-library.json");
        if (!fs.existsSync(libPath)) {
          sendJson(res, 404, { ok: false, error: "未找到墨鱼丸剧库 drama-library.json" });
          return;
        }
        const lib = JSON.parse(fs.readFileSync(libPath, "utf8"));
        const targetDramaId = String(body.dramaId || lib.activeId || ws.moyuwanDramaId || "").trim();
        if (!isSafeDramaId(targetDramaId)) {
          sendJson(res, 400, { ok: false, error: "非法 dramaId 参数" });
          return;
        }
        globalThis.__mywVariantWriteLocks ||= new Set();
        if (globalThis.__mywVariantWriteLocks.has(targetDramaId)) {
          sendJson(res, 409, { ok: false, error: "该剧目正在执行换装垫图写入，请稍候 1 秒后再试" });
          return;
        }
        globalThis.__mywVariantWriteLocks.add(targetDramaId);
        try {
          const dramaDir = path.join(MOYUWAN_DATA_DIR, "dramas", targetDramaId);
          const projPath = path.join(dramaDir, "project.json");
          if (!fs.existsSync(projPath)) {
            sendJson(res, 404, { ok: false, error: "未找到目标剧目数据" });
            return;
          }
          const projObj = JSON.parse(fs.readFileSync(projPath, "utf8"));
          const loadSharded = (field) => {
            const parts = projObj?._projectStorage?.fields?.[field]?.parts || [];
            const items = [];
            const specs = [];
            if (parts.length > 0) {
              for (const pn of parts) {
                const fp = path.join(dramaDir, "project-parts", pn);
                if (!fs.existsSync(fp)) continue;
                const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
                const isList = Array.isArray(raw);
                const arr = isList ? raw : Array.isArray(raw?.[field]) ? raw[field] : [];
                specs.push({ path: fp, isList, raw, arr });
                items.push(...arr);
              }
              return { items, specs };
            }
            const inline = Array.isArray(projObj?.[field]) ? projObj[field] : [];
            return { items: inline, specs: [] };
          };
          const { items: jobs } = loadSharded("jobs");
          const activeJobs = jobs.filter(
            (j) => j && ["running", "queued", "pending", "submitting", "processing"].includes(String(j.status || "").toLowerCase())
          );
          if (activeJobs.length > 0) {
            sendJson(res, 409, { ok: false, error: `当前有 ${activeJobs.length} 个进行中任务，请等待队列跑完后再一键垫图` });
            return;
          }
          const { items: assets, specs: assetSpecs } = loadSharded("assets");
          const charByName = new Map();
          for (const a of assets) {
            if (a && a.type === "character" && a.name) charByName.set(String(a.name).trim(), a);
          }
          const filterBaseId = String(body.baseId || "").trim();
          const filterOutfit = String(body.outfit || "").trim();
          const overwriteExisting = Boolean(body.overwriteExisting);
          const stripDuplicateVoices = body.stripDuplicateVoices !== false;

          const applied = [];
          const strippedVoices = [];
          const skippedNoImage = [];
          const skippedLocked = [];

          for (const a of assets) {
            if (!a || a.type !== "character" || !a.name || !String(a.name).includes("·")) continue;
            const nm = String(a.name).trim();
            const dotIdx = nm.indexOf("·");
            const baseName = nm.slice(0, dotIdx).trim();
            const outfit = nm.slice(dotIdx + 1).trim();
            const baseAsset = charByName.get(baseName);
            if (!baseAsset) continue;
            if (filterBaseId && baseAsset.id !== filterBaseId) continue;
            if (filterOutfit && filterOutfit !== "ALL" && outfit !== filterOutfit) continue;

            // Always clean duplicate voice (never copy voice onto costume variants!)
            if (stripDuplicateVoices && isSameVoice(a.voice, baseAsset.voice)) {
              delete a.voice;
              strippedVoices.push(nm);
            }

            if (body.onlyStripVoices) continue;
            if (a.locked) {
              skippedLocked.push(nm);
              continue;
            }
            const imgs = Array.isArray(baseAsset.images) ? baseAsset.images : [];
            if (!imgs.length) {
              if (!skippedNoImage.includes(baseName)) skippedNoImage.push(baseName);
              continue;
            }
            const hasAlready = Array.isArray(a.referenceImages) && a.referenceImages.length > 0;
            if (hasAlready && !overwriteExisting) continue;

            const chosen = imgs.find((im) => im && im.id === baseAsset.videoImageId) || imgs[0];
            const nextRef = {
              id: chosen.id,
              url: chosen.url,
              width: chosen.width || 1920,
              height: chosen.height || 1088,
              hasAlpha: Boolean(chosen.hasAlpha),
              name: `${baseName}_基础锁脸参考.png`,
            };
            const prevId = a.referenceImages?.[0]?.id || "";
            if (prevId !== nextRef.id) {
              a.referenceImages = [nextRef];
              applied.push(nm);
            }
          }

          if (applied.length > 0 || strippedVoices.length > 0) {
            const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
            const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
            if (assetSpecs.length > 0) {
              const bakDir = path.join(dramaDir, `project-parts-variant-ref-bak-${ts}-${nonce}`);
              fs.mkdirSync(bakDir, { recursive: true });
              for (const sp of assetSpecs) {
                fs.copyFileSync(sp.path, path.join(bakDir, path.basename(sp.path)));
                const outObj = sp.isList ? sp.arr : { ...sp.raw, assets: sp.arr };
                const tmp = `${sp.path}.${nonce}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify(outObj, null, 2), "utf8");
                fs.renameSync(tmp, sp.path);
              }
            } else {
              fs.copyFileSync(projPath, `${projPath}.bak-variant-ref-${ts}-${nonce}`);
              projObj.assets = assets;
              const tmp = `${projPath}.${nonce}.tmp`;
              fs.writeFileSync(tmp, JSON.stringify(projObj, null, 2), "utf8");
              fs.renameSync(tmp, projPath);
            }
            globalThis.__mywWearableGuardCache?.delete(targetDramaId);
          }

          sendJson(res, 200, {
            ok: true,
            applied,
            strippedVoices,
            skippedNoImage,
            skippedLocked,
          });
        } finally {
          globalThis.__mywVariantWriteLocks.delete(targetDramaId);
        }
        return;
      }

      if (pathname === "/api/moyuwan/wearable-guard-map" && req.method === "GET") {
        const libPath = path.join(MOYUWAN_DATA_DIR, "drama-library.json");
        if (!fs.existsSync(libPath)) {
          sendJson(res, 404, { ok: false, error: "未找到墨鱼丸剧库 drama-library.json" });
          return;
        }
        const lib = JSON.parse(fs.readFileSync(libPath, "utf8"));
        const reqDramaId = String(urlObj.searchParams.get("dramaId") || "").trim();
        const targetDramaId = reqDramaId || lib.activeId || ws.moyuwanDramaId || "";
        if (!isSafeDramaId(targetDramaId)) {
          sendJson(res, 400, { ok: false, error: "非法 dramaId 参数" });
          return;
        }
        const nowMs = Date.now();
        globalThis.__mywWearableGuardCache ||= new Map();
        const cachedGuard = globalThis.__mywWearableGuardCache.get(targetDramaId);
        if (cachedGuard && nowMs - cachedGuard.ts < 3000) {
          sendJson(res, 200, cachedGuard.payload);
          return;
        }
        const dramaMeta = (lib.dramas || []).find((d) => d.id === targetDramaId) || null;
        const dramaDir = path.join(MOYUWAN_DATA_DIR, "dramas", targetDramaId);
        const projPath = path.join(dramaDir, "project.json");
        if (!fs.existsSync(projPath)) {
          sendJson(res, 404, { ok: false, error: "未找到当前激活剧目数据" });
          return;
        }
        const projObj = JSON.parse(fs.readFileSync(projPath, "utf8"));
        const loadSharded = (field) => {
          const parts = projObj?._projectStorage?.fields?.[field]?.parts || [];
          const items = [];
          if (parts.length > 0) {
            for (const pn of parts) {
              const fp = path.join(dramaDir, "project-parts", pn);
              if (!fs.existsSync(fp)) continue;
              const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
              const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.[field]) ? raw[field] : [];
              items.push(...arr);
            }
            return items;
          }
          return Array.isArray(projObj?.[field]) ? projObj[field] : [];
        };
        const assets = loadSharded("assets");
        const propNames = [];
        const variantNames = [];
        const baseNames = [];
        for (const a of assets) {
          if (!a || !a.name) continue;
          const nm = String(a.name).trim();
          if (a.type === "prop") propNames.push(nm);
          else if (a.type === "character") {
            if (nm.includes("·")) variantNames.push(nm);
            else baseNames.push(nm);
          }
        }

        // Resolve matching workspace storyboard directory for targetDramaId
        let sbDir = "";
        try {
          const allWs = listWorkspaces();
          for (const w of allWs) {
            if (w && (w.moyuwanDramaId === targetDramaId || w.dramaId === targetDramaId)) {
              const cand = w.storyboardDir || path.join(w.root, "03_分镜成品");
              if (fs.existsSync(cand)) {
                sbDir = cand;
                break;
              }
            }
          }
        } catch {}
        if (!sbDir) {
          // Fallback: check current ws or scan drama.meta.json in parent Downloads siblings
          const curSb = ws.storyboardDir || path.join(ws.root, "03_分镜成品");
          if (ws.moyuwanDramaId === targetDramaId && fs.existsSync(curSb)) sbDir = curSb;
        }

        const explicitOuterProps = {}; // "ep:seg" -> [propName, ...]
        const explicitOuterChars = {}; // "ep:seg" -> [charName, ...]
        if (sbDir && fs.existsSync(sbDir)) {
          const mdFiles = fs.readdirSync(sbDir).filter((f) => /^第\d+集\.md$/.test(f)).sort();
          for (const fname of mdFiles) {
            const epM = fname.match(/^第(\d+)集\.md$/);
            if (!epM) continue;
            const epNum = parseInt(epM[1], 10);
            const txt = fs.readFileSync(path.join(sbDir, fname), "utf8");
            const blocks = txt.split(/(?=^##\s+第\d+集\s*[·\-—])/m);
            for (const blk of blocks) {
              const sm = blk.match(/^##\s+第0*(\d+)集\s*[·\-—]\s*第0*(\d+)段/);
              if (!sm) continue;
              const segNum = parseInt(sm[2], 10);
              const key = `${epNum}:${String(segNum).padStart(2, "0")}`;
              const outer = blk.split("```", 1)[0];
              const mp = outer.match(/^[-*]?\s*道具[：:](.+)$/m);
              const mc = outer.match(/^[-*]?\s*人物[：:](.+)$/m);
              const pList = mp
                ? mp[1]
                    .split(/[，,]/)
                    .map((x) => x.trim())
                    .filter((x) => x && x !== "无")
                : [];
              const cList = mc
                ? mc[1]
                    .split(/[，,]/)
                    .map((x) => x.trim())
                    .filter((x) => x && x !== "无")
                : [];
              explicitOuterProps[key] = pList;
              explicitOuterChars[key] = cList;
            }
          }
        }

        // Baked-in non-literal variant-suffix -> worn prop aliases (universal + drama-safe)
        const bakedSuffixPropAliases = {
          木甲装: ["粗制木板藤蔓甲"],
          恶兽影傀儡: ["恶兽面具"],
          鬼面魔躯: ["哭笑鬼面·司马错"],
          黑甲战神: ["白起武字漆黑鬼面"],
          现实常服: ["方泽的现实近视眼镜"],
        };

        const guardPayload = {
          ok: true,
          dramaId: targetDramaId,
          dramaName: dramaMeta?.name || "",
          propNames,
          variantNames,
          baseNames,
          explicitOuterProps,
          explicitOuterChars,
          bakedSuffixPropAliases,
        };
        globalThis.__mywWearableGuardCache.set(targetDramaId, { ts: Date.now(), payload: guardPayload });
        sendJson(res, 200, guardPayload);
        return;
      }

      // -0.5 Moyuwan Live Bridge Proxy (server-side token auth — never leaks token into URL; works in both Electron & Chrome)
      if ((pathname === "/api/moyuwan/push-staging" || pathname === "/api/moyuwan/open-popout") && req.method === "POST") {
        const body = (await readJsonBody(req)) || {};
        const bridgePath = path.join(MOYUWAN_DATA_DIR, ".runtime-bridge.json");
        let bridge = null;
        try {
          if (fs.existsSync(bridgePath)) {
            const raw = JSON.parse(fs.readFileSync(bridgePath, "utf8"));
            if (raw?.port && raw?.token && raw?.pid) {
              process.kill(Number(raw.pid), 0);
              bridge = raw;
            }
          }
        } catch {
          bridge = null;
        }
        if (pathname === "/api/moyuwan/open-popout") {
          if (!bridge) {
            sendJson(res, 503, { ok: false, error: "墨鱼丸工作台未运行或事务桥未就绪" });
            return;
          }
          const resp = await fetch(`http://127.0.0.1:${bridge.port}/window/popout`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Bridge-Token": bridge.token },
            body: JSON.stringify(body),
          });
          sendJson(res, resp.status, await resp.json());
          return;
        }
        const targetDramaId = body.dramaId || ws.moyuwanDramaId || "";
        if (!targetDramaId) {
          sendJson(res, 400, { ok: false, error: "当前工作区尚未绑定墨鱼丸剧目，请先选择或绑定目标剧目" });
          return;
        }
        if (bridge) {
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 1500);
            const resp = await fetch(`http://127.0.0.1:${bridge.port}/staging/push`, {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Bridge-Token": bridge.token },
              body: JSON.stringify({
                dramaId: targetDramaId,
                workspaceDir: ws.root,
                storyboards: body.storyboards || [],
                assetFiles: body.assetFiles || [],
                sourceLabel: body.sourceLabel || `审片台推送 (${ws.name || ws.id})`,
              }),
              signal: ctrl.signal,
            });
            clearTimeout(timer);
            sendJson(res, resp.status, await resp.json());
            return;
          } catch {}
        }
        // Offline / busy fallback: drop pending_staging.json so Moyuwan absorbs it automatically on startup
        const revDir = path.join(
          MOYUWAN_DATA_DIR,
          "dramas",
          targetDramaId,
          "revisions"
        );
        fs.mkdirSync(revDir, { recursive: true });
        fs.writeFileSync(
          path.join(revDir, "pending_staging.json"),
          JSON.stringify(
            {
              dramaId: targetDramaId,
              workspaceDir: ws.root,
              storyboards: body.storyboards || [],
              assetFiles: body.assetFiles || [],
              sourceLabel: `审片台离线暂存 (${ws.name || ws.id})`,
              createdAt: new Date().toISOString(),
            },
            null,
            2
          ),
          "utf8"
        );
        sendJson(res, 200, {
          ok: true,
          offlineQueued: true,
          message: "墨鱼丸当前未运行，已暂存至离线候选队列，下次打开墨鱼丸时自动入轨。",
        });
        return;
      }

    // 0. Versioning & Rollback API
    if (pathname === "/api/versions" && req.method === "GET") {
      const dramaId = urlObj.searchParams.get("dramaId") || "";
      const toolManifest = loadToolManifest();
      sendJson(res, 200, {
        ok: true,
        toolVersion: getCurrentToolVersion(),
        toolVersions: toolManifest.versions || [],
        contentSnapshots: dramaId ? listContentSnapshots(dramaId) : [],
      });
      return;
    }

    if (pathname === "/api/versions/tool-snapshot" && req.method === "POST") {
      const { version, note } = await readJsonBody(req);
      const entry = createToolSnapshot(version, note);
      sendJson(res, 200, { ok: true, entry });
      return;
    }

    if (pathname === "/api/versions/tool-rollback" && req.method === "POST") {
      const { version } = await readJsonBody(req);
      const result = rollbackToolVersion(version);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (pathname === "/api/versions/content-snapshot" && req.method === "POST") {
      const { dramaId, docName, note } = await readJsonBody(req);
      const rec = await createContentSnapshot(dramaId, docName, note);
      sendJson(res, 200, { ok: true, snapshot: { id: rec.id, label: rec.label, createdAt: rec.createdAt } });
      return;
    }

    if (pathname === "/api/versions/content-rollback" && req.method === "POST") {
      const { dramaId, snapId } = await readJsonBody(req);
      const rec = await rollbackContentSnapshot(dramaId, snapId);
      sendJson(res, 200, { ok: true, restoredLabel: rec.label });
      return;
    }

    // 1. API Routes
    if (pathname === "/api/recent-files" && req.method === "GET") {
      sendJson(res, 200, { ok: true, items: scanRecentLocalMedia(30) });
      return;
    }

    if (pathname.startsWith("/api/recent-media/") && req.method === "GET") {
      const token = pathname.slice("/api/recent-media/".length);
      const rec = recentFileRegistry.get(token);
      if (!rec) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      streamMediaFile(req, res, rec.absPath);
      return;
    }

    if (pathname === "/api/import-recent" && req.method === "POST") {
      const { token, target, dramaId = "default", videoId = "seg" } = await readJsonBody(req);
      const rec = recentFileRegistry.get(token);
      if (!rec || !fs.existsSync(rec.absPath)) {
        sendJson(res, 404, { ok: false, error: "文件不存在或已移动，请刷新最近文件列表" });
        return;
      }
      if (target === "video") {
        const savedName = `${safeId(dramaId)}__${safeId(videoId)}__${Date.now()}${rec.ext}`;
        const absPath = path.join(SUBDIRS.media, savedName);
        fs.copyFileSync(rec.absPath, absPath);
        sendJson(res, 200, {
          ok: true,
          file: {
            id: savedName,
            name: rec.name,
            url: `/api/review-media/media/${encodeURIComponent(savedName)}`,
            absPath,
            bytes: rec.bytes,
            uploadedAt: new Date().toISOString(),
            source: "local-upload",
          },
        });
        return;
      }
      if (target === "storyboard") {
        const savedName = `${safeId(dramaId)}__${safeId(videoId)}__sb_${Date.now()}_${crypto.randomBytes(2).toString("hex")}${rec.ext}`;
        const absPath = path.join(SUBDIRS.storyboards, savedName);
        fs.copyFileSync(rec.absPath, absPath);
        sendJson(res, 200, {
          ok: true,
          file: {
            id: savedName,
            name: rec.name,
            url: `/api/review-media/storyboards/${encodeURIComponent(savedName)}`,
            absPath,
            bytes: rec.bytes,
            uploadedAt: new Date().toISOString(),
          },
        });
        return;
      }
      if (target === "reference") {
        const savedName = `ref_${Date.now()}_${crypto.randomBytes(2).toString("hex")}${rec.ext}`;
        const absPath = path.join(SUBDIRS.refs, savedName);
        fs.copyFileSync(rec.absPath, absPath);
        sendJson(res, 200, {
          ok: true,
          ref: {
            id: savedName,
            name: rec.name,
            kind: rec.kind,
            url: `/api/review-media/refs/${encodeURIComponent(savedName)}`,
            absPath,
            bytes: rec.bytes,
            uploadedAt: new Date().toISOString(),
          },
        });
        return;
      }
      if (target === "audio") {
        const savedName = `bgm_${Date.now()}_${crypto.randomBytes(2).toString("hex")}${rec.ext}`;
        const absPath = path.join(SUBDIRS.audio, savedName);
        fs.copyFileSync(rec.absPath, absPath);
        sendJson(res, 200, {
          ok: true,
          audio: {
            id: savedName,
            name: rec.name,
            url: `/api/review-media/audio/${encodeURIComponent(savedName)}`,
            absPath,
            bytes: rec.bytes,
          },
        });
        return;
      }
      sendJson(res, 400, { ok: false, error: "未知导入目标" });
      return;
    }

    if (pathname === "/api/upload/audio" && req.method === "POST") {
      const origName = urlObj.searchParams.get("filename") || "bgm.mp3";
      const ext = path.extname(origName).toLowerCase() || ".mp3";
      const savedName = `bgm_${Date.now()}_${crypto.randomBytes(2).toString("hex")}${ext}`;
      const absPath = path.join(SUBDIRS.audio, savedName);
      const bytes = await saveRawUpload(req, absPath, 100 * 1024 * 1024);
      sendJson(res, 200, {
        ok: true,
        audio: {
          id: savedName,
          name: origName,
          url: `/api/review-media/audio/${encodeURIComponent(savedName)}`,
          absPath,
          bytes,
        },
      });
      return;
    }

    if (pathname === "/api/upload/doc" && req.method === "POST") {
      const kind = urlObj.searchParams.get("kind") || "storyboard";
      const origName = path.basename(urlObj.searchParams.get("filename") || "uploaded.md");
      if (!/\.(md|txt)$/i.test(origName)) {
        sendJson(res, 400, { ok: false, error: "仅支持 .md 或 .txt 剧本/分镜文件" });
        return;
      }
      const targetDir = kind === "script" ? getWs().scriptDir : getWs().storyboardDir;
      fs.mkdirSync(targetDir, { recursive: true });
      const absPath = path.join(targetDir, origName);
      const bytes = await saveRawUpload(req, absPath, 20 * 1024 * 1024);
      sendJson(res, 200, { ok: true, kind, filename: origName, absPath, bytes });
      return;
    }

    if (pathname === "/api/dramas" && req.method === "GET") {
      const data = listDramas();
      const wsCur = getWs();
      sendJson(res, 200, {
        ...data,
        ffmpegAvailable: Boolean(FFMPEG_BIN),
        repoRoot: wsCur.root,
        workspace: {
          id: wsCur.id,
          name: wsCur.name,
          root: wsCur.root,
          color: wsCur.color,
          isDefault: Boolean(wsCur.isDefault),
          moyuwanDramaId: wsCur.moyuwanDramaId,
          activeMarksFile: wsCur.activeMarksFile,
        },
      });
      return;
    }

    // v2.4.7: SSE 工作区文件变动实时热推送（02_拆段大纲 / 03_分镜成品 / 04_资产与参考图 / 01_原著小说）
    if (pathname === "/api/events" && req.method === "GET") {
      const wsCur = getWs();
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, wsId: wsCur.id, ts: Date.now() })}\n\n`);
      const sub = subscribeWorkspaceEvents(wsCur, (evt) => {
        try {
          const sseName = evt?._sseEvent || "workspace-changed";
          if (evt?._sseEvent) {
            const { _sseEvent, ...clean } = evt;
            res.write(`event: ${sseName}\ndata: ${JSON.stringify(clean)}\n\n`);
          } else {
            res.write(`event: workspace-changed\ndata: ${JSON.stringify(evt)}\n\n`);
          }
        } catch {}
      });
      const hb = setInterval(() => {
        try {
          res.write(`: ping ${Date.now()}\n\n`);
        } catch {}
      }, 25000);
      req.on("close", () => {
        clearInterval(hb);
        sub.unsubscribe();
      });
      return;
    }

    if (pathname.startsWith("/api/drama/") && req.method === "GET") {
      const dramaId = pathname.slice("/api/drama/".length);
      const drama = await loadDramaData(dramaId);
      const rawDraft = loadDraft(dramaId);
      const { draft } = rebindAndStampDraft(dramaId, rawDraft, drama);
      const episodeAuditSummary = reconcileEpisodeAuditSummary(dramaId, drama, draft);
      sendJson(res, 200, { drama, draft, episodeAuditSummary });
      return;
    }

    if (pathname === "/api/taste" && req.method === "GET") {
      sendJson(res, 200, loadTasteFiles());
      return;
    }

    if (pathname.startsWith("/api/draft/") && req.method === "POST") {
      const dramaId = pathname.slice("/api/draft/".length);
      const body = await readJsonBody(req);
      const { saved, merged } = saveDraft(dramaId, body, { fromClient: true, returnMeta: true });
      sendJson(res, 200, {
        ok: true,
        updatedAt: saved.updatedAt,
        draftRev: saved.draftRev,
        merged,
        draft: merged ? saved : undefined,
      });
      return;
    }

    if (pathname === "/api/episode-audit-state" && req.method === "POST") {
      const { dramaId, docName, action } = await readJsonBody(req);
      if (!dramaId || !docName) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId 或 docName" });
        return;
      }
      const drama = await loadDramaData(dramaId);
      const draft = loadDraft(dramaId);
      if (!draft.episodeAuditState || typeof draft.episodeAuditState !== "object") {
        draft.episodeAuditState = {};
      }
      const prev = draft.episodeAuditState[docName] || {};
      const nowIso = new Date().toISOString();
      if (action === "clear") {
        draft.episodeAuditState[docName] = {
          status: "none",
          cleared: true,
          clearedAt: nowIso,
        };
      } else {
        const docVids = (drama.videos || []).filter((v) => v.docName === docName);
        draft.episodeAuditState[docName] = {
          status: "done",
          completedAt: nowIso,
          fixCount: Number(prev.fixCount || 0),
          upgradeCount: Number(prev.upgradeCount || 0),
          stage: "手动标记已总检",
          digest: computeEpisodeAuditDigest(docVids, draft),
          manual: true,
          cleared: false,
        };
      }
      saveDraft(dramaId, draft);
      const episodeAuditSummary = reconcileEpisodeAuditSummary(dramaId, drama, draft, { readonly: true });
      sendJson(res, 200, { ok: true, draft, episodeAuditSummary });
      return;
    }

    if (pathname === "/api/discuss/store" && req.method === "GET") {
      const dramaId = String(urlObj.searchParams.get("dramaId") || "default").trim() || "default";
      const data = loadDiscussStoreFile(dramaId);
      sendJson(res, 200, { ok: true, ...data });
      return;
    }

    if (pathname === "/api/discuss/store" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dramaId = String(body?.dramaId || "default").trim() || "default";
      const mode = String(body?.mode || "set_key");
      const clientId = String(body?.clientId || "");
      const cur = loadDiscussStoreFile(dramaId);

      if (mode === "merge") {
        const incoming = body?.threads && typeof body.threads === "object" ? body.threads : {};
        const prefix = `${dramaId}::`;
        let changed = false;
        const nextThreads = { ...cur.threads };
        for (const [k, list] of Object.entries(incoming)) {
          if (dramaId !== "default" && !k.startsWith(prefix)) continue;
          const prevArr = Array.isArray(nextThreads[k]) ? nextThreads[k] : [];
          const mergedArr = mergeDiscussMessageLists(prevArr, list);
          if (JSON.stringify(prevArr) !== JSON.stringify(mergedArr)) {
            nextThreads[k] = mergedArr;
            changed = true;
          }
        }
        const result = changed ? saveDiscussStoreFile(dramaId, nextThreads) : cur;
        if (changed) {
          emitWorkspaceEvent(getWs(), "discuss-updated", {
            dramaId,
            mode: "merge",
            updatedAt: result.updatedAt,
            clientId,
          });
        }
        sendJson(res, 200, { ok: true, changed, ...result });
        return;
      }

      const key = String(body?.key || "").trim();
      if (!key) {
        sendJson(res, 400, { ok: false, error: "缺少讨论段 key" });
        return;
      }
      const nextThreads = { ...cur.threads, [key]: sanitizeDiscussMessages(body?.messages) };
      const saved = saveDiscussStoreFile(dramaId, nextThreads);
      emitWorkspaceEvent(getWs(), "discuss-updated", {
        dramaId,
        mode: "set_key",
        key,
        updatedAt: saved.updatedAt,
        clientId,
      });
      sendJson(res, 200, { ok: true, updatedAt: saved.updatedAt, key, count: saved.threads[key].length });
      return;
    }

    if (pathname.startsWith("/api/moyuwan-media/") && req.method === "GET") {
      const mediaId = pathname.slice("/api/moyuwan-media/".length);
      const full = resolveMoyuwanMediaPath(mediaId);
      streamMediaFile(req, res, full);
      return;
    }

    if (pathname.startsWith("/api/review-media/") && req.method === "GET") {
      const rest = pathname.slice("/api/review-media/".length);
      const [folder, ...fileParts] = rest.split("/");
      const relParts = fileParts.filter(Boolean).map((p) => decodeURIComponent(p));
      if (!folder || !relParts.length || relParts.some((p) => p === ".." || p.includes(".."))) {
        res.writeHead(400);
        res.end("Invalid path");
        return;
      }
      const targetPath = resolveReviewMediaFile(folder, relParts.join("/"));
      if (!targetPath) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      streamMediaFile(req, res, targetPath);
      return;
    }

    if (pathname === "/api/upload/video" && req.method === "POST") {
      const dramaId = urlObj.searchParams.get("dramaId") || "default";
      const videoId = urlObj.searchParams.get("videoId") || "seg";
      const origName = urlObj.searchParams.get("filename") || "upload.mp4";
      const ext = path.extname(origName).toLowerCase() || ".mp4";
      const savedName = `${safeId(dramaId)}__${safeId(videoId)}__${Date.now()}${ext}`;
      const absPath = path.join(SUBDIRS.media, savedName);
      const bytes = await saveRawUpload(req, absPath);
      sendJson(res, 200, {
        ok: true,
        file: {
          id: savedName,
          name: origName,
          url: `/api/review-media/media/${encodeURIComponent(savedName)}`,
          absPath,
          bytes,
          uploadedAt: new Date().toISOString(),
          source: "local-upload",
        },
      });
      return;
    }

    if (pathname === "/api/upload/storyboard" && req.method === "POST") {
      const dramaId = urlObj.searchParams.get("dramaId") || "default";
      const videoId = urlObj.searchParams.get("videoId") || "seg";
      const origName = urlObj.searchParams.get("filename") || "board.png";
      const ext = path.extname(origName).toLowerCase() || ".png";
      const savedName = `${safeId(dramaId)}__${safeId(videoId)}__sb_${Date.now()}_${crypto.randomBytes(2).toString("hex")}${ext}`;
      const absPath = path.join(SUBDIRS.storyboards, savedName);
      const bytes = await saveRawUpload(req, absPath);
      sendJson(res, 200, {
        ok: true,
        file: {
          id: savedName,
          name: origName,
          url: `/api/review-media/storyboards/${encodeURIComponent(savedName)}`,
          absPath,
          bytes,
          uploadedAt: new Date().toISOString(),
        },
      });
      return;
    }

    if (pathname === "/api/upload/reference" && req.method === "POST") {
      const origName = urlObj.searchParams.get("filename") || "ref.mp4";
      const ext = path.extname(origName).toLowerCase() || ".mp4";
      const isImage = [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext);
      const savedName = `ref_${Date.now()}_${crypto.randomBytes(2).toString("hex")}${ext}`;
      const absPath = path.join(SUBDIRS.refs, savedName);
      const bytes = await saveRawUpload(req, absPath);
      if (!isImage && bytes > 80 * 1024 * 1024) {
        try { fs.unlinkSync(absPath); } catch {}
        sendJson(res, 413, { ok: false, error: "参考影片超过 80MB 上限，建议剪成 60 秒内小片段再拖入（AI 读片更快更准）" });
        return;
      }
      let durationSec = null;
      let posterUrl = "";
      let posterAbsPath = "";
      if (!isImage) {
        try {
          const probeOut = await new Promise((resolve) => {
            execFile(
              "ffprobe",
              ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", absPath],
              { timeout: 5000 },
              (err, stdout) => resolve(err ? "" : String(stdout || "").trim())
            );
          });
          const parsedDur = parseFloat(probeOut);
          if (Number.isFinite(parsedDur) && parsedDur > 0) durationSec = Number(parsedDur.toFixed(1));
        } catch {}
        try {
          const pName = `${savedName.replace(/\.[^.]+$/, "")}_poster.jpg`;
          const pAbs = path.join(SUBDIRS.refs, pName);
          const okThumb = await new Promise((resolve) => {
            execFile(
              "ffmpeg",
              ["-y", "-ss", "0.2", "-i", absPath, "-vframes", "1", "-vf", "scale=320:-2", "-q:v", "5", pAbs],
              { timeout: 6000 },
              (err) => resolve(!err && fs.existsSync(pAbs))
            );
          });
          if (okThumb) {
            posterAbsPath = pAbs;
            posterUrl = `/api/review-media/refs/${encodeURIComponent(pName)}`;
          }
        } catch {}
      }
      sendJson(res, 200, {
        ok: true,
        ref: {
          id: savedName,
          name: origName,
          kind: isImage ? "image" : "video",
          url: `/api/review-media/refs/${encodeURIComponent(savedName)}`,
          absPath,
          posterUrl,
          posterAbsPath,
          durationSec,
          bytes,
          uploadedAt: new Date().toISOString(),
        },
      });
      return;
    }

    if (pathname === "/api/save-frame" && req.method === "POST") {
      const body = await readJsonBody(req);
      const { dramaId, videoId, dataUrl, kind = "mark" } = body;
      const m = String(dataUrl || "").match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/);
      if (!m) {
        sendJson(res, 400, { ok: false, error: "无效图像 dataUrl" });
        return;
      }
      const ext = m[1] === "jpeg" ? "jpg" : m[1];
      const fileName = `${safeId(dramaId)}__${safeId(videoId)}__${safeId(kind)}_${Date.now()}.${ext}`;
      const absPath = path.join(SUBDIRS.frames, fileName);
      fs.writeFileSync(absPath, Buffer.from(m[2], "base64"));
      sendJson(res, 200, {
        ok: true,
        frame: {
          id: fileName,
          url: `/api/review-media/frames/${encodeURIComponent(fileName)}`,
          absPath,
        },
      });
      return;
    }

    if (pathname === "/api/trim-reference" && req.method === "POST") {
      const { refId, startSec, endSec } = await readJsonBody(req);
      const inPath = path.join(SUBDIRS.refs, path.basename(refId || ""));
      if (!fs.existsSync(inPath)) {
        sendJson(res, 404, { ok: false, error: "找不到参考视频文件" });
        return;
      }
      const outName = `clip_${safeId(refId.replace(/\.[^.]+$/, ""))}_${Math.round(startSec * 10)}_${Math.round(endSec * 10)}.mp4`;
      const outPath = path.join(SUBDIRS.refs, outName);
      try {
        await trimWithFfmpeg(inPath, outPath, startSec, endSec);
        sendJson(res, 200, {
          ok: true,
          clip: {
            id: outName,
            url: `/api/review-media/refs/${encodeURIComponent(outName)}`,
            absPath: outPath,
          },
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: `ffmpeg 裁剪失败: ${err.message}` });
      }
      return;
    }

    // CapCut-style live two-way dialogue edit -> sync directly back to storyboard .md & script .md!
    if (pathname === "/api/update-shot-dialogue" && req.method === "POST") {
      const { dramaId, docName, segNum, shotNo, oldDialogue = "", newDialogue = "" } = await readJsonBody(req);
      const cleanNew = String(newDialogue || "").trim() || "无对白";
      let storyboardUpdated = false;
      let scriptUpdated = false;
      let scriptNote = "";

      // Auto-snapshot once per session safety check? Create lightweight content snapshot before first edit if none recent
      const existingSnaps = listContentSnapshots(dramaId);
      const lastSnapTime = existingSnaps[0]?.createdAt ? new Date(existingSnaps[0].createdAt).getTime() : 0;
      if (Date.now() - lastSnapTime > 10 * 60 * 1000) {
        try {
          await createContentSnapshot(dramaId, docName, `时间线直接改台词前自动备份（第${segNum}段·镜${shotNo}）`);
        } catch {}
      }

      // 1. Update 03_分镜成品/<docName> exact [镜头X] -> 【台词】：line
      if (docName) {
        const sbPath = path.join(getWs().storyboardDir, path.basename(docName));
        if (fs.existsSync(sbPath)) {
          const sbText = fs.readFileSync(sbPath, "utf8");
          const blocks = sbText.split(/(?=\n##\s+第\d+集)/);
          const segRe = new RegExp(`^\\n?##\\s+第\\d+集\\s*·\\s*第0*${Number(segNum)}段`);
          const nextBlocks = blocks.map((blk) => {
            if (!segRe.test(blk)) return blk;
            const shotRe = new RegExp(`(\\[镜头${Number(shotNo)}\\][\\s\\S]*?【台词】：)([^\\n]*)`);
            if (shotRe.test(blk)) {
              storyboardUpdated = true;
              return blk.replace(shotRe, `$1${cleanNew}`);
            }
            return blk;
          });
          if (storyboardUpdated) {
            fs.writeFileSync(sbPath, nextBlocks.join(""), "utf8");
          }
        }
      }

      // 2. Sync spoken quote into 02_拆段大纲/<matching script>.md (safe exact quote replacement only)
      const extractCoreQuote = (txt) => {
        const m = String(txt || "").match(/[「“"]([^」”"]+)[」”"]/);
        return m ? m[1].trim() : "";
      };
      const oldQuote = extractCoreQuote(oldDialogue);
      const newQuote = extractCoreQuote(cleanNew);
      if (oldQuote && newQuote && oldQuote !== newQuote && fs.existsSync(getWs().scriptDir)) {
        const drama = await loadDramaData(dramaId);
        const segObj = (drama.videos || []).find((v) => v.docName === docName && Number(v.segNum) === Number(segNum));
        const scFile = segObj?.scriptFileName;
        if (scFile) {
          const scPath = path.join(getWs().scriptDir, path.basename(scFile));
          if (fs.existsSync(scPath)) {
            const scText = fs.readFileSync(scPath, "utf8");
            if (scText.includes(oldQuote)) {
              fs.writeFileSync(scPath, scText.replace(oldQuote, newQuote), "utf8");
              scriptUpdated = true;
            } else {
              scriptNote = "分镜已同步；原剧本未找到完全一致原句（未强行覆盖）";
            }
          }
        }
      } else if (!oldQuote && newQuote) {
        scriptNote = "分镜已新增台词，已触发后台反向同步剧本与台词单";
      }

      const reverseSync = storyboardUpdated
        ? await syncStoryboardBackToScript(getWs(), path.join(getWs().storyboardDir, path.basename(docName)), segNum)
        : null;

      sendJson(res, 200, {
        ok: true,
        storyboardUpdated,
        scriptUpdated: scriptUpdated || Boolean(reverseSync?.scriptSynced),
        dialogueSheetRefreshed: Boolean(reverseSync?.dialogueSheetRefreshed),
        scriptNote,
        dialogue: cleanNew,
      });
      return;
    }

    // Direct in-place editing of a segment's script text -> writes back to 02_拆段大纲/*.md (+ syncs changed quotes to 03_分镜成品/*.md)
    if (pathname === "/api/update-segment-script" && req.method === "POST") {
      const { dramaId, scriptFileName, docName, segNum, oldText = "", newText = "" } = await readJsonBody(req);
      if (!scriptFileName) {
        sendJson(res, 400, { ok: false, error: "当前段落未绑定本地剧本文件（02_拆段大纲/*.md）" });
        return;
      }
      const scPath = path.join(getWs().scriptDir, path.basename(scriptFileName));
      if (!fs.existsSync(scPath)) {
        sendJson(res, 404, { ok: false, error: `找不到剧本文件: ${scriptFileName}` });
        return;
      }

      const existingSnaps = listContentSnapshots(dramaId);
      const lastSnapTime = existingSnaps[0]?.createdAt ? new Date(existingSnaps[0].createdAt).getTime() : 0;
      if (Date.now() - lastSnapTime > 10 * 60 * 1000) {
        try {
          await createContentSnapshot(dramaId, docName, `直接编辑第${segNum}段剧本前自动备份`);
        } catch {}
      }

      const raw = fs.readFileSync(scPath, "utf8");
      const segHeaderRe = new RegExp(`(^|\\n)(###\\s+第\\s*0*${Number(segNum)}\\s*段[^\\n]*\\n)([\\s\\S]*?)(?=\\n###\\s+第\\s*\\d+\\s*段|\\n##\\s+|$)`);
      if (!segHeaderRe.test(raw)) {
        sendJson(res, 404, { ok: false, error: `剧本文件中未找到「### 第 ${segNum} 段」区块` });
        return;
      }
      const cleanBody = String(newText || "").replace(/\uFFFD+/g, "").trim();
      const updatedRaw = raw.replace(segHeaderRe, (_, lead, hdr, prevBody) => {
        const hasRule = /\n---\s*$/.test(prevBody);
        return `${lead}${hdr}\n${cleanBody}\n${hasRule ? "\n---\n" : "\n"}`;
      });
      fs.writeFileSync(scPath, updatedRaw, "utf8");

      // Also sync any changed quoted dialogue lines into matching segment in 03_分镜成品/<docName>
      let syncedQuotes = 0;
      if (docName && oldText) {
        const sbPath = path.join(getWs().storyboardDir, path.basename(docName));
        if (fs.existsSync(sbPath)) {
          const getQuotes = (t) => [...String(t).matchAll(/[「“"]([^」”"\n]{2,120})[」”"]/g)].map((m) => m[1].trim());
          const oldQ = getQuotes(oldText);
          const newQ = getQuotes(cleanBody);
          if (oldQ.length && oldQ.length === newQ.length) {
            let sbText = fs.readFileSync(sbPath, "utf8");
            const blocks = sbText.split(/(?=\n##\s+第\d+集)/);
            const segRe = new RegExp(`^\\n?##\\s+第\\d+集\\s*·\\s*第0*${Number(segNum)}段`);
            const nextBlocks = blocks.map((blk) => {
              if (!segRe.test(blk)) return blk;
              let b = blk;
              for (let i = 0; i < oldQ.length; i++) {
                if (oldQ[i] !== newQ[i] && b.includes(oldQ[i])) {
                  b = b.replace(oldQ[i], newQ[i]);
                  syncedQuotes++;
                }
              }
              return b;
            });
            if (syncedQuotes > 0) fs.writeFileSync(sbPath, nextBlocks.join(""), "utf8");
          }
        }
      }

      sendJson(res, 200, { ok: true, scriptFileName, syncedQuotes, newText: cleanBody });
      return;
    }

    // Direct in-place editing of a single shot's camera/action/sfx/dialogue -> writes back to 03_分镜成品/*.md
    // v2.4.0 helpers: 精确重算段头总时长/镜数/计算器 + 集头汇总 + 防偷懒静默质检
    const cleanShotLine = (v) =>
      String(v ?? "")
        .replace(/\uFFFD+/g, "")
        .replace(/\r?\n+/g, " ")
        .trim();

    const makeShotBlockRe = (shotNo) =>
      new RegExp(
        `(^|\\n)(\\[镜头${Number(shotNo)}\\]\\s*\\d+(?:\\.\\d+)?\\s*(?:秒|s)[^\\n]*\\n[\\s\\S]*?)(?=\\n\\[镜头\\d+\\]|\\n【负面提示】|\\n\`\`\`|$)`
      );

    const dedupeShotFields = (chunk) => {
      const seen = new Set();
      return String(chunk || "")
        .split("\n")
        .filter((line) => {
          const m = line.match(/^(【(?:锚定特效与碰撞|受击反馈与对手反应|环境反馈|音效|信息音频|台词)】)[：:]/);
          if (!m) return true;
          if (seen.has(m[1])) return false;
          seen.add(m[1]);
          return true;
        })
        .join("\n");
    };

    const recalcSegmentMetaInBlock = (blk) => {
      const shotDurs = [];
      const promptZone = blk.split(/\*\*【本段节奏设计原因】\*\*|【时长核算计算器】/)[0];
      const re = /^\[镜头(\d+)\]\s*(\d+(?:\.\d+)?)\s*(?:秒|s)/gim;
      let m;
      while ((m = re.exec(promptZone)) !== null) {
        shotDurs.push(Number(m[2]) || 0);
      }
      if (!shotDurs.length) return { blk, totalDuration: 0, shotCount: 0 };
      const rawTotal = shotDurs.reduce((a, b) => a + b, 0);
      const totalDuration = Number(rawTotal.toFixed(1));
      const totalStr = String(totalDuration).replace(/\.0$/, "");
      const shotCount = shotDurs.length;
      const isInt = Math.abs(totalDuration - Math.round(totalDuration)) < 0.05;
      const inRange = totalDuration >= 15 && totalDuration <= 45;
      let out = blk;
      out = out.replace(/^(\n?##\s+第\d+集\s*·\s*第0*\d+段（)\d+(?:\.\d+)?秒(）)/, `$1${totalStr}秒$2`);
      out = out.replace(/(【总时长】)\d+(?:\.\d+)?秒（共\d+镜）/, `$1${totalStr}秒（共${shotCount}镜）`);
      if (out.includes("【时长核算计算器】")) {
        const sumExpr = shotDurs.map((d) => Number(d).toFixed(1)).join(" + ");
        out = out.replace(/逐镜累加：[^\n]*/, `逐镜累加：${sumExpr} = ${totalStr} 秒`);
        out = out.replace(/总镜数核验：[^\n]*/, `总镜数核验：共 ${shotCount} 镜（表头标注：共${shotCount}镜）✅`);
        out = out.replace(
          /时长区间核验：[^\n]*/,
          `时长区间核验：${totalStr} 秒（15～45秒弹性安全区间${isInt ? "，整数秒达标" : "，自然顺延·待终审收整"}）${inRange ? "✅" : "⚠️"}`
        );
      }
      return { blk: out, totalDuration, shotCount };
    };

    const recalcEpisodeHeader = (fullText) => {
      const segs = [...fullText.matchAll(/^##\s+第\d+集\s*·\s*第0*\d+段（(\d+(?:\.\d+)?)秒）/gm)];
      const allShots = [...fullText.matchAll(/^\[镜头\d+\]\s*\d+(?:\.\d+)?\s*(?:秒|s)/gim)];
      if (!segs.length) return fullText;
      const segCount = segs.length;
      const sumSec = Number(segs.reduce((a, x) => a + (Number(x[1]) || 0), 0).toFixed(1));
      const sumStr = String(sumSec).replace(/\.0$/, "");
      const mins = Math.floor(Math.round(sumSec) / 60);
      const remSec = String(Math.round(sumSec) % 60).padStart(2, "0");
      let updated = fullText.replace(
        /^(#\s+[^\n]*全集\s*)\d+(\s*段\s*·\s*(?:共\s*)?)\d+(\s*镜\s*·\s*)\d+(?:\.\d+)?(\s*秒)/m,
        `$1${segCount}$2${allShots.length}$3${sumStr}$4`
      );
      updated = updated.replace(
        /^(#\s+[^\n]*秒（)\d+分\d{2}秒(）)/m,
        `$1${mins}分${remSec}秒$2`
      );
      return updated;
    };

    const runLocalPythonTool = (scriptName, args = [], timeoutMs = 8000) =>
      new Promise((resolve) => {
        const scriptPath = path.join(REPO_ROOT, "scripts", scriptName);
        if (!fs.existsSync(scriptPath)) {
          resolve({ ok: false, code: -1, stdout: "", stderr: `missing ${scriptName}` });
          return;
        }
        execFile("python3", [scriptPath, ...args], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
          resolve({
            ok: !err,
            code: err ? Number(err.code || 1) : 0,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
          });
        });
      });

    const syncStoryboardBackToScript = async (wsCur, sbPath, segNum = null) => {
      try {
        if (!sbPath || !fs.existsSync(sbPath)) return null;
        const args = [sbPath, "--workspace", wsCur.root, "--json"];
        if (segNum != null && Number(segNum) > 0) args.push("--seg", String(Number(segNum)));
        const r = await runLocalPythonTool("sync_storyboard_to_script.py", args, 8000);
        if (r.stdout.trim()) {
          try {
            return JSON.parse(r.stdout.trim().split("\n").pop());
          } catch {}
        }
        return { ok: r.ok, raw: r.stdout.trim() };
      } catch {
        return null;
      }
    };

    const runQuickValidator = async (scriptName, filePath, wsCur = null) => {
      const args = [filePath];
      if (wsCur && scriptName === "validate_storyboard.py") args.push("--workspace", wsCur.root);
      const r = await runLocalPythonTool(scriptName, args, 8000);
      const lines = (r.stdout + "\n" + r.stderr).split(/\r?\n/).filter(Boolean);
      const errors = lines.filter((l) => l.includes("❌"));
      const warnings = lines.filter((l) => l.includes("⚠️"));
      return { ok: r.ok && errors.length === 0, errors, warnings, summary: lines.slice(-3).join(" | ") };
    };

    const stripSubSecondTimecodes = (text) =>
      String(text || "")
        .replace(/\[\s*\d+(?:\.\d+)?\s*[-–~～]\s*\d+(?:\.\d+)?\s*(?:s|秒)?\s*\]\s*/gi, "")
        .replace(/[；;]\s*(?=[；;]|$)/g, "")
        .trim();

    const computeAiQualityWarnings = (raw) => {
      const warns = [];
      const diagLen = String(raw.understoodIntent || "").trim().length + String(raw.visualDiagnosis || "").trim().length;
      if (diagLen < 35) warns.push("诊断与意图说明过短（<35字），疑似敷衍跳过思考");
      const checkShot = (label, dur, action, dlg, cam) => {
        const d = Number(dur || 0);
        if (d > 4.2) warns.push(`${label} 时长 ${d}s 偏长易发僵，建议压回 1.6~3.2s 或拆镜保持节奏灵动`);
        if (/\[\s*\d+(?:\.\d+)?\s*[-–~]\s*\d+(?:\.\d+)?\s*s?\s*\]/i.test(String(action || ""))) {
          warns.push(`${label} 含镜内 [0.0-1.2s] 分秒硬切片（易致视频模型卡顿跳切），已要求回归单镜单一连贯动作`);
        }
        const rawDlg = String(dlg || "").trim();
        if (d > 0 && rawDlg && !/^(无|无对白|（无对白）|\(无对白\)|未改动)$/.test(rawDlg)) {
          const stripped = rawDlg
            .replace(/^[^：“"”]{1,12}[：:]\s*/, "")
            .replace(/[（(][^）)]*[）)]/g, "")
            .replace(/[\s“”"'‘’`·，。！？、…—\-,.!?]/g, "");
          if (stripped.length > 0) {
            const cps = stripped.length / d;
            if (cps > 5.6) warns.push(`${label} 净语速约 ${cps.toFixed(1)} 字/秒（>5.5），建议微调时长或拆气口防吞字`);
          }
        }
      };
      const checkSegmentSmoothness = (seg, prefixLabel) => {
        const sList = Array.isArray(seg.shots) ? seg.shots : [];
        const sumSeg = sList.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
        if (sumSeg < 12 || sumSeg > 42) {
          warns.push(`${prefixLabel} 总时长 ${sumSeg.toFixed(1)}s 超出推荐区间（主力 18~28s，单场景高潮 ≤38s）`);
        }
        const scenes = String(seg.scene || "").split(/[→,，、/]/).map((x) => x.trim()).filter(Boolean);
        if (scenes.length >= 3 && sumSeg > 32) {
          warns.push(`${prefixLabel} 含 ${scenes.length} 个场景且时长 ${sumSeg.toFixed(1)}s > 32s，多场景循环切镜/蒙太奇建议压在 18～30s 内并靠运镜方向/动作匹配顺接`);
        } else if (scenes.length === 2 && sumSeg > 32) {
          warns.push(`${prefixLabel} 跨场景且时长 ${sumSeg.toFixed(1)}s > 32s，建议压至 20～30s 防漂移`);
        }
        if (sList.length >= 4) {
          const arrowCnt = sList.filter((s) => /⇒|→/.test(String(s.camera || ""))).length;
          if (arrowCnt < Math.floor(sList.length * 0.4)) {
            warns.push(`${prefixLabel} 缺少「起幅景别 ⇒ 连续运镜」过渡（仅 ${arrowCnt}/${sList.length} 镜），画面易发死`);
          }
          const slowCnt = sList.filter((s) => Number(s.duration || 0) >= 3.5).length;
          if (slowCnt > Math.ceil(sList.length * 0.3)) {
            warns.push(`${prefixLabel} 超过 3.5s 的慢镜占比偏高（${slowCnt}/${sList.length}），建议增加 1.4~2.4s 短镜打出快慢变速`);
          }
        }
        sList.forEach((s, idx) => {
          checkShot(`${prefixLabel}·镜${idx + 1}`, s.duration, s.action, s.dialogue, s.camera);
        });
      };
      const inspectPlan = (plan, prefix = "") => {
        if (plan.replaceSegments && Array.isArray(plan.replaceSegments.segments) && plan.replaceSegments.segments.length) {
          plan.replaceSegments.segments.forEach((seg, sIdx) => {
            checkSegmentSmoothness(seg, `${prefix}重排段#${sIdx + 1}`);
          });
        } else if (plan.insertSegment && Array.isArray(plan.insertSegment.shots) && plan.insertSegment.shots.length) {
          checkSegmentSmoothness(plan.insertSegment, `${prefix}新段`);
        } else if (Array.isArray(plan.shotOps) && plan.shotOps.length) {
          plan.shotOps.forEach((op, idx) => {
            if (op.op === "insert" && op.shot) {
              checkShot(`${prefix}新增镜#${idx + 1}`, op.shot.duration, op.shot.action, op.shot.dialogue, op.shot.camera);
            } else if (op.op === "update") {
              checkShot(`${prefix}改镜${op.shotNo || "?"}`, op.duration, op.action, op.dialogue, op.camera);
            } else if (op.op === "split" && Array.isArray(op.shots)) {
              op.shots.forEach((s, si) => checkShot(`${prefix}拆镜${op.shotNo || "?"}-${si + 1}`, s.duration, s.action, s.dialogue, s.camera));
            }
          });
        } else if (plan.splitShot && Array.isArray(plan.splitShot.shots) && plan.splitShot.shots.length >= 2) {
          plan.splitShot.shots.forEach((s, idx) => {
            checkShot(`${prefix}拆镜${idx + 1}`, s.duration, s.action, s.dialogue);
            if (Number(s.duration || 0) > 0 && Number(s.duration) < 1.5) {
              warns.push(`${prefix}拆镜${idx + 1} 仅 ${s.duration}s 过碎（建议 ≥1.8s）`);
            }
          });
        } else if (Array.isArray(plan.multiShotChanges) && plan.multiShotChanges.length) {
          plan.multiShotChanges.forEach((m) => checkShot(`${prefix}镜${m.shotNo || "?"}`, m.duration, m.action, m.dialogue));
        } else if (plan.proposedChanges) {
          checkShot(`${prefix}本镜`, plan.proposedChanges.duration, plan.proposedChanges.action, plan.proposedChanges.dialogue);
        }
      };
      if (Array.isArray(raw.variants) && raw.variants.length >= 2) {
        raw.variants.forEach((vr, idx) => inspectPlan(vr, `[${vr.label || `方案${String.fromCharCode(65 + idx)}`}] `));
        const sig = (vr) =>
          JSON.stringify({
            sp: vr.splitShot?.shots?.map((s) => `${s.camera}|${s.action}|${s.vfx || ""}|${s.dialogue}`),
            ms: vr.multiShotChanges?.map((m) => `${m.shotNo}|${m.camera}|${m.action}|${m.vfx || ""}|${m.dialogue}`),
            pc: vr.proposedChanges ? `${vr.proposedChanges.camera}|${vr.proposedChanges.action}|${vr.proposedChanges.vfx || ""}|${vr.proposedChanges.dialogue}` : "",
          });
        if (sig(raw.variants[0]) === sig(raw.variants[1])) {
          warns.push("方案A 与 方案B 内容高度雷同，疑似凑数敷衍，建议重做实质差异版本");
        }
      } else {
        inspectPlan(raw, "");
      }
      return warns;
    };

    if (pathname === "/api/update-shot-fields" && req.method === "POST") {
      const { dramaId, docName, segNum, shotNo, duration, camera, action, vfx, reaction, env, sfx, dialogue } = await readJsonBody(req);
      if (!docName) {
        sendJson(res, 400, { ok: false, error: "未指定分镜文档" });
        return;
      }
      const sbPath = path.join(getWs().storyboardDir, path.basename(docName));
      if (!fs.existsSync(sbPath)) {
        sendJson(res, 404, { ok: false, error: `找不到分镜文件: ${docName}` });
        return;
      }

      const existingSnaps = listContentSnapshots(dramaId);
      const lastSnapTime = existingSnaps[0]?.createdAt ? new Date(existingSnaps[0].createdAt).getTime() : 0;
      if (Date.now() - lastSnapTime > 10 * 60 * 1000) {
        try {
          await createContentSnapshot(dramaId, docName, `直接编辑第${segNum}段镜${shotNo}分镜前自动备份`);
        } catch {}
      }

      const sbText = fs.readFileSync(sbPath, "utf8");
      const blocks = sbText.split(/(?=\n##\s+第\d+集)/);
      const segRe = new RegExp(`^\\n?##\\s+第\\d+集\\s*·\\s*第0*${Number(segNum)}段`);
      let updated = false;
      let segTotalDuration = null;
      let segShotCount = null;
      const nextBlocks = blocks.map((blk) => {
        if (!segRe.test(blk)) return blk;
        const shotBlockRe = makeShotBlockRe(shotNo);
        const replaced = blk.replace(shotBlockRe, (_, lead, chunk) => {
          updated = true;
          let out = chunk;
          if (duration != null && Number(duration) > 0) {
            const dStr = Number(duration).toFixed(1).replace(/\.0$/, "");
            out = out.replace(/^(\[镜头\d+\]\s*)\d+(?:\.\d+)?\s*(?:秒|s)/i, (_m, p1) => `${p1}${dStr}s`);
          }
          if (typeof camera === "string") {
            const cVal = cleanShotLine(camera);
            out = out.replace(/^(\[镜头\d+\]\s*[^|\n]+\|\s*[^|\n]+\|\s*)([^\n]*)/, (_m, p1) => `${p1}${cVal}`);
          }
          if (typeof action === "string") {
            const aVal = cleanShotLine(action);
            out = out.replace(/(【(?:极速动势与拆招与肢体表演|画面与动作|肢体表演|画面)】[：:])([^\n]*)/, (_m, p1) => `${p1}${aVal}`);
          }
          if (typeof vfx === "string") {
            const vVal = cleanShotLine(vfx) || "无特效与碰撞";
            if (/(【锚定特效与碰撞】[：:])/.test(out)) {
              out = out.replace(/(【锚定特效与碰撞】[：:])([^\n]*)/, (_m, p1) => `${p1}${vVal}`);
            } else {
              out = out.replace(/(【(?:极速动势与拆招与肢体表演|画面与动作|肢体表演|画面)】[：:][^\n]*)/, (_m, p1) => `${p1}\n【锚定特效与碰撞】：${vVal}`);
            }
          }
          if (typeof reaction === "string") {
            const rVal = cleanShotLine(reaction) || "无";
            if (/(【受击反馈与对手反应】[：:])/.test(out)) {
              out = out.replace(/(【受击反馈与对手反应】[：:])([^\n]*)/, (_m, p1) => `${p1}${rVal}`);
            } else if (/(【锚定特效与碰撞】[：:][^\n]*)/.test(out)) {
              out = out.replace(/(【锚定特效与碰撞】[：:][^\n]*)/, (_m, p1) => `${p1}\n【受击反馈与对手反应】：${rVal}`);
            }
          }
          if (typeof env === "string") {
            const eVal = cleanShotLine(env);
            if (eVal) {
              if (/(【环境反馈】[：:])/.test(out)) {
                out = out.replace(/(【环境反馈】[：:])([^\n]*)/, (_m, p1) => `${p1}${eVal}`);
              } else if (/(【受击反馈与对手反应】[：:][^\n]*)/.test(out)) {
                out = out.replace(/(【受击反馈与对手反应】[：:][^\n]*)/, (_m, p1) => `${p1}\n【环境反馈】：${eVal}`);
              }
            }
          }
          if (typeof sfx === "string") {
            const sVal = cleanShotLine(sfx);
            if (/(【音效】[：:])/.test(out)) {
              out = out.replace(/(【音效】[：:])([^\n]*)/, (_m, p1) => `${p1}${sVal}`);
            } else if (/(【环境反馈】[：:][^\n]*)/.test(out)) {
              out = out.replace(/(【环境反馈】[：:][^\n]*)/, (_m, p1) => `${p1}\n【音效】：${sVal}`);
            }
          }
          if (typeof dialogue === "string") {
            const dVal = cleanShotLine(dialogue) || "无对白";
            if (/(【台词】[：:])/.test(out)) {
              out = out.replace(/(【台词】[：:])([^\n]*)/, (_m, p1) => `${p1}${dVal}`);
            } else {
              out = `${out.trimEnd()}\n【台词】：${dVal}`;
            }
          }
          return `${lead}${dedupeShotFields(out)}`;
        });
        if (!updated) return blk;
        const meta = recalcSegmentMetaInBlock(replaced);
        segTotalDuration = meta.totalDuration;
        segShotCount = meta.shotCount;
        return meta.blk;
      });

      let reverseSync = null;
      if (updated) {
        fs.writeFileSync(sbPath, recalcEpisodeHeader(nextBlocks.join("")), "utf8");
        if (typeof dialogue === "string") {
          reverseSync = await syncStoryboardBackToScript(getWs(), sbPath, segNum);
        }
      }
      sendJson(res, 200, {
        ok: updated,
        totalDuration: segTotalDuration,
        shotCount: segShotCount,
        scriptSynced: Boolean(reverseSync?.scriptSynced),
        error: updated ? null : "未找到对应镜头区块",
      });
      return;
    }

    // v2.4.0: ✂️ 一镜拆多镜安全落盘（同步顺延后续镜号 + 5 处 draft 索引联动迁移 + 重算段头与计算器）
    if (pathname === "/api/split-shot" && req.method === "POST") {
      const { dramaId, docName, segNum, videoId, annId, shotNo, newShots } = await readJsonBody(req);
      const targetNo = Number(shotNo);
      if (!docName || !targetNo || !Array.isArray(newShots) || newShots.length < 2) {
        sendJson(res, 400, { ok: false, error: "参数不足：需要 docName、shotNo 及至少 2 个拆分镜头" });
        return;
      }
      const sbPath = path.join(getWs().storyboardDir, path.basename(docName));
      if (!fs.existsSync(sbPath)) {
        sendJson(res, 404, { ok: false, error: `找不到分镜文件: ${docName}` });
        return;
      }

      // 防重复拆镜幂等校验
      const draft = dramaId ? loadDraft(dramaId) : null;
      if (draft && annId) {
        const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
        if (hitAnn?.aiResponse?.splitAppliedAt) {
          sendJson(res, 200, { ok: true, alreadyApplied: true, draft });
          return;
        }
      }

      try {
        await createContentSnapshot(dramaId, docName, `第${segNum}段镜${targetNo}拆为${newShots.length}镜前自动备份`);
      } catch {}

      const sbText = fs.readFileSync(sbPath, "utf8");
      const blocks = sbText.split(/(?=\n##\s+第\d+集)/);
      const segRe = new RegExp(`^\\n?##\\s+第\\d+集\\s*·\\s*第0*${Number(segNum)}段`);
      const delta = newShots.length - 1;
      let splitDone = false;
      let segTotalDuration = null;
      let segShotCount = null;

      const nextBlocks = blocks.map((blk) => {
        if (!segRe.test(blk)) return blk;
        const shotBlockRe = makeShotBlockRe(targetNo);
        const origMatch = blk.match(shotBlockRe);
        if (!origMatch) return blk;
        const origChunk = origMatch[2];
        const origTitle = (origChunk.match(/^\[镜头\d+\]\s*[^|\n]+\|\s*([^|\n]+)\|/)?.[1] || `镜头${targetNo}`).trim();
        const origActionKey = origChunk.match(/(【(?:极速动势与拆招与肢体表演|画面与动作|肢体表演|画面)】)/)?.[1] || "【极速动势与拆招与肢体表演】";
        const origEnv = (origChunk.match(/【环境反馈】[：:]([^\n]*)/)?.[1] || "柔和自然室内光影层次通透").trim();
        const origSfx = (origChunk.match(/【音效】[：:]([^\n]*)/)?.[1] || "自然环境微响").trim();

        // 1) 先把 targetNo 之后的 [镜头M] 顺延 +delta
        let shifted = blk.replace(/\[镜头(\d+)\]/g, (full, numStr) => {
          const n = Number(numStr);
          return n > targetNo ? `[镜头${n + delta}]` : full;
        });

        // 2) 用 N 个新镜头块替换 [镜头targetNo]
        const builtChunks = newShots.map((ns, idx) => {
          const nNo = targetNo + idx;
          const dVal = Math.max(1.0, Number(ns.duration) || 2.2);
          const dStr = dVal.toFixed(1);
          const title = String(ns.title || `${origTitle}(${String.fromCharCode(65 + idx)})`).trim();
          const cam = String(ns.camera || "中近景 ⇒ 缓慢平推").trim();
          const act = stripSubSecondTimecodes(ns.action || "");
          const vfx = String(ns.vfx || "无特效与碰撞").trim();
          const react = String(ns.reaction || "无").trim();
          const env = String(ns.env || origEnv).trim();
          const sfx = String(ns.sfx || origSfx).trim();
          const dlg = String(ns.dialogue || "无对白").trim() || "无对白";
          return [
            `[镜头${nNo}] ${dStr}s | ${title} | ${cam}`,
            `${origActionKey}：${act}`,
            `【锚定特效与碰撞】：${vfx}`,
            `【受击反馈与对手反应】：${react}`,
            `【环境反馈】：${env}`,
            `【音效】：${sfx}`,
            `【台词】：${dlg}`,
          ].join("\n");
        });

        shifted = shifted.replace(shotBlockRe, (_, lead) => `${lead}${builtChunks.join("\n\n")}\n`);
        splitDone = true;
        const meta = recalcSegmentMetaInBlock(shifted);
        segTotalDuration = meta.totalDuration;
        segShotCount = meta.shotCount;
        return meta.blk;
      });

      if (!splitDone) {
        sendJson(res, 404, { ok: false, error: `未找到第${segNum}段 镜${targetNo}` });
        return;
      }

      fs.writeFileSync(sbPath, recalcEpisodeHeader(nextBlocks.join("")), "utf8");

      // 3) 5 处 draft 索引联动平移（图片 / 哈希 / 失效标记 / 时长覆盖 / 锁定镜号 / 同段其他批注）
      const newShotNos = newShots.map((_, i) => targetNo + i);
      if (draft && videoId) {
        if (!draft.segmentState) draft.segmentState = {};
        if (!draft.segmentState[videoId]) draft.segmentState[videoId] = {};
        const segSt = draft.segmentState[videoId];
        const shiftKeyMap = (obj) => {
          if (!obj || typeof obj !== "object") return obj;
          const resMap = {};
          for (const [k, val] of Object.entries(obj)) {
            const n = Number(k);
            if (!Number.isFinite(n)) { resMap[k] = val; continue; }
            if (n < targetNo) resMap[String(n)] = val;
            else if (n > targetNo) resMap[String(n + delta)] = val;
          }
          return resMap;
        };
        segSt.shotImages = shiftKeyMap(segSt.shotImages || {});
        segSt.shotImageHashes = shiftKeyMap(segSt.shotImageHashes || {});
        segSt.shotDurationOverrides = shiftKeyMap(segSt.shotDurationOverrides || {});
        segSt.aiShotOverrides = shiftKeyMap(segSt.aiShotOverrides || {});
        segSt.invalidatedShots = shiftKeyMap(segSt.invalidatedShots || {});
        const nowIso = new Date().toISOString();
        for (const nNo of newShotNos) {
          segSt.invalidatedShots[String(nNo)] = {
            at: nowIso,
            reason: `由原镜${targetNo}拆分为 ${newShotNos.map((n) => `镜${n}`).join("+")}，旧图已撤下待重画`,
          };
        }
        if (Array.isArray(segSt.lockedShots)) {
          segSt.lockedShots = segSt.lockedShots.map((n) => (Number(n) > targetNo ? Number(n) + delta : Number(n)));
        }
        segSt.needsMoyuwanSync = true;
        segSt.lastApprovedAt = nowIso;

        for (const a of draft.annotations || []) {
          if (annId && a.id === annId) {
            if (!a.aiResponse) a.aiResponse = {};
            a.aiResponse.status = "approved";
            a.aiResponse.splitAppliedAt = nowIso;
            a.aiStatus = "done";
            a.shotNos = [...newShotNos];
            if (a.targetLabel) {
              a.targetLabel = a.targetLabel.replace(
                new RegExp(`镜${targetNo}(?!\\d)`),
                `${newShotNos.map((n) => `镜${n}`).join("+")}（拆镜）`
              );
            }
            continue;
          }
          if (a.videoId !== videoId) continue;
          if (a.shotNo && Number(a.shotNo) > targetNo) {
            const oldNo = Number(a.shotNo);
            const nextNo = oldNo + delta;
            if (!a.originShotNo) a.originShotNo = oldNo;
            a.shotNo = nextNo;
            if (a.targetLabel) {
              a.targetLabel = a.targetLabel.replace(new RegExp(`镜${oldNo}(?!\\d)`), `镜${nextNo}`);
            }
          }
          if (Array.isArray(a.shotNos) && a.shotNos.length) {
            a.shotNos = a.shotNos.map((n) => (Number(n) > targetNo ? Number(n) + delta : Number(n)));
          }
          if (Array.isArray(a.aiResponse?.multiShotChanges) && a.aiResponse.multiShotChanges.length) {
            a.aiResponse.multiShotChanges = a.aiResponse.multiShotChanges.map((m) =>
              m?.shotNo && Number(m.shotNo) > targetNo ? { ...m, shotNo: Number(m.shotNo) + delta } : m
            );
          }
        }
        saveDraft(dramaId, draft);
      }

      sendJson(res, 200, {
        ok: true,
        newShotNos,
        totalDuration: segTotalDuration,
        shotCount: segShotCount,
        draft,
      });
      return;
    }

    // v2.4.4: 🎯 统一段内原子镜操作引擎（增镜 insert / 删镜 delete / 拆镜 split / 改镜 update）+ 5 处 draft 索引精准重排
    if (pathname === "/api/apply-shot-ops" && req.method === "POST") {
      const { dramaId, docName, segNum, videoId, annId, ops } = await readJsonBody(req);
      if (!docName || !Array.isArray(ops) || !ops.length) {
        sendJson(res, 400, { ok: false, error: "参数不足：需要 docName 与至少 1 条 shotOps 操作" });
        return;
      }
      const sbPath = path.join(getWs().storyboardDir, path.basename(docName));
      if (!fs.existsSync(sbPath)) {
        sendJson(res, 404, { ok: false, error: `找不到分镜文件: ${docName}` });
        return;
      }

      const draft = dramaId ? loadDraft(dramaId) : null;
      if (draft && annId) {
        const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
        if (hitAnn?.aiResponse?.opsAppliedAt) {
          sendJson(res, 200, { ok: true, alreadyApplied: true, draft });
          return;
        }
      }

      try {
        await createContentSnapshot(dramaId, docName, `第${segNum}段统一镜头操作（${ops.length}步）前自动备份`);
      } catch {}

      const sbText = fs.readFileSync(sbPath, "utf8");
      const blocks = sbText.split(/(?=\n##\s+第\d+集)/);
      const segRe = new RegExp(`^\\n?##\\s+第\\d+集\\s*·\\s*第0*${Number(segNum)}段`);
      let applied = false;
      let segTotalDuration = null;
      let segShotCount = null;
      const oldToNewMap = new Map();
      const invalidatedNewNos = new Set();
      let summaryOps = { inserted: 0, deleted: 0, split: 0, updated: 0 };

      const buildFormattedShotChunk = (shotNo, s, defaults = {}) => {
        const dVal = Math.max(1.0, Number(s.duration) || 2.5);
        const dStr = dVal.toFixed(1);
        const title = String(s.title || defaults.title || `镜头${shotNo}`).trim();
        const cam = String(s.camera || defaults.camera || "中近景 ⇒ 缓慢平推").trim();
        const actKey = defaults.actionKey || "【极速动势与拆招与肢体表演】";
        const act = stripSubSecondTimecodes(s.action || "");
        const vfx = String(s.vfx || "无特效与碰撞").trim();
        const react = String(s.reaction || "无").trim();
        const env = String(s.env || defaults.env || "柔和自然光影层次通透").trim();
        const sfx = String(s.sfx || defaults.sfx || "自然环境微响").trim();
        const dlg = String(s.dialogue || "无对白").trim() || "无对白";
        return [
          `[镜头${shotNo}] ${dStr}s | ${title} | ${cam}`,
          `${actKey}：${act}`,
          `【锚定特效与碰撞】：${vfx}`,
          `【受击反馈与对手反应】：${react}`,
          `【环境反馈】：${env}`,
          `【音效】：${sfx}`,
          `【台词】：${dlg}`,
        ].join("\n");
      };

      const nextBlocks = blocks.map((blk) => {
        if (!segRe.test(blk)) return blk;
        const firstShotIdx = blk.search(/^\[镜头\d+\]/m);
        if (firstShotIdx < 0) return blk;
        const preamble = blk.slice(0, firstShotIdx);
        const tailRegion = blk.slice(firstShotIdx);
        const endMarkerMatch = tailRegion.match(/\n(?=【负面提示】|```)/);
        const shotsZone = endMarkerMatch ? tailRegion.slice(0, endMarkerMatch.index) : tailRegion;
        const postamble = endMarkerMatch ? tailRegion.slice(endMarkerMatch.index) : "";

        const rawChunks = shotsZone.split(/(?=^\[镜头\d+\])/m).map((c) => c.trim()).filter(Boolean);
        if (!rawChunks.length) return blk;

        const defaultActionKey =
          rawChunks[0].match(/(【(?:极速动势与拆招与肢体表演|画面与动作|肢体表演|画面)】)/)?.[1] ||
          "【极速动势与拆招与肢体表演】";
        const defaultEnv = (rawChunks[0].match(/【环境反馈】[：:]([^\n]*)/)?.[1] || "柔和自然光影层次通透").trim();

        let items = rawChunks.map((chunk, idx) => {
          const mNo = chunk.match(/^\[镜头(\d+)\]/);
          const origNo = mNo ? Number(mNo[1]) : idx + 1;
          return {
            origNo,
            anchorOrigNo: origNo,
            rawText: chunk,
            isNew: false,
            visualChanged: false,
            reason: "",
          };
        });

        // 1) update
        for (const op of ops) {
          if (op.op !== "update") continue;
          const target = items.find((it) => it.origNo === Number(op.shotNo));
          if (!target) continue;
          let out = target.rawText;
          let visChg = false;
          if (op.duration != null && Number(op.duration) > 0) {
            const dStr = Number(op.duration).toFixed(1).replace(/\.0$/, "");
            out = out.replace(/^(\[镜头\d+\]\s*)\d+(?:\.\d+)?\s*(?:秒|s)/i, (_m, p1) => `${p1}${dStr}s`);
          }
          if (typeof op.title === "string" && cleanShotLine(op.title)) {
            const tVal = cleanShotLine(op.title);
            out = out.replace(/^(\[镜头\d+\]\s*[^|\n]+\|\s*)([^|\n]+)(\|)/, (_m, p1, _p2, p3) => `${p1}${tVal} ${p3}`);
          }
          if (typeof op.camera === "string" && cleanShotLine(op.camera)) {
            const cVal = cleanShotLine(op.camera);
            out = out.replace(/^(\[镜头\d+\]\s*[^|\n]+\|\s*[^|\n]+\|\s*)([^\n]*)/, (_m, p1) => `${p1}${cVal}`);
            visChg = true;
          }
          if (typeof op.action === "string" && cleanShotLine(op.action)) {
            const aVal = cleanShotLine(op.action);
            out = out.replace(/(【(?:极速动势与拆招与肢体表演|画面与动作|肢体表演|画面)】[：:])([^\n]*)/, (_m, p1) => `${p1}${aVal}`);
            visChg = true;
          }
          if (typeof op.vfx === "string" && cleanShotLine(op.vfx)) {
            const vVal = cleanShotLine(op.vfx);
            if (/(【锚定特效与碰撞】[：:])/.test(out)) {
              out = out.replace(/(【锚定特效与碰撞】[：:])([^\n]*)/, (_m, p1) => `${p1}${vVal}`);
            } else {
              out = out.replace(/(【(?:极速动势与拆招与肢体表演|画面与动作|肢体表演|画面)】[：:][^\n]*)/, (_m, p1) => `${p1}\n【锚定特效与碰撞】：${vVal}`);
            }
            visChg = true;
          }
          if (typeof op.reaction === "string" && cleanShotLine(op.reaction)) {
            const rVal = cleanShotLine(op.reaction);
            if (/(【受击反馈与对手反应】[：:])/.test(out)) {
              out = out.replace(/(【受击反馈与对手反应】[：:])([^\n]*)/, (_m, p1) => `${p1}${rVal}`);
            }
          }
          if (typeof op.env === "string" && cleanShotLine(op.env)) {
            const eVal = cleanShotLine(op.env);
            if (/(【环境反馈】[：:])/.test(out)) {
              out = out.replace(/(【环境反馈】[：:])([^\n]*)/, (_m, p1) => `${p1}${eVal}`);
            }
          }
          if (typeof op.sfx === "string" && cleanShotLine(op.sfx)) {
            const sVal = cleanShotLine(op.sfx);
            out = out.replace(/(【音效】[：:])([^\n]*)/, (_m, p1) => `${p1}${sVal}`);
          }
          if (typeof op.dialogue === "string") {
            const dVal = cleanShotLine(op.dialogue) || "无对白";
            if (/(【台词】[：:])/.test(out)) {
              out = out.replace(/(【台词】[：:])([^\n]*)/, (_m, p1) => `${p1}${dVal}`);
            } else {
              out = `${out.trimEnd()}\n【台词】：${dVal}`;
            }
          }
          target.rawText = dedupeShotFields(out);
          if (visChg) {
            target.visualChanged = true;
            target.reason = "已按统一镜操作改写，旧图已撤下待重画";
          }
          summaryOps.updated++;
        }

        // 2) split
        for (const op of ops) {
          if (op.op !== "split" || !Array.isArray(op.shots) || op.shots.length < 2) continue;
          const idx = items.findIndex((it) => it.origNo === Number(op.shotNo));
          if (idx < 0) continue;
          const origItem = items[idx];
          const origTitle = (origItem.rawText.match(/^\[镜头\d+\]\s*[^|\n]+\|\s*([^|\n]+)\|/)?.[1] || `镜头${op.shotNo}`).trim();
          const built = op.shots.map((ns, si) => ({
            origNo: null,
            anchorOrigNo: origItem.origNo,
            rawText: buildFormattedShotChunk(999, ns, {
              title: ns.title || `${origTitle}(${String.fromCharCode(65 + si)})`,
              actionKey: defaultActionKey,
              env: defaultEnv,
            }),
            isNew: true,
            visualChanged: true,
            reason: `由原镜${op.shotNo}拆镜生成，待补绘分镜图`,
          }));
          items.splice(idx, 1, ...built);
          summaryOps.split++;
        }

        // 3) insert
        for (const op of ops) {
          if (op.op !== "insert") continue;
          const shotList = Array.isArray(op.shots) && op.shots.length ? op.shots : op.shot ? [op.shot] : [];
          if (!shotList.length) continue;
          const built = shotList.map((ns) => ({
            origNo: null,
            anchorOrigNo: null,
            rawText: buildFormattedShotChunk(999, ns, {
              actionKey: defaultActionKey,
              env: defaultEnv,
            }),
            isNew: true,
            visualChanged: true,
            reason: `新增插入镜头，待补绘分镜图`,
          }));
          const pos = String(op.position || "after").toLowerCase();
          const anchor = Number(op.anchorShotNo || op.shotNo || 0);
          if (pos === "start" || (pos === "before" && anchor <= 1 && !items.some((x) => x.anchorOrigNo === anchor))) {
            items.unshift(...built);
          } else if (pos === "end" || !anchor) {
            items.push(...built);
          } else if (pos === "before") {
            const idx = items.findIndex((x) => x.anchorOrigNo === anchor);
            if (idx >= 0) items.splice(idx, 0, ...built);
            else items.unshift(...built);
          } else {
            let lastIdx = -1;
            items.forEach((x, i) => { if (x.anchorOrigNo === anchor) lastIdx = i; });
            if (lastIdx >= 0) items.splice(lastIdx + 1, 0, ...built);
            else items.push(...built);
          }
          summaryOps.inserted += built.length;
        }

        // 4) delete (always keep at least 1 shot)
        for (const op of ops) {
          if (op.op !== "delete") continue;
          if (items.length <= 1) continue;
          const idx = items.findIndex((it) => it.origNo === Number(op.shotNo));
          if (idx >= 0) {
            items.splice(idx, 1);
            summaryOps.deleted++;
          }
        }

        // Renumber sequentially 1..M & record exact old->new mapping
        const renumbered = items.map((it, idx) => {
          const newNo = idx + 1;
          if (it.origNo != null) oldToNewMap.set(it.origNo, newNo);
          if (it.isNew || it.visualChanged) invalidatedNewNos.add({ no: newNo, reason: it.reason || "已改动待补绘" });
          return it.rawText.replace(/^\[镜头\d+\]/, `[镜头${newNo}]`);
        });

        const rebuiltBlock = `${preamble}${renumbered.join("\n\n")}\n${postamble}`;
        applied = true;
        const meta = recalcSegmentMetaInBlock(rebuiltBlock);
        segTotalDuration = meta.totalDuration;
        segShotCount = meta.shotCount;
        return meta.blk;
      });

      if (!applied) {
        sendJson(res, 404, { ok: false, error: `未找到第${segNum}段镜头区块` });
        return;
      }

      fs.writeFileSync(sbPath, recalcEpisodeHeader(nextBlocks.join("")), "utf8");

      // Remap 5 draft indexes strictly via oldToNewMap
      if (draft && videoId) {
        if (!draft.segmentState) draft.segmentState = {};
        if (!draft.segmentState[videoId]) draft.segmentState[videoId] = {};
        const segSt = draft.segmentState[videoId];
        const remapKeyMap = (obj) => {
          if (!obj || typeof obj !== "object") return obj;
          const resMap = {};
          for (const [k, val] of Object.entries(obj)) {
            const n = Number(k);
            if (!Number.isFinite(n)) { resMap[k] = val; continue; }
            if (oldToNewMap.has(n)) {
              const newNo = oldToNewMap.get(n);
              const inv = [...invalidatedNewNos].some((x) => x.no === newNo);
              if (!inv) resMap[String(newNo)] = val;
            }
          }
          return resMap;
        };
        segSt.shotImages = remapKeyMap(segSt.shotImages || {});
        segSt.shotImageHashes = remapKeyMap(segSt.shotImageHashes || {});
        segSt.shotDurationOverrides = remapKeyMap(segSt.shotDurationOverrides || {});
        segSt.aiShotOverrides = remapKeyMap(segSt.aiShotOverrides || {});
        const prevInv = segSt.invalidatedShots || {};
        const nextInv = {};
        for (const [k, val] of Object.entries(prevInv)) {
          const n = Number(k);
          if (oldToNewMap.has(n)) nextInv[String(oldToNewMap.get(n))] = val;
        }
        const nowIso = new Date().toISOString();
        for (const item of invalidatedNewNos) {
          nextInv[String(item.no)] = { at: nowIso, reason: item.reason };
        }
        segSt.invalidatedShots = nextInv;
        if (Array.isArray(segSt.lockedShots)) {
          segSt.lockedShots = segSt.lockedShots
            .map((n) => (oldToNewMap.has(Number(n)) ? oldToNewMap.get(Number(n)) : null))
            .filter((n) => n != null);
        }
        segSt.needsMoyuwanSync = true;
        segSt.lastApprovedAt = nowIso;

        for (const a of draft.annotations || []) {
          if (annId && a.id === annId) {
            if (!a.aiResponse) a.aiResponse = {};
            a.aiResponse.status = "approved";
            a.aiResponse.opsAppliedAt = nowIso;
            a.aiStatus = "done";
            continue;
          }
          if (a.videoId !== videoId) continue;
          if (a.shotNo && oldToNewMap.has(Number(a.shotNo))) {
            const oldNo = Number(a.shotNo);
            const nextNo = oldToNewMap.get(oldNo);
            if (nextNo !== oldNo) {
              if (!a.originShotNo) a.originShotNo = oldNo;
              a.shotNo = nextNo;
              if (a.targetLabel) a.targetLabel = a.targetLabel.replace(new RegExp(`镜${oldNo}(?!\\d)`), `镜${nextNo}`);
            }
          }
          if (Array.isArray(a.shotNos) && a.shotNos.length) {
            a.shotNos = a.shotNos.map((n) => (oldToNewMap.has(Number(n)) ? oldToNewMap.get(Number(n)) : null)).filter((n) => n != null);
          }
          if (Array.isArray(a.aiResponse?.multiShotChanges) && a.aiResponse.multiShotChanges.length) {
            a.aiResponse.multiShotChanges = a.aiResponse.multiShotChanges
              .filter((m) => !m?.shotNo || oldToNewMap.has(Number(m.shotNo)))
              .map((m) => (m?.shotNo ? { ...m, shotNo: oldToNewMap.get(Number(m.shotNo)) } : m));
          }
        }
        saveDraft(dramaId, draft);
      }

      const reverseSync = await syncStoryboardBackToScript(getWs(), sbPath, segNum);
      const sbValidation = await runQuickValidator("validate_storyboard.py", sbPath, getWs());
      sendJson(res, 200, {
        ok: true,
        summaryOps,
        totalDuration: segTotalDuration,
        shotCount: segShotCount,
        scriptSynced: Boolean(reverseSync?.scriptSynced),
        validation: sbValidation,
        draft,
      });
      return;
    }

    // v2.4.4: 🎬 整集插入独立新段（加楔子 / 插中间过渡段 / 追加集尾）双轨同步写入 03_分镜成品 + 02_拆段大纲
    if (pathname === "/api/insert-segment" && req.method === "POST") {
      const { dramaId, docName, annId, insertAtSegNum = 1, segment = {}, bridgePlan = null } = await readJsonBody(req);
      const shots = Array.isArray(segment.shots) ? segment.shots : [];
      if (!docName || !shots.length) {
        sendJson(res, 400, { ok: false, error: "参数不足：需要 docName 与至少 1 条新段分镜" });
        return;
      }
      const sbPath = path.join(getWs().storyboardDir, path.basename(docName));
      if (!fs.existsSync(sbPath)) {
        sendJson(res, 404, { ok: false, error: `找不到分镜文件: ${docName}` });
        return;
      }

      const draft = dramaId ? loadDraft(dramaId) : null;
      if (draft && annId) {
        const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
        if (hitAnn?.aiResponse?.segOpAppliedAt) {
          sendJson(res, 200, { ok: true, alreadyApplied: true, draft });
          return;
        }
      }

      try {
        await createContentSnapshot(dramaId, docName, `在第${insertAtSegNum}段位置插入新段前自动备份`);
      } catch {}

      const pad2 = (n) => String(n).padStart(2, "0");
      const sbText = fs.readFileSync(sbPath, "utf8");
      const parts = sbText.split(/(?=\n##\s+第\d+集)/);
      const docHeader = parts[0] || "";
      const segBlocks = parts.slice(1);
      const totalExisting = segBlocks.length;
      const targetPos = Math.max(1, Math.min(totalExisting + 1, Number(insertAtSegNum) || 1));

      // Inherit epNum, global style block & negative prompt from existing segment 1
      const epNumMatch = (segBlocks[0] || docHeader).match(/第\s*(\d+)\s*集/);
      const epNum = epNumMatch ? Number(epNumMatch[1]) : 1;
      const styleBlockMatch = (segBlocks[0] || "").match(/(全局核心要求复核确认：[\s\S]*?)(?=\n【画幅比例】)/);
      const inheritedStyle = styleBlockMatch ? styleBlockMatch[1].trim() : "全局核心要求复核确认：\n【画面风格】顶级影视高定写实美学，16:9 电影宽银幕，严禁死黑糊暗、严禁画外字幕与 BGM：";
      const negPromptMatch = (segBlocks[0] || "").match(/(【负面提示】[^\n]*)/);
      const inheritedNeg = negPromptMatch ? negPromptMatch[1] : "【负面提示】2D扁平纸片人、CG建模塑料脸、暗黑死黑糊暗、画外附加台词字幕、平台水印、背景音乐、环境杂音。";

      const shotDurs = shots.map((s) => Math.max(1.0, Number(s.duration) || 3.0));
      const newSegTotal = Number(shotDurs.reduce((a, b) => a + b, 0).toFixed(1));
      const newSegTotalStr = String(newSegTotal).replace(/\.0$/, "");
      const formattedShots = shots.map((s, idx) => {
        const dStr = shotDurs[idx].toFixed(1);
        const title = String(s.title || `新镜${idx + 1}`).trim();
        const cam = String(s.camera || "中景 ⇒ 缓慢推进").trim();
        const act = stripSubSecondTimecodes(s.action || "");
        const vfx = String(s.vfx || s.effect || "无特效与碰撞").trim();
        const react = String(s.reaction || "无").trim();
        const env = String(s.env || s.envFeedback || "柔和自然光影层次通透").trim();
        const sfx = String(s.sfx || "自然环境微响").trim();
        const dlg = String(s.dialogue || "无对白").trim() || "无对白";
        return [
          `[镜头${idx + 1}] ${dStr}s | ${title} | ${cam}`,
          `【极速动势与拆招与肢体表演】：${act}`,
          `【锚定特效与碰撞】：${vfx}`,
          `【受击反馈与对手反应】：${react}`,
          `【环境反馈】：${env}`,
          `【音效】：${sfx}`,
          `【台词】：${dlg}`,
        ].join("\n");
      });

      const voiceLines = Array.isArray(segment.voiceAnchors) && segment.voiceAnchors.length
        ? segment.voiceAnchors.map((v) => (String(v).startsWith("-") ? String(v) : `- ${v}`)).join("\n")
        : `- ${segment.characters || "主角"}（保持全集统一音色与气质锚点）`;

      const prevRefNum = pad2(Math.max(0, targetPos - 1));
      const prevTrans = segment.prevTransition || (targetPos === 1 ? "全集全新开篇楔子：先立核心悬念与钩子，顺滑切入后续正片。" : `承接第${prevRefNum}段尾镜自然转入。`);
      const sumExpr = shotDurs.map((d) => d.toFixed(1)).join(" + ");
      const isInt = Math.abs(newSegTotal - Math.round(newSegTotal)) < 0.05;
      const inRange = newSegTotal >= 15 && newSegTotal <= 45;

      const newSegBlock = [
        `\n## 第${epNum}集 · 第${pad2(targetPos)}段（${newSegTotalStr}秒）`,
        ``,
        `场景：${segment.scene || "新插入场景"}`,
        `场景布局：${segment.sceneLayout || segment.scene || "保持全集统一视觉美学与高定写实质感"}`,
        `人物：${segment.characters || "无"}`,
        `人物状态：${segment.characterState || "保持与本集绑定资产一致"}`,
        `道具：${segment.props || "无"}`,
        ``,
        "```text",
        inheritedStyle,
        ``,
        `【画幅比例】16:9电影宽银幕 | 【总时长】${newSegTotalStr}秒（共${shots.length}镜）`,
        `←承上${prevRefNum}段末镜：${prevTrans}`,
        `【统一时间与光影锚点】`,
        `${segment.lightingAnchor || "保持自然电影光影层次，暗部通透绝不糊黑"}`,
        `【出场角色与音色锚点】`,
        voiceLines,
        ``,
        `【镜头脚本序列】：`,
        formattedShots.join("\n\n"),
        ``,
        inheritedNeg,
        "```",
        ``,
        `**【本段节奏设计原因】** ${segment.paceReason || "导演整集插段新增情节，强化本集开篇钩子/过渡衔接与后续伏笔呼应。"}`,
        ``,
        "```text",
        `【时长核算计算器】`,
        `逐镜累加：${sumExpr} = ${newSegTotalStr} 秒`,
        `总镜数核验：共 ${shots.length} 镜（表头标注：共${shots.length}镜）✅`,
        `时长区间核验：${newSegTotalStr} 秒（15～45秒弹性安全区间${isInt ? "，整数秒达标" : "，自然顺延·待终审收整"}）${inRange ? "✅" : "⚠️"}`,
        "```",
        ``,
        `---`,
        ``,
      ].join("\n");

      // Shift existing segment numbers >= targetPos by +1
      const shiftedSegBlocks = segBlocks.map((blk) => {
        const m = blk.match(/^(\n?##\s+第\d+集\s*·\s*第)0*(\d+)(段)/);
        if (!m) return blk;
        const oldNum = Number(m[2]);
        if (oldNum < targetPos) return blk;
        const nextNum = oldNum + 1;
        let out = blk.replace(/^(\n?##\s+第\d+集\s*·\s*第)0*\d+(段)/, `$1${pad2(nextNum)}$2`);
        if (oldNum === targetPos && (bridgePlan?.nextSegBridgeClean || bridgePlan?.nextSegBridgeNote)) {
          const cleanBridge = String(bridgePlan.nextSegBridgeClean || bridgePlan.nextSegBridgeNote || "")
            .replace(/需提醒导演[：:][\s\S]*$/m, "")
            .replace(/\s+/g, " ")
            .trim();
          if (cleanBridge) {
            out = out.replace(/(←承上)0*\d+(段末镜：)[^\n]*/, `$1${pad2(targetPos)}$2${cleanBridge}`);
          } else {
            out = out.replace(/(←承上)0*\d+(段末镜：)/, `$1${pad2(targetPos)}$2`);
          }
        } else {
          out = out.replace(/(←承上)0*(\d+)(段末镜：)/, (f, p1, nStr, p3) => {
            const prevN = Number(nStr);
            return prevN >= targetPos ? `${p1}${pad2(prevN + 1)}${p3}` : f;
          });
        }
        return out;
      });

      shiftedSegBlocks.splice(targetPos - 1, 0, newSegBlock);
      const nextSbFull = recalcEpisodeHeader(docHeader + shiftedSegBlocks.join(""));
      fs.writeFileSync(sbPath, nextSbFull, "utf8");

      // Dual-track sync: 02_拆段大纲/*.md
      let scriptSynced = false;
      const ctxMap = buildWorkspaceContextMap(getWs(), docName);
      if (ctxMap.scriptFile && fs.existsSync(ctxMap.scriptFile)) {
        try {
          let scText = fs.readFileSync(ctxMap.scriptFile, "utf8");
          // Shift existing 第0Y段 -> 第0(Y+1)段 descending from totalExisting down to targetPos
          for (let k = totalExisting; k >= targetPos; k--) {
            const reHeading = new RegExp(`(###\\s+第\\s*)0*${k}(\\s*段)`, "g");
            scText = scText.replace(reHeading, `$1${pad2(k + 1)}$2`);
            const reRow = new RegExp(`(\\|\\s*第)0*${k}(段\\s*\\|)`, "g");
            scText = scText.replace(reRow, `$1${pad2(k + 1)}$2`);
            const reMention = new RegExp(`第0*${k}段`, "g");
            // Only shift in section III character table cleanly
            scText = scText.replace(
              /(##\s+三、[^\n]*\n[\s\S]*?)(?=\n##\s+|$)/,
              (sec) => sec.replace(reMention, `第${pad2(k + 1)}段`)
            );
          }

          // Insert new outline table row
          const newOutlineRow = `| 第${pad2(targetPos)}段 | ${newSegTotalStr}秒 | ${shots.length}镜 | ${segment.scene || "新场景"} | ${segment.outlineRow?.coreEvent || segment.title || "新增情节"} | ${segment.outlineRow?.transition || bridgePlan?.nextSegBridgeNote || "顺滑衔接下一段"} |`;
          if (targetPos <= totalExisting) {
            const nextRowRe = new RegExp(`(^\\|\\s*第0*${targetPos + 1}段\\s*\\|)`, "m");
            if (nextRowRe.test(scText)) scText = scText.replace(nextRowRe, `${newOutlineRow}\n$1`);
          } else {
            const prevRowRe = new RegExp(`(^\\|\\s*第0*${totalExisting}段\\s*\\|[^\\n]*)`, "m");
            if (prevRowRe.test(scText)) scText = scText.replace(prevRowRe, `$1\n${newOutlineRow}`);
          }

          // Insert new script section in ## 四、分集剧本表演流（自动剥离 scriptText 开头自带的重复 ### 标题）
          const segTitle = segment.title || (targetPos === 1 ? "楔子" : `新插入第${pad2(targetPos)}段`);
          const rawScriptBody = (
            segment.scriptText ||
            "【人物：" +
              (segment.characters || "主角") +
              "】\n" +
              shots
                .map((s) => (s.dialogue && s.dialogue !== "无对白" ? s.dialogue : s.action))
                .filter(Boolean)
                .join("\n\n")
          )
            .trim()
            .replace(/^#{2,4}\s+[^\n]*\n+/, "");
          const newScriptSection = `### 第${pad2(targetPos)}段 · ${segTitle}（${segment.scene || "新场景"}）\n${rawScriptBody}\n\n---\n\n`;
          // 同步将新段出场角色补进 ## 三、本集人物与任务清单
          const newChars = String(segment.characters || "")
            .split(/[、,，\s]+/)
            .map((c) => c.trim())
            .filter(Boolean);
          if (newChars.length) {
            scText = scText.replace(/(##\s+三、[^\n]*\n[\s\S]*?)(?=\n##\s+|$)/, (sec) => {
              let nextSec = sec;
              for (const ch of newChars) {
                const rowRe = new RegExp(`(^\\|\\s*\\*\\*${ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^|]*\\|\\s*[^|]*\\|\\s*[^|]*\\|\\s*[^|]*\\|\\s*)([^|]*)(\\|)`, "m");
                nextSec = nextSec.replace(rowRe, (m, p1, segList, p3) => {
                  const tag = `第${pad2(targetPos)}段`;
                  if (segList.includes(tag)) return m;
                  const trimmed = segList.trim();
                  return `${p1}${trimmed ? `${tag}、${trimmed}` : tag} ${p3}`;
                });
              }
              return nextSec;
            });
          }
          if (targetPos <= totalExisting) {
            const nextScriptRe = new RegExp(`(^###\\s+第\\s*0*${targetPos + 1}\\s*段)`, "m");
            if (nextScriptRe.test(scText)) {
              scText = scText.replace(nextScriptRe, `${newScriptSection}$1`);
            } else {
              scText += `\n\n${newScriptSection}`;
            }
          } else {
            scText = `${scText.trimEnd()}\n\n---\n\n${newScriptSection}`;
          }

          // Update summary header count in script file
          const allNewSegs = [...nextSbFull.matchAll(/^##\s+第\d+集\s*·\s*第0*\d+段（(\d+(?:\.\d+)?)秒）/gm)];
          const allNewShots = [...nextSbFull.matchAll(/^\[镜头\d+\]\s*\d+(?:\.\d+)?\s*(?:秒|s)/gim)];
          const sumAllSec = Math.round(allNewSegs.reduce((a, x) => a + (Number(x[1]) || 0), 0));
          const minStr = `${Math.floor(sumAllSec / 60)} 分 ${sumAllSec % 60} 秒`;
          scText = scText.replace(
            /(>\s*\*\*全集规模\*\*[：:]\s*)\d+(\s*段\s*·\s*)\d+(\s*镜\s*·\s*)\d+(\s*秒)[^\n]*/,
            `$1${allNewSegs.length}$2${allNewShots.length}$3${sumAllSec}$4（约 ${minStr}）`
          );

          fs.writeFileSync(ctxMap.scriptFile, scText, "utf8");
          scriptSynced = true;
        } catch {}
      }

      // Check if episode already had Moyuwan cloud video bindings & locate docPrefix for draft segmentState shifting
      let moyuwanWarning = false;
      let docPrefix = "";
      try {
        const dramaNow = await loadDramaData(dramaId);
        const docVids = (dramaNow.videos || []).filter((v) => v.docName === docName);
        moyuwanWarning = docVids.some((v) => (v.moyuwanVideos || []).length > 0);
        const sampleVid = docVids.find((v) => typeof v.id === "string" && /:\d+$/.test(v.id));
        if (sampleVid) docPrefix = sampleVid.id.replace(/:\d+$/, "");
      } catch {}

      const insertedVideoId = docPrefix ? `${docPrefix}:${pad2(targetPos)}` : "";

      // 核心防串图修复：同步将 draft.segmentState / annotations / positives 的段号键向后 +1 平移，新段初始化为空图槽
      if (draft) {
        if (docPrefix) {
          const segSt = draft.segmentState || {};
          const segEntries = Object.keys(segSt)
            .map((k) => {
              const m = k.startsWith(`${docPrefix}:`) ? k.slice(docPrefix.length + 1).match(/^0*(\d+)$/) : null;
              return m ? { key: k, num: Number(m[1]) } : null;
            })
            .filter((x) => x && x.num >= targetPos)
            .sort((a, b) => b.num - a.num);
          for (const item of segEntries) {
            const newKey = `${docPrefix}:${pad2(item.num + 1)}`;
            segSt[newKey] = segSt[item.key];
            delete segSt[item.key];
          }
          segSt[insertedVideoId] = {
            status: "待出分镜图",
            shotImages: {},
            shotImageHashes: {},
            shotDurationOverrides: {},
            lockedShots: [],
            aiShotOverrides: {},
            invalidatedShots: {},
            upstreamChanged: false,
            directorVision: "",
          };
          draft.segmentState = segSt;

          for (const a of draft.annotations || []) {
            if (typeof a.videoId !== "string" || !a.videoId.startsWith(`${docPrefix}:`)) continue;
            const m = a.videoId.slice(docPrefix.length + 1).match(/^0*(\d+)$/);
            if (!m) continue;
            const oldN = Number(m[1]);
            if (a.id === annId) {
              a.videoId = insertedVideoId;
              if (a.passiveContext) {
                a.passiveContext.segNum = targetPos;
                a.passiveContext.segTitle = `第${pad2(targetPos)}段`;
              }
            } else if (oldN >= targetPos) {
              a.videoId = `${docPrefix}:${pad2(oldN + 1)}`;
              if (a.passiveContext && Number(a.passiveContext.segNum) === oldN) {
                a.passiveContext.segNum = oldN + 1;
                a.passiveContext.segTitle = `第${pad2(oldN + 1)}段`;
              }
            }
          }
          for (const p of draft.positives || []) {
            if (typeof p.videoId !== "string" || !p.videoId.startsWith(`${docPrefix}:`)) continue;
            const m = p.videoId.slice(docPrefix.length + 1).match(/^0*(\d+)$/);
            if (m && Number(m[1]) >= targetPos) {
              p.videoId = `${docPrefix}:${pad2(Number(m[1]) + 1)}`;
            }
          }
        }
        if (annId) {
          const nowIso = new Date().toISOString();
          const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
          if (hitAnn) {
            if (!hitAnn.aiResponse) hitAnn.aiResponse = {};
            hitAnn.aiResponse.status = "approved";
            hitAnn.aiResponse.segOpAppliedAt = nowIso;
            hitAnn.aiStatus = "done";
          }
        }
        saveDraft(dramaId, draft);
      }

      sendJson(res, 200, {
        ok: true,
        insertedSegNum: targetPos,
        insertedVideoId,
        totalSegments: shiftedSegBlocks.length,
        scriptSynced,
        moyuwanWarning,
        draft,
      });
      return;
    }

    // v2.5.0: 🟣 多段联动重排引擎（方案 C 核心：一步替换受影响连续段 [replaceFromSegNum..replaceToSegNum] → N 个新版分镜段，未改动段锁死自动顺延 + 双轨同步剧本/台词单 + 1秒硬质检）
    if (pathname === "/api/replace-segments" && req.method === "POST") {
      const {
        dramaId,
        docName,
        annId,
        replaceFromSegNum = 1,
        replaceToSegNum = 1,
        segments = [],
        bridgePlan = null,
        fullScriptMarkdown = "",
      } = await readJsonBody(req);
      if (!docName || !Array.isArray(segments) || !segments.length) {
        sendJson(res, 400, { ok: false, error: "参数不足：需要 docName 与至少 1 个新版分镜段 segments" });
        return;
      }
      if (segments.some((seg) => !Array.isArray(seg?.shots) || !seg.shots.length)) {
        sendJson(res, 400, { ok: false, error: "每个新版分镜段都必须包含至少 1 条 shots" });
        return;
      }
      const wsCur = getWs();
      const sbPath = path.join(wsCur.storyboardDir, path.basename(docName));
      if (!fs.existsSync(sbPath)) {
        sendJson(res, 404, { ok: false, error: `找不到分镜文件: ${docName}` });
        return;
      }

      const draft = dramaId ? loadDraft(dramaId) : null;
      if (draft && annId) {
        const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
        if (hitAnn?.aiResponse?.segOpAppliedAt) {
          sendJson(res, 200, { ok: true, alreadyApplied: true, draft });
          return;
        }
      }

      try {
        await createContentSnapshot(dramaId, docName, `多段联动重排第${replaceFromSegNum}~${replaceToSegNum}段前自动备份`);
      } catch {}

      const pad2 = (n) => String(n).padStart(2, "0");
      const sbText = fs.readFileSync(sbPath, "utf8");
      const parts = sbText.split(/(?=\n##\s+第\d+集)/);
      const docHeader = parts[0] || "";
      const segBlocks = parts.slice(1);
      // Separate trailing non-segment summary section (e.g. "## 五类新增资产独立代码块汇总") if attached to last block
      let trailingAssetSection = "";
      if (segBlocks.length) {
        const lastIdx = segBlocks.length - 1;
        const trailM = segBlocks[lastIdx].match(/(\n##\s+(?:五类新增资产|新增资产)[\s\S]*)$/);
        if (trailM) {
          trailingAssetSection = trailM[1];
          segBlocks[lastIdx] = segBlocks[lastIdx].slice(0, trailM.index);
        }
      }

      const totalExisting = segBlocks.length;
      const fromNum = Math.max(1, Math.min(totalExisting, Number(replaceFromSegNum) || 1));
      const toNum = Math.max(fromNum, Math.min(totalExisting, Number(replaceToSegNum) || fromNum));
      const oldSpan = toNum - fromNum + 1;
      const newSpan = segments.length;
      const delta = newSpan - oldSpan;

      const epNumMatch = (segBlocks[0] || docHeader).match(/第\s*(\d+)\s*集/);
      const epNum = epNumMatch ? Number(epNumMatch[1]) : 1;
      const styleBlockMatch = (segBlocks[0] || "").match(/(全局核心要求复核确认：[\s\S]*?)(?=\n【画幅比例】)/);
      const inheritedStyle = styleBlockMatch
        ? styleBlockMatch[1].trim()
        : "全局核心要求复核确认：\n【画面风格】顶级影视高定写实美学，16:9 电影宽银幕，严禁死黑糊暗、严禁画外字幕与 BGM：";
      const negPromptMatch = (segBlocks[0] || "").match(/(【负面提示】[^\n]*)/);
      const inheritedNeg = negPromptMatch
        ? negPromptMatch[1]
        : "【负面提示】2D扁平纸片人、CG建模塑料脸、暗黑死黑糊暗、画外附加台词字幕、平台水印、背景音乐、环境杂音。";

      const newBlocks = [];
      const newSegMeta = [];
      for (let idxSeg = 0; idxSeg < segments.length; idxSeg++) {
        const segment = segments[idxSeg] || {};
        const segNo = fromNum + idxSeg;
        const shots = segment.shots || [];
        const shotDurs = shots.map((s) => Math.max(0.8, Number(s.duration) || 3.0));
        const newSegTotal = Number(shotDurs.reduce((a, b) => a + b, 0).toFixed(1));
        const newSegTotalStr = String(newSegTotal).replace(/\.0$/, "");
        const formattedShots = shots.map((s, idx) => {
          const dStr = shotDurs[idx].toFixed(1);
          const title = String(s.title || `新镜${idx + 1}`).trim();
          const cam = String(s.camera || "中景 ⇒ 缓慢推进").trim();
          const act = stripSubSecondTimecodes(s.action || "");
          const vfx = String(s.vfx || s.effect || "无特效与碰撞").trim();
          const react = String(s.reaction || "无").trim();
          const env = String(s.env || s.envFeedback || "柔和自然光影层次通透").trim();
          const sfx = String(s.sfx || "自然环境微响").trim();
          const dlg = String(s.dialogue || "无对白").trim() || "无对白";
          const infoLine = s.infoAudio ? `【信息音频】：${String(s.infoAudio).trim()}` : "";
          const lines = [
            `[镜头${idx + 1}] ${dStr}s | ${title} | ${cam}`,
            `【极速动势与拆招与肢体表演】：${act}`,
            `【锚定特效与碰撞】：${vfx}`,
            `【受击反馈与对手反应】：${react}`,
            `【环境反馈】：${env}`,
            `【音效】：${sfx}`,
          ];
          if (infoLine) lines.push(infoLine);
          lines.push(`【台词】：${dlg}`);
          return lines.join("\n");
        });

        const voiceLines =
          Array.isArray(segment.voiceAnchors) && segment.voiceAnchors.length
            ? segment.voiceAnchors.map((v) => (String(v).startsWith("-") ? String(v) : `- ${v}`)).join("\n")
            : `- ${segment.characters || "主角"}（保持全集统一音色与气质锚点）`;
        const prevRefNum = pad2(Math.max(0, segNo - 1));
        const prevTrans =
          segment.prevTransition ||
          (segNo === 1 ? "全集全新开篇冷开场：先立高概念钩子，顺滑切入后续正片。" : `承接第${prevRefNum}段尾镜自然转入。`);
        const sumExpr = shotDurs.map((d) => d.toFixed(1)).join(" + ");
        const isInt = Math.abs(newSegTotal - Math.round(newSegTotal)) < 0.05;
        const inRange = newSegTotal >= 15 && newSegTotal <= 45;

        const blockStr = [
          `\n## 第${epNum}集 · 第${pad2(segNo)}段（${newSegTotalStr}秒）`,
          ``,
          `场景：${segment.scene || "待定场景"}`,
          `场景布局：${segment.sceneLayout || segment.scene || "保持全集统一视觉美学与高定写实质感"}`,
          `人物：${segment.characters || "无"}`,
          `人物状态：${segment.characterState || "保持与本集绑定资产一致"}`,
          `道具：${segment.props || "无"}`,
          ``,
          "```text",
          inheritedStyle,
          ``,
          `【画幅比例】16:9电影宽银幕 | 【总时长】${newSegTotalStr}秒（共${shots.length}镜）`,
          `←承上${prevRefNum}段末镜：${prevTrans}`,
          `【统一时间与光影锚点】`,
          `${segment.lightingAnchor || "保持自然电影光影层次，暗部通透绝不糊黑"}`,
          `【出场角色与音色锚点】`,
          voiceLines,
          ``,
          `【镜头脚本序列】：`,
          formattedShots.join("\n\n"),
          ``,
          inheritedNeg,
          "```",
          ``,
          `**【本段节奏设计原因】** ${segment.paceReason || "按导演最新节奏与呈现意图重排本段结构，保持前因后果完整、防漂移并无缝衔接相邻段。"}`,
          ``,
          "```text",
          `【时长核算计算器】`,
          `逐镜累加：${sumExpr} = ${newSegTotalStr} 秒`,
          `总镜数核验：共 ${shots.length} 镜（表头标注：共${shots.length}镜）✅`,
          `时长区间核验：${newSegTotalStr} 秒（15～45秒弹性安全区间${isInt ? "，整数秒达标" : "，自然顺延·待终审收整"}）${inRange ? "✅" : "⚠️"}`,
          "```",
          ``,
          `---`,
          ``,
        ].join("\n");

        newBlocks.push(blockStr);
        newSegMeta.push({ segNo, totalStr: newSegTotalStr, shotCount: shots.length, segment });
      }

      const finalSegBlocks = [];
      for (const blk of segBlocks) {
        const m = blk.match(/^(\n?##\s+第\d+集\s*·\s*第)0*(\d+)(段)/);
        const oldNum = m ? Number(m[2]) : 0;
        if (oldNum < fromNum) {
          finalSegBlocks.push(blk);
        } else if (oldNum === fromNum) {
          finalSegBlocks.push(...newBlocks);
        } else if (oldNum > toNum) {
          const nextNum = oldNum + delta;
          let shifted = blk.replace(/^(\n?##\s+第\d+集\s*·\s*第)0*\d+(段)/, `$1${pad2(nextNum)}$2`);
          if (oldNum === toNum + 1 && (bridgePlan?.nextSegBridgeClean || bridgePlan?.nextSegBridgeNote)) {
            const cleanBridge = String(bridgePlan.nextSegBridgeClean || bridgePlan.nextSegBridgeNote || "")
              .replace(/需提醒导演[：:][\s\S]*$/m, "")
              .replace(/\s+/g, " ")
              .trim();
            if (cleanBridge) {
              shifted = shifted.replace(/(←承上)0*\d+(段末镜：)[^\n]*/, `$1${pad2(fromNum + newSpan - 1)}$2${cleanBridge}`);
            } else {
              shifted = shifted.replace(/(←承上)0*\d+(段末镜：)/, `$1${pad2(fromNum + newSpan - 1)}$2`);
            }
          } else {
            shifted = shifted.replace(/(←承上)0*(\d+)(段末镜：)/, (f, p1, nStr, p3) => {
              const prevN = Number(nStr);
              return prevN >= toNum ? `${p1}${pad2(Math.max(1, prevN + delta))}${p3}` : f;
            });
          }
          finalSegBlocks.push(shifted);
        }
      }

      const nextSbFull = recalcEpisodeHeader(docHeader + finalSegBlocks.join("") + trailingAssetSection);
      fs.writeFileSync(sbPath, nextSbFull, "utf8");

      // Dual-track sync: 02_拆段大纲/第XX集_分集剧本.md + 第XX集_台词审校单.md
      let scriptSynced = false;
      const ctxMap = buildWorkspaceContextMap(wsCur, docName);
      if (ctxMap.scriptFile && fs.existsSync(ctxMap.scriptFile)) {
        try {
          if (typeof fullScriptMarkdown === "string" && fullScriptMarkdown.trim().length > 80) {
            fs.writeFileSync(ctxMap.scriptFile, fullScriptMarkdown.trim() + "\n", "utf8");
            scriptSynced = true;
          } else {
            let scText = fs.readFileSync(ctxMap.scriptFile, "utf8");
            // Remove old outline rows & script sections in [fromNum..toNum], shift > toNum by delta, insert new ones
            if (delta !== 0) {
              const order = [];
              for (let k = toNum + 1; k <= totalExisting; k++) order.push(k);
              if (delta > 0) order.reverse();
              for (const k of order) {
                const nk = k + delta;
                scText = scText.replace(new RegExp(`(###\\s+第\\s*)0*${k}(\\s*段)`, "g"), `$1${pad2(nk)}$2`);
                scText = scText.replace(new RegExp(`(\\|\\s*第)0*${k}(段\\s*\\|)`, "g"), `$1${pad2(nk)}$2`);
              }
            }
            // Strip replaced outline rows & replaced script sections
            for (let k = fromNum; k <= toNum; k++) {
              scText = scText.replace(new RegExp(`^\\|\\s*第0*${k}段\\s*\\|[^\\n]*\\n?`, "gm"), "");
              scText = scText.replace(
                new RegExp(`(^|\\n)###\\s+第\\s*0*${k}\\s*段[^\\n]*\\n[\\s\\S]*?(?=\\n---\\n|\\n###\\s+第\\s*\\d+\\s*段|\\n##\\s+|$)`),
                "$1"
              );
            }
            const newRows = newSegMeta
              .map(
                ({ segNo, totalStr, shotCount, segment }) =>
                  `| 第${pad2(segNo)}段 | ${totalStr}秒 | ${shotCount}镜 | ${segment.scene || "新场景"} | ${segment.outlineRow?.coreEvent || segment.title || "重排情节"} | ${segment.outlineRow?.transition || "顺滑衔接下一段"} |`
              )
              .join("\n");
            const nextAnchorRowNum = toNum + 1 + delta;
            const nextRowRe = new RegExp(`(^\\|\\s*第0*${nextAnchorRowNum}段\\s*\\|)`, "m");
            if (nextRowRe.test(scText)) {
              scText = scText.replace(nextRowRe, `${newRows}\n$1`);
            }

            const newScriptSecs = newSegMeta
              .map(({ segNo, totalStr, segment }) => {
                const segTitle = segment.title || `第${pad2(segNo)}段`;
                const rawBody = (
                  segment.scriptText ||
                  `【人物：${segment.characters || "主角"}】\n` +
                    (segment.shots || [])
                      .map((s) => (s.dialogue && s.dialogue !== "无对白" ? s.dialogue : s.action))
                      .filter(Boolean)
                      .join("\n\n")
                )
                  .trim()
                  .replace(/^#{2,4}\s+[^\n]*\n+/, "");
                return `### 第${pad2(segNo)}段 · ${segTitle}（${totalStr}秒）\n${rawBody}\n\n---\n\n`;
              })
              .join("");
            const nextSecRe = new RegExp(`(^###\\s+第\\s*0*${nextAnchorRowNum}\\s*段)`, "m");
            if (nextSecRe.test(scText)) {
              scText = scText.replace(nextSecRe, `${newScriptSecs}$1`);
            } else {
              scText = scText.replace(/(^##\s+四、[^\n]*\n+)/m, `$1${newScriptSecs}`);
            }

            const allNewSegs = [...nextSbFull.matchAll(/^##\s+第\d+集\s*·\s*第0*\d+段（(\d+(?:\.\d+)?)秒）/gm)];
            const sumAllSec = Math.round(allNewSegs.reduce((a, x) => a + (Number(x[1]) || 0), 0));
            scText = scText.replace(
              /(>\s*\*\*全集规模\*\*[：:]\s*全集\s*)\d+(\s*段\s*·\s*(?:预估)?总时长\s*)\d+(?:\.\d+)?(\s*秒)/,
              `$1${allNewSegs.length}$2${sumAllSec}$3`
            );
            fs.writeFileSync(ctxMap.scriptFile, scText, "utf8");
            scriptSynced = true;
          }
        } catch {}
      }
      await syncStoryboardBackToScript(wsCur, sbPath, null);
      const sbValidation = await runQuickValidator("validate_storyboard.py", sbPath, wsCur);

      let moyuwanWarning = false;
      let docPrefix = "";
      try {
        const dramaNow = await loadDramaData(dramaId);
        const docVids = (dramaNow.videos || []).filter((v) => v.docName === docName);
        moyuwanWarning = docVids.some((v) => (v.moyuwanVideos || []).length > 0);
        const sampleVid = docVids.find((v) => typeof v.id === "string" && /:\d+$/.test(v.id));
        if (sampleVid) docPrefix = sampleVid.id.replace(/:\d+$/, "");
      } catch {}

      const firstNewVideoId = docPrefix ? `${docPrefix}:${pad2(fromNum)}` : "";
      if (draft) {
        if (docPrefix) {
          const oldSegSt = draft.segmentState || {};
          const nextSegSt = {};
          for (const [k, val] of Object.entries(oldSegSt)) {
            if (!k.startsWith(`${docPrefix}:`)) {
              nextSegSt[k] = val;
              continue;
            }
            const m = k.slice(docPrefix.length + 1).match(/^0*(\d+)$/);
            if (!m) {
              nextSegSt[k] = val;
              continue;
            }
            const oldN = Number(m[1]);
            if (oldN < fromNum) {
              nextSegSt[k] = val;
            } else if (oldN > toNum) {
              nextSegSt[`${docPrefix}:${pad2(oldN + delta)}`] = val;
            }
          }
          for (const { segNo } of newSegMeta) {
            nextSegSt[`${docPrefix}:${pad2(segNo)}`] = {
              status: "待出分镜图",
              shotImages: {},
              shotImageHashes: {},
              shotDurationOverrides: {},
              lockedShots: [],
              aiShotOverrides: {},
              invalidatedShots: {},
              upstreamChanged: false,
              directorVision: "",
            };
          }
          draft.segmentState = nextSegSt;

          for (const a of draft.annotations || []) {
            if (typeof a.videoId !== "string" || !a.videoId.startsWith(`${docPrefix}:`)) continue;
            const m = a.videoId.slice(docPrefix.length + 1).match(/^0*(\d+)$/);
            if (!m) continue;
            const oldN = Number(m[1]);
            if (a.id === annId) {
              a.videoId = firstNewVideoId;
              if (a.passiveContext) {
                a.passiveContext.segNum = fromNum;
                a.passiveContext.segTitle = `第${pad2(fromNum)}段`;
              }
            } else if (oldN > toNum && delta !== 0) {
              const nn = oldN + delta;
              a.videoId = `${docPrefix}:${pad2(nn)}`;
              if (a.passiveContext && Number(a.passiveContext.segNum) === oldN) {
                a.passiveContext.segNum = nn;
                a.passiveContext.segTitle = `第${pad2(nn)}段`;
              }
            }
          }
          for (const p of draft.positives || []) {
            if (typeof p.videoId !== "string" || !p.videoId.startsWith(`${docPrefix}:`)) continue;
            const m = p.videoId.slice(docPrefix.length + 1).match(/^0*(\d+)$/);
            if (m && Number(m[1]) > toNum && delta !== 0) {
              p.videoId = `${docPrefix}:${pad2(Number(m[1]) + delta)}`;
            }
          }
        }
        if (annId) {
          const nowIso = new Date().toISOString();
          const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
          if (hitAnn) {
            if (!hitAnn.aiResponse) hitAnn.aiResponse = {};
            hitAnn.aiResponse.status = "approved";
            hitAnn.aiResponse.segOpAppliedAt = nowIso;
            hitAnn.aiStatus = "done";
          }
        }
        saveDraft(dramaId, draft);
      }

      sendJson(res, 200, {
        ok: true,
        replacedRange: [fromNum, toNum],
        newSegNums: newSegMeta.map((x) => x.segNo),
        delta,
        firstNewVideoId,
        totalSegments: finalSegBlocks.length,
        scriptSynced,
        moyuwanWarning,
        validation: sbValidation,
        draft,
      });
      return;
    }

    // v2.4.4: 🗑️ 整集删除指定段落（双轨同步移除 03_分镜成品 + 02_拆段大纲 并顺延后续段号）
    if (pathname === "/api/delete-segment" && req.method === "POST") {
      const { dramaId, docName, annId, targetSegNum } = await readJsonBody(req);
      const delNum = Number(targetSegNum);
      if (!docName || !delNum) {
        sendJson(res, 400, { ok: false, error: "参数不足：需要 docName 与 targetSegNum" });
        return;
      }
      const sbPath = path.join(getWs().storyboardDir, path.basename(docName));
      if (!fs.existsSync(sbPath)) {
        sendJson(res, 404, { ok: false, error: `找不到分镜文件: ${docName}` });
        return;
      }

      const draft = dramaId ? loadDraft(dramaId) : null;
      if (draft && annId) {
        const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
        if (hitAnn?.aiResponse?.segOpAppliedAt) {
          sendJson(res, 200, { ok: true, alreadyApplied: true, draft });
          return;
        }
      }

      const sbText = fs.readFileSync(sbPath, "utf8");
      const parts = sbText.split(/(?=\n##\s+第\d+集)/);
      const docHeader = parts[0] || "";
      const segBlocks = parts.slice(1);
      if (segBlocks.length <= 1) {
        sendJson(res, 400, { ok: false, error: "本集仅剩 1 段，不能删除最后一段" });
        return;
      }

      try {
        await createContentSnapshot(dramaId, docName, `删除第${delNum}段前自动备份`);
      } catch {}

      const pad2 = (n) => String(n).padStart(2, "0");
      let found = false;
      const keptBlocks = [];
      for (const blk of segBlocks) {
        const m = blk.match(/^(\n?##\s+第\d+集\s*·\s*第)0*(\d+)(段)/);
        const n = m ? Number(m[2]) : 0;
        if (n === delNum) {
          found = true;
          continue;
        }
        if (n > delNum) {
          let shifted = blk.replace(/^(\n?##\s+第\d+集\s*·\s*第)0*\d+(段)/, `$1${pad2(n - 1)}$2`);
          shifted = shifted.replace(/(←承上)0*(\d+)(段末镜：)/, (f, p1, nStr, p3) => {
            const prevN = Number(nStr);
            return prevN >= delNum ? `${p1}${pad2(Math.max(0, prevN - 1))}${p3}` : f;
          });
          keptBlocks.push(shifted);
        } else {
          keptBlocks.push(blk);
        }
      }
      if (!found) {
        sendJson(res, 404, { ok: false, error: `未找到第${delNum}段` });
        return;
      }

      const nextSbFull = recalcEpisodeHeader(docHeader + keptBlocks.join(""));
      fs.writeFileSync(sbPath, nextSbFull, "utf8");

      // Sync removal in 02_拆段大纲
      let scriptSynced = false;
      const ctxMap = buildWorkspaceContextMap(getWs(), docName);
      if (ctxMap.scriptFile && fs.existsSync(ctxMap.scriptFile)) {
        try {
          let scText = fs.readFileSync(ctxMap.scriptFile, "utf8");
          scText = scText.replace(new RegExp(`^\\|\\s*第0*${delNum}段\\s*\\|[^\\n]*\\n?`, "m"), "");
          scText = scText.replace(new RegExp(`(^|\\n)###\\s+第\\s*0*${delNum}\\s*段[^\\n]*\\n[\\s\\S]*?(?=\\n###\\s+第\\s*\\d+\\s*段|\\n##\\s+|$)`), "$1");
          for (let k = delNum + 1; k <= segBlocks.length; k++) {
            scText = scText.replace(new RegExp(`(###\\s+第\\s*)0*${k}(\\s*段)`, "g"), `$1${pad2(k - 1)}$2`);
            scText = scText.replace(new RegExp(`(\\|\\s*第)0*${k}(段\\s*\\|)`, "g"), `$1${pad2(k - 1)}$2`);
          }
          const allNewSegs = [...nextSbFull.matchAll(/^##\s+第\d+集\s*·\s*第0*\d+段（(\d+(?:\.\d+)?)秒）/gm)];
          const allNewShots = [...nextSbFull.matchAll(/^\[镜头\d+\]\s*\d+(?:\.\d+)?\s*(?:秒|s)/gim)];
          const sumAllSec = Math.round(allNewSegs.reduce((a, x) => a + (Number(x[1]) || 0), 0));
          const minStr = `${Math.floor(sumAllSec / 60)} 分 ${sumAllSec % 60} 秒`;
          scText = scText.replace(
            /(>\s*\*\*全集规模\*\*[：:]\s*)\d+(\s*段\s*·\s*)\d+(\s*镜\s*·\s*)\d+(\s*秒)[^\n]*/,
            `$1${allNewSegs.length}$2${allNewShots.length}$3${sumAllSec}$4（约 ${minStr}）`
          );
          fs.writeFileSync(ctxMap.scriptFile, scText, "utf8");
          scriptSynced = true;
        } catch {}
      }

      // 核心防串图修复：删段后同步将 draft.segmentState / annotations / positives 的段号键向前 -1 平移
      let docPrefix = "";
      try {
        const dramaNow = dramaId ? await loadDramaData(dramaId) : null;
        const sampleVid = (dramaNow?.videos || []).find((v) => v.docName === docName && typeof v.id === "string" && /:\d+$/.test(v.id));
        if (sampleVid) docPrefix = sampleVid.id.replace(/:\d+$/, "");
      } catch {}

      if (draft) {
        if (docPrefix) {
          const segSt = draft.segmentState || {};
          delete segSt[`${docPrefix}:${pad2(delNum)}`];
          const segEntries = Object.keys(segSt)
            .map((k) => {
              const m = k.startsWith(`${docPrefix}:`) ? k.slice(docPrefix.length + 1).match(/^0*(\d+)$/) : null;
              return m ? { key: k, num: Number(m[1]) } : null;
            })
            .filter((x) => x && x.num > delNum)
            .sort((a, b) => a.num - b.num);
          for (const item of segEntries) {
            const newKey = `${docPrefix}:${pad2(item.num - 1)}`;
            segSt[newKey] = segSt[item.key];
            delete segSt[item.key];
          }
          draft.segmentState = segSt;

          for (const a of draft.annotations || []) {
            if (typeof a.videoId !== "string" || !a.videoId.startsWith(`${docPrefix}:`)) continue;
            const m = a.videoId.slice(docPrefix.length + 1).match(/^0*(\d+)$/);
            if (m && Number(m[1]) > delNum) {
              const nextN = Number(m[1]) - 1;
              a.videoId = `${docPrefix}:${pad2(nextN)}`;
              if (a.passiveContext && Number(a.passiveContext.segNum) > delNum) {
                a.passiveContext.segNum = nextN;
                a.passiveContext.segTitle = `第${pad2(nextN)}段`;
              }
            }
          }
          for (const p of draft.positives || []) {
            if (typeof p.videoId !== "string" || !p.videoId.startsWith(`${docPrefix}:`)) continue;
            const m = p.videoId.slice(docPrefix.length + 1).match(/^0*(\d+)$/);
            if (m && Number(m[1]) > delNum) {
              p.videoId = `${docPrefix}:${pad2(Number(m[1]) - 1)}`;
            }
          }
        }
        if (annId) {
          const nowIso = new Date().toISOString();
          const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
          if (hitAnn) {
            if (!hitAnn.aiResponse) hitAnn.aiResponse = {};
            hitAnn.aiResponse.status = "approved";
            hitAnn.aiResponse.segOpAppliedAt = nowIso;
            hitAnn.aiStatus = "done";
          }
        }
        saveDraft(dramaId, draft);
      }

      sendJson(res, 200, { ok: true, deletedSegNum: delNum, totalSegments: keptBlocks.length, scriptSynced, draft });
      return;
    }

    // v2.4.6: 📜 上游剧本重构定稿落盘（大影响改动：先定剧本，标记受影响段待按定稿剧本推平重排分镜）
    if (pathname === "/api/apply-script-rewrite" && req.method === "POST") {
      const { dramaId, docName, annId, scriptRewrite = {} } = await readJsonBody(req);
      if (!docName) {
        sendJson(res, 400, { ok: false, error: "参数不足：需要 docName" });
        return;
      }
      const ctxMap = buildWorkspaceContextMap(getWs(), docName);
      if (!ctxMap.scriptFile || !fs.existsSync(ctxMap.scriptFile)) {
        sendJson(res, 404, { ok: false, error: "找不到本集对应的 02_拆段大纲 剧本文件" });
        return;
      }

      const draft = dramaId ? loadDraft(dramaId) : null;
      if (draft && annId) {
        const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
        if (hitAnn?.aiResponse?.scriptRewriteAppliedAt) {
          sendJson(res, 200, { ok: true, alreadyApplied: true, scriptFileName: path.basename(ctxMap.scriptFile), draft });
          return;
        }
      }

      try {
        await createContentSnapshot(dramaId, docName, "上游剧本重构定稿前自动备份");
      } catch {}

      let nextScriptText = "";
      if (typeof scriptRewrite.fullScriptMarkdown === "string" && scriptRewrite.fullScriptMarkdown.trim().length > 40) {
        nextScriptText = scriptRewrite.fullScriptMarkdown.trim() + "\n";
      } else if (Array.isArray(scriptRewrite.scriptSections) && scriptRewrite.scriptSections.length) {
        let scText = fs.readFileSync(ctxMap.scriptFile, "utf8");
        const pad2 = (n) => String(n).padStart(2, "0");
        for (const sec of scriptRewrite.scriptSections) {
          const sNum = Number(sec.segNum || 0);
          if (!sNum || !sec.body) continue;
          const cleanBody = String(sec.body).trim().replace(/^#{2,4}\s+[^\n]*\n+/, "");
          const titleLine = sec.heading || `### 第${pad2(sNum)}段 · ${sec.title || `第${pad2(sNum)}段`}`;
          const reSec = new RegExp(`(^|\\n)###\\s+第\\s*0*${sNum}\\s*段[^\\n]*\\n[\\s\\S]*?(?=\\n---\\n|\\n###\\s+第\\s*\\d+\\s*段|\\n##\\s+|$)`);
          if (reSec.test(scText)) {
            scText = scText.replace(reSec, (_, lead) => `${lead}${titleLine}\n${cleanBody}\n`);
          }
        }
        nextScriptText = scText;
      } else {
        sendJson(res, 400, { ok: false, error: "scriptRewrite 缺少 fullScriptMarkdown 或 scriptSections" });
        return;
      }

      fs.writeFileSync(ctxMap.scriptFile, nextScriptText, "utf8");
      const wsCur = getWs();
      const scriptValidation = await runQuickValidator("validate_script.py", ctxMap.scriptFile, wsCur);

      const affectedSegNums = Array.isArray(scriptRewrite.affectedSegNums)
        ? scriptRewrite.affectedSegNums.map((n) => Number(n)).filter((n) => n > 0)
        : [];
      if (draft) {
        try {
          const dramaNow = dramaId ? await loadDramaData(dramaId) : null;
          const sampleVid = (dramaNow?.videos || []).find((v) => v.docName === docName && typeof v.id === "string" && /:\d+$/.test(v.id));
          const docPrefix = sampleVid ? sampleVid.id.replace(/:\d+$/, "") : "";
          if (docPrefix && affectedSegNums.length) {
            draft.segmentState = draft.segmentState || {};
            for (const n of affectedSegNums) {
              const key = `${docPrefix}:${String(n).padStart(2, "0")}`;
              draft.segmentState[key] = draft.segmentState[key] || {};
              draft.segmentState[key].upstreamChanged = true;
              draft.segmentState[key].status = "后台自动重排分镜中…";
              draft.segmentState[key].upstreamSourceTitle = scriptRewrite.summary || "上游剧本重构已定稿";
            }
          }
        } catch {}
        if (annId) {
          const nowIso = new Date().toISOString();
          const hitAnn = (draft.annotations || []).find((a) => a.id === annId);
          if (hitAnn) {
            if (!hitAnn.aiResponse) hitAnn.aiResponse = {};
            hitAnn.aiResponse.status = "approved";
            hitAnn.aiResponse.scriptRewriteAppliedAt = nowIso;
            hitAnn.aiStatus = "done";
          }
        }
        saveDraft(dramaId, draft);
      }

      // v2.5.0 方案 C 兜底：剧本落盘后不再停机干等，自动派活后台仅重排受影响分镜段 + 顺延段号 + 双质检
      let autoRebuildDispatched = false;
      const epM = String(docName || "").match(/第\s*0*(\d+)\s*集/);
      const epNum = epM ? Number(epM[1]) : 1;
      const epStr = String(epNum).padStart(2, "0");
      const affTxt = affectedSegNums.length ? affectedSegNums.map((n) => `第${String(n).padStart(2, "0")}段`).join("、") : "受影响段";
      const rebuildPrompt = [
        `【方案 C 自动接力 · 仅重排受影响分镜】导演已拍板更新 \`${ctxMap.scriptFile}\`（摘要：${scriptRewrite.summary || "结构重排"}）。`,
        `请立刻在后台一步完成分镜同步，不要让导演再手动点定稿：`,
        `1. 先读磁盘最新剧本 \`${ctxMap.scriptFile}\` 与现行分镜 \`${path.join(wsCur.storyboardDir, path.basename(docName))}\`；若 \`validate_script.py\` 有任何 Error/超24字长句先顺手修平；`,
        `2. 锁死未改动段落一字不动，仅按最新剧本重排受影响段（${affTxt}，跨场景严守 ≤32s 防漂移、关键大字配信息音频防乱码），并自动顺延后续段号与更新 \`02_拆段大纲/第${epStr}集_台词审校单.md\`；`,
        `3. 实跑 \`validate_storyboard.py\` + \`check_continuity.py --workspace "${wsCur.root}" ${epNum} ${epNum}\` 确认 0 Error，写完落盘后审片台 SSE 会自动热刷新展示新版分镜。`,
      ].join("\n");

      try {
        if (isControllerListening(wsCur)) {
          enqueueGateEvent(wsCur, {
            type: "script_locked",
            fileName: docName,
            epNum,
            note: `方案C自动接力重排 ${affTxt}`,
            nextStep: `仅重排受影响段(${affTxt})分镜 → 顺延段号 → 双脚本 0 Error`,
            prompt: rebuildPrompt,
          });
          autoRebuildDispatched = true;
        } else {
          const cfg = resolveAntigravityConfig();
          if (cfg.lsAddress && cfg.csrfToken) {
            const payload = {
              title: `🎬自动重排分镜 · 第${epStr}集 (${affTxt})`,
              model: "pro",
              tags: ["review-studio", safeId(wsCur.id || "default")],
              prompt: [{ text: rebuildPrompt }],
            };
            if (cfg.projectId) payload.projectId = cfg.projectId;
            const resp = await fetch(`http://${cfg.lsAddress}/product.v1.ConversationService/CreateConversation`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Connect-Protocol-Version": "1",
                "x-antigravity-csrf-token": cfg.csrfToken,
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(10_000),
            });
            const json = await resp.json().catch(() => ({}));
            if (resp.ok && json?.conversation?.id) autoRebuildDispatched = true;
          }
        }
        if (autoRebuildDispatched && dramaId) {
          saveAiStatus(dramaId, {
            state: "running",
            stage: `📜 剧本已落盘，后台正自动重排受影响分镜（${affTxt}），完成后自动刷新…`,
          });
        }
      } catch {}

      sendJson(res, 200, {
        ok: true,
        scriptFileName: path.basename(ctxMap.scriptFile),
        affectedSegNums,
        scriptValidation,
        autoRebuildDispatched,
        draft,
      });
      return;
    }

    // Neural Multi-Character TTS API (edge-tts with disk caching)
    if (pathname === "/api/tts/voices" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        available: Boolean(getEdgeTtsBin()),
        voices: NEURAL_VOICES,
      });
      return;
    }

    if (pathname === "/api/tts/synthesize" && req.method === "POST") {
      const { text = "", speaker = "", tone = "", voiceOverride = "", rateOverride = "", pitchOverride = "" } = await readJsonBody(req);
      const spec = resolveNeuralVoice(speaker, tone, voiceOverride, rateOverride, pitchOverride);
      try {
        const result = await synthesizeEdgeTts({ text, ...spec });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || "合成失败" });
      }
      return;
    }

    if (pathname === "/api/tts/prefetch-segment" && req.method === "POST") {
      const { lines = [] } = await readJsonBody(req);
      const results = {};
      const queue = [...lines];
      const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
        while (queue.length) {
          const item = queue.shift();
          if (!item?.text) continue;
          const spec = resolveNeuralVoice(item.speaker, item.tone, item.voiceOverride, item.rateOverride, item.pitchOverride);
          try {
            const r = await synthesizeEdgeTts({ text: item.text, ...spec });
            results[String(item.shotNo)] = r;
          } catch (err) {
            results[String(item.shotNo)] = { error: err?.message || "failed" };
          }
        }
      });
      await Promise.all(workers);
      sendJson(res, 200, { ok: true, count: Object.keys(results).length, results });
      return;
    }

    // AI Live Processing Status & Structured Response Pushback
    if (pathname.startsWith("/api/ai-status/") && req.method === "GET") {
      const dramaId = pathname.slice("/api/ai-status/".length);
      sendJson(res, 200, { ok: true, status: loadAiStatus(dramaId) });
      return;
    }

    if (pathname.startsWith("/api/ai-status/") && req.method === "POST") {
      const dramaId = pathname.slice("/api/ai-status/".length);
      const body = await readJsonBody(req);
      const saved = saveAiStatus(dramaId, body);
      emitWorkspaceEvent(getWs(), "ai-status-updated", { dramaId, status: saved });
      sendJson(res, 200, { ok: true, status: saved });
      return;
    }

    if (pathname.startsWith("/api/ai-response/") && req.method === "POST") {
      const dramaId = pathname.slice("/api/ai-response/".length);
      const body = await readJsonBody(req);
      const draft = loadDraft(dramaId);
      const responses = body.responses || {}; // { [annId]: aiResponseObj }
      const normalizeAiResp = (raw, ann) => {
        const orig = ann?.origSnapshot || {};
        const pc = raw.proposedChanges || {};
        const rawBa = raw.beforeAfter || {};
        const fmtDur = (d) => (d == null || d === "" ? "" : String(d).endsWith("s") ? String(d) : `${d}s`);
        const ba = {
          duration: rawBa.duration || (pc.duration != null ? [fmtDur(orig.duration ?? "?"), fmtDur(pc.duration)] : undefined),
          camera: rawBa.camera || (pc.camera ? [orig.camera || "—", pc.camera] : undefined),
          action: rawBa.action || (pc.action ? [orig.action || "—", pc.action] : undefined),
          vfx: rawBa.vfx || (pc.vfx ? [orig.vfx || "无特效与碰撞", pc.vfx] : undefined),
          reaction: rawBa.reaction || (pc.reaction ? [orig.reaction || "无", pc.reaction] : undefined),
          env: rawBa.env || (pc.env ? [orig.env || "—", pc.env] : undefined),
          sfx: rawBa.sfx || (pc.sfx ? [orig.sfx || "—", pc.sfx] : undefined),
          dialogue: rawBa.dialogue || (pc.dialogue ? [orig.dialogue || "无", pc.dialogue] : undefined),
        };
        const scriptImpact =
          raw.scriptImpact ||
          (pc.scriptDiff || pc.dialogue
            ? ann?.scriptScope === "rewrite_script_first"
              ? "full"
              : "micro"
            : ann?.scriptScope === "storyboard_only"
            ? "none"
            : "micro");
        const normalizeSplit = (spRaw) =>
          spRaw && typeof spRaw === "object" && Array.isArray(spRaw.shots) && spRaw.shots.length >= 2
            ? {
                targetShotNo: Number(spRaw.targetShotNo || ann?.shotNo || 1),
                reason: String(spRaw.reason || ""),
                shots: spRaw.shots.map((s) => ({
                  title: String(s.title || ""),
                  duration: Number(s.duration) || 2.2,
                  camera: String(s.camera || ""),
                  action: String(s.action || ""),
                  vfx: s.vfx ? String(s.vfx) : "",
                  reaction: s.reaction ? String(s.reaction) : "",
                  env: s.env ? String(s.env) : "",
                  sfx: s.sfx ? String(s.sfx) : "",
                  dialogue: String(s.dialogue || "无对白"),
                })),
              }
            : null;
        const buildBaForPlan = (planPc, planSplit, planRawBa) => {
          const p = planPc || {};
          const rb = planRawBa || {};
          const outBa = {
            duration: rb.duration || (p.duration != null ? [fmtDur(orig.duration ?? "?"), fmtDur(p.duration)] : undefined),
            camera: rb.camera || (p.camera ? [orig.camera || "—", p.camera] : undefined),
            action: rb.action || (p.action ? [orig.action || "—", p.action] : undefined),
            vfx: rb.vfx || (p.vfx ? [orig.vfx || "无特效与碰撞", p.vfx] : undefined),
            reaction: rb.reaction || (p.reaction ? [orig.reaction || "无", p.reaction] : undefined),
            env: rb.env || (p.env ? [orig.env || "—", p.env] : undefined),
            sfx: rb.sfx || (p.sfx ? [orig.sfx || "—", p.sfx] : undefined),
            dialogue: rb.dialogue || (p.dialogue ? [orig.dialogue || "无", p.dialogue] : undefined),
          };
          if (planSplit && !outBa.duration) {
            const sumDur = Number(planSplit.shots.reduce((acc, x) => acc + (Number(x.duration) || 0), 0).toFixed(1));
            outBa.duration = [fmtDur(orig.duration ?? "?"), `${sumDur}s（拆为${planSplit.shots.length}镜）`];
          }
          if (planSplit && !outBa.camera) {
            outBa.camera = [orig.camera || "—", planSplit.shots.map((x, idx) => `[${idx + 1}] ${x.camera}`).join(" / ")];
          }
          if (planSplit && !outBa.vfx && planSplit.shots.some((x) => x.vfx && x.vfx !== "无特效与碰撞")) {
            outBa.vfx = [orig.vfx || "无特效与碰撞", planSplit.shots.map((x, idx) => `[${idx + 1}] ${x.vfx || "无特效与碰撞"}`).join(" ｜ ")];
          }
          if (planSplit && !outBa.dialogue) {
            outBa.dialogue = [orig.dialogue || "无", planSplit.shots.map((x, idx) => `[${idx + 1}] ${x.dialogue}`).join(" ｜ ")];
          }
          return outBa;
        };

        const normVariants =
          Array.isArray(raw.variants) && raw.variants.length >= 2
            ? raw.variants.slice(0, 3).map((vr, idx) => {
                const vSplit = normalizeSplit(vr.splitShot);
                const vPc = vr.proposedChanges || {};
                const vBa = buildBaForPlan(vPc, vSplit, vr.beforeAfter);
                return {
                  id: String(vr.id || `v_${String.fromCharCode(65 + idx)}`),
                  label: String(vr.label || `方案${String.fromCharCode(65 + idx)}`),
                  diffSummary: String(vr.diffSummary || vr.summary || ""),
                  recommended: Boolean(vr.recommended || Number(raw.recommendedIdx ?? -1) === idx),
                  howToRealize: String(vr.howToRealize || raw.howToRealize || ""),
                  avoided: String(vr.avoided || raw.avoided || ""),
                  pacingBudget: String(vr.pacingBudget || raw.pacingBudget || ""),
                  scriptImpact: vr.scriptImpact || scriptImpact,
                  proposedChanges: vPc,
                  beforeAfter: vBa,
                  splitShot: vSplit,
                  shotOps: Array.isArray(vr.shotOps) && vr.shotOps.length ? vr.shotOps : null,
                  insertSegment: vr.insertSegment && typeof vr.insertSegment === "object" ? vr.insertSegment : null,
                  replaceSegments: vr.replaceSegments && typeof vr.replaceSegments === "object" ? vr.replaceSegments : null,
                  deleteSegment: vr.deleteSegment && typeof vr.deleteSegment === "object" ? vr.deleteSegment : null,
                  scriptRewrite: vr.scriptRewrite && typeof vr.scriptRewrite === "object" ? vr.scriptRewrite : null,
                  autoJudgment: vr.autoJudgment && typeof vr.autoJudgment === "object" ? vr.autoJudgment : null,
                  multiShotChanges: Array.isArray(vr.multiShotChanges) ? vr.multiShotChanges : [],
                  neighborPatch: vr.neighborPatch && typeof vr.neighborPatch === "object" ? vr.neighborPatch : null,
                  scriptPatch: vr.scriptPatch && typeof vr.scriptPatch === "object" ? vr.scriptPatch : null,
                  continuityCheck: vr.continuityCheck && typeof vr.continuityCheck === "object" ? vr.continuityCheck : null,
                };
              })
            : null;
        const recIdx = normVariants
          ? Math.max(
              0,
              Math.min(
                normVariants.length - 1,
                raw.recommendedIdx != null ? Number(raw.recommendedIdx) : Math.max(0, normVariants.findIndex((x) => x.recommended))
              )
            )
          : 0;
        const primaryVar = normVariants ? normVariants[recIdx] : null;
        const splitObj = normalizeSplit(raw.splitShot) || primaryVar?.splitShot || null;
        const shotOpsObj = Array.isArray(raw.shotOps) && raw.shotOps.length ? raw.shotOps : primaryVar?.shotOps || null;
        const insertSegObj =
          raw.insertSegment && typeof raw.insertSegment === "object" ? raw.insertSegment : primaryVar?.insertSegment || null;
        const replaceSegsObj =
          raw.replaceSegments && typeof raw.replaceSegments === "object" ? raw.replaceSegments : primaryVar?.replaceSegments || null;
        const deleteSegObj =
          raw.deleteSegment && typeof raw.deleteSegment === "object" ? raw.deleteSegment : primaryVar?.deleteSegment || null;
        const scriptRewriteObj =
          raw.scriptRewrite && typeof raw.scriptRewrite === "object" ? raw.scriptRewrite : primaryVar?.scriptRewrite || null;
        const autoJudgmentObj =
          raw.autoJudgment && typeof raw.autoJudgment === "object" ? raw.autoJudgment : primaryVar?.autoJudgment || null;
        const finalBa = buildBaForPlan(
          Object.keys(pc).length ? pc : primaryVar?.proposedChanges || {},
          splitObj,
          rawBa
        );
        const qualityWarnings = computeAiQualityWarnings({
          ...raw,
          splitShot: splitObj,
          shotOps: shotOpsObj,
          insertSegment: insertSegObj,
          replaceSegments: replaceSegsObj,
          variants: normVariants,
        });
        return {
          status: "proposed",
          updatedAt: new Date().toISOString(),
          ...raw,
          understoodIntent: raw.understoodIntent || raw.echoUnderstanding || raw.summary || "",
          visualDiagnosis: raw.visualDiagnosis || raw.imageCheck || "",
          howToRealize: raw.howToRealize || primaryVar?.howToRealize || [raw.rootCause, pc.scriptDiff].filter(Boolean).join("；") || "",
          avoided: raw.avoided || raw.preserved || primaryVar?.avoided || "",
          contextAudit: raw.contextAudit && typeof raw.contextAudit === "object" ? raw.contextAudit : null,
          autoJudgment: autoJudgmentObj,
          pacingBudget: typeof raw.pacingBudget === "string" && raw.pacingBudget ? raw.pacingBudget : primaryVar?.pacingBudget || "",
          qualityWarnings,
          scriptImpact: primaryVar?.scriptImpact || scriptImpact,
          beforeAfter: finalBa,
          splitShot: splitObj,
          shotOps: shotOpsObj,
          insertSegment: insertSegObj,
          replaceSegments: replaceSegsObj,
          deleteSegment: deleteSegObj,
          scriptRewrite: scriptRewriteObj,
          multiShotChanges:
            Array.isArray(raw.multiShotChanges) && raw.multiShotChanges.length
              ? raw.multiShotChanges
              : primaryVar?.multiShotChanges || [],
          variants: normVariants,
          recommendedIdx: recIdx,
          selectedVariantIdx: recIdx,
          scriptPatch: raw.scriptPatch && typeof raw.scriptPatch === "object" ? raw.scriptPatch : primaryVar?.scriptPatch || null,
          continuityCheck:
            raw.continuityCheck && typeof raw.continuityCheck === "object" ? raw.continuityCheck : primaryVar?.continuityCheck || null,
          neighborPatch: raw.neighborPatch && typeof raw.neighborPatch === "object" ? raw.neighborPatch : primaryVar?.neighborPatch || null,
        };
      };
      for (const a of draft.annotations || []) {
        if (responses[a.id]) {
          a.aiResponse = normalizeAiResp(responses[a.id], a);
          a.aiStatus = "done";
        }
      }
      // Optional audit-generated fix annotations (e.g. from ✅ 整集改后总检):
      // Creates clickable ✨待验 cards directly on the timeline without overwriting formal files.
      if (Array.isArray(body.newAnnotations) && body.newAnnotations.length) {
        if (!Array.isArray(draft.annotations)) draft.annotations = [];
        let dramaForSnap = null;
        try {
          dramaForSnap = await loadDramaData(dramaId);
        } catch {}
        const vidMap = new Map((dramaForSnap?.videos || []).map((v) => [v.id, v]));
        for (let idx = 0; idx < body.newAnnotations.length; idx++) {
          const item = body.newAnnotations[idx];
          if (!item || typeof item !== "object" || !item.videoId) continue;
          const v = vidMap.get(item.videoId);
          const shotNo = Number(item.shotNo || 1);
          const shotObj = (v?.shots || []).find((s) => Number(s.shotNo) === shotNo);
          const origSnap =
            item.origSnapshot && typeof item.origSnapshot === "object"
              ? item.origSnapshot
              : shotObj
              ? {
                  duration: shotObj.duration ?? 2.2,
                  camera: shotObj.camera || "",
                  action: shotObj.action || "",
                  vfx: shotObj.vfx || "无特效与碰撞",
                  reaction: shotObj.reaction || "",
                  env: shotObj.env || "",
                  sfx: shotObj.sfx || "",
                  dialogue: shotObj.dialogue || "无对白",
                }
              : {};
          const segNum = Number(item.targetSegNum || v?.segNum || 0);
          const docShort = String(v?.docName || "").replace(/\.md$/i, "");
          const annId = String(item.id || `ann_audit_${Date.now()}_${idx}`);
          const existing = draft.annotations.find((x) => x.id === annId);
          const auditKind = item.auditKind === "upgrade" ? "upgrade" : item.auditKind === "fix" ? "fix" : "";
          const defaultAuditPrefix =
            auditKind === "upgrade" ? "✨总检升级" : auditKind === "fix" ? "🔴总检必改" : "✅总检";
          const defaultAuditTags =
            auditKind === "upgrade" ? ["✨总检升级"] : auditKind === "fix" ? ["🔴总检必改"] : ["✅整集总检"];
          const calcMidSec = (() => {
            if (Number(item.timeSec) > 0) return Number(item.timeSec);
            const list = Array.isArray(v?.shots) ? v.shots : [];
            let acc = 0;
            for (const s of list) {
              const d = Number(s?.duration || 0);
              if (Number(s?.shotNo) === shotNo) return Number((acc + d / 2).toFixed(1));
              acc += d;
            }
            return 0;
          })();
          const calcTimeLabel =
            item.timeLabel ||
            `${String(Math.floor(calcMidSec / 60)).padStart(2, "0")}:${(calcMidSec % 60).toFixed(1).padStart(4, "0")}`;
          const targetAnn = existing || {
            id: annId,
            videoId: item.videoId,
            _docName: v?.docName || undefined,
            _segNum: segNum || undefined,
            track: item.track || (auditKind === "upgrade" ? "✨总检升级" : auditKind === "fix" ? "🔴总检必改" : "整集总检"),
            auditKind: auditKind || undefined,
            scriptScope: item.scriptScope || "allow_micro_script",
            scopeMode: "shots",
            shotIntent: "edit_split",
            targetSegNum: segNum || null,
            targetLabel:
              item.targetLabel ||
              `${defaultAuditPrefix} · ${docShort ? `${docShort} · ` : ""}第${String(segNum || 0).padStart(2, "0")}段 · 镜${shotNo}`,
            shotNo,
            shotNos: Array.isArray(item.shotNos) && item.shotNos.length ? item.shotNos : [shotNo],
            timeSec: calcMidSec,
            timeLabel: calcTimeLabel,
            p0: auditKind === "fix" ? true : auditKind === "upgrade" ? false : Boolean(item.p0),
            mode: "reel",
            tags: Array.isArray(item.tags) && item.tags.length ? item.tags : defaultAuditTags,
            note: String(item.note || "整集改后总检发现可修补问题"),
            targetDialogue: shotObj?.dialogue || "",
            origSnapshot: origSnap,
            aiStatus: "done",
            aiResponse: null,
            createdAt: new Date().toISOString(),
          };
          if (item.aiResponse && typeof item.aiResponse === "object") {
            targetAnn.aiResponse = normalizeAiResp(item.aiResponse, targetAnn);
            if (item.autoApplied) {
              targetAnn.aiResponse.status = "approved";
              targetAnn.aiResponse.autoApplied = true;
              targetAnn.aiResponse.autoAppliedAt = item.autoAppliedAt || new Date().toISOString();
              targetAnn._preApproveBackup = item._preApproveBackup || {
                savedAt: new Date().toISOString(),
                videoId: item.videoId,
                docName: v?.docName || "",
                segNum: segNum || null,
                shots: [
                  {
                    videoId: item.videoId,
                    docName: v?.docName || "",
                    segNum: segNum || null,
                    shotNo,
                    duration: origSnap.duration,
                    camera: origSnap.camera || "",
                    action: origSnap.action || "",
                    vfx: origSnap.vfx,
                    reaction: origSnap.reaction,
                    env: origSnap.env,
                    sfx: origSnap.sfx || "",
                    dialogue: origSnap.dialogue || "无对白",
                  },
                ],
                scriptPatch: null,
              };
              if (draft.segmentState?.[item.videoId]?.shotDurationOverrides) {
                delete draft.segmentState[item.videoId].shotDurationOverrides[String(shotNo)];
                draft.segmentState[item.videoId]._durOverridesClearedAt = Date.now();
              }
            }
          }
          targetAnn.aiStatus = "done";
          if (!existing) draft.annotations.push(targetAnn);
        }
      }
      // Optional AI-generated per-shot storyboard previews dropped straight into timeline slots
      if (body.shotOverrides && typeof body.shotOverrides === "object") {
        if (!draft.segmentState) draft.segmentState = {};
        for (const [videoId, shotMap] of Object.entries(body.shotOverrides)) {
          if (!draft.segmentState[videoId]) draft.segmentState[videoId] = {};
          draft.segmentState[videoId].aiShotOverrides = {
            ...(draft.segmentState[videoId].aiShotOverrides || {}),
            ...shotMap,
          };
        }
      }
      // Auto-record per-episode post-audit completion state when audit annotations or post-audit done status arrive
      let episodeAuditSummary = undefined;
      try {
        const newAnns = Array.isArray(body.newAnnotations) ? body.newAnnotations : [];
        const hasAuditAnns = newAnns.some(
          (x) => x && (x.auditKind === "fix" || x.auditKind === "upgrade" || x.autoApplied)
        );
        const stageMentionsAudit = /总检/.test(String(body.stage || "")) && (body.statusState || "done") === "done";
        if (hasAuditAnns || stageMentionsAudit) {
          const freshDrama = await loadDramaData(dramaId);
          const vidToDoc = new Map((freshDrama?.videos || []).map((v) => [v.id, v.docName]));
          const auditedDocs = new Set();
          for (const item of newAnns) {
            const dn = vidToDoc.get(item?.videoId);
            if (dn) auditedDocs.add(dn);
          }
          if (!auditedDocs.size && draft.episodeAuditState) {
            for (const [dn, st] of Object.entries(draft.episodeAuditState)) {
              if (st?.status === "running") auditedDocs.add(dn);
            }
          }
          if (auditedDocs.size) {
            if (!draft.episodeAuditState || typeof draft.episodeAuditState !== "object") {
              draft.episodeAuditState = {};
            }
            const nowIso = new Date().toISOString();
            for (const dn of auditedDocs) {
              const prev = draft.episodeAuditState[dn] || {};
              const docAnnsNew = newAnns.filter((x) => vidToDoc.get(x?.videoId) === dn);
              const fixCount = docAnnsNew.filter((x) => x.auditKind === "fix").length;
              const upgradeCount = docAnnsNew.filter((x) => x.auditKind === "upgrade").length;
              const docVids = (freshDrama?.videos || []).filter((v) => v.docName === dn);
              draft.episodeAuditState[dn] = {
                status: "done",
                startedAt: prev.startedAt || nowIso,
                completedAt: nowIso,
                fixCount,
                upgradeCount,
                stage: String(body.stage || "整集总检完成"),
                digest: computeEpisodeAuditDigest(docVids, draft),
                manual: false,
                cleared: false,
              };
            }
          }
          episodeAuditSummary = reconcileEpisodeAuditSummary(dramaId, freshDrama, draft, { readonly: true });
        }
      } catch {}
      const savedDraft = saveDraft(dramaId, draft);
      const status = saveAiStatus(dramaId, {
        state: body.statusState || "done",
        stage: body.stage || "AI 处理完成，可点开右按钮可视化对比",
        message: body.message || "已回写理解与改稿方案",
      });
      emitWorkspaceEvent(getWs(), "ai-response-ready", {
        dramaId,
        draftRev: savedDraft.draftRev,
        targetAnnIds: Object.keys(responses || {}),
        status,
      });
      sendJson(res, 200, { ok: true, draft: savedDraft, status, episodeAuditSummary });
      return;
    }

    if (pathname === "/api/export-pack" && req.method === "POST") {
      const { dramaId, docName, markProcessing = false, annIds = null, autoDispatch = true } = await readJsonBody(req);
      const drama = await loadDramaData(dramaId);
      const draft = loadDraft(dramaId);
      const docVidSet = docName
        ? new Set((drama.videos || []).filter((v) => v.docName === docName).map((v) => v.id))
        : null;
      const docAnns = (draft.annotations || []).filter((a) => !docVidSet || docVidSet.has(a.videoId));
      const targetIds = new Set(
        Array.isArray(annIds) && annIds.length
          ? annIds
          : docAnns.filter(isAnnotationPendingForAi).map((a) => a.id)
      );
      const hasActivePatch = (drama.videos || []).some(
        (v) => (!docVidSet || docVidSet.has(v.id)) && Boolean((draft.segmentState || {})[v.id]?.patch?.enabled)
      );
      if (autoDispatch && markProcessing && targetIds.size === 0 && !hasActivePatch) {
        sendJson(res, 200, {
          ok: false,
          empty: true,
          error: "当前没有新的待发指令（之前已改/已拍板的不会重复发给 AI；新口述一条会从 1 开始计）",
        });
        return;
      }
      draft.exportCount = (draft.exportCount || 0) + 1;
      const roundNo = draft.exportCount;
      if (markProcessing) {
        for (const a of draft.annotations || []) {
          if (targetIds.has(a.id)) a.aiStatus = "processing";
        }
      }
      saveDraft(dramaId, draft);
      // Automatically snapshot draft + script + storyboard before AI edits
      await createContentSnapshot(dramaId, docName, `导出第 ${roundNo} 轮审片包前自动存档`);

      const stem = `${safeId(drama.name)}_${safeId((docName || "all").replace(/\.md$/i, ""))}_r${roundNo}`;
      const wsCur = getWs();
      const wsParamEnc = encodeURIComponent(wsCur.id || "default");
      const statusUrl = `http://${HOST}:${PORT}/api/ai-status/${encodeURIComponent(dramaId)}?ws=${wsParamEnc}`;
      const pushbackUrl = `http://${HOST}:${PORT}/api/ai-response/${encodeURIComponent(dramaId)}?ws=${wsParamEnc}`;
      const mdPath = path.join(wsCur.reviewDir, `${stem}_review_pack.md`);
      const jsonPath = path.join(wsCur.reviewDir, `${stem}_review_pack.json`);
      const mdText = buildReviewPackMarkdown({ drama, docName, draft, roundNo, targetAnnIds: targetIds });

      fs.writeFileSync(mdPath, mdText, "utf8");
      fs.writeFileSync(
        jsonPath,
        JSON.stringify({ dramaId, dramaName: drama.name, docName, roundNo, exportedAt: new Date().toISOString(), draft }, null, 2),
        "utf8"
      );

      const relMd = path.relative(wsCur.root, mdPath);
      const docShort = String(docName || "全集").replace(/\.md$/i, "");
      const triggerPrompt = [
        `你是导演审片台的专属分镜导演（v2.5.1 · 回归《暗黑童话》直出丝滑镜头感 · 质量优先于套话）。请处理审片包：\`${mdPath}\``,
        `【丝滑直出核心铁律（最高优先级 · 严禁写成僵硬说明书）】`,
        `- **① 一镜一连贯动作，彻底禁用 \`[0.0-1.2s]\` 镜内硬切片**：严禁在 \`action\` 里写 \`[0.0-1.2s]\` / \`[1.2-2.4s]\` 分秒切片，严禁在单镜里强切 2～3 个不同场景！每镜只顺滑演完 1 个物理连贯动作，把丝滑感还给视频模型。`,
        `- **② 强制恢复「起幅 ⇒ 连续运镜」与「【承接上镜…】」**：\`camera\` 栏必须写动态起落（如 \`俯拍特写 ⇒ 缓缓推进\`、\`中近景 ⇒ 缓慢平推\`、\`中远景 ⇒ 极速拉远定势\`，严禁只写静态焦段 \`50mm中近景\`）；\`action\` 栏（除全段第 1 镜外）必须以 \`【时间｜场景｜光影】【承接上镜XXX姿态】\` 开头，直接咬住上一镜动作惯性（不要只写在外部 \`contextAudit\` 里）！`,
        `- **③ 恢复 18～28s 黄金段长与 1.4～3.0s 变速节奏**：主力单段控制在 **\`18～28 秒\`**（单主场景高潮可至 \`30～38s\`）；常规戏自然聚焦 1～2 个场景，**若导演设计了多场景循环切镜/蒙太奇/穿梭长镜头，完全支持放行——关键是拆成干脆短镜（1.2～2.4s）并用「动作匹配 / 运镜方向一致 ⇒」丝滑咬合，严禁在单镜里塞 \`[0.0-1.2s]\` 硬切多个场景**；净语速 \`4.5～5.5 字/秒\`，尽量少写 \`≥3.5s\` 拖沓慢镜。`,
        `- **④ 打破旧稿叠补丁，跨段联动去重**：若导演对同一段反复不满意或提出新方向，**彻底丢掉旧版包袱另起炉灶**（绝不把 r1/r2/r3/r4 的旧词硬塞进同一段）；若修改第01段会与第02段气质断崖或内容重复，**直接用 \`replaceSegments\` 把 \`[1..2]\` 一起顺滑重构**，不要锁死相邻旧段制造倒带重播！`,
        `1. 先用 \`read_file\` 读取 \`${mdPath}\`（含全集目录、当前段原文、资产锁、原著设定与品味库）。涉及全书开场/核心人物重构时，按需读 \`01_原著小说/全书宏观图谱.md\` 或用 \`locate_chapters.py\` 抽读关键章；同时保持留白与画面叙事（Show, Don't Tell），严禁逐镜念说明书。`,
        `2. **自由直说 · 一步双轨交付**：`,
        `   - 小改/段内增删拆改镜 → 单镜 / 多镜 / \`shotOps\`（台词修改后服务端自动反向同步剧本与台词单）；`,
        `   - 单段插/删 → \`insertSegment\` / \`deleteSegment\`；`,
        `   - **跨 1～3 段结构重构 / 开场联动去重** → 首选 \`replaceSegments\`（一次性回写受影响段的完整新版分镜 \`segments[]\` + 同步 \`scriptText\`，未改动段自动顺延）；若导演要求出 2 版 PK，填 \`variants\` A/B 两版。`,
        `   - 关键大字/系统界面/帖子定格需配极短 \`infoAudio\` 或角色口播兜底防乱码；净语速 \`≤ 5.5 字/秒\`，单镜 \`≤ 4.2s\`（主力 \`1.6～3.0s\`）。`,
        `3. **JSON 回写字段格式（含特效 \`vfx\` / 反馈 \`reaction\` / 环境 \`env\` / 音效 \`sfx\`，导演口述要加搞笑/奇观/氛围特效时务必明确写入 \`vfx\`，无特效写 \`"无特效与碰撞"\`）**：`,
        `   - **段内 \`shotOps\`**：\`[{"op":"insert","position":"before|after","anchorShotNo":1,"shot":{"title":"...","duration":2.2,"camera":"近景 ⇒ 缓慢平推","action":"【时间｜场景｜光影】【承接上镜…】单一连贯动作","vfx":"无特效与碰撞（或具体特效设计）","reaction":"无","env":"...","sfx":"...","dialogue":"无对白"}}, {"op":"delete","shotNo":5,"reason":"..."}, {"op":"update","shotNo":2,"vfx":"...","reaction":"...","env":"...","sfx":"...",...}, {"op":"split","shotNo":3,"shots":[...]}]\`；`,
        `   - **单段插/删**：\`insertSegment: {"insertAtSegNum":1,"title":"...","scene":"单一主场景（最多2个）","sceneLayout":"...","characters":"...","characterState":"...","props":"...","lightingAnchor":"...","voiceAnchors":["- 角色（音色）"],"prevTransition":"...","paceReason":"...","scriptText":"...","outlineRow":{"coreEvent":"...","transition":"..."},"shots":[...],"bridgePlan":{"foreshadowing":"...","nextSegBridgeNote":"..."}}\`；\`deleteSegment: {"targetSegNum":X,"reason":"...","bridgeNote":"..."}\`；`,
        `   - **🟣 多段联动重排 \`replaceSegments\`**：\`{"replaceFromSegNum":1,"replaceToSegNum":2,"summary":"重构要点","segments":[{"title":"...","scene":"单一主场景（最多2个）","sceneLayout":"...","characters":"...","characterState":"...","props":"...","lightingAnchor":"...","voiceAnchors":["- 角色（音色）"],"prevTransition":"...","paceReason":"...","scriptText":"干净剧本段正文","outlineRow":{"coreEvent":"...","transition":"..."},"shots":[{"title":"...","duration":2.4,"camera":"中近景 ⇒ 缓慢平推","action":"【时间｜场景｜光影】【承接上镜姿态】单一连贯动作，绝不写[0.0-1.2s]","vfx":"无特效与碰撞","reaction":"...","env":"...","sfx":"...","infoAudio":"可选·受控信息音频元数据","dialogue":"角色：“台词”"}]}],"bridgePlan":{"nextSegBridgeClean":"顺滑衔接说明"}}\`；`,
        `   - **整集重构 \`scriptRewrite\`（仅改 4 段以上兜底）**：\`{"scope":"episode","summary":"...","affectedSegNums":[1,2,3,4],"fullScriptMarkdown":"..."}\`。`,
        `4. **跨段连戏与看片读图**：如附带参考影片/参考图/涂鸦截帧，先用 \`read_file\` 真实查看并严守资产锁；导演改地点/结局时 100% 优先执行并标 \`"ripple_adapt"\` 附 \`neighborPatch\`。`,
        `5. 开始分析前，用 curl 向 \`${statusUrl}\` POST \`{"state":"running","stage":"正在按丝滑运镜与变速节奏重构分镜…"}\`；不要直接覆写正式文件，将方案 POST 回写到 \`${pushbackUrl}\`，JSON：\`{"responses":{"<annId>":{"autoJudgment":{"targetSegNum":1,"detectedTarget":"...","chosenAction":"...","reason":"...","rippleCheck":"..."},"understoodIntent":"...","visualDiagnosis":"...","contextAudit":{"prevShotEnd":"...","nextShotStart":"...","stateAnchor":"..."},"pacingBudget":"简述段长与快慢变速分布","howToRealize":"...","avoided":"...","scriptImpact":"none|micro|full","continuityCheck":{"status":"ok|ripple_adapt|conflict","entryNote":"...","exitNote":"...","rippleWarning":""},"proposedChanges":{"duration":2.4,"camera":"中近景 ⇒ 缓慢平推","action":"【时间｜场景｜光影】【承接上镜…】单一连贯动作","vfx":"无特效与碰撞（如有新增/修改特效必须写清视觉表现）","reaction":"受击反馈与对手反应（可选）","env":"环境反馈（可选）","sfx":"音效（可选）","dialogue":"..."},"splitShot":null,"shotOps":null,"insertSegment":null,"replaceSegments":null,"deleteSegment":null,"multiShotChanges":[],"recommendedIdx":0,"variants":null,"neighborPatch":{"needed":false,"targetSegTitle":"","targetSegNum":0,"shotNo":1,"camera":"","action":"","vfx":"","dialogue":"","reason":""},"scriptPatch":{"needed":false,"summary":"","before":"","after":"","scriptFileName":"","segNum":1}}}}\`，确认返回 \`"ok": true\` 即可等待导演拍板。`,
      ].join("\n");

      // === 免复制直发本地 Antigravity（1集=1个干净满血 pro 专窗，旧轮次自动归档不乱堆窗口） ===
      let dispatched = false;
      let conversationId = "";
      let conversationTitle = `✂️精审 · ${drama.name} · ${docShort} (r${roundNo})`;
      let dispatchError = "";

      if (autoDispatch && markProcessing) {
        const cfg = resolveAntigravityConfig();
        if (cfg.lsAddress && cfg.csrfToken) {
          try {
            // 若本集上一轮已有专窗，自动归档旧窗（1集只留1个活跃专窗，防侧边栏窗口爆炸）
            const docKey = docName || "__all__";
            draft.episodeReviewConvIds = draft.episodeReviewConvIds || {};
            const prevConvId = draft.episodeReviewConvIds[docKey];
            if (prevConvId) {
              fetch(`http://${cfg.lsAddress}/product.v1.ConversationService/UpdateConversation`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "Connect-Protocol-Version": "1",
                  "x-antigravity-csrf-token": cfg.csrfToken,
                },
                body: JSON.stringify({ conversationId: prevConvId, annotations: { archived: true } }),
              }).catch(() => {});
            }

            const payload = {
              title: conversationTitle,
              model: "pro",
              tags: ["review-studio", safeId(wsCur.id || "default")],
              prompt: [{ text: triggerPrompt }],
            };
            if (cfg.projectId) payload.projectId = cfg.projectId;

            const resp = await fetch(`http://${cfg.lsAddress}/product.v1.ConversationService/CreateConversation`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Connect-Protocol-Version": "1",
                "x-antigravity-csrf-token": cfg.csrfToken,
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(12_000),
            });
            const json = await resp.json().catch(() => ({}));
            if (resp.ok && json?.conversation?.id) {
              dispatched = true;
              conversationId = json.conversation.id;
              draft.episodeReviewConvIds[docKey] = conversationId;
              saveDraft(dramaId, draft);
            } else {
              dispatchError = json?.message || `HTTP ${resp.status}`;
            }
          } catch (e) {
            dispatchError = e?.message || String(e);
          }
        } else {
          dispatchError = "未检测到本地 Antigravity 直连凭据";
        }
      }

      let aiStatus = loadAiStatus(dramaId);
      if (markProcessing) {
        aiStatus = saveAiStatus(dramaId, {
          state: dispatched ? "running" : "queued",
          stage: dispatched
            ? `已免复制直发 Antigravity 专窗「${conversationTitle}」分析中…`
            : "已打包提交，等待 Antigravity 接手分析（切回对话发送指令即可实时回传进度）",
          message: `第 ${roundNo} 轮审片包已就绪`,
          conversationId,
          conversationTitle,
          dispatched,
          targetAnnIds: [...targetIds],
          startedAt: new Date().toISOString(),
        });
      }

      sendJson(res, 200, {
        ok: true,
        dispatched,
        conversationId,
        conversationTitle,
        dispatchError,
        mdPath,
        relMd,
        roundNo,
        triggerPrompt,
        markdownPreview: mdText,
        aiStatus,
      });
      return;
    }

    // ==================== ✅ 整集改后总检（5.4 秒改刷完全集后一键发 Antigravity 全局扫雷） ====================
    if (pathname === "/api/episode-post-audit" && req.method === "POST") {
      const { dramaId, docName, autoDispatch = true } = await readJsonBody(req);
      if (!dramaId) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId" });
        return;
      }
      const drama = await loadDramaData(dramaId);
      const draft = loadDraft(dramaId);
      const docVideos = (drama.videos || [])
        .filter((v) => !docName || v.docName === docName)
        .sort((a, b) => Number(a.segNum || 0) - Number(b.segNum || 0));
      if (!docVideos.length) {
        sendJson(res, 400, { ok: false, error: "当前集没有可总检的分镜段落" });
        return;
      }
      const docVidSet = new Set(docVideos.map((v) => v.id));
      const docAnns = (draft.annotations || []).filter((a) => docVidSet.has(a.videoId));

      const stripDialogueText = (raw) => {
        const s = String(raw || "").trim();
        if (!s || /^无对白?$/i.test(s) || s === "无") return "";
        const m = s.match(/[“"「『]([^”"」』]+)[”"」』]/);
        const core = m ? m[1] : s.replace(/^[^：:]+[：:]/, "").replace(/[（(][^）)]*[）)]/g, "");
        return core.replace(/[，。！？、；：“”"‘’'…—\-\s~～]/g, "").trim();
      };

      // Deterministic instant mechanical pre-scan (catches 5.4 duplicate leaks, red speech rates, duration bloat, hard slices, card-vs-prompt clothing conflicts)
      const preAlerts = [];
      const charAssetByName = new Map();
      for (const a of drama.assets || []) {
        if (a && a.type === "character" && a.name) {
          charAssetByName.set(
            String(a.name).trim(),
            `${a.description || ""}\n${a.prompt || ""}`
          );
        }
      }
      const uncardedGenericOutfitRe =
        /(?:日常休闲常服|休闲常服|居家常服|居家休闲服|居家睡衣|居家卫衣|清爽(?:浅色)?休闲轻装|休闲轻装|现实常服|深色现实便装|现实便装|深色便装|浅色便装|休闲便装|粗布便服|日常便服|居家服|休闲装|睡衣|睡袍|常服外套)/g;
      const freeWearGarmentRe =
        /(换上|换穿|改穿|身穿|身着|穿着)(?:一身|一件|一套|那件|这件)?[^，。；！？\n（()）【】]{0,10}(T恤|短袖|卫衣|睡衣|睡袍|便装|便服|常服|休闲服|休闲装|居家服|牛仔裤|牛仔外套|运动服|运动装|轻装|夹克|毛衣)/g;
      const nonClothingExemptRe = /休闲钓椅|休闲躺椅|休闲椅|休闲区|休闲桌|休闲座椅|云淡风轻装|轻装上阵|轻装简行/g;

      for (const v of docVideos) {
        const segLabel = `第${String(v.segNum || 0).padStart(2, "0")}段`;
        const shots = v.shots || [];
        const totalDur = shots.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
        if (totalDur > 30.5) {
          preAlerts.push(`- ⏱️ **${segLabel} 总时长偏长**：当前 \`${totalDur.toFixed(1)}s\`（>30s 警戒线，共 ${shots.length} 镜）`);
        } else if (totalDur > 0 && totalDur < 13.5) {
          preAlerts.push(`- ⏱️ **${segLabel} 总时长偏短**：当前 \`${totalDur.toFixed(1)}s\`（<14s，检查是否过碎）`);
        }
        // Build segment mounted character cards & their Moyuwan card descriptions
        const segChars = String(v.characters || "")
          .split(/[，,]/)
          .map((x) => x.trim())
          .filter((x) => x && x !== "无");
        const segVariantSuffixes = segChars.filter((c) => c.includes("·")).map((c) => c.split("·")[1].trim());
        const segMountedDescs = segChars.map((c) => charAssetByName.get(c) || "").join("\n");
        const segClothingWarned = new Set();

        let prevDlgCore = "";
        let prevShotNo = 0;
        for (const s of shots) {
          const dur = Number(s.duration) || 0;
          const dlgCore = stripDialogueText(s.dialogue);
          if (dur > 4.5) {
            preAlerts.push(`- 🎞️ **${segLabel} · 镜${s.shotNo} 单镜偏长**：\`${dur}s\`（建议 ≤4.2s，防模型漂移）`);
          }
          if (dlgCore && dur > 0) {
            const cps = dlgCore.length / dur;
            if (cps > 6.2) {
              preAlerts.push(
                `- 🔴 **${segLabel} · 镜${s.shotNo} 语速飙红（${cps.toFixed(1)} 字/秒）**：${dlgCore.length} 字 / ${dur}s → \`${String(s.dialogue || "").slice(0, 70)}\``
              );
            }
          }
          if (
            dlgCore.length >= 8 &&
            prevDlgCore.length >= 8 &&
            (dlgCore.includes(prevDlgCore) || prevDlgCore.includes(dlgCore))
          ) {
            preAlerts.push(
              `- 🚨 **${segLabel} · 镜${prevShotNo}→镜${s.shotNo} 疑似相邻镜串词重复（典型 5.4 秒改串行）**：\`${prevDlgCore.slice(0, 32)}\` 重复出现在镜${s.shotNo}！`
            );
          }
          if (/\[\d+(?:\.\d+)?\s*[-–—]\s*\d+(?:\.\d+)?s?\]/i.test(String(s.action || ""))) {
            preAlerts.push(`- ⚠️ **${segLabel} · 镜${s.shotNo} 含禁用的 \`[0.0-1.2s]\` 硬切片语法**`);
          }
          // Live Moyuwan card-vs-prompt clothing conflict check
          let shotVisual = `${s.action || ""} ${s.reaction || ""} ${s.env || ""}`;
          for (const vc of [...segChars].filter((c) => c.includes("·")).sort((a, b) => b.length - a.length)) {
            shotVisual = shotVisual.split(vc).join("");
          }
          shotVisual = shotVisual.replace(nonClothingExemptRe, "");
          for (const m of shotVisual.matchAll(uncardedGenericOutfitRe)) {
            const phrase = m[0];
            if (segVariantSuffixes.some((sfx) => sfx && (sfx.includes(phrase) || phrase.includes(sfx)))) continue;
            const k = `${s.shotNo}:${phrase}`;
            if (!segClothingWarned.has(k)) {
              segClothingWarned.add(k);
              preAlerts.push(
                `- 👕 **${segLabel} · 镜${s.shotNo} 卡文冲突（悬空服装词 \`${phrase}\`）**：与墨鱼丸已绑角色卡服装打架，易导致模型强行换衣穿帮（请删词对齐原卡或建对应变体卡）`
              );
            }
          }
          for (const m of shotVisual.matchAll(freeWearGarmentRe)) {
            const full = m[0];
            const verb = m[1];
            const garment = m[2];
            const isSwap = verb === "换上" || verb === "换穿" || verb === "改穿";
            if (!isSwap && segVariantSuffixes.some((sfx) => sfx && sfx.includes(garment))) continue;
            if (!isSwap && segMountedDescs && segMountedDescs.includes(garment)) continue;
            const k = `${s.shotNo}:${full}`;
            if (!segClothingWarned.has(k)) {
              segClothingWarned.add(k);
              preAlerts.push(
                `- 👕 **${segLabel} · 镜${s.shotNo} 卡文冲突（\`${full}\` 未在墨鱼丸绑定角色卡中出现）**：视频模型会覆盖角色卡服装致穿帮，请改回原卡服装或建变体卡`
              );
            }
          }
          prevDlgCore = dlgCore;
          prevShotNo = s.shotNo;
        }
      }
      const unapprovedAnns = docAnns.filter((a) => a.aiResponse && a.aiResponse.status === "proposed");
      if (unapprovedAnns.length) {
        preAlerts.push(
          `- ⏳ **尚有 ${unapprovedAnns.length} 条未拍板（✨待验）方案**：${unapprovedAnns
            .map((a) => a.targetLabel || `镜${a.shotNo}`)
            .join("、")}`
        );
      }

      const wsCur = getWs();
      const wsParamEnc = encodeURIComponent(wsCur.id || "default");
      const docShort = String(docName || "全集").replace(/\.md$/i, "");
      const statusUrl = `http://${HOST}:${PORT}/api/ai-status/${encodeURIComponent(dramaId)}?ws=${wsParamEnc}`;
      const pushbackUrl = `http://${HOST}:${PORT}/api/ai-response/${encodeURIComponent(dramaId)}?ws=${wsParamEnc}`;
      const auditStem = `${safeId(drama.name)}_${safeId(docShort)}_post_audit`;
      const mdPath = path.join(wsCur.reviewDir, `${auditStem}.md`);

      // === 1. 真跑项目本地 CLI 硬门禁脚本（并行非阻塞，约 0.5~2s） ===
      const epNumMatch = docShort.match(/第\s*0*(\d+)\s*集/);
      const epNum = epNumMatch ? Number(epNumMatch[1]) : 0;
      const resolveEpStoryboardPath = () => {
        const sbDir = wsCur.storyboardDir || path.join(wsCur.root, "03_分镜成品");
        const candidates = [
          docName ? path.join(sbDir, docName) : "",
          docShort ? path.join(sbDir, `${docShort}.md`) : "",
          epNum ? path.join(sbDir, `第${String(epNum).padStart(2, "0")}集.md`) : "",
          epNum ? path.join(sbDir, `第${epNum}集.md`) : "",
        ].filter(Boolean);
        return candidates.find((p) => fs.existsSync(p)) || "";
      };
      const epFilePath = resolveEpStoryboardPath();
      const runCliGate = (label, scriptPath, args) =>
        new Promise((resolve) => {
          if (!scriptPath || !fs.existsSync(scriptPath)) {
            resolve({ label, skipped: true, ok: true, code: 0, warnCount: 0, errCount: 0, output: "" });
            return;
          }
          execFile(
            "python3",
            [scriptPath, ...args],
            { cwd: wsCur.root, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
            (err, stdout, stderr) => {
              const out = `${stdout || ""}${stderr ? `\n${stderr}` : ""}`.trim();
              const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
              const warnHits = out.match(/\[WARN\]|\[W\]|Warning:|⚠️/gi) || [];
              const errHits = out.match(/\[ERROR\]|\[E\]|Error:|❌|FAIL/gi) || [];
              resolve({
                label,
                skipped: false,
                ok: code === 0,
                code,
                warnCount: warnHits.length,
                errCount: code === 0 ? 0 : Math.max(1, errHits.length),
                output: out.slice(0, 2600),
              });
            }
          );
        });

      const scriptsDir = path.join(wsCur.root, "scripts");
      const localScriptsDir = path.join(wsCur.root, "scripts_local");
      const uiLocalScript = path.join(localScriptsDir, "validate_ui.py");
      const uiScript = fs.existsSync(uiLocalScript)
        ? uiLocalScript
        : fs.existsSync(path.join(scriptsDir, "validate_ui.py"))
        ? path.join(scriptsDir, "validate_ui.py")
        : path.join(TOOL_ROOT, "scripts", "validate_ui.py");
      const pitfallLocalScript = path.join(localScriptsDir, "validate_ai_pitfalls.py");
      const hasLocalPitfall = fs.existsSync(pitfallLocalScript);
      const pitfallScript = hasLocalPitfall
        ? pitfallLocalScript
        : fs.existsSync(path.join(scriptsDir, "validate_ai_pitfalls.py"))
        ? path.join(scriptsDir, "validate_ai_pitfalls.py")
        : path.join(TOOL_ROOT, "scripts", "validate_ai_pitfalls.py");
      const cliGateTasks = [];
      if (epFilePath) {
        cliGateTasks.push(
          runCliGate("分镜硬质检 (validate_storyboard.py)", path.join(scriptsDir, "validate_storyboard.py"), [
            epFilePath,
            "--workspace",
            wsCur.root,
          ]),
          runCliGate("墨鱼丸契约 (validate_moyuwan_contract.py)", path.join(scriptsDir, "validate_moyuwan_contract.py"), [
            epFilePath,
            "--workspace",
            wsCur.root,
          ]),
          runCliGate(
            `UI位点与原字铁律 (${fs.existsSync(uiLocalScript) ? "scripts_local" : "scripts"}/validate_ui.py)`,
            uiScript,
            [epFilePath, "--workspace", wsCur.root]
          ),
          runCliGate(
            `AI防雷与卡文一致 (${hasLocalPitfall ? "scripts_local" : "scripts"}/validate_ai_pitfalls.py)`,
            pitfallScript,
            hasLocalPitfall ? [epFilePath] : [epFilePath, "--workspace", wsCur.root]
          )
        );
      }
      if (epNum >= 1) {
        const prevEp = Math.max(1, epNum - 1);
        const nextEp = epNum + 1;
        cliGateTasks.push(
          runCliGate(
            `跨集连贯性 (check_continuity.py 第${prevEp}~${nextEp}集)`,
            path.join(scriptsDir, "check_continuity.py"),
            ["--workspace", wsCur.root, String(prevEp), String(nextEp)]
          )
        );
      }
      const cliResults = (await Promise.all(cliGateTasks)).filter((r) => !r.skipped);
      const cliFailCount = cliResults.filter((r) => !r.ok).length;
      const cliWarnTotal = cliResults.reduce((acc, r) => acc + (r.warnCount || 0), 0);
      const cliSummary = cliResults.length
        ? cliFailCount === 0
          ? `CLI ${cliResults.length}/${cliResults.length} 通过${cliWarnTotal > 0 ? `（${cliWarnTotal} Warning）` : "（0E/0W）"}`
          : `CLI ${cliFailCount}/${cliResults.length} 项报错（需优先修）`
        : "未检测到项目 CLI 校验脚本";

      const cliReportLines = cliResults.length
        ? cliResults.flatMap((r) => {
            const badge = r.ok ? (r.warnCount ? `⚠️ PASS（含 ${r.warnCount} 预警）` : "✅ PASS") : `❌ FAIL (exit ${r.code})`;
            const head = `- **${r.label}**：${badge}`;
            if (!r.output) return [head];
            const compactOut = r.output
              .split("\n")
              .filter((ln) => ln.trim())
              .slice(0, r.ok && !r.warnCount ? 4 : 30)
              .join("\n");
            return [head, "  ```text", ...compactOut.split("\n").map((ln) => `  ${ln}`), "  ```"];
          })
        : ["- （当前工作区未匹配到分镜文件或 CLI 校验脚本）"];

      // === 2. 提炼本集「刚修改过的镜头焦点集合」与改后摘要 ===
      const modifiedShotKeys = new Set();
      const segById = new Map(docVideos.map((v) => [v.id, v]));
      for (const a of docAnns) {
        if (!a?.videoId) continue;
        const nos = Array.isArray(a.shotNos) && a.shotNos.length ? a.shotNos : a.shotNo ? [a.shotNo] : [];
        for (const n of nos) modifiedShotKeys.add(`${a.videoId}::${Number(n)}`);
        if (Array.isArray(a.aiResponse?.multiShotChanges)) {
          for (const mc of a.aiResponse.multiShotChanges) {
            if (mc?.shotNo) modifiedShotKeys.add(`${a.videoId}::${Number(mc.shotNo)}`);
          }
        }
        if (Array.isArray(a.aiResponse?.shotOps)) {
          for (const op of a.aiResponse.shotOps) {
            if (op?.shotNo) modifiedShotKeys.add(`${a.videoId}::${Number(op.shotNo)}`);
          }
        }
      }

      const summarizeProposedFields = (pc) => {
        if (!pc || typeof pc !== "object") return "";
        const bits = [];
        if (pc.duration != null) bits.push(`时长→${pc.duration}s`);
        if (pc.camera) bits.push(`运镜→${String(pc.camera).slice(0, 40)}`);
        if (pc.dialogue) bits.push(`台词→${String(pc.dialogue).slice(0, 60)}`);
        if (pc.action) bits.push(`动作→${String(pc.action).slice(0, 80)}`);
        if (pc.vfx) bits.push(`特效→${String(pc.vfx).slice(0, 40)}`);
        return bits.join(" ｜ ");
      };

      const editHistoryLines = docAnns.length
        ? docAnns.map((a, i) => {
            const eng = a.aiResponse?.engine || (a.aiStatus === "done" ? "CLI" : "待处理");
            const st =
              a.aiResponse?.status === "approved"
                ? "✓已拍板落盘"
                : a.aiResponse?.status === "proposed"
                ? "✨待验未落盘"
                : a.aiStatus === "processing"
                ? "⏳处理中"
                : "待提交";
            const vObj = segById.get(a.videoId);
            const curShot = vObj?.shots?.find((s) => Number(s.shotNo) === Number(a.shotNo));
            const diffBrief = summarizeProposedFields(a.aiResponse?.proposedChanges);
            const curBrief = curShot
              ? `当前落盘：${curShot.duration}s ｜ 运镜：${curShot.camera || "—"} ｜ 台词：${curShot.dialogue || "无对白"}`
              : "";
            return [
              `${i + 1}. **${a.targetLabel || `镜${a.shotNo}`}**（\`${st}\` · 引擎 \`${eng}\` · \`videoId: ${a.videoId}\` · \`shotNo: ${a.shotNo}\`）`,
              `   - 导演原指令：${String(a.note || "").replace(/\s+/g, " ").trim()}`,
              ...(diffBrief ? [`   - 改后变更摘要：${diffBrief}`] : []),
              ...(curBrief ? [`   - ${curBrief}`] : []),
            ].join("\n");
          })
        : ["- （本集暂无记录在案的审片批注，请直接通读全集分镜做完整把关）"];

      const durOverrideLines = [];
      let totalDurOverrideShots = 0;
      const segDumpLines = [];
      for (const v of docVideos) {
        const shots = v.shots || [];
        const segSt = (draft.segmentState || {})[v.id] || {};
        const durOv = segSt.shotDurationOverrides && typeof segSt.shotDurationOverrides === "object"
          ? segSt.shotDurationOverrides
          : {};
        const ovEntries = Object.entries(durOv).filter(([, val]) => Number.isFinite(Number(val)) && Number(val) > 0);
        const totalDur = shots.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
        const ovTotalDur = shots.reduce((acc, s) => {
          const custom = durOv[String(s.shotNo)];
          return acc + (Number.isFinite(Number(custom)) && Number(custom) > 0 ? Number(custom) : Number(s.duration) || 0);
        }, 0);
        const modInSeg = shots.filter((s) => modifiedShotKeys.has(`${v.id}::${Number(s.shotNo)}`)).length;
        if (ovEntries.length) {
          totalDurOverrideShots += ovEntries.length;
          const pairDesc = ovEntries
            .sort((a, b) => Number(a[0]) - Number(b[0]))
            .map(([sNo, targetDur]) => {
              const origShot = shots.find((s) => Number(s.shotNo) === Number(sNo));
              return `镜${sNo}（原 ${origShot?.duration ?? "?"}s → **${Number(targetDur)}s**）`;
            });
          const delta = Number((ovTotalDur - totalDur).toFixed(1));
          const deltaStr = delta < 0 ? `缩短 ${Math.abs(delta)}s` : delta > 0 ? `拉长 +${delta}s` : "总长持平";
          durOverrideLines.push(
            `- **第${String(v.segNum || 0).padStart(2, "0")}段**（原 ${totalDur.toFixed(1)}s → 导演试调 **${ovTotalDur.toFixed(1)}s**，${deltaStr} · \`videoId: ${v.id}\`）：${pairDesc.join("、")}`
          );
        }
        const segDurLabel = ovEntries.length
          ? `原 ${totalDur.toFixed(1)}s → ⏱️导演拖调 ${ovTotalDur.toFixed(1)}s`
          : `${totalDur.toFixed(1)}s`;
        segDumpLines.push(
          `### 第${String(v.segNum || 0).padStart(2, "0")}段（${segDurLabel} · ${shots.length}镜${modInSeg ? ` · ⚡含${modInSeg}处本轮已改镜` : ""}${ovEntries.length ? ` · ⏱️含${ovEntries.length}镜手动调时长` : ""} · \`videoId: ${v.id}\`）`
        );
        if (v.scene) segDumpLines.push(`- 场景：${v.scene}`);
        for (const s of shots) {
          const modBadge = modifiedShotKeys.has(`${v.id}::${Number(s.shotNo)}`) ? " 【⚡本轮已改】" : "";
          const customDur = durOv[String(s.shotNo)];
          const hasCustomDur = Number.isFinite(Number(customDur)) && Number(customDur) > 0 && Number(customDur) !== Number(s.duration);
          const durLabel = hasCustomDur ? `原 ${s.duration}s → ⏱️导演拖调 ${Number(customDur)}s` : `${s.duration}s`;
          segDumpLines.push(
            `- **镜${s.shotNo}（${durLabel}）${modBadge}**｜运镜：${s.camera || "—"}｜动作：${s.action || "—"}｜特效：${s.vfx || "无特效与碰撞"}｜台词：${s.dialogue || "无对白"}`
          );
        }
        segDumpLines.push("");
      }

      const mdText = [
        `# ✅ 整集改后总检包（CLI门禁 + 审查 & 可选升级） · ${drama.name}（${docName || "全集"}）`,
        ``,
        `> 生成时间：${new Date().toLocaleString("zh-CN")}`,
        `> 当前工作区：**${drama.name}** (\`${wsCur.root}\`)`,
        `> 分镜文件：\`${epFilePath || "未匹配"}\` ｜ 本轮已改镜头数：**${modifiedShotKeys.size} 镜** ｜ 时间线手调时长：**${totalDurOverrideShots} 镜** ｜ CLI 门禁：**${cliSummary}**`,
        `> **总检使命（方案 A · 双轨分层）**：导演已用 \`⚡ glm-5.4 秒改\` / 混合模式完成本集修改。请你以终审分镜导演身份通查全集：`,
        `> - **轨 1 · 🔴 必改硬伤（\`auditKind: "fix"\`）**：优先清零 CLI 门禁报错/Warning、串词重复、语速飙红、前后镜/跨段/跨集连戏断层、**👕 卡文一致（无卡不换装：凡正文/状态出现与已绑角色卡冲突的“常服/休闲/便装/睡衣/换上一身XX”等悬空服装词，必须二选一——删去冲突词对齐原角色卡，或建锁脸换装变体卡并四处统一全称，严禁图文打架）**，以及 5.4 未兑现导演创意或踩品味库/资产/UI 红线的镜头；若导演在时间线上手动拖短/拖长了镜头秒数（见第三+节），**务必按导演试调目标同步缩减/调整对应镜头与段落总秒数**（同步精简过满动作描写、核对语速 ≤ 6.0 字/秒，并微调 0.1~0.5s 凑整为墨鱼丸硬门禁要求的整数秒）；`,
        `> - **轨 2 · ✨ 可选升级（\`auditKind: "upgrade"\`）**：重点看标记为 \`【⚡本轮已改】\` 的镜头与核心高潮/喜剧拐点，若本身没错但能在运镜、微表情、喜剧停顿或声画节奏上明显再拔高一档，克制给出 **最多 2~5 处** 可选升级方案（宁缺毋滥，严禁篡改导演刚拍板的金句台词意图，没必要升的直接放行！）。`,
        ``,
        `## 一、 🧪 项目 CLI 硬门禁实测报告（${cliSummary}）`,
        ...cliReportLines,
        ``,
        `## 二、 🤖 审片台机械预扫雷（${preAlerts.length} 项）`,
        ...(preAlerts.length ? preAlerts : ["- ✅ 机械预扫雷 0 异常（无语速飙红、无相邻镜串词、无超时段落、无硬切片）"]),
        ``,
        `## 三、 🎯 本集导演修改记录（共 ${docAnns.length} 条 · 涉及 ${modifiedShotKeys.size} 镜，重点审查兑现度与连戏）`,
        ...editHistoryLines,
        ``,
        `## 三+、 ⏱️ 导演在时间线上手动拖拽的镜头秒数（共 ${durOverrideLines.length} 段 · ${totalDurOverrideShots} 镜，务必按此节奏同步落实并凑整！）`,
        ...(durOverrideLines.length
          ? [
              `> 导演已在审片台时间轴上亲自调短/调长以下镜头秒数。请严格按导演的目标节奏同步缩短/调整这些镜头（相应收紧动作密度、保证台词语速 ≤ 6.0 字/秒，并将本段总秒数就近凑成整数秒、同步更新段头与时长核算计算器），禁止无视导演试调直接保留旧长秒数！`,
              ...durOverrideLines,
            ]
          : ["- （本集导演未在时间线上手动拖调镜头秒数）"]),
        ``,
        `## 四、 🎬 本集最新完整分镜全貌（共 ${docVideos.length} 段，已改镜标 \`【⚡本轮已改】\`）`,
        ...segDumpLines,
        `## 五、 🔗 直接落实 + 青色可回滚回写协议（导演拍板默认：模式 2 · 全直落）`,
        `- 进度推送：\`POST ${statusUrl}\``,
        `- 改后标记回写：\`POST ${pushbackUrl}\``,
        `  - **流程**：① 修改正式分镜前，先对每一处准备改动的镜头保存改前完整原字段 \`origSnapshot\`（duration/camera/action/vfx/reaction/env/sfx/dialogue）；② 将全部 **🔴 必改硬伤 + 0～5 处克制可选升级** 直接落盘写入正式分镜、同步剧本与台词单，并跑通全部 CLI 门禁（0 Error）且确认墨鱼丸热同步一致；③ POST \`${pushbackUrl}\` 传 \`newAnnotations\` 数组（**务必每条都带 \`"autoApplied": true\` 与改前 \`"origSnapshot"\`**），审片台会自动把这些镜头在时间轴标成 **🩵 青蓝色 \`⚡AI已修\`**（导演看片没问题零点击直接过；不满意任意一镜直接点开「↩ 不满意·改回原版」1 秒回滚该镜！）：`,
        `    \`\`\`json`,
        `    {`,
        `      "statusState": "done",`,
        `      "stage": "✅ 整集总检已自动落实：X 处🔴必改 + Y 处✨升级（时间轴青标 ⚡AI已修 可单镜回滚）",`,
        `      "message": "总检改进已直接落盘并同步墨鱼丸，所有改动镜均已在时间轴青色标出且保留改前原版快照",`,
        `      "newAnnotations": [`,
        `        {`,
        `          "videoId": "<对应段落 videoId>",`,
        `          "targetSegNum": 1,`,
        `          "shotNo": 10,`,
        `          "auditKind": "fix 或 upgrade（必填：fix=🔴总检必改，upgrade=✨可选升级）",`,
        `          "autoApplied": true,`,
        `          "origSnapshot": {"duration":2.6,"camera":"...","action":"...","vfx":"...","reaction":"...","env":"...","sfx":"...","dialogue":"..."},`,
        `          "note": "【🔴必改 / ✨可选升级】一句话说清改进点",`,
        `          "aiResponse": {`,
        `            "understoodIntent": "...",`,
        `            "visualDiagnosis": "...",`,
        `            "howToRealize": "...",`,
        `            "continuityCheck": {"status":"ok","entryNote":"...","exitNote":"...","rippleWarning":""},`,
        `            "proposedChanges": {"duration":2.8,"camera":"...","action":"...","vfx":"...","reaction":"...","env":"...","sfx":"...","dialogue":"..."}`,
        `          }`,
        `        }`,
        `      ]`,
        `    }`,
        `    \`\`\``,
      ].join("\n");

      fs.writeFileSync(mdPath, mdText, "utf8");
      const relMd = path.relative(wsCur.root, mdPath);

      const triggerPrompt = [
        `你是导演审片台的终审总检导演。导演刚完成 **${drama.name} · ${docShort}** 的修改（共涉及 ${modifiedShotKeys.size} 处已改镜${totalDurOverrideShots ? `、${totalDurOverrideShots} 处时间线手调镜头秒数` : ""}），现在通过审片台一键发起「✅ 整集改后总检（CLI 门禁 + 自动落实 & 青标可回滚）」。`,
        `审片台已先为你实跑完本集项目 CLI 硬门禁（结果：**${cliSummary}**）和机械预扫雷（${preAlerts.length} 项），全部写入总检包：\`${mdPath}\`。`,
        `请先用 \`read_file\` 读取 \`${mdPath}\`（如涉及原著硬设定、角色音色或品味库红线，可按需核对 \`${path.join(wsCur.root, "rules_and_guides/taste_storyboard.md")}\` 与 \`${path.join(wsCur.root, "context_and_assets/assets_and_progress.md")}\`）。`,
        `请严格按导演拍板的【模式 2 · 全直落 + 青标可回滚】执行：`,
        `1. **🔴 必改硬伤（\`auditKind: "fix"\`）**：清零 CLI 门禁全部 Error/Warning、重复字段、语速飙红、非整数秒、前后镜连戏断层、踩品味库与资产/UI 红线的镜头；${totalDurOverrideShots ? `并严格按总检包「三+、时间线手调镜头秒数」同步缩短/调整对应镜头与段落总秒数（收紧动作密度、保证语速 ≤ 6.0 字/秒、微调凑整为整数秒）；` : ""}`,
        `2. **✨ 可选升级（\`auditKind: "upgrade"\`）**：仅针对 \`【⚡本轮已改】\` 的镜头或核心高潮/喜剧拐点，克制精选 **0～5 处** 真正能拔高视听/喜剧张力的微调（宁缺毋滥，严禁篡改导演金句意图）；`,
        `3. **直接落实 + 留底可回滚**：先为每个要改的镜头提取改前 \`origSnapshot\`，再把全部改进直接落盘写入正式分镜、反向同步剧本与台词审校单、跑通五项 CLI 硬门禁（0 Error）并核验墨鱼丸底层已热同步一致；最后按 \`${mdPath}\` 第五节协议回写 \`newAnnotations\`（务必每条带 \`"autoApplied": true\` 与改前 \`"origSnapshot"\`），让时间轴亮起 **🩵 青色 \`⚡AI已修\`**，导演不满意哪镜可 1 秒回滚原版！`,
        `开始检查前先 POST \`${statusUrl}\` 更新 \`{"state":"running","stage":"正在执行 ${docShort} 整集总检并自动落实（CLI门禁 + 青标可回滚）…"}\`。`,
      ].join("\n");

      let dispatched = false;
      let conversationId = "";
      const conversationTitle = `✅总检 · ${drama.name} · ${docShort}`;
      let dispatchError = "";

      if (autoDispatch) {
        const cfg = resolveAntigravityConfig();
        if (cfg.lsAddress && cfg.csrfToken) {
          try {
            const docKey = docName || "__all__";
            draft.episodePostAuditConvIds = draft.episodePostAuditConvIds || {};
            const prevConvId = draft.episodePostAuditConvIds[docKey];
            if (prevConvId) {
              fetch(`http://${cfg.lsAddress}/product.v1.ConversationService/UpdateConversation`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "Connect-Protocol-Version": "1",
                  "x-antigravity-csrf-token": cfg.csrfToken,
                },
                body: JSON.stringify({ conversationId: prevConvId, annotations: { archived: true } }),
              }).catch(() => {});
            }
            const payload = {
              title: conversationTitle,
              model: "pro",
              tags: ["review-studio", "post-audit", safeId(wsCur.id || "default")],
              prompt: [{ text: triggerPrompt }],
            };
            if (cfg.projectId) payload.projectId = cfg.projectId;

            const resp = await fetch(`http://${cfg.lsAddress}/product.v1.ConversationService/CreateConversation`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Connect-Protocol-Version": "1",
                "x-antigravity-csrf-token": cfg.csrfToken,
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(12_000),
            });
            const json = await resp.json().catch(() => ({}));
            if (resp.ok && json?.conversation?.id) {
              dispatched = true;
              conversationId = json.conversation.id;
              draft.episodePostAuditConvIds[docKey] = conversationId;
              saveDraft(dramaId, draft);
            } else {
              dispatchError = json?.message || `HTTP ${resp.status}`;
            }
          } catch (e) {
            dispatchError = e?.message || String(e);
          }
        } else {
          dispatchError = "未检测到本地 Antigravity 直连凭据";
        }
      }

      const nowAuditIso = new Date().toISOString();
      if (docName) {
        if (!draft.episodeAuditState || typeof draft.episodeAuditState !== "object") {
          draft.episodeAuditState = {};
        }
        const prevAud = draft.episodeAuditState[docName] || {};
        draft.episodeAuditState[docName] = {
          status: "running",
          startedAt: nowAuditIso,
          stage: dispatched ? "整集总检进行中…" : "总检包已就绪",
          prevStatus: prevAud.status === "done" ? "done" : prevAud.prevStatus,
          prevCompletedAt: prevAud.status === "done" ? prevAud.completedAt : prevAud.prevCompletedAt,
          prevFixCount: prevAud.status === "done" ? prevAud.fixCount : prevAud.prevFixCount,
          prevUpgradeCount: prevAud.status === "done" ? prevAud.upgradeCount : prevAud.prevUpgradeCount,
          prevDigest: prevAud.status === "done" ? prevAud.digest : prevAud.prevDigest,
          prevStage: prevAud.status === "done" ? prevAud.stage : prevAud.prevStage,
          prevManual: prevAud.status === "done" ? prevAud.manual : prevAud.prevManual,
          cleared: false,
        };
        saveDraft(dramaId, draft);
      }
      const episodeAuditSummary = reconcileEpisodeAuditSummary(dramaId, drama, draft, { readonly: true });

      const aiStatus = saveAiStatus(dramaId, {
        state: dispatched ? "running" : "queued",
        stage: dispatched
          ? `✅ 已直发专窗「${conversationTitle}」审查+升级（${cliSummary} · 预扫 ${preAlerts.length} 项）…`
          : `✅ 总检包已就绪（${cliSummary} · 预扫 ${preAlerts.length} 项），切回 Antigravity 粘贴指令即可开始`,
        message: `${docShort} 整集改后总检（${cliSummary}）`,
        conversationId,
        conversationTitle,
        dispatched,
        startedAt: nowAuditIso,
      });

      sendJson(res, 200, {
        ok: true,
        dispatched,
        conversationId,
        conversationTitle,
        dispatchError,
        mdPath,
        relMd,
        epFilePath,
        modifiedShotCount: modifiedShotKeys.size,
        cliSummary,
        cliFailCount,
        cliWarnTotal,
        cliResults: cliResults.map(({ label, ok, code, warnCount, errCount }) => ({
          label,
          ok,
          code,
          warnCount,
          errCount,
        })),
        preScanCount: preAlerts.length,
        preAlerts,
        triggerPrompt,
        markdownPreview: mdText,
        aiStatus,
        episodeAuditSummary,
      });
      return;
    }

    // =========================================================================
    // 1.5 ✨ 创作专房 API（拉片原创：左参考片 → 右剧本共创 → 锁剧本拆分镜 → 导出下游）
    // =========================================================================
    if (pathname === "/api/create/engine" && req.method === "GET") {
      const engine = await probeAntigravityEngineInfo();
      sendJson(res, 200, { ok: true, engine });
      return;
    }

    if (pathname === "/api/create/agy-sync" && req.method === "POST") {
      const body = await readJsonBody(req);
      const engine = await updateAntigravityConfig(body || {});
      sendJson(res, 200, { ok: true, engine });
      return;
    }

    if (pathname === "/api/create/projects" && req.method === "GET") {
      const engine = await probeAntigravityEngineInfo();
      sendJson(res, 200, { ok: true, projects: listCreationProjects(), engine });
      return;
    }

    if (pathname === "/api/create/projects" && req.method === "POST") {
      const body = await readJsonBody(req);
      const proj = createDefaultProject(body.title, body.episodeNo);
      saveCreationProject(proj);
      sendJson(res, 200, { ok: true, project: proj, projects: listCreationProjects() });
      return;
    }

    if (pathname.startsWith("/api/create/project-meta/") && req.method === "GET") {
      const projectId = pathname.slice("/api/create/project-meta/".length);
      sendJson(res, 200, { ok: true, ...getProjectFileMeta(projectId) });
      return;
    }

    if (pathname.startsWith("/api/create/project/") && req.method === "GET") {
      const projectId = pathname.slice("/api/create/project/".length);
      const proj = loadCreationProject(projectId);
      if (!proj) {
        sendJson(res, 404, { ok: false, error: "创作项目不存在" });
        return;
      }
      const engine = await probeAntigravityEngineInfo();
      sendJson(res, 200, { ok: true, project: proj, engine });
      return;
    }

    if (pathname.startsWith("/api/create/project/") && req.method === "POST") {
      const projectId = pathname.slice("/api/create/project/".length);
      const body = await readJsonBody(req);
      const existing = loadCreationProject(projectId) || createDefaultProject(body.title, body.episodeNo);
      const merged = { ...existing, ...body, id: existing.id };
      saveCreationProject(merged);
      sendJson(res, 200, { ok: true, project: merged });
      return;
    }

    if (pathname.startsWith("/api/create/project/") && req.method === "DELETE") {
      const projectId = pathname.slice("/api/create/project/".length);
      const out = deleteCreationProject(projectId);
      sendJson(res, 200, { ok: true, ...out, projects: listCreationProjects() });
      return;
    }

    if (pathname === "/api/create/analyze-cuts" && req.method === "POST") {
      const { projectId, clipId, threshold, sourceKind } = await readJsonBody(req);
      const out = await analyzeClipCuts(projectId, clipId, threshold, { sourceKind });
      sendJson(res, 200, { ok: true, ...out });
      return;
    }

    if (pathname === "/api/create/trim-mark" && req.method === "POST") {
      const { projectId, markId } = await readJsonBody(req);
      const out = await trimMarkClip(projectId, markId);
      sendJson(res, 200, { ok: true, ...out });
      return;
    }

    if (pathname === "/api/create/clip-waveform" && req.method === "GET") {
      const projectId = urlObj.searchParams.get("projectId") || "";
      const clipId = urlObj.searchParams.get("clipId") || "";
      const out = await extractClipWaveform(projectId, clipId, 240);
      sendJson(res, 200, { ok: true, ...out });
      return;
    }

    if (pathname === "/api/create/source-scripts" && req.method === "GET") {
      sendJson(res, 200, { ok: true, files: listAvailableSourceScripts() });
      return;
    }

    if (pathname === "/api/create/source-script" && req.method === "GET") {
      const rel = urlObj.searchParams.get("rel") || "";
      const out = readAvailableSourceScript(rel);
      sendJson(res, 200, { ok: true, ...out });
      return;
    }

    if (pathname === "/api/create/dispatch-ai" && req.method === "POST") {
      const { projectId, action, instruction, selection, webBenchmarkReq, targetStage, model } = await readJsonBody(req);
      const out = await dispatchCreationToAntigravity(projectId, {
        action,
        instruction,
        selection,
        webBenchmarkReq,
        targetStage,
        model,
        port: PORT,
      });
      sendJson(res, 200, out);
      return;
    }

    // =========================================================================
    // 1.6 📚 方法论调用库 API（本地结构化规则库 + 外部参考网站目录 + 自定义规则持久化）
    // =========================================================================
    if (pathname === "/api/methodology/list" && req.method === "GET") {
      sendJson(res, 200, { ok: true, ...listMethodologyDocs() });
      return;
    }

    if (pathname.startsWith("/api/methodology/doc/") && req.method === "GET") {
      const docId = pathname.slice("/api/methodology/doc/".length);
      const doc = readMethodologyDoc(docId);
      if (!doc) {
        sendJson(res, 404, { ok: false, error: "方法论文档不存在" });
        return;
      }
      sendJson(res, 200, { ok: true, doc });
      return;
    }

    if (pathname === "/api/methodology/doc" && req.method === "POST") {
      const body = await readJsonBody(req);
      const doc = saveCustomMethodologyDoc(body || {});
      sendJson(res, 200, { ok: true, doc, ...listMethodologyDocs() });
      return;
    }

    if (pathname.startsWith("/api/methodology/doc/") && req.method === "DELETE") {
      const docId = pathname.slice("/api/methodology/doc/".length);
      const out = deleteCustomMethodologyDoc(docId);
      sendJson(res, 200, { ok: true, ...out, ...listMethodologyDocs() });
      return;
    }

    if (pathname === "/api/methodology/mode" && req.method === "POST") {
      const body = await readJsonBody(req);
      const mode = saveCustomMode(body || {});
      sendJson(res, 200, { ok: true, mode, ...listMethodologyDocs() });
      return;
    }

    if (pathname.startsWith("/api/methodology/mode/") && req.method === "DELETE") {
      const modeId = pathname.slice("/api/methodology/mode/".length);
      const out = deleteCustomMode(modeId);
      sendJson(res, 200, { ok: true, ...out, ...listMethodologyDocs() });
      return;
    }

    if (pathname.startsWith("/api/create/drama-cast/") && req.method === "GET") {
      const dramaId = pathname.slice("/api/create/drama-cast/".length);
      const out = await extractDramaCastForCreation(dramaId);
      sendJson(res, 200, out);
      return;
    }

    if (pathname.startsWith("/api/create/ai-poll/") && req.method === "GET") {
      const projectId = pathname.slice("/api/create/ai-poll/".length);
      const out = await pollAntigravityStatus(projectId);
      sendJson(res, 200, out);
      return;
    }

    if (pathname.startsWith("/api/create/ai-status/") && req.method === "POST") {
      const projectId = pathname.slice("/api/create/ai-status/".length);
      const body = await readJsonBody(req);
      const proj = loadCreationProject(projectId);
      if (!proj) {
        sendJson(res, 404, { ok: false, error: "创作项目不存在" });
        return;
      }
      proj.aiStatus = { ...(proj.aiStatus || {}), ...body, updatedAt: new Date().toISOString() };
      saveCreationProject(proj);
      sendJson(res, 200, { ok: true, aiStatus: proj.aiStatus });
      return;
    }

    if (pathname.startsWith("/api/create/ai-pushback/") && req.method === "POST") {
      const projectId = pathname.slice("/api/create/ai-pushback/".length);
      const body = await readJsonBody(req);
      const proj = applyCreationAiPushback(projectId, body);
      sendJson(res, 200, { ok: true, project: proj });
      return;
    }

    if (pathname === "/api/create/export-downstream" && req.method === "POST") {
      const { projectId, epNo, slug, attachDramaId } = await readJsonBody(req);
      const out = exportCreationDownstream(projectId, {
        epNo,
        slug,
        attachDramaId,
        loadDraftFn: loadDraft,
        saveDraftFn: saveDraft,
      });
      sendJson(res, 200, out);
      return;
    }

    // 1.85 路线 3（漫剧/短剧精改）底盘 API：原著轻量索引、全剧水位与溢出消解、本机 CLI 看片听词、跨项目技法库
    if (pathname === "/api/adaptation/cli-status" && req.method === "GET") {
      sendJson(res, 200, { ok: true, ...getCliEngineStatus() });
      return;
    }

    if (pathname === "/api/adaptation/novel" && req.method === "GET") {
      const status = getNovelStatus({ autoIndex: true });
      sendJson(res, 200, { ok: true, novel: status });
      return;
    }

    if (pathname === "/api/adaptation/novel/reindex" && req.method === "POST") {
      const idx = indexNovelDirectory();
      sendJson(res, 200, { ok: true, novel: { mounted: idx.files.length > 0, ...idx } });
      return;
    }

    if (pathname === "/api/adaptation/novel/upload" && req.method === "POST") {
      const { filename, contentBase64, contentText } = await readJsonBody(req);
      const buf = contentBase64
        ? Buffer.from(String(contentBase64), "base64")
        : Buffer.from(String(contentText || ""), "utf8");
      if (!buf.length) {
        sendJson(res, 400, { ok: false, error: "原著文件内容为空" });
        return;
      }
      const out = saveUploadedNovelFile(filename || "原著小说.txt", buf);
      sendJson(res, 200, out);
      return;
    }

    if (pathname === "/api/adaptation/novel/chapter" && req.method === "GET") {
      const no = Number(urlObj.searchParams.get("no") || 1);
      const ch = readNovelChapterText(no);
      if (!ch) {
        sendJson(res, 404, { ok: false, error: `未找到第 ${no} 章` });
        return;
      }
      sendJson(res, 200, { ok: true, chapter: ch });
      return;
    }

    // 1.86 v2.4.6 第0步「📖 小说原著」专房 API（原著总览 / 分页正文 / 全书搜索 / 导演划重点 / 情报卡 / 选章直发下一集）
    if (pathname === "/api/novel/overview" && req.method === "GET") {
      const docName = urlObj.searchParams.get("doc") || "";
      const reindex = urlObj.searchParams.get("reindex") === "1";
      const data = getNovelOverview({ docName, forceReindex: reindex });
      sendJson(res, 200, { ok: true, ...data });
      return;
    }

    if (pathname === "/api/novel/chapters" && req.method === "GET") {
      const listParam = urlObj.searchParams.get("list") || "";
      const from = Number(urlObj.searchParams.get("from") || 0);
      const to = Number(urlObj.searchParams.get("to") || 0);
      let nums = [];
      if (listParam) {
        nums = listParam.split(",").map((x) => Number(x.trim())).filter(Boolean);
      } else if (from > 0) {
        const end = Math.min(from + 9, to >= from ? to : from);
        for (let i = from; i <= end; i++) nums.push(i);
      }
      const chapters = getNovelChapters(nums);
      sendJson(res, 200, { ok: true, chapters });
      return;
    }

    if (pathname === "/api/novel/search" && req.method === "GET") {
      const q = urlObj.searchParams.get("q") || "";
      const limit = Math.min(80, Math.max(5, Number(urlObj.searchParams.get("limit") || 40)));
      const resData = searchNovel(q, { limit });
      sendJson(res, 200, { ok: true, ...resData });
      return;
    }

    if (pathname === "/api/novel/marks" && req.method === "POST") {
      const body = await readJsonBody(req);
      const out = upsertNovelMark(body || {});
      sendJson(res, 200, { ok: true, ...out });
      return;
    }

    if (pathname.startsWith("/api/novel/marks/") && req.method === "DELETE") {
      const markId = decodeURIComponent(pathname.slice("/api/novel/marks/".length));
      const out = deleteNovelMark(markId);
      sendJson(res, 200, out);
      return;
    }

    if (pathname === "/api/novel/dossier" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dossier = saveNovelDossier(body || {});
      sendJson(res, 200, { ok: true, dossier });
      return;
    }

    if (pathname === "/api/novel/upload" && req.method === "POST") {
      const { filename, contentBase64, contentText } = await readJsonBody(req);
      const buf = contentBase64
        ? Buffer.from(String(contentBase64), "base64")
        : Buffer.from(String(contentText || ""), "utf8");
      if (!buf.length) {
        sendJson(res, 400, { ok: false, error: "原著文件内容为空" });
        return;
      }
      const out = saveUploadedNovelFile(filename || "原著小说.txt", buf);
      sendJson(res, 200, out);
      return;
    }

    if ((pathname === "/api/novel/dispatch-next-ep" || pathname === "/api/novel/dispatch-dossier") && req.method === "POST") {
      const body = await readJsonBody(req);
      const isDossier = pathname === "/api/novel/dispatch-dossier";
      const built = isDossier
        ? buildDossierGenPrompt({ fromChapter: body?.fromChapter, toChapter: body?.toChapter })
        : buildNextEpisodePrompt({
            chapterNos: body?.chapterNos || [],
            nextEpNum: body?.nextEpNum,
            extraNote: body?.extraNote || "",
          });

      let dispatched = false;
      let conversationId = "";
      let dispatchError = "";
      const autoDispatch = body?.autoDispatch !== false;
      if (autoDispatch) {
        const cfg = resolveAntigravityConfig();
        if (cfg.lsAddress && cfg.csrfToken) {
          try {
            const wsCur = getWs();
            const payload = {
              title: built.title,
              model: "pro",
              tags: ["novel-studio", safeId(wsCur.id || "default")],
              prompt: [{ text: built.prompt }],
            };
            if (cfg.projectId) payload.projectId = cfg.projectId;
            const resp = await fetch(`http://${cfg.lsAddress}/product.v1.ConversationService/CreateConversation`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Connect-Protocol-Version": "1",
                "x-antigravity-csrf-token": cfg.csrfToken,
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(12_000),
            });
            const json = await resp.json().catch(() => ({}));
            if (resp.ok && json?.conversation?.id) {
              dispatched = true;
              conversationId = json.conversation.id;
            } else {
              dispatchError = json?.message || `HTTP ${resp.status}`;
            }
          } catch (e) {
            dispatchError = e?.message || String(e);
          }
        } else {
          dispatchError = "未检测到本地 Antigravity 直连凭据";
        }
      }
      sendJson(res, 200, {
        ok: true,
        dispatched,
        conversationId,
        conversationTitle: built.title,
        dispatchError,
        prompt: built.prompt,
      });
      return;
    }

    // v2.4.7: Stage 0 单元分集大纲审片台拍板 / 提修改意见（落盘记录 + 直发 Antigravity）
    if (pathname === "/api/novel/unit-outline/approve" && req.method === "POST") {
      const body = await readJsonBody(req);
      const fileName = String(body?.fileName || "").trim();
      const action = body?.action === "revise" ? "revise" : "approve";
      const note = String(body?.note || "").trim();
      const epNum = Number(body?.epNum || 1);
      const approval = saveUnitOutlineApproval({
        fileName,
        approved: action === "approve",
        note,
      });
      const built = buildStage1ScriptFromUnitPrompt({ fileName, epNum, action, note });
      const wsGate = getWs();
      const gateEvent = enqueueGateEvent(wsGate, {
        type: action === "approve" ? "unit_outline_approved" : "unit_outline_revise",
        fileName,
        epNum,
        note,
        nextStep: action === "approve" ? `Stage 1：写第${String(epNum).padStart(2, "0")}集正式剧本` : "Stage 0：按导演意见修订单元大纲",
        prompt: built.prompt,
      });
      const controllerOnline = isControllerListening(wsGate);

      // 同步写入 active_marks.json 方便主会话总控随时读取
      try {
        const wsCur = getWs();
        let curMarks = fs.existsSync(wsCur.activeMarksFile)
          ? JSON.parse(fs.readFileSync(wsCur.activeMarksFile, "utf8"))
          : {};
        if (!curMarks || typeof curMarks !== "object" || Array.isArray(curMarks)) curMarks = { marks: Array.isArray(curMarks) ? curMarks : [] };
        curMarks.unitOutlineAction = {
          fileName,
          action,
          epNum,
          note,
          updatedAt: new Date().toISOString(),
        };
        fs.mkdirSync(path.dirname(wsCur.activeMarksFile), { recursive: true });
        fs.writeFileSync(wsCur.activeMarksFile, JSON.stringify(curMarks, null, 2), "utf8");
      } catch {}

      let dispatched = false;
      let conversationId = "";
      let dispatchError = "";
      // 总控 AI 在线监听时直接交棒给它（同一对话接力，不另开新对话）；不在线才兜底新开 AI 对话
      if (!controllerOnline && body?.autoDispatch !== false) {
        const cfg = resolveAntigravityConfig();
        if (cfg.lsAddress && cfg.csrfToken) {
          try {
            const wsCur = getWs();
            const payload = {
              title: built.title,
              model: "pro",
              tags: ["novel-studio", "stage0-gate", safeId(wsCur.id || "default")],
              prompt: [{ text: built.prompt }],
            };
            if (cfg.projectId) payload.projectId = cfg.projectId;
            const resp = await fetch(`http://${cfg.lsAddress}/product.v1.ConversationService/CreateConversation`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Connect-Protocol-Version": "1",
                "x-antigravity-csrf-token": cfg.csrfToken,
              },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(12_000),
            });
            const json = await resp.json().catch(() => ({}));
            if (resp.ok && json?.conversation?.id) {
              dispatched = true;
              conversationId = json.conversation.id;
            } else {
              dispatchError = json?.message || `HTTP ${resp.status}`;
            }
          } catch (e) {
            dispatchError = e?.message || String(e);
          }
        } else {
          dispatchError = "未检测到本地 Antigravity 直连凭据（已生成一键指令，可复制发给 AI）";
        }
      }
      sendJson(res, 200, {
        ok: true,
        approval,
        handoff: controllerOnline ? "controller" : dispatched ? "new_conversation" : "manual",
        gateEventId: gateEvent.id,
        dispatched,
        conversationId,
        conversationTitle: built.title,
        dispatchError,
        prompt: built.prompt,
      });
      return;
    }

    // v2.4.8: 交棒状态 & 剧本定稿交棒（② 剧本分镜「点此定稿」→ 通知总控进入 Stage 2 分镜）
    if (pathname === "/api/gate/status" && req.method === "GET") {
      const wsCur = getWs();
      const events = readGateQueue(wsCur);
      sendJson(res, 200, {
        ok: true,
        controllerListening: isControllerListening(wsCur),
        pending: events.filter((e) => e.status === "pending"),
        recent: events.slice(-8).reverse(),
      });
      return;
    }

    if (pathname === "/api/gate/script-lock" && req.method === "POST") {
      const body = await readJsonBody(req);
      const wsCur = getWs();
      const docName = String(body?.docName || "");
      const epM = docName.match(/第\s*0*(\d+)\s*集/);
      const epNum = Number(body?.epNum || (epM ? epM[1] : 1));
      const epStr = String(epNum).padStart(2, "0");
      const evt = enqueueGateEvent(wsCur, {
        type: "script_locked",
        fileName: docName,
        epNum,
        note: String(body?.note || ""),
        nextStep: `Wave 2：按已定稿剧本 v3.1.0 三路并行（前半分镜+后半分镜+增量资产卡）→ 四脚本校验+切缝复查 → 免重启推墨鱼丸`,
        prompt: [
          `导演已在审片台「② 剧本分镜」定稿第${epStr}集剧本 \`${path.join(wsCur.scriptDir, path.basename(docName))}\`。`,
          `请按大觉工作流 v3.1.0 manual（\`rules_and_guides/multi_agent_workflow.md\`）执行 Wave 2–3：读取剧本第三节 SSOT 白名单并签发切缝硬契约 → 常规集（≥7段）三路并行派发 A前半段分镜 / B后半段分镜+资产汇总 / C本集增量 MJ+GPT 双轨资产卡 → 合并并实跑 validate_moyuwan_contract.py + validate_storyboard.py + check_continuity.py + validate_asset_cards.py（全 0 Error 0 Warning）→ 人工 5 秒复查切缝 2 镜 → 更新账本并 \`sync_to_moyuwan.mjs --staging\` 免重启推送 → \`project_doctor.py\` 全绿后汇报。`,
        ].join("\n"),
      });
      sendJson(res, 200, { ok: true, gateEventId: evt.id, controllerListening: isControllerListening(wsCur) });
      return;
    }

    if (pathname === "/api/adaptation/episode-map" && req.method === "GET") {
      sendJson(res, 200, { ok: true, episodeMap: loadEpisodeMap(), ledger: loadAdaptationLedger() });
      return;
    }

    if (pathname === "/api/adaptation/episode-map/upsert" && req.method === "POST") {
      const body = await readJsonBody(req);
      const episodeMap = upsertEpisodeMapping(body || {});
      sendJson(res, 200, { ok: true, episodeMap });
      return;
    }

    if (pathname === "/api/adaptation/episode-map/resolve-overflow" && req.method === "POST") {
      const { overflowId, sourceNewEp, strategy } = await readJsonBody(req);
      const episodeMap = resolveEpisodeOverflow({ overflowId, sourceNewEp, strategy });
      sendJson(res, 200, { ok: true, episodeMap });
      return;
    }

    if (pathname === "/api/adaptation/ledger/append" && req.method === "POST") {
      const body = await readJsonBody(req);
      const out = appendAdaptationLedgerEntry(body || {});
      sendJson(res, 200, out);
      return;
    }

    if (pathname === "/api/adaptation/transcript" && req.method === "GET") {
      const clipId = urlObj.searchParams.get("clipId") || "";
      sendJson(res, 200, { ok: true, transcript: getClipTranscript(clipId) });
      return;
    }

    if (pathname === "/api/adaptation/transcript/import-srt" && req.method === "POST") {
      const { clipId, text } = await readJsonBody(req);
      if (!clipId) {
        sendJson(res, 400, { ok: false, error: "缺少 clipId" });
        return;
      }
      const transcript = importSrtTranscript(clipId, text || "");
      sendJson(res, 200, { ok: true, transcript });
      return;
    }

    if (pathname === "/api/adaptation/transcript/save" && req.method === "POST") {
      const { clipId, data } = await readJsonBody(req);
      if (!clipId) {
        sendJson(res, 400, { ok: false, error: "缺少 clipId" });
        return;
      }
      const transcript = saveClipTranscript(clipId, data || {});
      sendJson(res, 200, { ok: true, transcript });
      return;
    }

    if (pathname === "/api/adaptation/transcript/analyze-cli" && req.method === "POST") {
      const { projectId, clipId, directorNote, sourceKind, extractOnly } = await readJsonBody(req);
      const proj = projectId ? loadCreationProject(projectId) : null;
      const clip = (proj?.clips || []).find((c) => c.id === clipId);
      if (!clip) {
        sendJson(res, 404, { ok: false, error: "未找到指定参考视频" });
        return;
      }
      const absVideo = resolveReviewMediaAbs(clip.url || clip.relPath);
      if (!absVideo) {
        sendJson(res, 404, { ok: false, error: "视频本地路径不存在" });
        return;
      }
      if (extractOnly) {
        const audio = await extractClipAudioForAi(absVideo, clipId);
        sendJson(res, 200, { ok: true, ...audio });
        return;
      }
      const out = await runLocalGeminiCliAnalyze({
        clipId,
        absVideoPath: absVideo,
        cuts: clip.cuts || [],
        directorNote: directorNote || proj?.remixConfig?.directorDictation || "",
        sourceKind: sourceKind || proj?.remixConfig?.sourceKind || "live",
      });
      sendJson(res, 200, out);
      return;
    }

    if (pathname === "/api/adaptation/techniques" && req.method === "GET") {
      sendJson(res, 200, { ok: true, ...listTechniqueLibrary() });
      return;
    }

    if (pathname === "/api/adaptation/techniques/save" && req.method === "POST") {
      const body = await readJsonBody(req);
      const item = saveTechniqueLibraryItem(body || {});
      sendJson(res, 200, { ok: true, item, ...listTechniqueLibrary() });
      return;
    }

    if (pathname === "/api/adaptation/techniques/delete" && req.method === "POST") {
      const { id } = await readJsonBody(req);
      const out = deleteTechniqueLibraryItem(id);
      sendJson(res, 200, out);
      return;
    }

    if (pathname === "/api/adaptation/dual-deck-context" && req.method === "GET") {
      sendJson(res, 200, { ok: true, context: getDualDeckContext() });
      return;
    }

    if (pathname === "/api/adaptation/handoff" && req.method === "GET") {
      sendJson(res, 200, { ok: true, handoff: loadEpisodeHandoff() });
      return;
    }

    if (pathname === "/api/adaptation/handoff/save" && req.method === "POST") {
      const body = await readJsonBody(req);
      const handoff = saveEpisodeHandoffNote(body || {});
      sendJson(res, 200, { ok: true, handoff });
      return;
    }

    // 1.9 Visual Storyboard Frame Generation Request & Pushback (精审页一键生图：单镜高清 + 多格整图 + Antigravity 自动唤醒 + 幂等防重)
    const FRAME_REQ_FILE = getWs().activeFrameReqFile;
    if (pathname === "/api/gemini-quota" && req.method === "GET") {
      sendJson(res, 200, { ok: true, quota: getGeminiQuotaSummary() });
      return;
    }

    if (pathname === "/api/gemini-quota" && req.method === "POST") {
      const body = await readJsonBody(req);
      const ledger = loadGeminiLedger();
      const cfg = ledger.config;
      if (body.monthlyBudgetUsd !== undefined && Number.isFinite(Number(body.monthlyBudgetUsd)) && Number(body.monthlyBudgetUsd) > 0) {
        cfg.monthly_budget_usd = Number(Number(body.monthlyBudgetUsd).toFixed(2));
      }
      if (body.hardCapUsd !== undefined && Number.isFinite(Number(body.hardCapUsd)) && Number(body.hardCapUsd) > 0) {
        cfg.hard_cap_usd = Number(Number(body.hardCapUsd).toFixed(2));
      }
      if (body.warnPct !== undefined && Number.isFinite(Number(body.warnPct)) && Number(body.warnPct) > 0) {
        cfg.warn_pct = Number(Number(body.warnPct).toFixed(1));
      }
      if (body.defaultModel && !GEMINI_VIDEO_BLOCK_RE.test(String(body.defaultModel)) && GEMINI_IMAGE_MODELS[body.defaultModel]) {
        cfg.default_model = String(body.defaultModel);
      }
      cfg.default_size = "1K";
      if (body.adjustSpentUsd !== undefined && Number.isFinite(Number(body.adjustSpentUsd))) {
        const cur = getGeminiQuotaSummary();
        const delta = Number((Number(body.adjustSpentUsd) - cur.spentUsd).toFixed(6));
        ledger.entries.push({
          timestamp: new Date().toISOString(),
          month: getCurrentMonthStr(),
          kind: "adjust",
          cost_usd: delta,
          note: String(body.note || "审片台手动对账校准").slice(0, 120),
        });
      }
      saveGeminiLedger(ledger);
      sendJson(res, 200, { ok: true, quota: getGeminiQuotaSummary() });
      return;
    }

    if (pathname === "/api/request-visual-frames" && req.method === "POST") {
      const body = await readJsonBody(req);
      const ws = getWs();
      const incomingMode = String(body.mode || "hd_per_shot_plus_grid");
      const isIncomingGemini = incomingMode.startsWith("gemini_");
      // 幂等防重锁：仅拦截非 Gemini 的整段重发；Gemini 通道走全局 FIFO 队列支持自由切段连续排队！
      if (!isIncomingGemini && !body.force && fs.existsSync(FRAME_REQ_FILE)) {
        try {
          const prev = JSON.parse(fs.readFileSync(FRAME_REQ_FILE, "utf8"));
          const ageMs = Date.now() - Date.parse(prev.requestedAt || 0);
          if (
            prev &&
            (prev.state === "running" || prev.state === "requested") &&
            prev.videoId === (body.videoId || "") &&
            prev.mode === (body.mode || "hd_per_shot_plus_grid") &&
            ageMs >= 0 &&
            ageMs < 90_000
          ) {
            sendJson(res, 200, {
              ok: true,
              deduped: true,
              dispatched: Boolean(prev.dispatched),
              message: "该段画面正在后台生成中，请稍候（防重复触发）",
              request: prev,
            });
            return;
          }
        } catch {}
      }

      const resolvedStyleHint =
        String(body.styleHint || "").trim() ||
        String(ws.styleHint || "").trim() ||
        "电影级 16:9 宽银幕高质量分镜画面";

      const reqPayload = {
        id: `freq_${Date.now().toString(36)}`,
        state: "requested",
        dispatched: false,
        conversationId: "",
        requestedAt: new Date().toISOString(),
        workspaceId: ws.id,
        dramaId: body.dramaId || "",
        docName: body.docName || "",
        videoId: body.videoId || "",
        segTitle: body.segTitle || "",
        mode: body.mode || "hd_per_shot_plus_grid",
        targetShotNo: body.targetShotNo || null,
        shots: Array.isArray(body.shots) ? body.shots : [],
        shotHashes: body.shotHashes && typeof body.shotHashes === "object" ? body.shotHashes : {},
        stylePreset: ws.stylePreset || "",
        styleHint: resolvedStyleHint,
      };
      fs.mkdirSync(ws.reviewDir, { recursive: true });
      fs.writeFileSync(FRAME_REQ_FILE, JSON.stringify(reqPayload, null, 2), "utf8");

      // 🍌 Gemini 1K/2K 图片 API 全局 FIFO 后台排队通道（可切镜/切段/切剧连续提交，不覆盖、不撞限流、严禁视频）
      const isGeminiMode =
        reqPayload.mode === "gemini_fast" ||
        reqPayload.mode === "gemini_stale" ||
        reqPayload.mode === "gemini_single" ||
        reqPayload.mode === "gemini_episode" ||
        reqPayload.mode === "gemini_highlights" ||
        reqPayload.mode === "gemini_board" ||
        reqPayload.mode === "gemini_board_episode";
      if (isGeminiMode) {
        if (!fs.existsSync(GEMINI_API_BIN)) {
          sendJson(res, 400, { ok: false, error: `未找到 gemini-api CLI（${GEMINI_API_BIN}）` });
          return;
        }
        const quotaNow = getGeminiQuotaSummary();
        const chosenModel =
          body.geminiModel && GEMINI_IMAGE_MODELS[body.geminiModel] && !GEMINI_VIDEO_BLOCK_RE.test(String(body.geminiModel))
            ? String(body.geminiModel)
            : quotaNow.defaultModel;
        const isBoardMode = reqPayload.mode === "gemini_board" || reqPayload.mode === "gemini_board_episode";
        const chosenSize =
          isBoardMode && GEMINI_IMAGE_MODELS[chosenModel]?.standard?.["2K"]
            ? "2K"
            : "1K";
        if (quotaNow.spentUsd >= quotaNow.hardCapUsd) {
          sendJson(res, 400, {
            ok: false,
            error: `已达到本月本地硬上限（$${quotaNow.spentUsd.toFixed(4)} / $${quotaNow.hardCapUsd.toFixed(2)}），已拦截生成！请先核对 AI Studio 账单或调整上限。`,
          });
          return;
        }

        const rawTasks = Array.isArray(body.tasks) && body.tasks.length
          ? body.tasks
          : [{ videoId: reqPayload.videoId, segTitle: reqPayload.segTitle, shotHashes: reqPayload.shotHashes, shots: reqPayload.shots }];

        // 自动扫描角色参考图（Lite 档为了最省最快默认不传参考图）
        const refImages = [];
        try {
          const walkRefs = (dir, depth = 0) => {
            if (depth > 2 || !fs.existsSync(dir)) return;
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = path.join(dir, ent.name);
              if (ent.isDirectory()) walkRefs(full, depth + 1);
              else if (/\.(jpg|jpeg|png|webp)$/i.test(ent.name) && refImages.length < 2) refImages.push(full);
            }
          };
          walkRefs(ws.assetsDir);
        } catch {}
        const useRefs = chosenModel === "gemini-3.1-flash-lite-image" ? [] : refImages;

        // 若上一轮队列已经结束，开启全新计数轮次；若仍在运行中，直接追加到队列尾部！
        if (geminiQueueState.state !== "running") {
          geminiQueueState = {
            id: reqPayload.id,
            state: "running",
            engine: `gemini_${chosenModel}`,
            totalCount: 0,
            completedCount: 0,
            failedCount: 0,
            failedShots: [],
            currentSegTitle: "",
            cancelled: false,
            updatedAt: new Date().toISOString(),
            completedAt: "",
          };
        } else {
          geminiQueueState.cancelled = false;
          geminiQueueState.engine = `gemini_${chosenModel}`;
        }

        let addedCount = 0;
        let skippedDup = 0;
        for (const t of rawTasks) {
          const tVid = t.videoId || reqPayload.videoId;
          const tSegTitle = t.segTitle || reqPayload.segTitle || "seg";
          const safeSegTag = String(tSegTitle).replace(/[^a-zA-Z0-9\u4e00-\u9fff]+/g, "");
          if (isBoardMode) {
            const dedupeKey = `${ws.id}::${reqPayload.dramaId}::${tVid}::board`;
            if (geminiActiveKeys.has(dedupeKey)) {
              skippedDup++;
              continue;
            }
            const shotKey = `${tVid}::board`;
            const boardShots = Array.isArray(t.shots) ? t.shots : [];
            const prompt = buildGeminiBoardPrompt(resolvedStyleHint, boardShots, useRefs);
            geminiActiveKeys.add(dedupeKey);
            geminiActiveShotKeys.add(shotKey);
            geminiQueue.push({
              key: dedupeKey,
              shotKey,
              isFullBoard: true,
              boardShotCount: boardShots.length,
              reqId: reqPayload.id,
              workspaceId: ws.id,
              dramaId: reqPayload.dramaId,
              videoId: tVid,
              segTitle: tSegTitle,
              safeSegTag,
              shotNo: 0,
              padNo: "board",
              shotHash: "",
              shotTitle: "完整分镜整图",
              prompt,
              model: chosenModel,
              size: chosenSize,
              useRefs,
              framesDir: ws.subdirs.frames,
              storyboardsDir: ws.subdirs.storyboards,
              frameReqFile: FRAME_REQ_FILE,
            });
            addedCount++;
            continue;
          }
          for (const s of t.shots || []) {
            const shotNo = Number(s.shotNo || 1);
            const dedupeKey = `${ws.id}::${reqPayload.dramaId}::${tVid}::${shotNo}`;
            if (geminiActiveKeys.has(dedupeKey)) {
              skippedDup++;
              continue;
            }
            const shotKey = `${tVid}::${shotNo}`;
            const prompt = [
              resolvedStyleHint,
              `16:9电影宽银幕单幅画面（严禁拼格、严禁分格、严禁文字水印、严禁编号）`,
              useRefs.length ? `请严格保持参考图中主角的外貌、发型与服装一致性` : "",
              s.camera ? `景别运镜：${s.camera}` : "",
              s.action ? `画面内容：${String(s.action).slice(0, 320)}` : s.title || "",
            ]
              .filter(Boolean)
              .join("，");
            geminiActiveKeys.add(dedupeKey);
            geminiActiveShotKeys.add(shotKey);
            geminiQueue.push({
              key: dedupeKey,
              shotKey,
              reqId: reqPayload.id,
              workspaceId: ws.id,
              dramaId: reqPayload.dramaId,
              videoId: tVid,
              segTitle: tSegTitle,
              safeSegTag,
              shotNo,
              padNo: String(shotNo).padStart(2, "0"),
              shotHash: t.shotHashes?.[String(shotNo)] || reqPayload.shotHashes?.[String(shotNo)] || "",
              shotTitle: s.title || "",
              prompt,
              model: chosenModel,
              size: chosenSize,
              useRefs,
              framesDir: ws.subdirs.frames,
              frameReqFile: FRAME_REQ_FILE,
            });
            addedCount++;
          }
        }

        if (addedCount > 0) {
          geminiQueueState.totalCount += addedCount;
          if (!geminiQueueState.currentSegTitle) {
            const first = geminiQueue[0];
            geminiQueueState.currentSegTitle = first
              ? (first.isFullBoard ? `${first.segTitle} · 完整分镜整图` : `${first.segTitle} · 镜${first.shotNo}`)
              : reqPayload.segTitle;
          }
        }
        syncGeminiStatusToFile(FRAME_REQ_FILE);
        startGeminiQueueWorkers();

        const snap = getGeminiQueueSnapshot();
        reqPayload.id = snap.id;
        reqPayload.state = snap.state;
        reqPayload.dispatched = true;
        reqPayload.engine = snap.engine;
        reqPayload.totalCount = snap.totalCount;
        reqPayload.completedCount = snap.completedCount;
        reqPayload.failedCount = snap.failedCount;
        reqPayload.currentSegTitle = snap.currentSegTitle;
        reqPayload.cancelled = false;

        sendJson(res, 200, {
          ok: true,
          dispatched: true,
          queued: addedCount > 0 && snap.pendingCount > addedCount,
          addedCount,
          skippedDup,
          deduped: addedCount === 0 && skippedDup > 0,
          message: addedCount === 0 && skippedDup > 0 ? "所选镜头已在排队生成中，未重复提交" : undefined,
          engine: snap.engine,
          quota: getGeminiQuotaSummary(),
          geminiQueue: snap,
          request: reqPayload,
        });
        return;
      }

      // 🚀 智谱 cogview-3-flash 极速直连通道（支持单段/补绘/单镜/整集；2路稳健并发 + 429自动退避重试 + 实时取消）
      const isZhipuMode =
        reqPayload.mode === "zhipu_fast" ||
        reqPayload.mode === "zhipu_stale" ||
        reqPayload.mode === "zhipu_single" ||
        reqPayload.mode === "zhipu_episode";
      if (isZhipuMode) {
        const zhipuCfgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), ".zhipu_config.json");
        let zhipuCfg = null;
        try {
          if (fs.existsSync(zhipuCfgPath)) zhipuCfg = JSON.parse(fs.readFileSync(zhipuCfgPath, "utf8"));
        } catch {}
        const apiKey = String(zhipuCfg?.apiKey || process.env.ZHIPU_API_KEY || "").trim();
        if (!apiKey) {
          sendJson(res, 400, { ok: false, error: "未配置智谱 API Key（tools/.zhipu_config.json）" });
          return;
        }
        // 支持整集批量任务队列：tasks = [{ videoId, segTitle, shotHashes, shots: [...] }, ...]
        const rawTasks = Array.isArray(body.tasks) && body.tasks.length
          ? body.tasks
          : [{ videoId: reqPayload.videoId, segTitle: reqPayload.segTitle, shotHashes: reqPayload.shotHashes, shots: reqPayload.shots }];
        const flatQueue = [];
        for (const t of rawTasks) {
          for (const s of t.shots || []) {
            flatQueue.push({
              videoId: t.videoId || reqPayload.videoId,
              segTitle: t.segTitle || reqPayload.segTitle,
              shotHash: t.shotHashes?.[String(s.shotNo)] || reqPayload.shotHashes?.[String(s.shotNo)] || "",
              shot: s,
            });
          }
        }

        reqPayload.state = "running";
        reqPayload.dispatched = true;
        reqPayload.engine = "zhipu_cogview3_flash";
        reqPayload.totalCount = flatQueue.length;
        reqPayload.completedCount = 0;
        reqPayload.failedCount = 0;
        reqPayload.currentSegTitle = flatQueue[0]?.segTitle || reqPayload.segTitle;
        reqPayload.cancelled = false;
        fs.writeFileSync(FRAME_REQ_FILE, JSON.stringify(reqPayload, null, 2), "utf8");

        const wsSnapshot = { ...ws };
        const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
        const isCancelled = () => {
          try {
            if (!fs.existsSync(FRAME_REQ_FILE)) return false;
            const cur = JSON.parse(fs.readFileSync(FRAME_REQ_FILE, "utf8"));
            return cur.id === reqPayload.id && (cur.cancelled === true || cur.state === "cancelled");
          } catch {
            return false;
          }
        };

        (async () => {
          const model = zhipuCfg?.model || "cogview-3-flash";
          const size = zhipuCfg?.size || "1344x768";
          fs.mkdirSync(wsSnapshot.subdirs.frames, { recursive: true });
          const failedShots = [];
          const CONCURRENCY = 2; // 智谱免费模型限流安全并发 = 2
          let cursor = 0;
          let completedCount = 0;

          const persistProgress = (extra = {}) => {
            try {
              const cur = fs.existsSync(FRAME_REQ_FILE) ? JSON.parse(fs.readFileSync(FRAME_REQ_FILE, "utf8")) : reqPayload;
              if (cur.id !== reqPayload.id) return;
              Object.assign(cur, {
                completedCount,
                shotCount: completedCount,
                totalCount: flatQueue.length,
                failedCount: failedShots.length,
                failedShots: failedShots.slice(-20),
                ...extra,
              });
              fs.writeFileSync(FRAME_REQ_FILE, JSON.stringify(cur, null, 2), "utf8");
            } catch {}
          };

          const saveSingleShotToDraft = (videoId, shotNo, fileName, shotHash) => {
            try {
              runWithWorkspace(wsSnapshot.id, () => {
                const draft = loadDraft(reqPayload.dramaId);
                if (!draft.segmentState) draft.segmentState = {};
                const segSt = draft.segmentState[videoId] || {};
                segSt.shotImages = {
                  ...(segSt.shotImages || {}),
                  [String(shotNo)]: {
                    url: `/api/review-media/frames/${encodeURIComponent(fileName)}`,
                    engine: model,
                    updatedAt: new Date().toISOString(),
                  },
                };
                if (shotHash) {
                  segSt.shotImageHashes = { ...(segSt.shotImageHashes || {}), [String(shotNo)]: shotHash };
                }
                draft.segmentState[videoId] = segSt;
                saveDraft(reqPayload.dramaId, draft);
              });
            } catch {}
          };

          const worker = async () => {
            while (cursor < flatQueue.length) {
              if (isCancelled()) return;
              const item = flatQueue[cursor++];
              const s = item.shot;
              const shotNo = Number(s.shotNo || 1);
              const padNo = String(shotNo).padStart(2, "0");
              const safeSegTag = String(item.segTitle || "seg").replace(/[^a-zA-Z0-9\u4e00-\u9fff]+/g, "");
              persistProgress({ currentSegTitle: item.segTitle || reqPayload.segTitle });

              const prompt = [
                resolvedStyleHint,
                `16:9电影宽银幕单幅画面（严禁拼格、严禁分格、严禁文字水印）`,
                s.camera ? `景别运镜：${s.camera}` : "",
                s.action ? `画面内容：${String(s.action).slice(0, 260)}` : s.title || "",
              ]
                .filter(Boolean)
                .join("，");

              let ok = false;
              let lastErr = "";
              for (let attempt = 0; attempt < 4; attempt++) {
                if (isCancelled()) return;
                try {
                  const r = await fetch("https://open.bigmodel.cn/api/paas/v4/images/generations", {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      Authorization: `Bearer ${apiKey}`,
                    },
                    body: JSON.stringify({ model, prompt, size }),
                  });
                  const j = await r.json().catch(() => ({}));
                  const imgUrl = j?.data?.[0]?.url;
                  if (r.status === 429 || String(j?.error?.message || "").includes("速率限制")) {
                    lastErr = j?.error?.message || "速率限制 (429)";
                    await sleepMs(2500 * (attempt + 1));
                    continue;
                  }
                  if (!r.ok || !imgUrl) throw new Error(j?.error?.message || `HTTP ${r.status}`);
                  const imgResp = await fetch(imgUrl);
                  if (!imgResp.ok) throw new Error(`下载图片失败 HTTP ${imgResp.status}`);
                  const buf = Buffer.from(await imgResp.arrayBuffer());
                  const fileName = `${reqPayload.id}_${safeSegTag}_shot_${padNo}.png`;
                  fs.writeFileSync(path.join(wsSnapshot.subdirs.frames, fileName), buf);
                  saveSingleShotToDraft(item.videoId, shotNo, fileName, item.shotHash);
                  completedCount++;
                  ok = true;
                  persistProgress({ currentSegTitle: item.segTitle || reqPayload.segTitle });
                  break;
                } catch (err) {
                  lastErr = err?.message || String(err);
                  if (attempt < 2) await sleepMs(1500);
                }
              }
              if (!ok && !isCancelled()) {
                failedShots.push({ segTitle: item.segTitle, shotNo, error: lastErr });
                persistProgress();
              }
              // 轻微错峰防止背靠背撞限流
              await sleepMs(400);
            }
          };

          await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, flatQueue.length)) }, () => worker()));

          persistProgress({
            state: isCancelled() ? "cancelled" : "done",
            completedAt: new Date().toISOString(),
          });
        })();

        sendJson(res, 200, { ok: true, dispatched: true, engine: "zhipu_cogview3_flash", request: reqPayload });
        return;
      }

      // 自动唤醒本机 Antigravity 后台执行生图并回写
      try {
        const cfg = resolveAntigravityConfig();
        if (cfg.lsAddress && cfg.csrfToken) {
          const modeLabels = {
            hd_per_shot: "逐镜高清（1镜1张独立大图，不拼格）",
            hd_per_shot_plus_grid: "逐镜高清 + 多格整图",
            fast_grid_only: "快速多格整图",
            fast_grid: "快速多格整图",
            single_shot: `单镜高清（镜 ${reqPayload.targetShotNo || 1}）`,
            stale_only: "仅补绘过期/缺失镜",
          };
          const modeLabel = modeLabels[reqPayload.mode] || reqPayload.mode;
          const wsQuery = `?ws=${encodeURIComponent(ws.id)}`;
          const isGridOnly = reqPayload.mode === "fast_grid" || reqPayload.mode === "fast_grid_only";
          const needGrid = isGridOnly || reqPayload.mode === "hd_per_shot_plus_grid";
          // 预扫描本地角色基准图路径直接内联给生图助手，省去冷启动翻目录步数
          const refImages = [];
          try {
            const walkRefs = (dir, depth = 0) => {
              if (depth > 2 || !fs.existsSync(dir)) return;
              for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, ent.name);
                if (ent.isDirectory()) walkRefs(full, depth + 1);
                else if (/\.(jpg|jpeg|png|webp)$/i.test(ent.name) && refImages.length < 4) refImages.push(full);
              }
            };
            walkRefs(ws.assetsDir);
          } catch {}
          const shotsBrief = (reqPayload.shots || [])
            .map((s) => `- 镜${s.shotNo}（${s.title || ""}｜${s.camera || ""}）：${String(s.action || "").slice(0, 140)}`)
            .join("\n");
          const outputRule = isGridOnly
            ? `- 输出规则：仅生成 1 张多格分镜整图，存为 \`${ws.subdirs.storyboards}/${reqPayload.id}_grid.png\`，回写 \`gridImage\`。`
            : needGrid
            ? `- 输出规则：调用 \`image-generator\` 为每镜生成 1 张独立 16:9 高清大图存 \`${ws.subdirs.frames}/${reqPayload.id}_shot_XX.png\`，并生成 1 张多格整图存 \`${ws.subdirs.storyboards}/${reqPayload.id}_grid.png\`。`
            : `- 输出规则（**最高优先级极速并发铁律**）：不要分批排队！请在**同一轮工具调用里一次性全并发调用所有 ${(reqPayload.shots || []).length} 个 \`image-generator\`**（1镜1张独立 16:9 高清横屏大图，严禁拼格、严禁编号水印），全部保存到 \`${ws.subdirs.frames}/${reqPayload.id}_shot_XX.png\`（如 \`shot_01.png\`）。`;
          const dispatchPrompt = [
            `你是导演审片台的「🎨 AI生画面」极速全并发执行助手（禁止废话、禁止先翻目录、第一轮直接全并发出图）。`,
            `- 剧目：${ws.name} ｜ 文档：${reqPayload.docName} ｜ 段落：${reqPayload.segTitle} ｜ 模式：${modeLabel} ｜ 请求ID：\`${reqPayload.id}\``,
            `- 画风铁律：\`${resolvedStyleHint}\`（严禁串成其他剧目画风）`,
            refImages.length ? `- 角色/场景参考图（已定位，如首轮需参考可与生图同步或直接按描述画）：${refImages.map((p) => `\`${p}\``).join("、")}` : `- 参考图目录：\`${ws.assetsDir}\``,
            `- 待生成镜头清单（共 ${(reqPayload.shots || []).length} 镜；无需再读 JSON，直接按下方清单单轮全并发出图）：`,
            shotsBrief || "（请从请求 JSON 读取）",
            outputRule,
            `- 全部图片落盘后，立刻单次 curl POST 回写到 \`http://127.0.0.1:${PORT}/api/apply-visual-frames${wsQuery}\`：`,
            `  JSON 包含 \`dramaId: "${reqPayload.dramaId}"\`、\`videoId: "${reqPayload.videoId}"\`${needGrid ? `、\`gridImage: {"url":"/api/review-media/storyboards/${reqPayload.id}_grid.png","name":"AI 多格分镜整图"}\`` : ""}、\`shotImages\`（如 \`{"1":{"url":"/api/review-media/frames/${reqPayload.id}_shot_01.png"}}\`）、\`shotHashes\`（可直接照抄 \`${FRAME_REQ_FILE}\` 中的 shotHashes）、\`clearRequest: true\`，返回 \`"ok": true\` 即结束。`,
          ].join("\n");

          const lsUrl = `http://${cfg.lsAddress}/product.v1.ConversationService/CreateConversation`;
          const payload = {
            title: `🎨生画面 · ${ws.name} · ${reqPayload.segTitle} (${modeLabel})`,
            model: "flash",
            tags: ["review-visual-frames", reqPayload.mode],
            prompt: [{ text: dispatchPrompt }],
          };
          if (cfg.projectId) payload.projectId = cfg.projectId;
          const resp = await fetch(lsUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Connect-Protocol-Version": "1",
              "x-antigravity-csrf-token": cfg.csrfToken,
            },
            body: JSON.stringify(payload),
          });
          const json = await resp.json().catch(() => ({}));
          if (resp.ok) {
            reqPayload.state = "running";
            reqPayload.dispatched = true;
            reqPayload.conversationId = json?.conversation?.id || "";
            fs.writeFileSync(FRAME_REQ_FILE, JSON.stringify(reqPayload, null, 2), "utf8");
          }
        }
      } catch {}

      sendJson(res, 200, { ok: true, dispatched: reqPayload.dispatched, request: reqPayload });
      return;
    }

    if (pathname === "/api/segment-status" && req.method === "POST") {
      const body = await readJsonBody(req);
      const { dramaId, videoId, reviewStatus = "editing", locked = false, nextVideoId = "", markNextRipple = false } = body || {};
      if (!dramaId || !videoId) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId 或 videoId" });
        return;
      }
      const draft = loadDraft(dramaId);
      if (!draft.segmentState) draft.segmentState = {};
      const segSt = draft.segmentState[videoId] || {};
      segSt.reviewStatus = reviewStatus;
      segSt.locked = Boolean(locked);
      segSt.upstreamChanged = false;
      segSt.statusUpdatedAt = new Date().toISOString();
      draft.segmentState[videoId] = segSt;
      // 1 层跨段连带：当本段标记通过且曾被修改时，仅给紧邻下一段标黄灯（绝不自动递归重写）
      if (reviewStatus === "approved" && markNextRipple && nextVideoId) {
        const nextSt = draft.segmentState[nextVideoId] || {};
        nextSt.upstreamChanged = true;
        nextSt.upstreamSourceTitle = body.segTitle || "";
        draft.segmentState[nextVideoId] = nextSt;
      }
      saveDraft(dramaId, draft);
      sendJson(res, 200, { ok: true, segmentState: segSt });
      return;
    }

    if (pathname === "/api/cancel-visual-frames" && req.method === "POST") {
      geminiQueueState.cancelled = true;
      geminiQueue.length = 0;
      if (geminiWorkersRunning === 0) {
        geminiQueueState.state = "cancelled";
        geminiActiveKeys.clear();
        geminiActiveShotKeys.clear();
      }
      try {
        if (fs.existsSync(FRAME_REQ_FILE)) {
          const cur = JSON.parse(fs.readFileSync(FRAME_REQ_FILE, "utf8"));
          cur.cancelled = true;
          cur.state = "cancelled";
          cur.completedAt = new Date().toISOString();
          fs.writeFileSync(FRAME_REQ_FILE, JSON.stringify(cur, null, 2), "utf8");
        }
      } catch {}
      sendJson(res, 200, { ok: true, geminiQueue: getGeminiQueueSnapshot() });
      return;
    }

    if (pathname === "/api/visual-frames-status" && req.method === "GET") {
      let data = null;
      try {
        if (fs.existsSync(FRAME_REQ_FILE)) data = JSON.parse(fs.readFileSync(FRAME_REQ_FILE, "utf8"));
      } catch {}
      // 流式进度扫描：后台落盘 1 张图就立刻返回 partialShotImages + 精确计数
      let progress = null;
      if (data && data.id) {
        const ws = getWs();
        const partialShotImages = {};
        let partialGridUrl = "";
        if (data.state === "running" || data.state === "requested") {
          try {
            if (fs.existsSync(ws.subdirs.frames)) {
              const prefix = `${data.id}_`;
              for (const f of fs.readdirSync(ws.subdirs.frames)) {
                if (f.startsWith(prefix) && /\.(png|jpg|jpeg|webp)$/i.test(f)) {
                  const m = f.match(/_shot_0*(\d+)\./i);
                  if (m) partialShotImages[String(Number(m[1]))] = `/api/review-media/frames/${encodeURIComponent(f)}`;
                }
              }
            }
            if (fs.existsSync(ws.subdirs.storyboards)) {
              const gPrefix = `${data.id}_grid`;
              const gf = fs.readdirSync(ws.subdirs.storyboards).find((f) => f.startsWith(gPrefix) && /\.(png|jpg|jpeg|webp)$/i.test(f));
              if (gf) partialGridUrl = `/api/review-media/storyboards/${encodeURIComponent(gf)}`;
            }
          } catch {}
        }
        const completedCount =
          typeof data.completedCount === "number" ? data.completedCount : Object.keys(partialShotImages).length;
        const totalCount =
          typeof data.totalCount === "number" ? data.totalCount : Array.isArray(data.shots) ? data.shots.length : 0;
        progress = {
          completedCount,
          totalCount,
          failedCount: Number(data.failedCount || 0),
          currentSegTitle: data.currentSegTitle || data.segTitle || "",
          partialShotImages,
          partialGridUrl,
        };
      }
      const gqSnap = getGeminiQueueSnapshot();
      if (gqSnap.state === "running") {
        data = {
          ...(data || {}),
          id: gqSnap.id,
          state: "running",
          engine: gqSnap.engine,
          totalCount: gqSnap.totalCount,
          completedCount: gqSnap.completedCount,
          failedCount: gqSnap.failedCount,
          currentSegTitle: gqSnap.currentSegTitle,
        };
        progress = {
          completedCount: gqSnap.completedCount,
          totalCount: gqSnap.totalCount,
          failedCount: gqSnap.failedCount,
          currentSegTitle: gqSnap.currentSegTitle,
          activeShotKeys: gqSnap.activeShotKeys,
          partialShotImages: progress?.partialShotImages || {},
          partialGridUrl: progress?.partialGridUrl || "",
        };
      } else if (gqSnap.state === "done" || gqSnap.state === "cancelled") {
        if (!data || data.id === gqSnap.id || String(data?.engine || "").startsWith("gemini_")) {
          data = { ...(data || {}), id: gqSnap.id, state: gqSnap.state, engine: gqSnap.engine, totalCount: gqSnap.totalCount, completedCount: gqSnap.completedCount, failedCount: gqSnap.failedCount, currentSegTitle: gqSnap.currentSegTitle };
          progress = {
            completedCount: gqSnap.completedCount,
            totalCount: gqSnap.totalCount,
            failedCount: gqSnap.failedCount,
            currentSegTitle: gqSnap.currentSegTitle,
            activeShotKeys: [],
            partialShotImages: {},
            partialGridUrl: "",
          };
        }
      }
      sendJson(res, 200, { ok: true, request: data, progress, geminiQuota: getGeminiQuotaSummary(), geminiQueue: gqSnap });
      return;
    }

    // === FrameThrower 电影/动画/广告摄影参考库代理（省分缓存 + 严禁 full/large 原图） ===
    if (pathname === "/api/framethrower/status" && req.method === "GET") {
      const liveCheck = urlObj.searchParams.get("live") === "1";
      const status = await getFtStatus({ liveCheck });
      const cachedQueries = listFtCachedQueries(16);
      const bindings = listFtBindings();
      sendJson(res, 200, { ok: true, ...status, cachedQueries, bindings });
      return;
    }

    if (pathname === "/api/framethrower/search" && req.method === "POST") {
      const body = (await readJsonBody(req)) || {};
      const out = await searchFtLibrary(body);
      sendJson(res, 200, out);
      return;
    }

    if (pathname === "/api/framethrower/sequence" && req.method === "POST") {
      const body = (await readJsonBody(req)) || {};
      const out = await getFtAnimationSequence(body);
      sendJson(res, 200, out);
      return;
    }

    if (pathname === "/api/framethrower/depth" && req.method === "POST") {
      const body = (await readJsonBody(req)) || {};
      const out = await fetchFtDepthMap(body);
      sendJson(res, 200, out);
      return;
    }

    if (pathname === "/api/framethrower/bindings" && req.method === "GET") {
      const dramaId = urlObj.searchParams.get("dramaId") || "";
      const videoId = urlObj.searchParams.get("videoId") || "";
      sendJson(res, 200, { ok: true, bindings: listFtBindings({ dramaId, videoId }) });
      return;
    }

    if (pathname === "/api/framethrower/bind" && req.method === "POST") {
      const body = (await readJsonBody(req)) || {};
      const binding = saveFtBinding(body);
      sendJson(res, 200, { ok: true, binding, bindings: listFtBindings() });
      return;
    }

    if (pathname.startsWith("/api/framethrower/bindings/") && req.method === "DELETE") {
      const bindId = decodeURIComponent(pathname.slice("/api/framethrower/bindings/".length));
      deleteFtBinding(bindId);
      sendJson(res, 200, { ok: true, bindings: listFtBindings() });
      return;
    }

    // 拍板落盘后 1 秒本地物理质检（validate_storyboard.py）
    if (pathname === "/api/validate-storyboard" && req.method === "POST") {
      const { docName = "" } = (await readJsonBody(req)) || {};
      const wsCur = getWs();
      const sbPath = docName ? path.join(wsCur.storyboardDir, path.basename(docName)) : "";
      const scriptPath = path.join(TOOL_ROOT, "scripts", "validate_storyboard.py");
      if (!sbPath || !fs.existsSync(sbPath) || !fs.existsSync(scriptPath)) {
        sendJson(res, 200, { ok: true, skipped: true, errors: 0, warnings: 0, summary: "跳过校验（未找到本地分镜文件）" });
        return;
      }
      const out = await new Promise((resolve) => {
        execFile("python3", [scriptPath, sbPath, "--workspace", wsCur.root], { timeout: 15_000 }, (err, stdout, stderr) => {
          const text = String(stdout || "") + "\n" + String(stderr || "");
          const errMatch = text.match(/(\d+)\s*个错误/);
          const warnMatch = text.match(/(\d+)\s*个警告/);
          const errors = errMatch ? Number(errMatch[1]) : err ? 1 : 0;
          const warnings = warnMatch ? Number(warnMatch[1]) : 0;
          resolve({
            ok: true,
            passed: errors === 0,
            errors,
            warnings,
            summary: text.trim().split("\n").slice(-6).join("\n"),
          });
        });
      });
      sendJson(res, 200, out);
      return;
    }

    // ==================== 导演审片台轻量讨论区（直连智谱 glm-5.3-flash + 整理修改单 + ⚡秒改快车道） ====================
    if ((pathname === "/api/discuss/stream" || pathname === "/api/discuss/summarize" || pathname === "/api/discuss/fast-edit") && req.method === "POST") {
      const loadDiscussCfg = () => {
        const cfgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), ".zhipu_config.json");
        let cfg = {};
        try {
          if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {};
        } catch {}
        const apiKey = String(cfg.discussApiKey || process.env.ZHIPU_DISCUSS_API_KEY || cfg.apiKey || process.env.ZHIPU_API_KEY || "").trim();
        const model = String(cfg.discussModel || "glm-5.3").trim();
        const fallbacks = Array.isArray(cfg.discussFallbacks) && cfg.discussFallbacks.length
          ? cfg.discussFallbacks.map((x) => String(x || "").trim()).filter(Boolean)
          : ["glm-5.3-flash", "glm-5.4"];
        const fastEditModel = String(cfg.fastEditModel || "glm-5.4").trim();
        const fastEditFallbacks = Array.isArray(cfg.fastEditFallbacks) && cfg.fastEditFallbacks.length
          ? cfg.fastEditFallbacks.map((x) => String(x || "").trim()).filter(Boolean)
          : ["glm-5.3", "glm-5.3-flash"];
        const endpoint = String(cfg.discussEndpoint || "https://open.bigmodel.cn/api/paas/v4/chat/completions").trim();
        return { apiKey, model, fallbacks, fastEditModel, fastEditFallbacks, endpoint };
      };

      const readCompactEpisodeOutline = (wsRoot, epNum, maxChars = 1100, docNameHint = "", dramaNameHint = "") => {
        if (!wsRoot || !epNum || epNum < 1) return "";
        const pad2 = String(epNum).padStart(2, "0");
        const epRe = new RegExp(`第\\s*0*${epNum}\\s*集`);
        const docStem = String(docNameHint || "").replace(/\.md$/i, "").trim();
        const dramaKey = String(dramaNameHint || "").replace(/[《》！!，,。\s]/g, "").slice(0, 6);
        const dirs = [path.join(wsRoot, "02_拆段大纲"), path.join(wsRoot, "03_分镜成品")];
        for (const dir of dirs) {
          if (!fs.existsSync(dir)) continue;
          let files = [];
          try {
            files = fs.readdirSync(dir).filter((f) => f.endsWith(".md") && !f.includes("台词审校") && (f.includes(`第${pad2}集`) || epRe.test(f)));
          } catch {}
          if (!files.length) continue;
          // 防止多剧同目录串戏：若目录里有带剧名后缀的测试文件，优先精确匹配当前文档名/剧名或标准「第XX集_分集剧本.md」
          const scoreFile = (f) => {
            if (docStem && f.replace(/\.md$/i, "") === docStem) return 0;
            if (dramaKey && f.includes(dramaKey)) return 1;
            if (new RegExp(`^第0*${epNum}集(?:_分集剧本|_拆段规划|_大纲)?\\.md$`).test(f)) return 2;
            if (/测试|拉片|示例/.test(f)) return 9;
            return /剧本|大纲|拆段/.test(f) ? 3 : 5;
          };
          files.sort((a, b) => scoreFile(a) - scoreFile(b) || a.length - b.length);
          // 若最优匹配依然是别的测试/拉片剧（score>=9）且目录有别的文件或剧名不符，则跳过防串戏
          if (scoreFile(files[0]) >= 9 && dramaKey && !files[0].includes(dramaKey)) continue;
          try {
            const raw = fs.readFileSync(path.join(dir, files[0]), "utf8");
            const lines = raw
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((l) => l && !l.startsWith("---") && !/^```/.test(l));
            const picked = [];
            let len = 0;
            for (const l of lines) {
              const important =
                l.startsWith("#") ||
                /梗概|简介|核心|主线|钩子|冲突|第\s*0*\d+\s*段|原著范围|人物/.test(l) ||
                picked.length < 18;
              if (!important && len > maxChars * 0.65) continue;
              const clipped = l.slice(0, 180);
              picked.push(clipped);
              len += clipped.length + 1;
              if (len >= maxChars) break;
            }
            if (picked.length) return `（来源：${files[0]}）\n${picked.join("\n")}`;
          } catch {}
        }
        return "";
      };

      const cfg = loadDiscussCfg();
      if (!cfg.apiKey) {
        sendJson(res, 400, { ok: false, error: "未配置智谱讨论 API Key（tools/.zhipu_config.json 的 discussApiKey）" });
        return;
      }

      const body = await readJsonBody(req);
      const wsRoot = getWs()?.root || "";
      const docName = String(body?.docName || "");
      const epMatch = docName.match(/第\s*0*(\d+)\s*集/) || String(body?.dramaName || "").match(/第\s*0*(\d+)\s*集/);
      const epNum = Number(body?.epNum || (epMatch ? epMatch[1] : 0) || 0);
      const prevEpOutline = epNum > 1 ? readCompactEpisodeOutline(wsRoot, epNum - 1, 650, "", body?.dramaName || "") : "";
      const curEpOutline = epNum >= 1 ? readCompactEpisodeOutline(wsRoot, epNum, 1200, docName, body?.dramaName || "") : "";

      const shotsArr = Array.isArray(body?.segmentShots) ? body.segmentShots : [];
      const shotsText = shotsArr
        .map((s) => {
          const vfxTag = s.vfx && !/^无/.test(String(s.vfx).trim()) ? ` | 特效:${s.vfx}` : "";
          const rateTag = s.speechRate ? ` | 语速:${s.speechRate}字/s` : "";
          const activeMark = Number(s.shotNo) === Number(body?.activeShotNo) ? " 【👈当前正看】" : "";
          return `镜${s.shotNo}（${s.duration || "?"}s${rateTag}${vfxTag}）${s.camera ? `[${s.camera}] ` : ""}${s.title ? `${s.title}：` : ""}${String(s.action || "").slice(0, 160)}${s.dialogue ? ` ｜台词：${String(s.dialogue).slice(0, 80)}` : ""}${activeMark}`;
        })
        .join("\n");

      const allSegsText = Array.isArray(body?.allSegmentsBrief) && body.allSegmentsBrief.length
        ? body.allSegmentsBrief.map((g) => `第${String(g.segNum).padStart(2, "0")}段(${g.duration || "?"}s, ${g.shotCount || "?"}镜${g.status ? `, ${g.status}` : ""})：${g.title || ""}`).join("\n")
        : "";

      const modelQueue = [cfg.model, ...cfg.fallbacks.filter((m) => m !== cfg.model)];
      const fastEditQueue = [cfg.fastEditModel, ...cfg.fastEditFallbacks.filter((m) => m !== cfg.fastEditModel)];

      if (pathname === "/api/discuss/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        const sendEv = (obj) => {
          try {
            res.write(`data: ${JSON.stringify(obj)}\n\n`);
          } catch {}
        };

        const sysParts = [
          "你是短剧「导演审片台」右侧的轻量实时讨论助手。导演正在一边看预览/时间线，一边口述跟你高效商量怎么改。",
          "核心铁律：",
          "1. 极简、直白、有短剧网感，控制在 120~240 字，绝不写长篇大论。当导演提出模糊体感/痛点时，优先给出 2~3 个有明显风格区分的编号方案（方案1 / 方案2 / 方案3）供其点选或融合讨论。",
          "2. 当导演拍板选定（如“用方案2”“就按这个来”）时，干脆用 1 句话确认「✅ 已记入本轮待办（当前累计 X 条）：……」，不啰嗦不展开，把节奏交还给导演继续看下一镜；一切改动等导演最后统一整理确认后再落实。",
          "3. 严禁强行为了改而改！如果导演问某镜/某段需不需要改，你判断原本节奏和画面已经很稳，直接说“这镜不用动”并一句话说明原因。",
          "4. 结合时间线秒数、语速、特效标签与前后镜衔接来判断；若导演在口述大白话，顺手帮他理顺成更精准的导演/视听表达。",
          "5. 严守成片声画红线：禁止建议添加画外附加字幕、角色花字或背景音乐（BGM），只通过运镜、表演、光影、真实物理音效与剧内道具/光幕来提升爽感与节奏。",
          "",
          `【当前审片定位】剧目：${body?.dramaName || "当前短剧"} ｜ 文档：${docName || "当前集"} ｜ 当前段：${body?.segTitle || `第${body?.segNum || 1}段`}（总时长 ${body?.totalSegDur || "?"}s，状态：${body?.segStatus || "未标记"}）`,
          `【导演当前面板选择】范围模式：${body?.scopeLabel || body?.scopeMode || "直说"} ｜ 当前停留镜号：${body?.activeShotNo ? `镜${body.activeShotNo}` : "整段总览"}`,
        ];
        if (prevEpOutline) sysParts.push(`\n【上一集（第${epNum - 1}集）简要回顾】\n${prevEpOutline}`);
        if (curEpOutline) sysParts.push(`\n【本集（第${epNum}集）整集梗概与大纲】\n${curEpOutline}`);
        if (allSegsText) sysParts.push(`\n【本集各段一览】\n${allSegsText}`);
        if (shotsText) sysParts.push(`\n【当前段完整分镜与时间线数据】\n${shotsText}`);

        const hist = Array.isArray(body?.history)
          ? body.history
              .filter((m) => m && (m.role === "user" || m.role === "assistant") && String(m.content || "").trim())
              .slice(-14)
              .map((m) => ({ role: m.role, content: String(m.content).slice(0, 1200) }))
          : [];
        const userMsg = String(body?.userMessage || "").trim();
        if (!userMsg) {
          sendEv({ type: "error", error: "消息为空" });
          res.end();
          return;
        }
        const messages = [{ role: "system", content: sysParts.join("\n") }, ...hist, { role: "user", content: userMsg }];

        let succeeded = false;
        let lastErr = "智谱接口调用失败";
        for (let i = 0; i < modelQueue.length; i++) {
          const mdl = modelQueue[i];
          const isLast = i === modelQueue.length - 1;
          const ac = new AbortController();
          const t0 = Date.now();
          let gotFirstToken = false;
          // 首字超过 3.5s 且还有兜底模型时自动切下一个模型
          const ttftTimer = !isLast
            ? setTimeout(() => {
                if (!gotFirstToken) ac.abort(new Error("TTFT_TIMEOUT"));
              }, 3500)
            : setTimeout(() => {
                if (!gotFirstToken) ac.abort(new Error("TTFT_TIMEOUT"));
              }, 15000);
          try {
            const upstream = await fetch(cfg.endpoint, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${cfg.apiKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model: mdl,
                stream: true,
                thinking: { type: "disabled" },
                temperature: 0.7,
                messages,
              }),
              signal: ac.signal,
            });
            if (!upstream.ok || !upstream.body) {
              clearTimeout(ttftTimer);
              const errTxt = await upstream.text().catch(() => "");
              lastErr = `${mdl} HTTP ${upstream.status}: ${errTxt.slice(0, 160)}`;
              continue;
            }
            const reader = upstream.body.getReader();
            const decoder = new TextDecoder("utf-8");
            let buf = "";
            let ttftMs = 0;
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += decoder.decode(value, { stream: true });
              const lines = buf.split("\n");
              buf = lines.pop() || "";
              for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith("data:")) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === "[DONE]") continue;
                try {
                  const obj = JSON.parse(payload);
                  const delta = obj?.choices?.[0]?.delta?.content || "";
                  if (delta) {
                    if (!gotFirstToken) {
                      gotFirstToken = true;
                      ttftMs = Date.now() - t0;
                      clearTimeout(ttftTimer);
                      sendEv({
                        type: "meta",
                        model: mdl,
                        ttftMs,
                        hasPrevEp: Boolean(prevEpOutline),
                        hasCurEp: Boolean(curEpOutline),
                      });
                    }
                    sendEv({ type: "delta", text: delta });
                  }
                } catch {}
              }
            }
            clearTimeout(ttftTimer);
            if (gotFirstToken) {
              sendEv({ type: "done", model: mdl, ttftMs, totalMs: Date.now() - t0 });
              succeeded = true;
              break;
            }
            lastErr = `${mdl} 未返回正文`;
          } catch (err) {
            clearTimeout(ttftTimer);
            lastErr = `${mdl}: ${err?.message || err}`;
            if (gotFirstToken) {
              sendEv({ type: "done", model: mdl, partial: true });
              succeeded = true;
              break;
            }
          }
        }
        if (!succeeded) {
          sendEv({ type: "error", error: lastErr });
        }
        res.end();
        return;
      }

      if (pathname === "/api/discuss/summarize") {
        // /api/discuss/summarize：剔除闲聊与被否决项，提炼带硬坐标 + 快/慢车道分流的结构化修改单
        const hist = Array.isArray(body?.history)
          ? body.history
              .filter((m) => m && (m.role === "user" || m.role === "assistant") && String(m.content || "").trim())
              .slice(-24)
          : [];
        if (!hist.length) {
          sendJson(res, 400, { ok: false, error: "当前暂无可整理的讨论记录" });
          return;
        }
        const transcript = hist
          .map((m) => `${m.role === "user" ? `【导演${m.shotHint ? `·当时正看${m.shotHint}` : ""}】` : "【AI讨论助手】"}：${m.content}`)
          .join("\n");
        const sumSys = [
          "你是短剧审片台的修改单整理官。请阅读下面导演与 AI 的讨论记录，严格剔除闲聊、试探和已被导演否决的想法，只保留最终达成共识、确实要改的内容。",
          "重要规则：",
          "1. 不要强行凑修改项！如果某部分讨论结论是“不用改”，不要写进修改项。",
          "2. 每条修改项必须锁定明确硬坐标（segNum、shotNos、coordLabel），准确标注 shotIntent（edit_split|delete_shot|insert_before|insert_after）与 episodeAction（null|review_all|insert_segment|delete_segment），并判定通道 lane（fast 或 cli）：",
          "   - 判 \"fast\"（⚡秒改快车道）：①只改1镜或相邻2镜衔接微调（不增镜/不拆镜/不新增角色或核心道具）；或 ②仅删除1个无对白过渡镜（shotIntent=delete_shot 且目标镜无台词）。",
          "   - 判 \"cli\"（🧠满血CLI）：拆镜、加镜/插镜、删带重要台词的镜、连删多镜、插新段/加楔子、删段、新增角色/新道具/新弹窗特效、换场景、跨3镜及以上重构、整段/整集大改。",
          "3. instruction 用精炼、专业、可直接执行的指令语气写清楚，不要啰嗦。",
          "4. 仅输出严格 JSON，不要 markdown 代码块，不要任何多余解释。JSON 格式如下：",
          '{"summary":"一句话总览本轮修改","items":[{"scopeMode":"shots|segment|episode|auto","segNum":1,"shotNos":[6],"coordLabel":"第01集 · 第01段 · 镜6","shotIntent":"edit_split|delete_shot|insert_before|insert_after","episodeAction":null,"lane":"fast|cli","laneReason":"12字内理由","instruction":"具体修改指令"}]}',
          "",
          `当前集：${docName || `第${epNum || 1}集`} ｜ 当前段：第${body?.segNum || 1}段（${body?.segTitle || ""}）`,
          shotsText ? `当前段分镜一览：\n${shotsText}` : "",
        ].join("\n");

        const HARD_CLI_RE = /拆镜|拆成|加一镜|加镜|插镜|前插|后插|插新段|加楔子|楔子|删段|整段重|整集|重构|新角色|加个.{0,6}(?:角色|人|主管|老板|同事)|换场景|参考图|参考影片/;

        let parsedOut = null;
        let usedModel = cfg.fastEditModel;
        let sumErr = "整理失败";
        for (const mdl of fastEditQueue) {
          try {
            const upstream = await fetch(cfg.endpoint, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${cfg.apiKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                model: mdl,
                stream: false,
                thinking: { type: "disabled" },
                temperature: 0.2,
                messages: [
                  { role: "system", content: sumSys },
                  { role: "user", content: `请整理以下讨论记录：\n\n${transcript}` },
                ],
              }),
            });
            if (!upstream.ok) {
              sumErr = `${mdl} HTTP ${upstream.status}`;
              continue;
            }
            const data = await upstream.json();
            const rawTxt = String(data?.choices?.[0]?.message?.content || "").trim();
            const jsonMatch = rawTxt.match(/\{[\s\S]*\}/);
            if (!jsonMatch) {
              sumErr = `${mdl} 返回非 JSON`;
              continue;
            }
            const obj = JSON.parse(jsonMatch[0]);
            if (obj && Array.isArray(obj.items)) {
              parsedOut = obj;
              usedModel = mdl;
              break;
            }
          } catch (err) {
            sumErr = `${mdl}: ${err?.message || err}`;
          }
        }
        if (!parsedOut) {
          sendJson(res, 500, { ok: false, error: sumErr });
          return;
        }
        // Layer 2 代码硬规则兜底防误判（支持单镜无台词删镜进快车道，其余删/插/拆一律兜底进 CLI）
        const shotMap = new Map(shotsArr.map((s) => [Number(s.shotNo), s]));
        const guardedItems = (parsedOut.items || []).map((it) => {
          const sNos = Array.isArray(it.shotNos) ? it.shotNos.map(Number).filter(Boolean) : [];
          const instr = String(it.instruction || "").trim();
          const validIntents = new Set(["edit_split", "delete_shot", "insert_before", "insert_after"]);
          let shotIntent = validIntents.has(it.shotIntent) ? it.shotIntent : "edit_split";
          if (shotIntent === "edit_split") {
            if (/删镜|删掉|删除(?:第|镜)?\d+/.test(instr)) shotIntent = "delete_shot";
            else if (/前插|之前插|前面加一镜|前面插入/.test(instr)) shotIntent = "insert_before";
            else if (/后插|之后插|后面加一镜|后面插入/.test(instr)) shotIntent = "insert_after";
          }
          const validEpActs = new Set(["review_all", "insert_segment", "delete_segment", "cover"]);
          let episodeAction = validEpActs.has(it.episodeAction) ? it.episodeAction : null;
          if (!episodeAction && /插新段|加楔子|插入一段|段首插入|新片段/.test(instr)) {
            episodeAction = "insert_segment";
          }

          let lane = it.lane === "fast" ? "fast" : "cli";
          let laneReason = String(it.laneReason || "").trim();
          const isAdjacentTwo = sNos.length === 2 && Math.abs(sNos[1] - sNos[0]) === 1;

          if (shotIntent === "delete_shot") {
            if (sNos.length === 1) {
              const targetShot = shotMap.get(sNos[0]);
              const dlg = String(targetShot?.dialogue || "").trim();
              const hasRealDlg = Boolean(dlg && !/^无/.test(dlg));
              if (hasRealDlg) {
                lane = "cli";
                laneReason = "规则兜底：被删镜含台词，需核对剧本";
              } else if (lane === "fast") {
                laneReason = laneReason || "单镜无台词删镜+自动补衔接";
              }
            } else {
              lane = "cli";
              laneReason = "规则兜底：连删多镜需走CLI";
            }
          } else if (lane === "fast") {
            if (shotIntent === "insert_before" || shotIntent === "insert_after" || episodeAction === "insert_segment" || episodeAction === "delete_segment") {
              lane = "cli";
              laneReason = "规则兜底：插镜/插删段需走CLI";
            } else if (!sNos.length || sNos.length >= 3 || (sNos.length === 2 && !isAdjacentTwo)) {
              lane = "cli";
              laneReason = "规则兜底：涉及多镜/整段范围";
            } else if (it.scopeMode === "episode" || it.scopeMode === "segment") {
              lane = "cli";
              laneReason = "规则兜底：整段/整集范围";
            } else if (HARD_CLI_RE.test(instr)) {
              lane = "cli";
              laneReason = "规则兜底：涉及结构或新资产改动";
            }
          }
          return { ...it, shotNos: sNos, shotIntent, episodeAction, lane, laneReason };
        });
        sendJson(res, 200, { ok: true, model: usedModel, summary: parsedOut.summary || "", items: guardedItems });
        return;
      }

      // /api/discuss/fast-edit：⚡秒改快车道（默认 glm-5.4；支持单镜/相邻2镜微调 及 单镜无台词删镜+自动修衔接，不读说明书不走 CLI）
      const targetShotNos = Array.isArray(body?.targetShotNos) ? body.targetShotNos.map(Number).filter(Boolean) : [];
      const instruction = String(body?.instruction || "").trim();
      const fastIntent = String(body?.shotIntent || "edit_split").trim();
      if (!targetShotNos.length || !instruction || !shotsArr.length) {
        sendJson(res, 400, { ok: false, error: "秒改快车道缺少目标镜号、修改指令或当前段分镜数据" });
        return;
      }
      const minNo = Math.min(...targetShotNos);
      const maxNo = Math.max(...targetShotNos);
      const windowShots = shotsArr.filter((s) => Number(s.shotNo) >= minNo - 1 && Number(s.shotNo) <= maxNo + 1);
      const windowText = windowShots
        .map((s) => {
          const roleTag = targetShotNos.includes(Number(s.shotNo)) ? "【🎯目标镜】" : "【🔗相邻衔接参考镜】";
          return [
            `${roleTag} [镜头${s.shotNo}] ${s.duration}s | ${s.title || ""} | ${s.camera || ""}`,
            `【极速动势与拆招与肢体表演】：${s.action || ""}`,
            `【锚定特效与碰撞】：${s.vfx || "无特效与碰撞"}`,
            `【受击反馈与对手反应】：${s.reaction || "无"}`,
            `【环境反馈】：${s.env || "无"}`,
            `【音效】：${s.sfx || "无"}`,
            `【台词】：${s.dialogue || "无对白"}`,
          ].join("\n");
        })
        .join("\n\n");

      const isDeleteMode = fastIntent === "delete_shot" && targetShotNos.length === 1;
      const fastSys = isDeleteMode
        ? [
            "你是短剧导演审片台的「⚡ 秒改快车道 · 删镜与接缝修复器」。",
            "严格遵守以下铁律：",
            `1. 必须在 shotOps 中包含 {"op":"delete","shotNo":${targetShotNos[0]},"reason":"一句话说明删镜理由"}。`,
            "2. 必须仔细检查后一镜的【承接上镜...】、动作起势与音效：如果后一镜引用了被删镜的动作或道具导致衔接断层/卡顿，必须在 shotOps 中附带一条 {\"op\":\"update\",\"shotNo\":后一镜号,...}，仅微调衔接字句使其顺滑承接前一镜，其余字段照抄原文！严禁破坏【时间｜地点｜光影】和【画面左侧/中央/右侧/深处】方位锚点。",
            "3. 仅输出严格 JSON，不要 markdown 代码块，不要多余解释，格式如下：",
            '{"understoodIntent":"一句话概括","howToRealize":"一句话说明删镜及如何修顺前后镜转场衔接","continuityCheck":{"status":"ripple_adapt","entryNote":"...","exitNote":"...","rippleWarning":""},"shotOps":[{"op":"delete","shotNo":4,"reason":"..."},{"op":"update","shotNo":5,"duration":2.0,"camera":"...","action":"...","vfx":"...","reaction":"...","env":"...","sfx":"...","dialogue":"..."}]}',
          ].join("\n")
        : [
            "你是短剧导演审片台的「⚡ 秒改快车道」微调执行器。",
            "严格遵守以下铁律：",
            "1. 风格与格式 100% 锁死：action 必须沿用原镜头的【时间｜地点｜光影】、【承接上镜...】及【画面左侧/中央/右侧/深处】空间方位写法；严禁添加画外字幕/花字或背景音乐（BGM）。",
            "2. 只改该改的字段：若导演只要求顺台词，其余字段（camera/action/vfx/reaction/env/sfx/duration）必须严格照抄原文一字不动。",
            "3. 自动连戏联动：改完目标镜后，必须主动核查前后相邻参考镜的【承接上镜...】、姿态（如闭眼/睁眼）、道具、视线。若目标镜改动导致相邻镜穿帮，直接把该相邻镜也放进 multiShotChanges 中，仅微调衔接字句，其余字段照抄原文！未受影响的相邻镜不要放进 multiShotChanges。",
            "4. 仅输出严格 JSON，不要 markdown 代码块，不要多余解释，格式如下：",
            '{"understoodIntent":"一句话概括理解","howToRealize":"一句话说明改了什么及是否顺手修了相邻镜衔接","continuityCheck":{"status":"ok|ripple_adapt","entryNote":"与上镜衔接说明","exitNote":"与下镜衔接说明","rippleWarning":""},"multiShotChanges":[{"shotNo":6,"duration":2.4,"camera":"...","action":"...","vfx":"无特效与碰撞","reaction":"...","env":"...","sfx":"...","dialogue":"..."}]}',
          ].join("\n");

      let fastParsed = null;
      let fastModel = cfg.fastEditModel;
      let fastErr = "秒改请求失败";
      const tFast0 = Date.now();
      for (const mdl of fastEditQueue) {
        try {
          const upstream = await fetch(cfg.endpoint, {
            method: "POST",
            signal: AbortSignal.timeout(25000),
            headers: {
              Authorization: `Bearer ${cfg.apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: mdl,
              stream: false,
              thinking: { type: "disabled" },
              temperature: 0.25,
              messages: [
                { role: "system", content: fastSys },
                { role: "user", content: `${windowText}\n\n【导演修改指令】\n${instruction}` },
              ],
            }),
          });
          if (!upstream.ok) {
            fastErr = `${mdl} HTTP ${upstream.status}`;
            continue;
          }
          const data = await upstream.json();
          const rawTxt = String(data?.choices?.[0]?.message?.content || "").trim();
          const jsonMatch = rawTxt.match(/\{[\s\S]*\}/);
          if (!jsonMatch) {
            fastErr = `${mdl} 返回非 JSON`;
            continue;
          }
          const obj = JSON.parse(jsonMatch[0]);
          const validFast = isDeleteMode
            ? Boolean(obj && Array.isArray(obj.shotOps) && obj.shotOps.some((o) => o?.op === "delete"))
            : Boolean(obj && Array.isArray(obj.multiShotChanges) && obj.multiShotChanges.length);
          if (validFast) {
            fastParsed = obj;
            fastModel = mdl;
            break;
          }
        } catch (err) {
          fastErr = `${mdl}: ${err?.message || err}`;
        }
      }
      if (!fastParsed) {
        sendJson(res, 500, { ok: false, error: fastErr });
        return;
      }
      const elapsedSec = ((Date.now() - tFast0) / 1000).toFixed(1);
      sendJson(res, 200, {
        ok: true,
        model: fastModel,
        elapsedMs: Date.now() - tFast0,
        aiResponse: {
          status: "proposed",
          engine: `fast_${fastModel}`,
          understoodIntent: fastParsed.understoodIntent || instruction.slice(0, 60),
          howToRealize: `⚡ 秒改快车道（${fastModel} · ${elapsedSec}s）：${fastParsed.howToRealize || "已完成微调与连戏核查"}`,
          continuityCheck: fastParsed.continuityCheck || { status: "ok", entryNote: "", exitNote: "", rippleWarning: "" },
          shotOps: isDeleteMode ? fastParsed.shotOps : null,
          multiShotChanges: isDeleteMode ? [] : fastParsed.multiShotChanges,
          proposedChanges: !isDeleteMode && fastParsed.multiShotChanges.length === 1 ? fastParsed.multiShotChanges[0] : null,
        },
      });
      return;
    }

    // ==================== 🔥 智谱整集标重点（打戏 / 高燃 / 名场面）+ 独立交叉审查 ====================
    if (pathname === "/api/highlights/analyze" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dramaId = String(body?.dramaId || "").trim();
      const docName = String(body?.docName || "").trim();
      if (!dramaId) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId" });
        return;
      }
      const cfgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), ".zhipu_config.json");
      let zCfg = {};
      try {
        if (fs.existsSync(cfgPath)) zCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {};
      } catch {}
      const apiKey = String(zCfg.discussApiKey || process.env.ZHIPU_DISCUSS_API_KEY || zCfg.apiKey || process.env.ZHIPU_API_KEY || "").trim();
      if (!apiKey) {
        sendJson(res, 400, { ok: false, error: "未配置智谱 API Key（tools/.zhipu_config.json）" });
        return;
      }
      const endpoint = String(zCfg.discussEndpoint || "https://open.bigmodel.cn/api/paas/v4/chat/completions").trim();
      const primaryModel = String(zCfg.fastEditModel || "glm-5.4").trim();
      const fallbacks = Array.isArray(zCfg.fastEditFallbacks) && zCfg.fastEditFallbacks.length
        ? zCfg.fastEditFallbacks.map((x) => String(x || "").trim()).filter(Boolean)
        : ["glm-5.3", "glm-5.3-flash"];
      const modelQueue = [...new Set([primaryModel, ...fallbacks])];

      const drama = await loadDramaData(dramaId);
      const docVideos = (drama.videos || [])
        .filter((v) => !docName || v.docName === docName)
        .sort((a, b) => Number(a.segNum || 0) - Number(b.segNum || 0));
      if (!docVideos.length) {
        sendJson(res, 400, { ok: false, error: "当前集没有可分析的分镜段落" });
        return;
      }

      const totalShots = docVideos.reduce((acc, v) => acc + (v.shots || []).length, 0);
      const epDump = docVideos
        .map((v) => {
          const shotsStr = (v.shots || [])
            .map((s) => {
              const vfxClean = s.vfx && !/^无/.test(String(s.vfx).trim()) ? ` | 特效:${String(s.vfx).slice(0, 70)}` : "";
              const dlgClean = s.dialogue && s.dialogue !== "无对白" ? ` | 台词:${String(s.dialogue).slice(0, 55)}` : "";
              return `  镜${s.shotNo}(${s.duration}s)[${s.camera || ""}] ${s.title || ""}：${String(s.action || "").slice(0, 110)}${vfxClean}${dlgClean}`;
            })
            .join("\n");
          return `## 第${String(v.segNum).padStart(2, "0")}段（${v.duration || 0}s · ${(v.shots || []).length}镜）${v.outerMeta?.scene ? `｜场景：${v.outerMeta.scene}` : ""}\n${shotsStr}`;
        })
        .join("\n\n");

      const minPick = Math.max(4, Math.round(totalShots * 0.12));
      const maxPick = Math.max(10, Math.min(32, Math.round(totalShots * 0.28)));
      const sysPrompt = [
        "你是资深 AI 漫剧/短剧独立第三方审片总监与视效监制。你的任务是通读整集分镜，为导演干脆利落地筛出最值得砸时间、砸高精模型/参考片预算的「王炸重点镜头」，并顺手做一次硬核交叉审查。",
        "【严苛筛选标准（绝不泛滥全标！）】",
        `- 全集共 ${totalShots} 镜，只允许挑出最值钱的 ${minPick}~${maxPick} 个重点镜（严禁把普通对话过场塞进来！）。`,
        "- 仅分 4 类：",
        '  1. "fight"（⚔️ 打戏）：实质搏斗、扑杀交锋、追逃闪避、重击碰撞、高难动作调度；',
        '  2. "hype"（🔥 高燃）：大场面奇观、史诗降临、实力碾压爆发、开篇/集尾王炸钩子；',
        '  3. "comedy"（😂 搞笑）：沙雕爆笑、反差笑点、无厘头神吐槽、好玩有意思的整活/脑洞/喜感微表情；',
        '  4. "iconic"（⭐ 名场面）：非纯搞笑的经典情绪高潮、角色封神定妆、出圈金句、大反转悬念瞬间。',
        "【交叉审查铁律】",
        "- 对挑出的每一个重点镜，诚实判断 auditStatus：",
        '  - "ok"：镜头编排顺滑、物理动作塞得下、张力或喜感足，值得直接上高精出图/挂参考；',
        '  - "warn"：存在真问题才标（例如：打戏单镜动作塞太满易穿模卡顿、打斗因果不清；搞笑镜卡点拖沓或很适合加 2D 搞笑特效点睛如冷汗/黑线/乌鸦/速度线；台词过长拖垮爆点节奏），并给出 1 句可直接执行的最轻改法，绝不强行挑刺！',
        "- 再用 1 句大白话写 episodePacingVerdict：直指本集「燃点 + 笑点」双曲线分布（开头钩子够不够猛、中段哪几段偏冷场、笑点够不够密、集尾够不够炸）。",
        "【严格输出纯 JSON（不要 markdown 代码块，不要任何多余文字）】",
        '{"episodePacingVerdict":"一句话全集燃点与笑点节奏诊断","items":[{"segNum":1,"shotNo":10,"type":"hype","reason":"8~16字看点","auditStatus":"ok","auditNote":"一句审片建议或制作/搞笑特效点睛提示"}]}',
      ].join("\n");

      let parsed = null;
      let usedModel = primaryModel;
      let lastErr = "智谱分析失败";
      const t0 = Date.now();
      for (const mdl of modelQueue) {
        try {
          const upstream = await fetch(endpoint, {
            method: "POST",
            signal: AbortSignal.timeout(45000),
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: mdl,
              stream: false,
              thinking: { type: "disabled" },
              temperature: 0.25,
              messages: [
                { role: "system", content: sysPrompt },
                { role: "user", content: `【剧名】${drama.name}｜【集数文档】${docName || "当前集"}\n\n${epDump}` },
              ],
            }),
          });
          if (!upstream.ok) {
            lastErr = `${mdl} HTTP ${upstream.status}`;
            continue;
          }
          const data = await upstream.json();
          const rawTxt = String(data?.choices?.[0]?.message?.content || "").trim();
          const jm = rawTxt.match(/\{[\s\S]*\}/);
          if (!jm) {
            lastErr = `${mdl} 返回非 JSON`;
            continue;
          }
          const obj = JSON.parse(jm[0]);
          if (obj && Array.isArray(obj.items)) {
            parsed = obj;
            usedModel = mdl;
            break;
          }
        } catch (err) {
          lastErr = `${mdl}: ${err?.message || err}`;
        }
      }
      if (!parsed) {
        sendJson(res, 500, { ok: false, error: lastErr });
        return;
      }

      // 校验每个 item 确实存在于当前集分镜中，去重并按段号/镜号排序
      const validSegMap = new Map(docVideos.map((v) => [Number(v.segNum), v]));
      const seenKeys = new Set();
      const cleanItems = [];
      for (const it of parsed.items || []) {
        const sn = Number(it?.segNum || 0);
        const shNo = Number(it?.shotNo || 0);
        const vObj = validSegMap.get(sn);
        if (!vObj) continue;
        const shObj = (vObj.shots || []).find((x) => Number(x.shotNo) === shNo);
        if (!shObj) continue;
        const key = `${sn}:${shNo}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const tp = ["fight", "hype", "comedy", "iconic"].includes(String(it.type)) ? String(it.type) : "hype";
        cleanItems.push({
          segNum: sn,
          videoId: vObj.id,
          segTitle: vObj.title || `第${String(sn).padStart(2, "0")}段`,
          shotNo: shNo,
          shotTitle: shObj.title || `镜${shNo}`,
          duration: shObj.duration || 0,
          type: tp,
          reason: String(it.reason || "").trim().slice(0, 48),
          auditStatus: String(it.auditStatus) === "warn" ? "warn" : "ok",
          auditNote: String(it.auditNote || "").trim().slice(0, 120),
        });
      }
      cleanItems.sort((a, b) => a.segNum - b.segNum || a.shotNo - b.shotNo);

      const docKey = docName || "__all__";
      const draft = loadDraft(dramaId);
      if (!draft.episodeHighlights) draft.episodeHighlights = {};
      const prevOverrides = draft.episodeHighlights[docKey]?.manualOverrides || {};
      const record = {
        analyzedAt: new Date().toISOString(),
        model: usedModel,
        elapsedMs: Date.now() - t0,
        totalShots,
        episodePacingVerdict: String(parsed.episodePacingVerdict || "").trim().slice(0, 200),
        items: cleanItems,
        manualOverrides: prevOverrides,
      };
      draft.episodeHighlights[docKey] = record;
      saveDraft(dramaId, draft);
      sendJson(res, 200, { ok: true, docKey, highlights: record });
      return;
    }

    // 一键唤起本地 Antigravity 应用窗口查看当前精审专窗
    if (pathname === "/api/open-antigravity" && req.method === "POST") {
      execFile("open", ["-a", "Antigravity"], () => {});
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/open-in-finder" && req.method === "POST") {
      const body = await readJsonBody(req);
      const rel = String(body?.relPath || "").replace(/^\/+/, "");
      const wsRoot = getWs().root;
      const target = path.resolve(wsRoot, rel);
      if (!rel || !target.startsWith(wsRoot + path.sep) || !fs.existsSync(target)) {
        sendJson(res, 400, { ok: false, error: "找不到可打开的导出文件" });
        return;
      }
      execFile("open", ["-R", target], () => {});
      sendJson(res, 200, { ok: true, path: target });
      return;
    }

    if (pathname === "/api/apply-visual-frames" && req.method === "POST") {
      const body = await readJsonBody(req);
      const { dramaId, videoId, gridImage, shotImages, shotHashes, clearRequest = true } = body || {};
      if (!dramaId || !videoId) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId 或 videoId" });
        return;
      }
      const draft = loadDraft(dramaId);
      if (!draft.segmentState) draft.segmentState = {};
      const segSt = draft.segmentState[videoId] || {};
      const normalizeMediaUrl = (rawUrl, defaultFolder) => {
        const s = String(rawUrl || "").trim();
        if (!s) return "";
        if (s.startsWith("/api/review-media/")) return s;
        if (s.startsWith("/api/file/")) return s.replace(/^\/api\/file\//, "/api/review-media/");
        const fileName = path.basename(s.split("?")[0]);
        return `/api/review-media/${defaultFolder}/${encodeURIComponent(fileName)}`;
      };
      const verifyMediaExists = (url) => {
        const m = String(url || "").match(/^\/api\/review-media\/([^/]+)\/(.+)$/);
        if (!m) return false;
        const folder = m[1];
        const rel = decodeURIComponent(m[2].split("?")[0]);
        return Boolean(resolveReviewMediaFile(folder, rel));
      };
      const missingFiles = [];
      if (gridImage && gridImage.url) {
        const cleanGridUrl = normalizeMediaUrl(gridImage.url, "storyboards");
        if (!verifyMediaExists(cleanGridUrl)) {
          missingFiles.push(cleanGridUrl);
        } else {
          const list = Array.isArray(segSt.storyboardImages) ? segSt.storyboardImages : [];
          const entry = {
            id: gridImage.id || `grid_${Date.now().toString(36)}`,
            name: gridImage.name || "AI 多格分镜整图",
            url: cleanGridUrl,
            absPath: gridImage.absPath || "",
            isGrid: true,
            createdAt: new Date().toISOString(),
          };
          segSt.storyboardImages = [entry, ...list.filter((x) => x.url !== entry.url)];
        }
      }
      if (shotImages && typeof shotImages === "object") {
        const cleanedShots = {};
        for (const [k, rawU] of Object.entries(shotImages)) {
          const urlVal = typeof rawU === "string" ? rawU : rawU?.url || "";
          const cleanU = normalizeMediaUrl(urlVal, "frames");
          if (verifyMediaExists(cleanU)) {
            cleanedShots[String(k)] = {
              ...(typeof rawU === "object" && rawU ? rawU : {}),
              url: cleanU,
              updatedAt: new Date().toISOString(),
            };
          } else {
            missingFiles.push(cleanU);
          }
        }
        segSt.shotImages = { ...(segSt.shotImages || {}), ...cleanedShots };
        if (segSt.invalidatedShots) {
          for (const k of Object.keys(cleanedShots)) delete segSt.invalidatedShots[String(k)];
        }
      }
      if (missingFiles.length && !Object.keys(segSt.shotImages || {}).length && !(segSt.storyboardImages || []).length) {
        sendJson(res, 400, { ok: false, error: `回写失败：磁盘上找不到图片文件 ${missingFiles.slice(0, 3).join(", ")}` });
        return;
      }
      if (shotHashes && typeof shotHashes === "object") {
        segSt.shotImageHashes = { ...(segSt.shotImageHashes || {}), ...shotHashes };
      }
      draft.segmentState[videoId] = segSt;
      saveDraft(dramaId, draft);
      if (clearRequest) {
        try {
          const prev = fs.existsSync(FRAME_REQ_FILE) ? JSON.parse(fs.readFileSync(FRAME_REQ_FILE, "utf8")) : {};
          const doneObj = {
            ...prev,
            state: "done",
            completedAt: new Date().toISOString(),
            dramaId,
            videoId,
            hasGrid: Boolean(gridImage?.url),
            shotCount: shotImages ? Object.keys(shotImages).length : 0,
          };
          fs.writeFileSync(FRAME_REQ_FILE, JSON.stringify(doneObj, null, 2), "utf8");
        } catch {}
      }
      sendJson(res, 200, { ok: true, segmentState: segSt });
      return;
    }

    // ==================== 穿帮复查一键直达 + 局部补拍与 0 积分无缝拼回 API ====================
    const resolveSegmentMp4Path = (dramaId, { mp4Path, videoId, chapterNumber, segmentNumber } = {}) => {
      if (mp4Path && fs.existsSync(mp4Path)) return mp4Path;
      const dramaDir = path.join(MOYUWAN_DATA_DIR, "dramas", dramaId);
      // 1) 优先查 视频原件/{ch}-{seg}.mp4
      if (chapterNumber != null && segmentNumber != null) {
        const chNum = Number(chapterNumber);
        const segNum = Number(String(segmentNumber).replace(/^0+/, "") || segmentNumber);
        const segPad = String(segNum).padStart(2, "0");
        const candNames = [`${chNum}-${segNum}.mp4`, `${chNum}-${segPad}.mp4`, `${String(chNum).padStart(2, "0")}-${segPad}.mp4`];
        for (const fn of candNames) {
          const p = path.join(dramaDir, "视频原件", fn);
          if (fs.existsSync(p)) return p;
        }
      }
      // 2) 查活跃 jobs / videoDrafts.activeResultId 对应 data/media/ 文件
      if (videoId) {
        const fast = readDramaStrictFast(MOYUWAN_DATA_DIR, dramaId, ["videoDrafts", "jobs"]);
        const activeResId = fast?.videoDrafts?.[videoId]?.activeResultId;
        if (activeResId) {
          const mp = path.join(MOYUWAN_DATA_DIR, "media", activeResId);
          if (fs.existsSync(mp)) return mp;
        }
        const vJobs = (fast?.jobs || []).filter((j) => j && j.kind === "video" && j.assetId === videoId && j.status === "completed" && Array.isArray(j.result) && j.result.length);
        const lastRes = vJobs[vJobs.length - 1]?.result?.[0];
        if (lastRes?.id) {
          const mp = path.join(MOYUWAN_DATA_DIR, "media", lastRes.id);
          if (fs.existsSync(mp)) return mp;
        }
      }
      return "";
    };

    if (pathname === "/api/moyuwan/marked-videos" && req.method === "GET") {
      const reqDramaId = urlObj.searchParams.get("dramaId") || "";
      const reqDramaName = urlObj.searchParams.get("dramaName") || "";
      const dramaId = resolveActiveDramaId(MOYUWAN_DATA_DIR, reqDramaId, reqDramaName);
      if (!dramaId) {
        sendJson(res, 200, { ok: true, dramaId: "", markedCount: 0, markedItems: [], retakes: [], retakesByChapter: {}, retakesByParent: {}, workingVideoIds: [] });
        return;
      }
      const view = buildMarkedAndRetakesView(MOYUWAN_DATA_DIR, dramaId);
      if (!view) {
        sendJson(res, 404, { ok: false, error: `未找到剧目 ${dramaId}` });
        return;
      }
      sendJson(res, 200, { ok: true, ...view });
      return;
    }

    if (pathname === "/api/retakes/list" && req.method === "GET") {
      const reqDramaId = urlObj.searchParams.get("dramaId") || "";
      const reqDramaName = urlObj.searchParams.get("dramaName") || "";
      const chParam = urlObj.searchParams.get("chapter");
      const dramaId = resolveActiveDramaId(MOYUWAN_DATA_DIR, reqDramaId, reqDramaName);
      if (!dramaId) {
        sendJson(res, 200, { ok: true, dramaId: "", jobs: [], segmentVersions: {} });
        return;
      }
      const storePath = getRetakeStorePath(MOYUWAN_DATA_DIR, dramaId);
      const store = new RetakeStore(storePath);
      const jobs = chParam != null && chParam !== "" ? store.listByChapter(Number(chParam), dramaId) : store.listByDrama(dramaId);
      sendJson(res, 200, { ok: true, dramaId, storePath, jobs, segmentVersions: store.data.segmentVersions || {} });
      return;
    }

    if (pathname === "/api/retakes/detect-cuts" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dramaId = resolveActiveDramaId(MOYUWAN_DATA_DIR, body?.dramaId || "", body?.dramaName || "");
      const resolvedPath = resolveSegmentMp4Path(dramaId, body || {});
      if (!resolvedPath) {
        sendJson(res, 404, { ok: false, error: "未找到该段已生成的成片 MP4，请先在墨鱼丸生成视频或传入本地成片" });
        return;
      }
      const [meta, det] = await Promise.all([
        probeVideo(resolvedPath),
        detectSceneCuts(resolvedPath, { threshold: Number(body?.threshold || 0.28), adaptive: true }),
      ]);
      sendJson(res, 200, { ok: true, mp4Path: resolvedPath, meta, cuts: det.cuts, elapsedMs: det.elapsedMs, cached: det.cached, threshold: det.threshold });
      return;
    }

    if (pathname === "/api/retakes/plan" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dramaId = resolveActiveDramaId(MOYUWAN_DATA_DIR, body?.dramaId || "", body?.dramaName || "");
      const view = dramaId ? buildMarkedAndRetakesView(MOYUWAN_DATA_DIR, dramaId) : null;
      // 防双扣积分检查：该段是否正在墨鱼丸队列中整段重新生成
      const isWholeSegRunning = Boolean(body?.videoId && view?.workingVideoIds?.includes(body.videoId));

      const resolvedPath = resolveSegmentMp4Path(dramaId, body || {});
      let cuts = Array.isArray(body?.cuts) ? body.cuts : [];
      let videoDuration = Number(body?.videoDuration || 0);
      if (resolvedPath && (!cuts.length || !videoDuration)) {
        const [meta, det] = await Promise.all([
          probeVideo(resolvedPath),
          cuts.length ? Promise.resolve({ cuts }) : detectSceneCuts(resolvedPath, { adaptive: true }),
        ]);
        videoDuration = videoDuration || meta.duration;
        if (!cuts.length) cuts = det.cuts;
      }

      // 如未传 shots，尝试从工作区 03_分镜成品/*.md 自动解析本段镜头与资产
      let shots = Array.isArray(body?.shots) ? body.shots : [];
      let segMeta = body?.segMeta && typeof body.segMeta === "object" ? { ...body.segMeta } : {};
      const wsDir = resolveWorkspaceDirForDrama(MOYUWAN_DATA_DIR, dramaId);
      if ((!shots.length || !segMeta.characters?.length) && wsDir && body?.chapterNumber != null && body?.segmentNumber != null) {
        const epPad = String(Number(body.chapterNumber)).padStart(2, "0");
        const mdPath = path.join(wsDir, "03_分镜成品", `第${epPad}集.md`);
        if (fs.existsSync(mdPath)) {
          const mdText = fs.readFileSync(mdPath, "utf8");
          const segNo = Number(String(body.segmentNumber).replace(/^0+/, "") || body.segmentNumber);
          const segText = mdText.split(/(?=\n#{2,4}\s+第\d+集)/).find((b) => new RegExp(`第\\d+集\\s*[·\\-—]?\\s*第0?${segNo}段`).test(b.slice(0, 140)));
          if (segText) {
            if (!shots.length) {
              const fence = segText.match(/```(?:text)?\n([\s\S]*?)\n```/)?.[1] || segText;
              shots = parseShotsFromContent(fence);
            }
            const splitNames = (s) => String(s || "").split(/[、,，/|+]+/).map((x) => x.replace(/（[^）]*）|\([^)]*\)/g, "").trim()).filter(Boolean);
            if (!segMeta.characters?.length) {
              segMeta.characters = splitNames(segText.match(/(?:^|\n)\s*(?:人物|【(?:核心人物|出场人物|人物资产)】)[：:]\s*([^\n]+)/)?.[1]);
            }
            if (!segMeta.scene) {
              segMeta.scene = splitNames(segText.match(/(?:^|\n)\s*(?:场景|【(?:核心场景|主要场景|场景资产)】)[：:]\s*([^\n]+)/)?.[1])[0] || "";
            }
            if (!segMeta.props?.length) {
              segMeta.props = splitNames(segText.match(/(?:^|\n)\s*(?:道具|【(?:核心道具|关键道具|道具资产)】)[：:]\s*([^\n]+)/)?.[1]);
            }
          }
        }
      }
      if (dramaId && !segMeta.allAssets) {
        const fastAssets = readDramaStrictFast(MOYUWAN_DATA_DIR, dramaId, ["assets"]);
        segMeta.allAssets = fastAssets?.assets || [];
      }

      const plan = buildRetakeRecommendation({
        videoDuration: videoDuration || 24,
        cuts,
        inSec: body?.inSec != null ? Number(body.inSec) : null,
        outSec: body?.outSec != null ? Number(body.outSec) : null,
        defectSec: body?.defectSec != null ? Number(body.defectSec) : null,
        shots,
        segMeta,
      });

      sendJson(res, 200, {
        ok: true,
        dramaId,
        mp4Path: resolvedPath,
        cuts,
        isWholeSegRunning,
        doubleSpendWarning: isWholeSegRunning
          ? "该段当前正在墨鱼丸队列中整段重新生成，建议等本次出片后再决定是否局部补拍，避免重复扣积分！"
          : "",
        plan,
      });
      return;
    }

    if (pathname === "/api/retakes/create" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dramaId = resolveActiveDramaId(MOYUWAN_DATA_DIR, body?.dramaId || "", body?.dramaName || "");
      if (!dramaId || !body?.parentVideoId) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId 或 parentVideoId" });
        return;
      }
      const view = buildMarkedAndRetakesView(MOYUWAN_DATA_DIR, dramaId);
      if (!body?.force && view?.workingVideoIds?.includes(body.parentVideoId)) {
        sendJson(res, 409, {
          ok: false,
          code: "WHOLE_SEGMENT_RUNNING",
          error: "该段正在队列中整段重新生成，请等本次出片后再发起局部补拍（防重复扣积分）",
        });
        return;
      }
      const storePath = getRetakeStorePath(MOYUWAN_DATA_DIR, dramaId);
      const store = new RetakeStore(storePath);
      const origMp4Path = resolveSegmentMp4Path(dramaId, {
        mp4Path: body.origMp4Path,
        videoId: body.parentVideoId,
        chapterNumber: body.chapterNumber,
        segmentNumber: body.parentSegmentNo || body.segmentNumber,
      });
      const created = store.createJob({ ...body, dramaId, origMp4Path });
      sendJson(res, 200, { ok: true, ...created, storePath });
      return;
    }

    if (pathname === "/api/retakes/update" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dramaId = resolveActiveDramaId(MOYUWAN_DATA_DIR, body?.dramaId || "", body?.dramaName || "");
      if (!dramaId || !body?.jobId) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId 或 jobId" });
        return;
      }
      const store = new RetakeStore(getRetakeStorePath(MOYUWAN_DATA_DIR, dramaId));
      const { jobId, dramaId: _d, dramaName: _dn, ...patch } = body;
      const job = store.updateJob(jobId, patch);
      sendJson(res, 200, { ok: true, job });
      return;
    }

    if (pathname === "/api/retakes/splice" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dramaId = resolveActiveDramaId(MOYUWAN_DATA_DIR, body?.dramaId || "", body?.dramaName || "");
      if (!dramaId || !body?.jobId) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId 或 jobId" });
        return;
      }
      const storePath = getRetakeStorePath(MOYUWAN_DATA_DIR, dramaId);
      const store = new RetakeStore(storePath);
      const job = store.data.jobs.find((j) => j.id === body.jobId);
      if (!job) {
        sendJson(res, 404, { ok: false, error: "补拍任务不存在" });
        return;
      }
      const origPath = body.origMp4Path || job.origMp4Path || resolveSegmentMp4Path(dramaId, {
        videoId: job.parentVideoId,
        chapterNumber: job.chapterNumber,
        segmentNumber: job.parentSegmentNo,
      });
      const retakePath = body.retakeMp4Path || job.retakeMp4Path;
      if (!origPath || !fs.existsSync(origPath)) {
        sendJson(res, 400, { ok: false, error: "未找到原片 MP4 路径" });
        return;
      }
      if (!retakePath || !fs.existsSync(retakePath)) {
        sendJson(res, 400, { ok: false, error: "请先指定已生成的补拍小段 MP4 文件路径" });
        return;
      }
      const outDir = path.join(path.dirname(storePath), "retake_splices", dramaId);
      fs.mkdirSync(outDir, { recursive: true });
      const v1BackupPath = path.join(outDir, `ch${job.chapterNumber}_seg${job.parentSegmentNo}_v1_orig.mp4`);
      if (!fs.existsSync(v1BackupPath)) {
        fs.copyFileSync(origPath, v1BackupPath);
      }
      const existingVers = store.data.segmentVersions?.[job.parentVideoId] || [];
      const nextVer = Math.max(2, existingVers.length + 1);
      const outPath = path.join(outDir, `ch${job.chapterNumber}_seg${job.parentSegmentNo}_v${nextVer}_${Date.now()}.mp4`);
      const spliceRes = await spliceRetakeVideo({
        origPath,
        retakePath,
        outPath,
        inSec: body.inSec != null ? Number(body.inSec) : job.inSec,
        outSec: body.outSec != null ? Number(body.outSec) : job.outSec,
      });
      const verRes = store.recordSplicedVersion(job.parentVideoId, {
        origPath: v1BackupPath,
        splicedPath: outPath,
        jobId: job.id,
      });
      const updatedJob = store.updateJob(job.id, {
        status: "spliced",
        retakeMp4Path: retakePath,
        splicedPath: outPath,
        splicedAt: new Date().toISOString(),
        spliceStats: spliceRes,
      });
      sendJson(res, 200, {
        ok: true,
        job: updatedJob,
        splice: spliceRes,
        version: verRes,
        previewUrl: `/api/retakes/media?file=${encodeURIComponent(outPath)}`,
      });
      return;
    }

    if (pathname === "/api/retakes/rollback" && req.method === "POST") {
      const body = await readJsonBody(req);
      const dramaId = resolveActiveDramaId(MOYUWAN_DATA_DIR, body?.dramaId || "", body?.dramaName || "");
      if (!dramaId || !body?.parentVideoId) {
        sendJson(res, 400, { ok: false, error: "缺少 dramaId 或 parentVideoId" });
        return;
      }
      const store = new RetakeStore(getRetakeStorePath(MOYUWAN_DATA_DIR, dramaId));
      const resVer = store.rollbackVersion(body.parentVideoId, Number(body.targetVer || 1));
      sendJson(res, 200, {
        ok: true,
        ...resVer,
        previewUrl: resVer.active?.path ? `/api/retakes/media?file=${encodeURIComponent(resVer.active.path)}` : "",
      });
      return;
    }

    if (pathname === "/api/retakes/media" && req.method === "GET") {
      const fp = urlObj.searchParams.get("file") || "";
      if (!fp || !fp.endsWith(".mp4") || !fs.existsSync(fp)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      // 仅允许读取 retake_splices 或 视频原件 目录下的 MP4，防止任意路径遍历
      const norm = path.resolve(fp);
      const allowed = norm.includes("retake_splices") || norm.includes("视频原件") || norm.includes(path.join("data", "media"));
      if (!allowed) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      const stat = fs.statSync(norm);
      const range = req.headers.range;
      if (range) {
        const parts = range.replace(/bytes=/, "").split("-");
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
          "Content-Type": "video/mp4",
        });
        fs.createReadStream(norm, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { "Content-Length": stat.size, "Content-Type": "video/mp4", "Accept-Ranges": "bytes" });
        fs.createReadStream(norm).pipe(res);
      }
      return;
    }

    // 2. Static UI files
    let uiFile = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    if (uiFile.includes("..")) {
      res.writeHead(400);
      res.end("Bad path");
      return;
    }
    const fullUi = path.join(UI_DIR, uiFile);
    if (fs.existsSync(fullUi) && fs.statSync(fullUi).isFile()) {
      const ext = path.extname(fullUi).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
      fs.createReadStream(fullUi).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end("Not found");
    } catch (err) {
      console.error("[review_server error]", err);
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });
});

server.on("error", async (err) => {
  if (err?.code === "EADDRINUSE") {
    const lsAddress = (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
    const csrfToken = (process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
    const projectId = (process.env.ANTIGRAVITY_PROJECT_ID || "").trim();
    if (lsAddress && csrfToken) {
      try {
        const resp = await fetch(`http://${HOST}:${PORT}/api/create/agy-sync`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lsAddress, csrfToken, projectId }),
        });
        const json = await resp.json().catch(() => ({}));
        if (resp.ok && json?.ok) {
          console.log(`✅ 端口 ${PORT} 已在运行，已自动热同步最新 Antigravity 直连凭据：${json.engine?.engineName} (${lsAddress})`);
          process.exit(0);
        }
      } catch {}
    }
    console.error(`❌ 端口 ${PORT} 已被占用，且无法自动同步直连凭据`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, async () => {
  const agy = await probeAntigravityEngineInfo({ force: true });
  console.log(`🎬 导演对标审片台 ${getCurrentToolVersion()}（达芬奇工作台版）已启动：http://${HOST}:${PORT}`);
  console.log(`   工作区根目录：${REPO_ROOT}`);
  console.log(`   审片包落盘目录：${REVIEW_DIR}`);
  console.log(`   ✨ 创作引擎：${agy.engineName}${agy.connected ? ` (${agy.lsAddress})` : agy.lastError ? ` [${agy.lastError}]` : ""}`);
});
