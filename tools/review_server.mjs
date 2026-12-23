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
  SCRIPT_DIR,
  STORYBOARD_DIR,
  REVIEW_DIR,
  listDramas,
  loadDramaData,
  loadTasteFiles,
  resolveMoyuwanMediaPath,
} from "./moyuwan_adapter.mjs";
import {
  getCurrentToolVersion,
  loadToolManifest,
  createToolSnapshot,
  rollbackToolVersion,
} from "./version_manager.mjs";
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
const GEMINI_API_BIN = "/Users/zhishu/.local/bin/gemini-api";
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
          geminiQueueState.currentSegTitle = `${item.segTitle} · 镜${item.shotNo}${remainAfter > 0 ? `（排队 ${remainAfter}）` : ""}`;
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
            fs.mkdirSync(item.framesDir, { recursive: true });
            const outTarget = path.join(item.framesDir, `${item.reqId}_${item.safeSegTag}_shot_${item.padNo}.png`);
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
                  mode: "standard",
                  model: item.model,
                  size: item.size,
                  aspect_ratio: "16:9",
                  num_inputs: item.useRefs.length,
                  cost_usd: estCost,
                  output_path: actualPath,
                  response_id: meta?.response_id || "",
                  prompt_preview: `${item.segTitle} 镜${item.shotNo}: ${String(item.shotTitle || item.prompt || "").slice(0, 60)}`,
                });
                saveGeminiShotToDraft(item, actualFileName, item.model);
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
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {}
  }
  return {
    dramaId,
    updatedAt: null,
    segmentState: {},
    referenceLibrary: [],
    annotations: [],
    positives: [],
    exportCount: 0,
  };
}

function saveDraft(dramaId, draftObj) {
  const p = getDraftPath(dramaId);
  draftObj.updatedAt = new Date().toISOString();
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(draftObj, null, 2), "utf8");
  fs.renameSync(tmp, p);
  return draftObj;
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
  const novelDir = path.join(root, "01_原著小说");
  if (fs.existsSync(novelDir)) {
    const hit = fs.readdirSync(novelDir).find((f) => /\.(txt|md)$/i.test(f) && !f.startsWith("_"));
    if (hit) novelFile = path.join(novelDir, hit);
  }
  if (!novelFile && fs.existsSync(root)) {
    const hit = fs.readdirSync(root).find((f) => /\.txt$/i.test(f) && !f.startsWith("_") && fs.statSync(path.join(root, f)).size > 20000);
    if (hit) novelFile = path.join(root, hit);
  }

  return { storyboardFile, scriptFile, assetsFile, ledgerFiles: ledgerFiles.slice(0, 4), novelFile };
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
      const dlg = s.dialogue && s.dialogue !== "无对白" ? String(s.dialogue).replace(/\s+/g, " ").trim() : "无对白";
      out.push(`- **镜${s.shotNo}（${s.duration}s）**｜运镜：${s.camera || "未标"}｜动作：${act}｜台词：${dlg}`);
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

  // 3.5 Novel Studio world rules, open foreshadowing & director ⭐ must-keep marks (anti-lore-drift!)
  try {
    const epM = String(ctxMap.scriptFile || ctxMap.storyboardFile || "").match(/第\s*0*(\d+)\s*集/);
    const epNum = epM ? Number(epM[1]) : 0;
    const novelLines = buildNovelReviewSliceBlock(epNum);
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

  const lines = [];
  lines.push(`# 导演对标审片包 · ${drama.name}（${docName || "全剧"} · 第 ${roundNo} 轮）`);
  lines.push("");
  lines.push(`> 生成时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`);
  lines.push(`> 当前工作区：**${wsCur.name || wsCur.id}** (\`${wsCur.root}\`)`);
  lines.push(`> **AI 强制执行协议（5件套溯源 + 多镜联动回写 + 审片台可视化验收）**：`);
  lines.push(`> 1. **先读上下文防改偏原著**：按下方「〇、工作区 5 件套路径地图」核对本集分镜、剧本大纲、资产表与品味库；涉及动机/剧情改写（L2/L3）必须用 \`locate_chapters.py\` 抽读原著对应 1~2 章核对，绝不破坏前后集伏笔；`);
  lines.push(`> 2. **读图与看片核验**：如有附带的现片视频 / 参考图 / Depth 深度图 / 三色涂鸦图，先用 \`read_file\` 核验真实细节（图例：🔴红笔=问题要改｜🟡黄箭头=运镜与动作方向｜🟢绿框=保留别动）；`);
  lines.push(`> 3. **严守保护锁与不直接改原稿**：先回写方案等导演拍板；参考图带 \`🛡️防穿帮\` 严禁换脸/换衣/换景，带 \`🔗查前后镜\` 必须顺带核对前后镜过渡；`);
  lines.push(`> 4. **带 \`?ws=\` 实时回写审片台**：进度推送 \`POST ${statusUrl}\`；方案回写 \`POST ${pushbackUrl}\`（**多镜联动如 镜1+镜2+镜3 必须填完整 \`multiShotChanges\` 数组**，需动剧本填 \`scriptPatch\`）；`);
  lines.push(`> 5. 导演拍板确认后自动落盘；标有 \`★ 沉淀品味库\` 与 \`👍 黄金正例\` 的条目同步沉淀至品味库。`);
  lines.push("");

  lines.push(`## 〇、 工作区 5 件套上下文路径地图（防失忆 / 防改偏原著）`);
  lines.push(`- **① 本集分镜稿**：${ctxMap.storyboardFile ? `\`${ctxMap.storyboardFile}\`` : "（未找到同名分镜文件，请核查 03_分镜成品/）"}`);
  lines.push(`- **② 本集剧本 / 拆段大纲**：${ctxMap.scriptFile ? `\`${ctxMap.scriptFile}\`` : "（未找到同集号剧本，若需改剧情请查 02_拆段大纲/）"}`);
  lines.push(`- **③ 资产与进度总表**：${ctxMap.assetsFile ? `\`${ctxMap.assetsFile}\`` : "（未找到资产总表）"}`);
  lines.push(`- **④ 改编账本 / 交接卡 / 品味库**：${ctxMap.ledgerFiles.length ? ctxMap.ledgerFiles.map((p) => `\`${p}\``).join("、") : "（无）"}`);
  lines.push(
    `- **⑤ 原著小说按章抽读（L2/L3 动机改写必查，绝不整本硬塞）**：${
      ctxMap.novelFile
        ? `\`${ctxMap.novelFile}\` → 抽章命令：\`python3 "${path.join(TOOL_ROOT, "scripts", "locate_chapters.py")}" --workspace "${wsCur.root}" --range 1 5\``
        : "（未检测到原著 .txt）"
    }`
  );
  lines.push("");

  const priorHistory = docAnns.filter(
    (a) => a.aiResponse && (a.aiResponse.status === "approved" || a.aiResponse.status === "rejected")
  );
  if (priorHistory.length) {
    lines.push(`## 〇·续、 本集前序轮次拍板与退回记录（防左右互搏，共 ${priorHistory.length} 条）`);
    priorHistory.slice(-10).forEach((a, i) => {
      const v = segById.get(a.videoId);
      const stLbl = a.aiResponse.status === "approved" ? "✅已拍板勿推翻" : "✏️导演退回纠偏";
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

const server = http.createServer((req, res) => {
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
      const ws = getWs();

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

      // -0.5 Moyuwan Live Bridge Proxy (server-side token auth — never leaks token into URL; works in both Electron & Chrome)
      if ((pathname === "/api/moyuwan/push-staging" || pathname === "/api/moyuwan/open-popout") && req.method === "POST") {
        const body = (await readJsonBody(req)) || {};
        const bridgePath = "/Users/zhishu/Desktop/墨鱼丸工作台.app/Contents/Resources/app/data/.runtime-bridge.json";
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
          "/Users/zhishu/Desktop/墨鱼丸工作台.app/Contents/Resources/app/data/dramas",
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
          res.write(`event: workspace-changed\ndata: ${JSON.stringify(evt)}\n\n`);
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
      const draft = loadDraft(dramaId);
      sendJson(res, 200, { drama, draft });
      return;
    }

    if (pathname === "/api/taste" && req.method === "GET") {
      sendJson(res, 200, loadTasteFiles());
      return;
    }

    if (pathname.startsWith("/api/draft/") && req.method === "POST") {
      const dramaId = pathname.slice("/api/draft/".length);
      const body = await readJsonBody(req);
      const saved = saveDraft(dramaId, body);
      sendJson(res, 200, { ok: true, updatedAt: saved.updatedAt });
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
        scriptNote = "分镜已新增台词（原镜无对白，剧本未自动插入）";
      }

      sendJson(res, 200, {
        ok: true,
        storyboardUpdated,
        scriptUpdated,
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
      const segHeaderRe = new RegExp(`(^###\\s+第\\s*0*${Number(segNum)}\\s*段[^\\n]*\\n)([\\s\\S]*?)(?=\\n###\\s+第\\s*\\d+\\s*段|\\n##\\s+|$)`, "m");
      if (!segHeaderRe.test(raw)) {
        sendJson(res, 404, { ok: false, error: `剧本文件中未找到「### 第 ${segNum} 段」区块` });
        return;
      }
      const cleanBody = String(newText || "").trim();
      const updatedRaw = raw.replace(segHeaderRe, (_, hdr, prevBody) => {
        const hasRule = /\n---\s*$/.test(prevBody);
        return `${hdr}\n${cleanBody}\n${hasRule ? "\n---\n" : "\n"}`;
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
    const recalcSegmentMetaInBlock = (blk) => {
      const shotDurs = [];
      const re = /\[镜头(\d+)\]\s*(\d+(?:\.\d+)?)\s*(?:秒|s)/gi;
      let m;
      while ((m = re.exec(blk)) !== null) {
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
      return fullText.replace(
        /^(#\s+[^\n（(]+[（(]全集\s*)\d+(\s*段\s*·\s*)\d+(\s*镜\s*·\s*)\d+(?:\.\d+)?(\s*秒[）)])/m,
        `$1${segCount}$2${allShots.length}$3${sumStr}$4`
      );
    };

    const computeAiQualityWarnings = (raw) => {
      const warns = [];
      const diagLen = String(raw.understoodIntent || "").trim().length + String(raw.visualDiagnosis || "").trim().length;
      if (diagLen < 35) warns.push("诊断与意图说明过短（<35字），疑似敷衍跳过思考");
      const checkShot = (label, dur, action, dlg) => {
        const d = Number(dur || 0);
        if (d > 4.8) warns.push(`${label} 时长 ${d}s 超过 4.8s 防漂移红线，建议拆镜`);
        const rawDlg = String(dlg || "").trim();
        if (d > 0 && rawDlg && !/^(无|无对白|（无对白）|\(无对白\)|未改动)$/.test(rawDlg)) {
          const stripped = rawDlg
            .replace(/^[^：“"”]{1,12}[：:]\s*/, "")
            .replace(/[（(][^）)]*[）)]/g, "")
            .replace(/[\s“”"'‘’`·，。！？、…—\-,.!?]/g, "");
          if (stripped.length > 0) {
            const cps = stripped.length / d;
            if (cps > 4.55) warns.push(`${label} 净语速约 ${cps.toFixed(1)} 字/秒（>${4.5}），建议拉长时长或精简`);
          }
        }
      };
      const inspectPlan = (plan, prefix = "") => {
        if (plan.insertSegment && Array.isArray(plan.insertSegment.shots) && plan.insertSegment.shots.length) {
          const sumSeg = plan.insertSegment.shots.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
          if (sumSeg < 12 || sumSeg > 45) {
            warns.push(`${prefix}新插入段落总时长 ${sumSeg.toFixed(1)}s 超出 15～45s 推荐区间`);
          }
          plan.insertSegment.shots.forEach((s, idx) => {
            checkShot(`${prefix}新段·镜${idx + 1}`, s.duration, s.action, s.dialogue);
          });
        } else if (Array.isArray(plan.shotOps) && plan.shotOps.length) {
          plan.shotOps.forEach((op, idx) => {
            if (op.op === "insert" && op.shot) {
              checkShot(`${prefix}新增镜#${idx + 1}`, op.shot.duration, op.shot.action, op.shot.dialogue);
            } else if (op.op === "update") {
              checkShot(`${prefix}改镜${op.shotNo || "?"}`, op.duration, op.action, op.dialogue);
            } else if (op.op === "split" && Array.isArray(op.shots)) {
              op.shots.forEach((s, si) => checkShot(`${prefix}拆镜${op.shotNo || "?"}-${si + 1}`, s.duration, s.action, s.dialogue));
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
            sp: vr.splitShot?.shots?.map((s) => `${s.camera}|${s.action}|${s.dialogue}`),
            ms: vr.multiShotChanges?.map((m) => `${m.shotNo}|${m.camera}|${m.action}|${m.dialogue}`),
            pc: vr.proposedChanges ? `${vr.proposedChanges.camera}|${vr.proposedChanges.action}|${vr.proposedChanges.dialogue}` : "",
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
      const { dramaId, docName, segNum, shotNo, duration, camera, action, sfx, dialogue } = await readJsonBody(req);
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
        const shotBlockRe = new RegExp(`(\\[镜头${Number(shotNo)}\\][^\\n]*\\n[\\s\\S]*?)(?=\\n\\[镜头\\d+\\]|\\n\`\`\`|$)`);
        const replaced = blk.replace(shotBlockRe, (chunk) => {
          updated = true;
          let out = chunk;
          if (duration != null && Number(duration) > 0) {
            const dStr = Number(duration).toFixed(1).replace(/\.0$/, "");
            out = out.replace(/^(\[镜头\d+\]\s*)\d+(?:\.\d+)?\s*(?:秒|s)/i, `$1${dStr}s`);
          }
          if (typeof camera === "string") {
            out = out.replace(/^(\[镜头\d+\]\s*[^|\n]+\|\s*[^|\n]+\|\s*)([^\n]*)/, `$1${camera.trim()}`);
          }
          if (typeof action === "string") {
            out = out.replace(/(【(?:极速动势与拆招与肢体表演|画面与动作|肢体表演|画面)】[：:])([^\n]*)/, `$1${action.trim()}`);
          }
          if (typeof sfx === "string") {
            out = out.replace(/(【音效】[：:])([^\n]*)/, `$1${sfx.trim()}`);
          }
          if (typeof dialogue === "string") {
            out = out.replace(/(【台词】[：:])([^\n]*)/, `$1${dialogue.trim() || "无对白"}`);
          }
          return out;
        });
        if (!updated) return blk;
        const meta = recalcSegmentMetaInBlock(replaced);
        segTotalDuration = meta.totalDuration;
        segShotCount = meta.shotCount;
        return meta.blk;
      });

      if (updated) fs.writeFileSync(sbPath, recalcEpisodeHeader(nextBlocks.join("")), "utf8");
      sendJson(res, 200, {
        ok: updated,
        totalDuration: segTotalDuration,
        shotCount: segShotCount,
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
        const shotBlockRe = new RegExp(`(\\[镜头${targetNo}\\][^\\n]*\\n[\\s\\S]*?)(?=\\n\\[镜头\\d+\\]|\\n【负面提示】|\\n\`\`\`|$)`);
        const origMatch = blk.match(shotBlockRe);
        if (!origMatch) return blk;
        const origChunk = origMatch[1];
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
          const cam = String(ns.camera || "50mm中近景").trim();
          const act = String(ns.action || "").trim();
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

        shifted = shifted.replace(shotBlockRe, `${builtChunks.join("\n\n")}\n`);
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
        const cam = String(s.camera || defaults.camera || "50mm中近景").trim();
        const actKey = defaults.actionKey || "【极速动势与拆招与肢体表演】";
        const act = String(s.action || "").trim();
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
        const firstShotIdx = blk.search(/\[镜头\d+\]/);
        if (firstShotIdx < 0) return blk;
        const preamble = blk.slice(0, firstShotIdx);
        const tailRegion = blk.slice(firstShotIdx);
        const endMarkerMatch = tailRegion.match(/\n(?=【负面提示】|```)/);
        const shotsZone = endMarkerMatch ? tailRegion.slice(0, endMarkerMatch.index) : tailRegion;
        const postamble = endMarkerMatch ? tailRegion.slice(endMarkerMatch.index) : "";

        const rawChunks = shotsZone.split(/(?=\[镜头\d+\])/).map((c) => c.trim()).filter(Boolean);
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
            out = out.replace(/^(\[镜头\d+\]\s*)\d+(?:\.\d+)?\s*(?:秒|s)/i, `$1${dStr}s`);
          }
          if (typeof op.title === "string" && op.title.trim()) {
            out = out.replace(/^(\[镜头\d+\]\s*[^|\n]+\|\s*)([^|\n]+)(\|)/, `$1${op.title.trim()} $3`);
          }
          if (typeof op.camera === "string" && op.camera.trim()) {
            out = out.replace(/^(\[镜头\d+\]\s*[^|\n]+\|\s*[^|\n]+\|\s*)([^\n]*)/, `$1${op.camera.trim()}`);
            visChg = true;
          }
          if (typeof op.action === "string" && op.action.trim()) {
            out = out.replace(/(【(?:极速动势与拆招与肢体表演|画面与动作|肢体表演|画面)】[：:])([^\n]*)/, `$1${op.action.trim()}`);
            visChg = true;
          }
          if (typeof op.sfx === "string" && op.sfx.trim()) {
            out = out.replace(/(【音效】[：:])([^\n]*)/, `$1${op.sfx.trim()}`);
          }
          if (typeof op.dialogue === "string") {
            out = out.replace(/(【台词】[：:])([^\n]*)/, `$1${op.dialogue.trim() || "无对白"}`);
          }
          target.rawText = out;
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

      sendJson(res, 200, {
        ok: true,
        summaryOps,
        totalDuration: segTotalDuration,
        shotCount: segShotCount,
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
        const cam = String(s.camera || "50mm中景").trim();
        const act = String(s.action || "").trim();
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
          scText = scText.replace(new RegExp(`^###\\s+第\\s*0*${delNum}\\s*段[^\\n]*\\n[\\s\\S]*?(?=\\n###\\s+第\\s*\\d+\\s*段|\\n##\\s+|$)`, "m"), "");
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
          const reSec = new RegExp(`^###\\s+第\\s*0*${sNum}\\s*段[^\\n]*\\n[\\s\\S]*?(?=\\n---\\n|\\n###\\s+第\\s*\\d+\\s*段|\\n##\\s+|$)`, "m");
          if (reSec.test(scText)) {
            scText = scText.replace(reSec, `${titleLine}\n${cleanBody}\n`);
          }
        }
        nextScriptText = scText;
      } else {
        sendJson(res, 400, { ok: false, error: "scriptRewrite 缺少 fullScriptMarkdown 或 scriptSections" });
        return;
      }

      fs.writeFileSync(ctxMap.scriptFile, nextScriptText, "utf8");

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
              draft.segmentState[key].status = "剧本已定稿·待重排分镜";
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

      sendJson(res, 200, {
        ok: true,
        scriptFileName: path.basename(ctxMap.scriptFile),
        affectedSegNums,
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
            dialogue: rb.dialogue || (p.dialogue ? [orig.dialogue || "无", p.dialogue] : undefined),
          };
          if (planSplit && !outBa.duration) {
            const sumDur = Number(planSplit.shots.reduce((acc, x) => acc + (Number(x.duration) || 0), 0).toFixed(1));
            outBa.duration = [fmtDur(orig.duration ?? "?"), `${sumDur}s（拆为${planSplit.shots.length}镜）`];
          }
          if (planSplit && !outBa.camera) {
            outBa.camera = [orig.camera || "—", planSplit.shots.map((x, idx) => `[${idx + 1}] ${x.camera}`).join(" / ")];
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
      saveDraft(dramaId, draft);
      const status = saveAiStatus(dramaId, {
        state: body.statusState || "done",
        stage: body.stage || "AI 处理完成，可点开右按钮可视化对比",
        message: body.message || "已回写理解与改稿方案",
      });
      sendJson(res, 200, { ok: true, draft, status });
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
        `你是导演审片台的专属深度精审改稿导演（v2.4.5 自由直说·自主裁决满血标准 · 质量绝对优先于速度）。请完整处理审片包：\`${mdPath}\``,
        `【反偷懒铁律 · 必须严格遵守】质量绝对优先于速度！你必须以院线级执行导演标准完整推演每个镜头的视听逻辑、物理时长与前后衔接，**严禁为了省思考而敷衍交差，严禁跳读上下文，严禁为了凑原秒数硬塞动作或照搬旧文案凑数**；宁可多推演一步把戏做透，也绝不交“纸面通顺、拍出来必崩”的省事稿。`,
        `1. 先用 \`read_file\` 完整读取 \`${mdPath}\`。审片包「〇·切片」已永久顶置「本集全段鸟瞰目录与首尾锚点」以及涉及段落的「统一时间与光影锚点」「人物状态（含脱衣/摘镜）」「完整分镜原文」「绑定资产卡」「原著章号范围」与「品味库核心红线」；涉及 L2/L3 核心动机/新增设定/原著伏笔或口述提及未切片段落时，必须读取对应分镜或用 \`locate_chapters.py\` 抽读对应 1~2 章原著核对。`,
        `2. **自由直说 · 3 步自主裁决协议（必须先亮判断书 \`autoJudgment\` 再等导演拍板）**：`,
        `   - **① 自主定位与按影响大小分流定级**：若批注为 \`✨ 导演自由直说模式\`（未锁镜号），100% 根据口述内容自主定位目标段落（填 \`autoJudgment.targetSegNum\`）与目标镜号，并严格按**影响大小**裁决落盘层级——` +
          `**影响小**（局部构图/微表情/单镜语速/段内增删拆1~2镜，不破坏跨段结构）直接走分镜层（单镜 / 多镜 / \`shotOps\` / \`insertSegment\`）；` +
          `**影响大**（改开场概念、跨段节奏重排、人物核心动机重写、或硬插新段会导致与后段信息撞车/在废墟上打补丁）**必须自动熔断、先走上游剧本层 \`scriptRewrite\`**（先输出完整或受影响幕剧本对照给导演审定，绝不硬往旧分镜焊补丁，等导演拍板定稿剧本后再统一推平重排受影响分镜）；` +
          `**若两种路线都各有优势，请主动输出 \`variants\` A/B 两版供导演直接 PK**！`,
        `   - **② 自动前瞻后顾（不用导演提醒）**：改动当前点后，**强制自动检查前 1 镜、后 1 镜、相邻段首尾镜与本集伏笔**；若后镜无需改动则明说“其余镜头未动，无缝接住”；若会造成跳轴/重复/情绪断档，必须主动顺手给出接缝那 1 镜（或相邻段首镜）的联动调整！`,
        `   - **③ 强制置顶汇报判断书**：每条回写必须填 \`autoJudgment: {"targetSegNum":1,"detectedTarget":"定位到的段与镜","chosenAction":"采用策略（如：段内前插1镜 / 新增独立楔子 / 单镜微调）","reason":"为何这样判断的简明导演理由","rippleCheck":"已顺手检查前后镜与相邻段的结果（如：已联动微调后镜入画动势，其余镜头未动）"}\`，同时填 \`contextAudit\` 举证光影服装状态。`,
        `3. **段内自由增/删/拆/改（\`shotOps\`）＋ 整集插新段/加楔子（\`insertSegment\` / \`deleteSegment\`）＋ 弹性顺延防挤爆**：`,
        `   - 凡新增肢体动作或新增镜头，按「信息识别≥1s＋核心大动作≥2s＋收尾≥0.8s」估算物理最低时长（大动作与台词错峰），并在 \`action\` 写明 \`[0.0-1.2s]\` 分秒卡点、在 \`pacingBudget\` 列出耗时账单；每镜净语速 ≤ 4.5 字/秒、单镜 ≤ 4.8s；`,
        `   - **弹性顺延不挤正常镜**：本段安全区间为 \`15～45 秒\`（跨场景建议 \`20～32s\`），增镜/加戏直接自然顺延总时长，**严禁为了死守原段秒数去机械平均或克扣其他正常镜头**；`,
        `   - **统一镜操作协议（\`shotOps\`）**：\`[{"op":"insert","position":"before|after","anchorShotNo":1,"shot":{"title":"...","duration":2.6,"camera":"...","action":"...","sfx":"...","dialogue":"无对白"}}, {"op":"delete","shotNo":5,"reason":"..."}, {"op":"update","shotNo":2,...}, {"op":"split","shotNo":3,"shots":[...]}]\`；单镜拆2镜也继续兼容 \`splitShot\`；`,
        `   - **整集插段/删段协议（\`insertSegment\` / \`deleteSegment\`）**：插新段填 \`insertSegment: {"insertAtSegNum":1,"title":"楔子·...","scene":"...","sceneLayout":"...","characters":"...","characterState":"...","props":"...","lightingAnchor":"...","voiceAnchors":["- 角色（音色）"],"prevTransition":"...","paceReason":"...","scriptText":"...","outlineRow":{"coreEvent":"...","transition":"..."},"shots":[...],"bridgePlan":{"foreshadowing":"...","nextSegBridgeNote":"..."}}\`；删段填 \`deleteSegment: {"targetSegNum":X,"reason":"...","bridgeNote":"..."}\`。`,
        `   - **上游剧本重构协议（\`scriptRewrite\`，大影响改动专用）**：当修改伤及开场概念、跨段节奏或核心动机时，填 \`scriptRewrite: {"scope":"episode|act","summary":"重构要点","affectedSegNums":[1,2],"fullScriptMarkdown":"完整新版大纲与剧本Markdown（或填 scriptSections 数组局部替换受影响段）"}\`，先让导演在「② 剧本分镜」审定剧本，拍板后再重排受影响分镜。`,
        `4. **跨段自适应连戏铁律（导演创意永远第一）**：若导演未要求改地点/时间，严丝合缝接住入口/出口锚点；若导演要求改地点/结局，**100% 按导演新意执行**，标 \`"ripple_adapt"\` 并附 \`neighborPatch\`（⚠️本集末段 \`targetSegNum\` 设 \`0\`）。`,
        `5. **真实看片读图核验**：如有附带的**参考影片（\`.mp4/.mov/.webm\`）** / 参考图 / Depth 深度图 / 涂鸦截帧，**必须先用 \`read_file\` 真实观片/读图提取节奏与镜头语言**；严守 \`🛡️锁我方资产\` 与 \`🔗查前后镜过渡\` 双保护锁。`,
        `6. 开始分析前，先用 curl 向 \`${statusUrl}\` POST \`{"state":"running","stage":"正在根据导演口述自主定位段落、评估方案与前后衔接…"}\` 推送进度。`,
        `7. **不要直接覆写正式剧本和分镜文件**！先将每条 \`[annId:...]\` 的方案 POST 回写到 \`${pushbackUrl}\`，JSON 格式：\`{"responses":{"<annId>":{"autoJudgment":{"targetSegNum":1,"detectedTarget":"...","chosenAction":"...","reason":"...","rippleCheck":"..."},"understoodIntent":"...","visualDiagnosis":"...","contextAudit":{"prevShotEnd":"...","nextShotStart":"...","stateAnchor":"..."},"pacingBudget":"...","howToRealize":"...","avoided":"...","scriptImpact":"none|micro|full","continuityCheck":{"status":"ok|ripple_adapt|conflict","entryNote":"...","exitNote":"...","rippleWarning":""},"proposedChanges":{"duration":3.0,"camera":"...","action":"[0.0-1.2s]...","dialogue":"..."},"splitShot":null,"shotOps":null,"insertSegment":null,"deleteSegment":null,"multiShotChanges":[],"recommendedIdx":0,"variants":null,"neighborPatch":{"needed":false,"targetSegTitle":"","targetSegNum":0,"shotNo":1,"camera":"","action":"","dialogue":"","reason":""},"scriptPatch":{"needed":false,"summary":"","before":"","after":"","scriptFileName":"","segNum":1}}}}\`。`,
        `8. 回写成功后确认返回 \`"ok": true\` 即可结束，等导演在审片台审阅「🤖 我的自动判断」并点击「✅ 拍板落盘」。`,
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
        nextStep: `Stage 2：按已定稿剧本写第${epStr}集分镜 → 质检 → 出资产卡 → 同步墨鱼丸`,
        prompt: [
          `导演已在审片台「② 剧本分镜」定稿第${epStr}集剧本 \`${path.join(wsCur.scriptDir, path.basename(docName))}\`。`,
          `请按大觉工作流 v2.3.0 manual 进入 Stage 2：重读磁盘最新剧本 → 按 director_skill/SKILL.md 单棒顺写 \`03_分镜成品/第${epStr}集.md\` → 跑 validate_storyboard.py + check_continuity.py → Stage 3 抽提更新账本 → Stage 4 出 MJ/GPT 双轨资产卡 → 同步墨鱼丸 → 跑 project_doctor.py 全绿后汇报。`,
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

      // 🍌 Gemini 1K 图片 API 全局 FIFO 后台排队通道（可切镜/切段/切剧连续提交，不覆盖、不撞限流、严禁视频）
      const isGeminiMode =
        reqPayload.mode === "gemini_fast" ||
        reqPayload.mode === "gemini_stale" ||
        reqPayload.mode === "gemini_single" ||
        reqPayload.mode === "gemini_episode";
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
        const chosenSize = "1K";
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
            geminiQueueState.currentSegTitle = first ? `${first.segTitle} · 镜${first.shotNo}` : reqPayload.segTitle;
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
