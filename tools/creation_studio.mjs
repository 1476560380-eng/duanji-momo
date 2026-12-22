#!/usr/bin/env node
/**
 * ✨ 创作专房（拉片共创：左参考片 → 右剧本共创 → 锁剧本拆分镜 → 一键导入下游）
 * - 完全独立的数据存储：05_审片复盘/creations/<projectId>.json（零剧目/零小说可直接空手开局）
 * - 本机 ffmpeg 自动场景切镜检测 + 缩略图带抽帧
 * - 免 API Key 直连本机 Antigravity ConversationService（无环境变量时优雅降级为一键指令复制）
 * - 一键导出标准 Markdown 到 02_拆段大纲/、03_分镜成品/、04_资产与参考图/，并自动挂载参考片到下游对标页
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  REPO_ROOT,
  SCRIPT_DIR,
  STORYBOARD_DIR,
  REVIEW_DIR,
  loadDramaData,
} from "./moyuwan_adapter.mjs";
import {
  TOOL_ROOT,
  getWs,
  resolveRulesFile,
} from "./workspace_context.mjs";
import {
  DEFAULT_SELECTED_DOCS,
  DEFAULT_SELECTED_WEB_SOURCES,
  listMethodologyDocs,
  getCreativeModeById,
  buildMethodologyInjectionBlock,
} from "./methodology_library.mjs";
import {
  getNovelStatus,
  loadEpisodeMap,
  getClipTranscript,
  STYLE_FIREWALL_RULES,
} from "./adaptation_engine.mjs";

export const CREATIONS_DIR = path.join(REVIEW_DIR, "creations");
export const CUT_THUMBS_DIR = path.join(CREATIONS_DIR, "thumbs");
export const CLIPS_DIR = path.join(REVIEW_DIR, "clips");
export const ACTIVE_MARKS_FILE = path.join(REVIEW_DIR, "active_marks.json");
export const ASSETS_OUT_DIR = path.join(REPO_ROOT, "04_资产与参考图");

fs.mkdirSync(CREATIONS_DIR, { recursive: true });
fs.mkdirSync(CUT_THUMBS_DIR, { recursive: true });
fs.mkdirSync(CLIPS_DIR, { recursive: true });

const FFMPEG_BIN = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"].find((p) =>
  p === "ffmpeg" ? true : fs.existsSync(p)
);
const FFPROBE_BIN = ["/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe", "ffprobe"].find((p) =>
  p === "ffprobe" ? true : fs.existsSync(p)
);

const DEFAULT_KD_PREFIX = `全局核心要求复核确认：
【画面风格】顶级韩剧高定真人实拍美学（High-end K-drama cinema style），人物保留真实细腻的东亚原生骨相与自然神态，呈现清冷透亮、细腻水润的高级奶油冷白皮质感（兼具真实皮肤呼吸感与柔光美感，严禁出现 2D/3D 动漫感、CG 建模塑料脸、廉价网红过度磨皮或粗糙暗沉画质）；全程以细腻克制的微表情演技、清澈眼神光流转、呼吸起伏与温柔高级的剪辑节奏驱动叙事，视觉特效严格克制（仅在回忆或情绪高潮瞬间使用极克制的柔和光斑、微尘或慢镜头氛围叠化，严禁廉价卡通特效）。
【相机 / 镜头参数】16:9 电影宽银幕，电影级大光圈定焦镜头（50mm / 85mm / 100mm 微距）实拍质感，极度柔和的奶油般光学浅景深虚化，前后景层次干净清晰；擅长使用缓慢温柔的推镜聚焦微表情、双人过肩移焦拉扯（Rack Focus）、侧逆光侧脸轮廓近景与手部/指尖局部特写，焦点锐利锁定角色清澈眼眸与发丝高光。
【光影与材质】韩剧标志性大面积柔和漫射窗光与自然动机布光，善用柔和侧逆光勾勒蓬松发丝轮廓光（rim light）与亮泽眼神光，配合暖白台灯、柔光反光补面让暗部干净通透、保留完整柔和层次（绝不糊黑、绝不过曝死白）；羊绒、精纺西装、真丝衬衫、温润木纹、磨砂玻璃与金属饰品均呈现干爽高级的真实织物与物理质感，画面充满干净清透的空气感。
【画质与色调】8K 超高清现代韩剧母版画质，高动态范围宽容度（HDR），画质极其干净细腻通透（仅保留几乎不可察的微弱影视质感，绝无粗糙脏噪点）；整体采用高级克制的韩剧低饱和莫兰迪电影调色，以清冷浅灰、奶油米白、静谧灰蓝衬托人物透亮白皙的肤色，并以柔和暖白/淡金局部光源烘托氛围，画面明暗过渡丝滑柔和。
【声画与硬性禁令】具体内容需严格依据绑定参考图的人物外观、造型配饰与气质生成，保持全片角色脸型、发丝质感与服饰高度一致；允许出现剧情内部自然的道具文字、屏幕界面与环境标牌，严禁出现任何画外附加台词字幕、角色花字、平台水印、UI 界面或漂浮文字；不许出现背景音乐（BGM），禁止生成无关环境杂音，不要出现重复的人物或分身克隆，仅保留角色台词与必要的真实物理音效：`;

function safeId(str) {
  return String(str || "item")
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5.-]/g, "_")
    .slice(0, 80);
}

function nowIso() {
  return new Date().toISOString();
}

function projectFilePath(projectId) {
  return path.join(getWs().creationsDir, `${safeId(projectId)}.json`);
}

const AGY_CONN_FILE = path.join(CREATIONS_DIR, ".agy_connection.json");

const agyConnState = {
  lsAddress: (process.env.ANTIGRAVITY_LS_ADDRESS || "").trim(),
  csrfToken: (process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim(),
  projectId: (process.env.ANTIGRAVITY_PROJECT_ID || "").trim(),
  updatedAtMs: Date.now(),
  fileMtimeMs: 0,
  lastProbeAt: 0,
  lastProbeOk: null,
  lastProbeError: "",
};

function persistAgyConnFile() {
  try {
    const payload = {
      lsAddress: agyConnState.lsAddress,
      csrfToken: agyConnState.csrfToken,
      projectId: agyConnState.projectId,
      updatedAt: new Date(agyConnState.updatedAtMs).toISOString(),
    };
    fs.writeFileSync(AGY_CONN_FILE, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    agyConnState.fileMtimeMs = fs.statSync(AGY_CONN_FILE).mtimeMs;
  } catch {}
}

if (agyConnState.lsAddress && agyConnState.csrfToken) {
  persistAgyConnFile();
}

export function resolveAntigravityConfig() {
  try {
    if (fs.existsSync(AGY_CONN_FILE)) {
      const st = fs.statSync(AGY_CONN_FILE);
      if (st.mtimeMs > agyConnState.fileMtimeMs) {
        const raw = JSON.parse(fs.readFileSync(AGY_CONN_FILE, "utf8"));
        const fileUpdatedMs = raw?.updatedAt ? new Date(raw.updatedAt).getTime() : st.mtimeMs;
        if (raw?.lsAddress && raw?.csrfToken && (fileUpdatedMs > agyConnState.updatedAtMs || !agyConnState.lsAddress)) {
          agyConnState.lsAddress = String(raw.lsAddress).trim();
          agyConnState.csrfToken = String(raw.csrfToken).trim();
          if (raw.projectId !== undefined) {
            agyConnState.projectId = String(raw.projectId || "").trim();
          }
          agyConnState.updatedAtMs = fileUpdatedMs;
          agyConnState.lastProbeAt = 0;
          agyConnState.lastProbeOk = null;
          agyConnState.lastProbeError = "";
        }
        agyConnState.fileMtimeMs = st.mtimeMs;
      }
    }
  } catch {}
  return {
    lsAddress: agyConnState.lsAddress,
    csrfToken: agyConnState.csrfToken,
    projectId: agyConnState.projectId,
  };
}

export function getAntigravityEngineInfo() {
  const { lsAddress, csrfToken, projectId } = resolveAntigravityConfig();
  const hasCreds = Boolean(lsAddress && csrfToken);
  const connected = hasCreds && agyConnState.lastProbeOk !== false;
  let engineName = "Antigravity 手动交接模式";
  if (connected) {
    engineName = "Antigravity 免Key直连";
  } else if (hasCreds) {
    engineName = "Antigravity 直连已断开（待同步）";
  }
  return {
    connected,
    hasCreds,
    engineName,
    lsAddress: hasCreds ? lsAddress : "",
    hasProjectId: Boolean(projectId),
    lastError: agyConnState.lastProbeError || "",
    models: [
      { id: "pro", label: "Gemini Pro（深度拉片/精写）" },
      { id: "flash", label: "Gemini Flash（极速初稿）" },
    ],
  };
}

export async function probeAntigravityEngineInfo({ force = false, timeoutMs = 1200 } = {}) {
  const { lsAddress, csrfToken } = resolveAntigravityConfig();
  if (!lsAddress || !csrfToken) {
    agyConnState.lastProbeOk = false;
    agyConnState.lastProbeError = "缺少直连环境变量";
    return getAntigravityEngineInfo();
  }
  const now = Date.now();
  if (!force && agyConnState.lastProbeAt > 0 && now - agyConnState.lastProbeAt < 5000) {
    return getAntigravityEngineInfo();
  }
  try {
    const resp = await fetch(`http://${lsAddress}/product.v1.ConversationService/ListConversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify({ pageSize: 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    agyConnState.lastProbeAt = Date.now();
    if (resp.ok) {
      agyConnState.lastProbeOk = true;
      agyConnState.lastProbeError = "";
    } else {
      agyConnState.lastProbeOk = false;
      agyConnState.lastProbeError = `HTTP ${resp.status}`;
    }
  } catch (err) {
    agyConnState.lastProbeAt = Date.now();
    agyConnState.lastProbeOk = false;
    agyConnState.lastProbeError = err?.message || "fetch failed";
  }
  return getAntigravityEngineInfo();
}

export async function updateAntigravityConfig({ lsAddress, csrfToken, projectId } = {}) {
  const nextAddr = String(lsAddress || "").trim();
  const nextToken = String(csrfToken || "").trim();
  if (!nextAddr || !nextToken) {
    throw new Error("lsAddress 和 csrfToken 不能为空");
  }
  agyConnState.lsAddress = nextAddr;
  agyConnState.csrfToken = nextToken;
  if (projectId !== undefined && String(projectId).trim()) {
    agyConnState.projectId = String(projectId).trim();
  }
  agyConnState.updatedAtMs = Date.now();
  agyConnState.lastProbeAt = 0;
  agyConnState.lastProbeOk = null;
  agyConnState.lastProbeError = "";
  persistAgyConnFile();
  return probeAntigravityEngineInfo({ force: true });
}

function readActiveVideoPrefix() {
  try {
    const p = resolveRulesFile("rules_and_guides/project_style_and_rules.md");
    if (!fs.existsSync(p)) return DEFAULT_KD_PREFIX;
    const raw = fs.readFileSync(p, "utf8");
    const m = raw.match(/```text\s*\n(全局核心要求复核确认：[\s\S]*?)```/);
    if (m && m[1]) return m[1].trim();
  } catch {}
  return DEFAULT_KD_PREFIX;
}

export function createDefaultProject(title = "", episodeNo = 1) {
  const id = `cr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const cleanTitle = String(title || "").trim() || `原创拉片项目_${new Date().toISOString().slice(5, 10).replace("-", "")}`;
  const ts = nowIso();
  return {
    id,
    title: cleanTitle,
    episodeNo: Number(episodeNo) || 1,
    createdAt: ts,
    updatedAt: ts,
    stage: "script", // "script" | "storyboard"
    scriptLocked: false,
    scriptLockedVersion: null,
    geneCard: {
      borrowDims: ["叙事节拍", "情绪起伏", "切镜密度", "光影氛围"],
      castSetup: "",
      coreHook: "",
      styleTaboos: "台词口语短句、不端着、走韩剧高定真人写实克制风、严禁照搬原片剧情和原台词",
    },
    clips: [],
    beats: [],
    scriptVersions: [
      {
        version: 1,
        createdAt: ts,
        source: "user",
        summary: "初始空白稿（可在左侧放参考片后点「AI拉片拆骨架」或直接开写）",
        segments: [
          {
            id: "seg_1",
            segNo: 1,
            title: "第01段 · 开场钩子",
            refClipId: "",
            refClipLabel: "",
            refStart: 0,
            refEnd: 15,
            targetDuration: 15,
            scene: "",
            mood: "",
            content: "",
            discussionNote: "",
          },
        ],
      },
    ],
    activeScriptVersion: 1,
    storyboardVersions: [],
    activeStoryboardVersion: 0,
    ideaCards: [],
    assets: [],
    discussions: [],
    bgm: null,
    methodology: {
      modeId: "kdrama_cinematic",
      modeDesc: "",
      selectedDocs: [...DEFAULT_SELECTED_DOCS],
      selectedWebSources: [...DEFAULT_SELECTED_WEB_SOURCES],
      allowWebSearch: true,
    },
    projectStickyNote: "",
    webBenchmark: {
      workTitle: "",
      adaptationGoal: "",
      notes: "",
      summary: "",
      stagingPlaybook: "",
      lastFetchedAt: "",
      sources: [],
    },
    diagnosisReports: [],
    aiStatus: {
      state: "idle",
      action: "",
      stage: "",
      message: "",
      conversationId: "",
      updatedAt: ts,
    },
    lastExport: null,
  };
}

export function listCreationProjects() {
  const cDir = getWs().creationsDir;
  fs.mkdirSync(cDir, { recursive: true });
  const files = fs.readdirSync(cDir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
  const items = [];
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(cDir, f), "utf8"));
      items.push({
        id: data.id,
        title: data.title,
        episodeNo: data.episodeNo || 1,
        stage: data.stage || "script",
        scriptLocked: Boolean(data.scriptLocked),
        clipCount: (data.clips || []).length,
        beatCount: (data.beats || []).length,
        scriptVersionCount: (data.scriptVersions || []).length,
        storyboardVersionCount: (data.storyboardVersions || []).length,
        updatedAt: data.updatedAt || data.createdAt || "",
      });
    } catch {}
  }
  items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return items;
}

function ensureProjectV15Defaults(proj) {
  if (!proj || typeof proj !== "object") return proj;
  if (!proj.methodology || typeof proj.methodology !== "object") {
    proj.methodology = {
      selectedDocs: [...DEFAULT_SELECTED_DOCS],
      selectedWebSources: [...DEFAULT_SELECTED_WEB_SOURCES],
      allowWebSearch: true,
    };
  } else {
    if (!Array.isArray(proj.methodology.selectedDocs)) {
      proj.methodology.selectedDocs = [...DEFAULT_SELECTED_DOCS];
    }
    if (!Array.isArray(proj.methodology.selectedWebSources)) {
      proj.methodology.selectedWebSources = [...DEFAULT_SELECTED_WEB_SOURCES];
    }
    if (typeof proj.methodology.allowWebSearch !== "boolean") {
      proj.methodology.allowWebSearch = true;
    }
  }
  if (!proj.webBenchmark || typeof proj.webBenchmark !== "object") {
    proj.webBenchmark = {
      workTitle: "",
      adaptationGoal: "",
      notes: "",
      summary: "",
      stagingPlaybook: "",
      lastFetchedAt: "",
      sources: [],
    };
  }
  if (!Array.isArray(proj.diagnosisReports)) {
    proj.diagnosisReports = [];
  }
  // v1.6.0 / v2.2.0 三路线：adapt(路线1) | scratch(路线2) | remix(路线3：已有漫剧/短剧+原著底层精改)
  if (proj.mode !== "adapt" && proj.mode !== "scratch" && proj.mode !== "remix") {
    proj.mode = "adapt";
  }
  if (!proj.remixConfig || typeof proj.remixConfig !== "object") {
    proj.remixConfig = {
      sourceKind: "live", // live(真人短剧) | comic(漫剧/动态漫)
      styleFirewall: "comic_to_live",
      directorDictation: "",
      shotOverrides: {}, // { [cutIdx]: { mode: "surgical", note: "", techId: "" } }
      seams: {}, // { [cutIdx]: "hard_cut" | "action_cut" | "eyeline" | "match_cut" | "wipe" | "jl_cut" }
      continuityLocks: { axis180: true, tailPose: true, motionDir: true },
      techniqueOverrides: [], // [{ id, segNo, name, presetId, sourceType, clipId, clipLabel, inSec, outSec, description, blocking, camera, time, vfx, vfxMode, forbid, applyMode }]
      segmentHistories: {}, // { [segId]: [{ verLabel, savedAt, content, note }] }
    };
  } else {
    proj.remixConfig.sourceKind = proj.remixConfig.sourceKind === "comic" ? "comic" : "live";
    if (!proj.remixConfig.styleFirewall) proj.remixConfig.styleFirewall = "comic_to_live";
    if (typeof proj.remixConfig.directorDictation !== "string") proj.remixConfig.directorDictation = "";
    if (!proj.remixConfig.shotOverrides || typeof proj.remixConfig.shotOverrides !== "object") proj.remixConfig.shotOverrides = {};
    if (!proj.remixConfig.seams || typeof proj.remixConfig.seams !== "object") proj.remixConfig.seams = {};
    if (!proj.remixConfig.continuityLocks || typeof proj.remixConfig.continuityLocks !== "object") {
      proj.remixConfig.continuityLocks = { axis180: true, tailPose: true, motionDir: true };
    }
    if (!Array.isArray(proj.remixConfig.techniqueOverrides)) proj.remixConfig.techniqueOverrides = [];
    if (!proj.remixConfig.segmentHistories || typeof proj.remixConfig.segmentHistories !== "object") {
      proj.remixConfig.segmentHistories = {};
    }
  }
  if (proj.outputTarget !== "script" && proj.outputTarget !== "storyboard") {
    proj.outputTarget = "script";
  }
  if (!proj.sourceMaterial || typeof proj.sourceMaterial !== "object") {
    proj.sourceMaterial = { title: "", sourcePath: "", text: "" };
  }
  if (!proj.scratchBrief || typeof proj.scratchBrief !== "object") {
    proj.scratchBrief = { cast: proj.geneCard?.castSetup || "", premise: proj.geneCard?.coreHook || "" };
  }
  if (!Array.isArray(proj.marks)) {
    proj.marks = [];
  }
  if (!Array.isArray(proj.adaptationNotes)) {
    proj.adaptationNotes = [];
  }
  return proj;
}

export function parseSourceSegments(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return [];
  const headingRe = /^##\s+(第\s*\d+\s*段[^\n]*)/gm;
  const matches = [...text.matchAll(headingRe)];
  if (matches.length >= 1) {
    return matches.map((m, idx) => {
      const startIdx = m.index;
      const endIdx = idx + 1 < matches.length ? matches[idx + 1].index : text.length;
      const body = text.slice(startIdx, endIdx).trim();
      const label = m[1].trim().replace(/\s+/g, " ");
      return { index: idx + 1, label, preview: body.slice(0, 120) };
    });
  }
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p.length > 0);
  return paras.slice(0, 40).map((p, idx) => ({
    index: idx + 1,
    label: `原文第${String(idx + 1).padStart(2, "0")}段`,
    preview: p.slice(0, 120),
  }));
}

export function syncActiveMarksFile(project) {
  if (!project || !project.id) return;
  try {
    const sourceSegs = parseSourceSegments(project.sourceMaterial?.text || "");
    const activeScript = getActiveScript(project);
    const scriptSegs = activeScript?.segments || [];
    const creativeModeId = project.methodology?.creativeMode || "kdrama_cinematic";
    const modeObj = getCreativeModeById(creativeModeId);

    const marks = (project.marks || []).map((m, idx) => {
      const linkedSeg = scriptSegs.find((s) => s.markId === m.id) || null;
      return {
        index: idx + 1,
        id: m.id,
        clipId: m.clipId,
        clipLabel: m.clipLabel || "片A",
        clipName: m.clipName || "",
        start: Number(m.start) || 0,
        end: Number(m.end) || 0,
        duration: Number(m.duration) || 0,
        targetSourceSeg: m.targetSourceSeg || "",
        note: m.note || "",
        scriptTitle: linkedSeg?.title || `第${String(idx + 1).padStart(2, "0")}段`,
        scriptContent: linkedSeg?.content || "",
        confirmed: Boolean(linkedSeg?.confirmed),
        staleWarning: Boolean(linkedSeg?.staleWarning),
        dispatchState: linkedSeg?.dispatchState || "",
        sliceStatus: m.sliceStatus || "pending",
        sliceRelPath: m.sliceRelPath || "",
        sliceAbsPath: m.sliceAbsPath || "",
        thumbs: Array.isArray(m.thumbs) ? m.thumbs : [],
      };
    });

    const focusSegNo = Number(project.activeFocusSegNo) || (marks.length ? 1 : 0);
    // Relay continuity: locked/written prior segments = immutable prior facts; upcoming segments = foreshadow preview
    const lockedPriorContext = scriptSegs
      .filter((s, idx) => idx + 1 < focusSegNo && (s.confirmed || String(s.content || "").trim()))
      .map((s, idx) => ({
        segNo: s.segNo || idx + 1,
        title: s.title || `第${String(s.segNo || idx + 1).padStart(2, "0")}段`,
        confirmed: Boolean(s.confirmed),
        content: s.content || "",
      }));

    const upcomingPreview = scriptSegs
      .map((s, idx) => {
        const mk = (project.marks || []).find((m) => m.id === s.markId);
        return {
          segNo: idx + 1,
          title: s.title || `第${String(idx + 1).padStart(2, "0")}段`,
          directorNote: mk?.note || s.discussionNote || "",
          refRange: mk ? `${mk.clipLabel || "片A"} ${mk.start}s-${mk.end}s` : "",
        };
      })
      .filter((x) => x.segNo > focusSegNo);

    const assemblyTotalSec = Number(marks.reduce((acc, m) => acc + (Number(m.duration) || 0), 0).toFixed(1));
    let novelMeta = { mounted: false, totalChapters: 0, totalChars: 0 };
    let episodeMapMeta = { mainWatermarkChapter: 0, pendingOverflowCount: 0 };
    let primaryTranscript = null;
    try {
      const ns = getNovelStatus({ autoIndex: false });
      novelMeta = { mounted: Boolean(ns.mounted), totalChapters: ns.totalChapters || 0, totalChars: ns.totalChars || 0 };
      const em = loadEpisodeMap();
      episodeMapMeta = {
        mainWatermarkChapter: em.mainWatermarkChapter || 0,
        pendingOverflowCount: em.pendingOverflowCount || 0,
        mappedEpisodeCount: (em.episodes || []).length,
      };
      const firstClip = (project.clips || [])[0];
      if (firstClip?.id) primaryTranscript = getClipTranscript(firstClip.id);
    } catch {}
    const modeLabel =
      project.mode === "remix"
        ? "路线3：已有漫剧/短剧 + 原著底层融合精改"
        : project.mode === "scratch"
        ? "路线2：无原稿按参考段新写"
        : "路线1：已有原小说/剧本对标合理化改编";
    const firewallObj = STYLE_FIREWALL_RULES[project.remixConfig?.styleFirewall || "comic_to_live"] || STYLE_FIREWALL_RULES.comic_to_live;

    const payload = {
      updatedAt: project.updatedAt || nowIso(),
      projectId: project.id,
      projectFileAbsPath: projectFilePath(project.id),
      title: project.title,
      episodeNo: project.episodeNo || 1,
      mode: project.mode || "adapt",
      modeLabel,
      outputTarget: project.outputTarget || "script",
      outputTargetLabel: project.outputTarget === "storyboard" ? "一步直接出分镜" : "先出新版剧本确认后再转分镜",
      remixConfig: project.remixConfig || null,
      styleFirewall: project.mode === "remix" ? firewallObj : null,
      underlyingNovel: novelMeta,
      episodeWatermark: episodeMapMeta,
      primaryClipTranscript: primaryTranscript
        ? {
            clipId: primaryTranscript.clipId,
            engine: primaryTranscript.engine,
            lineCount: (primaryTranscript.lines || []).length,
            chapterHints: primaryTranscript.chapterHints || [],
            pacingDiagnosis: primaryTranscript.pacingDiagnosis || "",
            audioRelPath: primaryTranscript.audioRelPath || "",
          }
        : null,
      creativeStyle: {
        id: modeObj.id,
        label: modeObj.label,
        shortDesc: modeObj.shortDesc || "",
        visualStyleLabel: modeObj.visualStyleLabel || "",
        defaultStyleTaboos: modeObj.defaultStyleTaboos || "",
        selectedDocs: modeObj.selectedDocs || [],
      },
      focusSegmentNo: focusSegNo,
      lockedPriorContext,
      upcomingPreview,
      assemblyTotalSec,
      sourceMaterial: {
        title: project.sourceMaterial?.title || "",
        sourcePath: project.sourceMaterial?.sourcePath || "",
        charCount: (project.sourceMaterial?.text || "").length,
        segmentCount: sourceSegs.length,
        segments: sourceSegs.map((s) => s.label),
        text: project.sourceMaterial?.text || "",
      },
      scratchBrief: project.scratchBrief || { cast: "", premise: "" },
      marks,
      activeScriptVersion: project.activeScriptVersion || 1,
      activeStoryboardVersion: project.activeStoryboardVersion || 0,
      pendingStoryboardRequest: project.pendingStoryboardRequest || null,
      pendingShotEdits: project.pendingShotEdits || null,
      workspace: {
        id: getWs().id,
        name: getWs().name,
        root: getWs().root,
        moyuwanDramaId: getWs().moyuwanDramaId || "",
        activeMarksAbsPath: getWs().activeMarksFile,
      },
    };
    const ws = getWs();
    fs.mkdirSync(ws.reviewDir, { recursive: true });
    fs.writeFileSync(ws.activeMarksFile, JSON.stringify(payload, null, 2), "utf8");
  } catch {}
}

export function getProjectFileMeta(projectId) {
  const p = projectFilePath(projectId);
  if (!fs.existsSync(p)) return { exists: false, mtimeMs: 0, updatedAt: "" };
  try {
    const st = fs.statSync(p);
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    return { exists: true, mtimeMs: st.mtimeMs, updatedAt: raw.updatedAt || "" };
  } catch {
    return { exists: false, mtimeMs: 0, updatedAt: "" };
  }
}

export function loadCreationProject(projectId) {
  const p = projectFilePath(projectId);
  if (!fs.existsSync(p)) return null;
  return ensureProjectV15Defaults(JSON.parse(fs.readFileSync(p, "utf8")));
}

export function saveCreationProject(project) {
  ensureProjectV15Defaults(project);
  project.updatedAt = nowIso();
  fs.mkdirSync(getWs().creationsDir, { recursive: true });
  fs.writeFileSync(projectFilePath(project.id), JSON.stringify(project, null, 2), "utf8");
  syncActiveMarksFile(project);
  return project;
}

export function listAvailableSourceScripts() {
  const ws = getWs();
  const results = [];
  const scanDir = (dir, kindLabel) => {
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir).filter((f) => /\.(md|txt)$/i.test(f) && !f.startsWith("."));
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        results.push({
          name: f,
          kind: kindLabel,
          relPath: path.relative(ws.root, full).split(path.sep).join("/"),
          absPath: full,
          mtimeMs: st.mtimeMs,
          bytes: st.size,
        });
      } catch {}
    }
  };
  scanDir(ws.scriptDir, "剧本大纲");
  scanDir(ws.storyboardDir, "分镜成品");
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

export function readAvailableSourceScript(relPathInput) {
  const ws = getWs();
  const rel = String(relPathInput || "").trim();
  if (!rel || rel.includes("..")) throw new Error("无效的文件路径");
  const full = path.resolve(ws.root, rel);
  if (!full.startsWith(ws.root) || !fs.existsSync(full)) {
    throw new Error("原稿文件不存在");
  }
  const text = fs.readFileSync(full, "utf8");
  return {
    name: path.basename(full),
    relPath: path.relative(ws.root, full).split(path.sep).join("/"),
    absPath: full,
    text,
    segments: parseSourceSegments(text),
  };
}

export async function trimMarkClip(projectId, markId) {
  const ws = getWs();
  const proj = loadCreationProject(projectId);
  if (!proj) throw new Error("创作项目不存在");
  const mark = (proj.marks || []).find((m) => m.id === markId);
  if (!mark) throw new Error("未找到指定划段");
  const clip = (proj.clips || []).find((c) => c.id === mark.clipId) || (proj.clips || [])[0];
  if (!clip) throw new Error("未找到对应参考片");

  const absVideo = resolveReviewMediaAbs(clip.url || clip.relPath);
  if (!absVideo) throw new Error("参考片本地文件不存在");

  const start = Math.max(0, Number(mark.start) || 0);
  const end = Math.max(start + 0.5, Number(mark.end) || start + 5);
  const dur = Number((end - start).toFixed(2));

  fs.mkdirSync(ws.clipsDir, { recursive: true });
  const fileName = `${safeId(projectId)}_${safeId(mark.id)}_${Math.round(start)}s-${Math.round(end)}s.mp4`;
  const outAbs = path.join(ws.clipsDir, fileName);

  try {
    await execFilePromise(FFMPEG_BIN, [
      "-hide_banner",
      "-y",
      "-ss", String(start),
      "-to", String(end),
      "-i", absVideo,
      "-vf", "scale='min(960,iw)':-2",
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-crf", "24",
      "-c:a", "aac",
      "-b:a", "128k",
      "-movflags", "+faststart",
      outAbs,
    ]);
    const wsSuffix = ws.id && ws.id !== "default" ? `?ws=${encodeURIComponent(ws.id)}` : "";
    mark.start = Number(start.toFixed(2));
    mark.end = Number(end.toFixed(2));
    mark.duration = dur;
    mark.sliceStatus = "ready";
    mark.sliceUrl = `/api/review-media/clips/${encodeURIComponent(fileName)}${wsSuffix}`;
    mark.sliceRelPath = `05_审片复盘/clips/${fileName}`;
    mark.sliceAbsPath = outAbs;

    // Extract 3 filmstrip thumbnails (start / middle / end) for DaVinci assembly track
    const thumbDir = path.join(ws.cutThumbsDir, safeId(`mark_${mark.id}`));
    fs.rmSync(thumbDir, { recursive: true, force: true });
    fs.mkdirSync(thumbDir, { recursive: true });
    const sampleTimes = [
      start + Math.min(0.2, dur * 0.1),
      start + dur * 0.5,
      Math.max(start + 0.1, end - Math.min(0.25, dur * 0.12)),
    ];
    const thumbs = [];
    for (let i = 0; i < sampleTimes.length; i++) {
      const jpgAbs = path.join(thumbDir, `f_${i}_${Date.now()}.jpg`);
      try {
        await execFilePromise(FFMPEG_BIN, [
          "-hide_banner",
          "-y",
          "-ss", String(sampleTimes[i].toFixed(2)),
          "-i", absVideo,
          "-frames:v", "1",
          "-vf", "scale=180:-2",
          "-q:v", "6",
          jpgAbs,
        ]);
        if (fs.existsSync(jpgAbs)) {
          const relFromReview = path.relative(ws.reviewDir, jpgAbs).split(path.sep).join("/");
          thumbs.push(`/api/review-media/${relFromReview}${wsSuffix}`);
        }
      } catch {}
    }
    mark.thumbs = thumbs;
  } catch (err) {
    mark.sliceStatus = "error";
    mark.sliceError = String(err.message || "切片失败").slice(0, 120);
  }

  saveCreationProject(proj);
  return { mark, project: proj };
}

/**
 * Extract lightweight audio waveform peaks (240 buckets, 0..1) via ffmpeg s16le stream.
 * Cached on disk for instant reload on large MP4 clips.
 */
export async function extractClipWaveform(projectId, clipId, buckets = 240) {
  const ws = getWs();
  const proj = loadCreationProject(projectId);
  if (!proj) throw new Error("创作项目不存在");
  const clip = (proj.clips || []).find((c) => c.id === clipId);
  if (!clip) throw new Error("未找到指定参考片");

  const absVideo = resolveReviewMediaAbs(clip.url || clip.relPath);
  if (!absVideo) throw new Error("参考片本地文件不存在");

  const count = Math.min(480, Math.max(80, Number(buckets) || 240));
  const cacheFile = path.join(ws.cutThumbsDir, `wave_${safeId(clip.id)}_${count}.json`);
  if (fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (Array.isArray(cached.peaks) && cached.peaks.length) return cached;
    } catch {}
  }

  const duration = (await probeDuration(absVideo)) || Number(clip.duration) || 30;
  const peaks = await new Promise((resolve) => {
    const chunks = [];
    const child = spawn(FFMPEG_BIN, [
      "-hide_banner",
      "-loglevel", "error",
      "-i", absVideo,
      "-vn",
      "-ac", "1",
      "-ar", "1000",
      "-f", "s16le",
      "pipe:1",
    ]);
    child.stdout.on("data", (buf) => chunks.push(buf));
    child.on("error", () => resolve([]));
    child.on("close", () => {
      const full = Buffer.concat(chunks);
      const totalSamples = Math.floor(full.length / 2);
      if (totalSamples < 10) return resolve([]);
      const step = Math.max(1, Math.floor(totalSamples / count));
      const rawPeaks = new Array(count).fill(0);
      let maxVal = 1;
      for (let b = 0; b < count; b++) {
        const s0 = b * step;
        const s1 = b === count - 1 ? totalSamples : Math.min(totalSamples, s0 + step);
        let peak = 0;
        for (let s = s0; s < s1; s++) {
          const v = Math.abs(full.readInt16LE(s * 2));
          if (v > peak) peak = v;
        }
        rawPeaks[b] = peak;
        if (peak > maxVal) maxVal = peak;
      }
      resolve(rawPeaks.map((v) => Number((v / maxVal).toFixed(3))));
    });
  });

  const result = {
    clipId: clip.id,
    duration,
    hasAudio: peaks.length > 0,
    peaks,
  };
  try {
    fs.mkdirSync(ws.cutThumbsDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(result), "utf8");
  } catch {}
  return result;
}

export function deleteCreationProject(projectId) {
  const p = projectFilePath(projectId);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  return { deleted: true, id: projectId };
}

function execFilePromise(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 20 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

async function probeDuration(filePath) {
  try {
    const { stdout } = await execFilePromise(FFPROBE_BIN, [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    const sec = Number.parseFloat(String(stdout || "").trim());
    return Number.isFinite(sec) && sec > 0 ? Number(sec.toFixed(2)) : 0;
  } catch {
    return 0;
  }
}

/**
 * Resolve `/api/review-media/<rel>` to an absolute path inside REVIEW_DIR safely
 */
export function resolveReviewMediaAbs(urlOrRel) {
  const ws = getWs();
  let rel = String(urlOrRel || "").split("?")[0];
  if (rel.startsWith("/api/review-media/")) {
    rel = decodeURIComponent(rel.slice("/api/review-media/".length));
  } else if (rel.startsWith("05_审片复盘/")) {
    rel = rel.slice("05_审片复盘/".length);
  }
  if (!rel || rel.includes("..")) return null;
  const localFull = path.resolve(ws.reviewDir, rel);
  if (localFull.startsWith(ws.reviewDir) && fs.existsSync(localFull)) return localFull;
  // Power Bin fallback: check global shared pool TOOL_ROOT/05_审片复盘
  const globalRevDir = path.join(TOOL_ROOT, "05_审片复盘");
  const globalFull = path.resolve(globalRevDir, rel);
  if (globalFull.startsWith(globalRevDir) && fs.existsSync(globalFull)) return globalFull;
  return null;
}

/**
 * Use local ffmpeg scene-change detection to extract cut timestamps & thumbnails
 */
export async function analyzeClipCuts(projectId, clipId, threshold = 0.28, opts = {}) {
  const ws = getWs();
  const proj = loadCreationProject(projectId);
  if (!proj) throw new Error("创作项目不存在");
  const clip = (proj.clips || []).find((c) => c.id === clipId);
  if (!clip) throw new Error("未找到指定参考片");

  const absVideo = resolveReviewMediaAbs(clip.url || clip.relPath);
  if (!absVideo) throw new Error("参考片本地文件不存在");

  const sourceKind = opts?.sourceKind || proj.remixConfig?.sourceKind || "live";
  const defaultThr = sourceKind === "comic" ? 0.17 : 0.28;
  const duration = (await probeDuration(absVideo)) || Number(clip.duration) || 30;
  clip.duration = duration;

  const outDir = path.join(ws.cutThumbsDir, safeId(`${projectId}_${clipId}`));
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const thr = Math.min(0.65, Math.max(0.10, Number(threshold) || defaultThr));
  const outPattern = path.join(outDir, "cut_%03d.jpg");

  async function runSceneDetect(sceneThr) {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    const { stderr } = await execFilePromise(FFMPEG_BIN, [
      "-hide_banner",
      "-i", absVideo,
      "-vf", `select='eq(n,0)+gt(scene,${sceneThr})',scale=320:-2,showinfo`,
      "-fps_mode", "vfr",
      "-q:v", "6",
      "-frames:v", "120",
      outPattern,
    ]);
    const matches = [...String(stderr || "").matchAll(/pts_time:([0-9.]+)/g)];
    return matches.map((m) => Number.parseFloat(m[1])).filter((n) => Number.isFinite(n));
  }

  let timestamps = [];
  let cutMode = "scene";
  let usedThreshold = thr;
  try {
    timestamps = await runSceneDetect(thr);
  } catch {
    timestamps = [];
  }

  // If dark/low-contrast scene produced too few cuts, retry once with softer sensitivity
  let existingFiles = fs.readdirSync(outDir).filter((f) => f.endsWith(".jpg")).sort();
  if (existingFiles.length < 3 && duration > 6 && thr > 0.18) {
    try {
      usedThreshold = 0.18;
      timestamps = await runSceneDetect(usedThreshold);
      existingFiles = fs.readdirSync(outDir).filter((f) => f.endsWith(".jpg")).sort();
    } catch {
      timestamps = [];
    }
  }

  // Fallback for one-take / low-cut clips: uniform sampling (up to 16 frames)
  if (existingFiles.length < 2 && duration > 4) {
    cutMode = "uniform";
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    const step = Math.max(2, Number((duration / Math.min(12, Math.max(4, Math.ceil(duration / 3)))).toFixed(2)));
    const fpsExpr = `1/${step}`;
    try {
      const { stderr } = await execFilePromise(FFMPEG_BIN, [
        "-hide_banner",
        "-i", absVideo,
        "-vf", `fps=${fpsExpr},scale=320:-2,showinfo`,
        "-q:v", "6",
        "-frames:v", "16",
        outPattern,
      ]);
      const matches = [...String(stderr || "").matchAll(/pts_time:([0-9.]+)/g)];
      timestamps = matches.map((m) => Number.parseFloat(m[1])).filter((n) => Number.isFinite(n));
    } catch {}
  }

  const files = fs.readdirSync(outDir).filter((f) => f.endsWith(".jpg")).sort();
  const cuts = files.map((file, idx) => {
    const start = Number((timestamps[idx] ?? (idx === 0 ? 0 : (duration / files.length) * idx)).toFixed(2));
    const nextStart =
      idx + 1 < files.length
        ? Number((timestamps[idx + 1] ?? (duration / files.length) * (idx + 1)).toFixed(2))
        : duration;
    const end = Math.max(start + 0.2, nextStart);
    const relFromReview = path.relative(ws.reviewDir, path.join(outDir, file)).split(path.sep).join("/");
    const wsSuffix = ws.id && ws.id !== "default" ? `?ws=${encodeURIComponent(ws.id)}` : "";
    return {
      index: idx + 1,
      start,
      end: Number(Math.min(duration, end).toFixed(2)),
      duration: Number(Math.max(0.2, Math.min(duration, end) - start).toFixed(2)),
      thumbUrl: `/api/review-media/${relFromReview}${wsSuffix}`,
      relPath: `05_审片复盘/${relFromReview}`,
    };
  });

  clip.cuts = cuts;
  clip.cutThreshold = usedThreshold;
  clip.cutMode = cutMode;
  saveCreationProject(proj);
  return { clip, cuts, duration, cutMode, usedThreshold };
}

function getActiveScript(proj) {
  const list = proj.scriptVersions || [];
  return list.find((v) => v.version === proj.activeScriptVersion) || list[list.length - 1] || null;
}

function getActiveStoryboard(proj) {
  const list = proj.storyboardVersions || [];
  return list.find((v) => v.version === proj.activeStoryboardVersion) || list[list.length - 1] || null;
}

/**
 * Build a clean self-contained markdown task brief for Antigravity
 */
function buildCreationBriefMarkdown(proj, { action, instruction, selection = null, webBenchmarkReq = null, targetStage = "", port }) {
  const activeScript = getActiveScript(proj);
  const activeSb = getActiveStoryboard(proj);
  const gene = proj.geneCard || {};
  const wb = proj.webBenchmark || {};
  const actionLabels = {
    analyze_beats: "① 自动拉片拆骨架（含原片留白秒数、台词密度与情绪张力 1-5 曲线）",
    web_benchmark: "🌐 联网片名对标拆解（免传视频开局：自动检索 Save the Cat! / StudioBinder / 幕后访谈，回填节拍骨架 + 基因替换卡 + 调度参考）",
    diagnose_project: "🩺 方法论审片诊断（按已勾选调用库 + 按需联网查案例，输出 Story DNA / 问题清单 / 可执行改稿方案）",
    brainstorm_ideas: "🎲 先出 3 个差异化原创脑洞方向卡（供导演三选一或自由拼装）",
    draft_script: "② 拉片转写原创剧本初稿（阶段一：剧本共创）",
    revise_script: "② 讨论改写剧本（生成新版剧本 vN+1）",
    polish_selection: "✏️ 划词局部精修（只微调选中的那一句，绝不误伤其他满意段落）",
    draft_storyboard: "③ 定稿剧本 + 原片节奏 → 拆解分镜与新增资产卡（阶段二：分镜拆解）",
    revise_storyboard: "③ 讨论微调分镜与资产卡（生成新版分镜 vN+1）",
  };

  const lines = [];
  lines.push(`# ✨ 拉片创作任务简报 · ${proj.title}（第 ${proj.episodeNo || 1} 集）`);
  lines.push(``);
  lines.push(`- **项目 ID**：\`${proj.id}\``);
  lines.push(`- **任务类型**：${actionLabels[action] || action}`);
  lines.push(`- **剧本锁定状态**：${proj.scriptLocked ? `已锁死（v${proj.scriptLockedVersion || proj.activeScriptVersion}）` : "共创讨论中（未锁定）"}`);
  lines.push(`- **本轮导演指令**：${instruction || "按当前拉片节拍、方法论调用库与设定卡推进"}`);
  lines.push(``);
  lines.push(`> **AI 必须执行的闭环回写步骤（完成后网页右侧会自动刷新）：**`);
  lines.push(`> 1. 认真遵循下方挂载的**「📚 方法论调用库」**以及工作区规范（\`rules_and_guides/project_style_and_rules.md\`、\`rules_and_guides/taste_script.md\`、\`rules_and_guides/taste_storyboard.md\`）。`);
  lines.push(`> 2. 如有参考视频或已抽取的切镜缩略图，请先用 \`read_file\` 直接查看关键帧图片或视频；如已开启联网参考源（尤其是 \`web_benchmark\` 或 \`diagnose_project\`），请使用 \`search_web\` 定向检索所选网站（如 savethecat.com / studiobinder.com / scriptshadow.net / 豆瓣与幕后访谈）作为真实依据（**严禁编造 URL 或抄袭原片剧情与台词，只学结构/节奏/调度骨相**）。`);
  lines.push(`> 3. 处理开始时可通过 \`POST http://127.0.0.1:${port}/api/create/ai-status/${encodeURIComponent(proj.id)}\` 推送实时进度。`);
  lines.push(`> 4. 完成后，通过 \`POST http://127.0.0.1:${port}/api/create/ai-pushback/${encodeURIComponent(proj.id)}\` 把结构化 JSON 回写到创作台！`);
  lines.push(``);

  lines.push(buildMethodologyInjectionBlock(proj.methodology || {}));
  lines.push(``);

  if (webBenchmarkReq?.workTitle || wb.workTitle) {
    const wt = webBenchmarkReq?.workTitle || wb.workTitle;
    const goal = webBenchmarkReq?.adaptationGoal || wb.adaptationGoal || "";
    const notes = webBenchmarkReq?.notes || wb.notes || "";
    lines.push(`## 🌐 联网对标影片与本土化目标`);
    lines.push(`- **对标片名/集数**：${wt}`);
    if (goal) lines.push(`- **本土化改编定位**：${goal}`);
    if (notes) lines.push(`- **导演重点关注**：${notes}`);
    if (wb.summary) lines.push(`- **已沉淀对标拆解摘要**：${wb.summary}`);
    if (wb.stagingPlaybook) lines.push(`- **已沉淀调度与镜头心法**：${wb.stagingPlaybook}`);
    if (Array.isArray(wb.sources) && wb.sources.length) {
      lines.push(`- **已收集参考来源**：`);
      for (const s of wb.sources.slice(0, 6)) {
        lines.push(`  - [${s.site || "来源"}] ${s.title || ""}：${s.takeaway || ""}${s.url ? ` (${s.url})` : ""}`);
      }
    }
    lines.push(``);
  }

  lines.push(`## 一、🧬 基因替换卡（原创边界与设定硬约束）`);
  lines.push(`- **只借鉴维度**：${(gene.borrowDims || []).join(" / ") || "叙事节拍 / 情绪起伏"}`);
  lines.push(`- **主角与人物关系**：${gene.castSetup || "（未填，可结合导演指令补充/共创建议）"}`);
  lines.push(`- **本场核心戏眼**：${gene.coreHook || "（未填）"}`);
  lines.push(`- **风格与禁区**：${gene.styleTaboos || "韩剧高定真人写实克制风，严禁照搬原片剧情与台词"}`);
  lines.push(``);

  lines.push(`## 二、🎞️ 左侧参考样片与自动切镜带`);
  if (!(proj.clips || []).length) {
    lines.push(`（暂未上传参考片，按纯文字/设定共创）`);
  } else {
    for (const c of proj.clips) {
      const absPath = resolveReviewMediaAbs(c.url || c.relPath) || c.relPath || c.url;
      lines.push(`### ${c.label || "参考片"} · ${c.name}（总长 ${c.duration || "?"}s）`);
      lines.push(`- 视频文件路径：\`${absPath}\``);
      if (c.cuts && c.cuts.length) {
        lines.push(`- 已自动检测到 ${c.cuts.length} 个镜头切点（可按需 read_file 抽查关键帧）：`);
        for (const cut of c.cuts.slice(0, 24)) {
          const absThumb = resolveReviewMediaAbs(cut.thumbUrl || cut.relPath) || cut.relPath;
          lines.push(`  - 镜${cut.index}：\`${cut.start}s–${cut.end}s\`（${cut.duration}s） · \`${absThumb}\``);
        }
      }
      lines.push(``);
    }
  }

  lines.push(`## 三、⏱️ 左侧拉片节拍结构与导演笔记`);
  if (!(proj.beats || []).length) {
    lines.push(`（尚未拆出节拍卡）`);
  } else {
    for (const [i, b] of proj.beats.entries()) {
      lines.push(`${i + 1}. **[${b.clipLabel || "片A"} ${b.start}s–${b.end}s | ${b.role || "节拍"}]** 原片节奏：${b.pacingNote || "未填"} ｜ 导演创作意图：${b.directorIdea || "未填"}`);
    }
  }
  lines.push(``);

  if (activeScript) {
    lines.push(`## 四、✍️ 当前剧本（v${activeScript.version} · ${activeScript.summary || ""}）`);
    for (const s of activeScript.segments || []) {
      lines.push(`### 第0${s.segNo}段 · ${s.title}（目标 ${s.targetDuration || 15}s ｜ 对标 ${s.refClipLabel || "-"} ${s.refStart ?? 0}s–${s.refEnd ?? 0}s ｜ 场景：${s.scene || "-"} ｜ 情绪：${s.mood || "-"}）`);
      lines.push(s.content || "（空白）");
      if (s.discussionNote) {
        lines.push(`> **导演针对本段的修改意见**：${s.discussionNote}`);
      }
      lines.push(``);
    }
  }

  if (activeSb && (action === "revise_storyboard" || action === "draft_storyboard" || action === "diagnose_project")) {
    lines.push(`## 五、🎬 当前分镜稿（v${activeSb.version}）`);
    lines.push("```json");
    lines.push(JSON.stringify(activeSb.segments || [], null, 2).slice(0, 12000));
    lines.push("```");
    lines.push(``);
  }

  if ((proj.discussions || []).length) {
    lines.push(`## 六、💬 最近编剧室讨论记录`);
    for (const d of proj.discussions.slice(-8)) {
      lines.push(`- **${d.role === "director" ? "导演" : "AI"}** [${d.stage}]: ${d.text}`);
    }
    lines.push(``);
  }

  if (action === "polish_selection" && selection) {
    lines.push(`## ✏️ 本轮划词局部精修目标（仅改此句，严禁大动整篇）`);
    lines.push(`- **所在段落**：第 0${selection.segNo} 段`);
    lines.push(`- **导演选中的原句**：\`${selection.selectedText}\``);
    lines.push(`- **精修目标**：${selection.goal || instruction || "更口语、更有戏剧张力"}`);
    lines.push(``);
  }

  lines.push(`## 七、🔌 回写 JSON 格式约定（POST /api/create/ai-pushback/${proj.id}）`);
  lines.push("```json");
  if (action === "web_benchmark") {
    lines.push(JSON.stringify({
      aiReply: "一句话汇报已从哪些权威站点检索到该片节拍拆解与调度心法，并说明如何转化为你的本土化骨架",
      webBenchmark: {
        workTitle: webBenchmarkReq?.workTitle || wb.workTitle || "对标影片名",
        adaptationGoal: webBenchmarkReq?.adaptationGoal || wb.adaptationGoal || "本土化改编方向",
        summary: "原片核心叙事结构、喜剧/戏剧驱动机制与本土化转译核心思路（3-5句干货）",
        stagingPlaybook: "该片标志性的场面调度、景别节奏与运镜心法（如伪长镜头跟拍、纵深反差、推拉镜标点等）",
        sources: [
          {
            title: "检索到的真实文章或词条标题",
            site: "savethecat.com",
            url: "https://savethecat.com/...",
            takeaway: "从中提取的核心节拍或调度要点",
          },
        ],
      },
      geneCard: {
        borrowDims: ["叙事节拍", "情绪起伏", "切镜密度", "台词潜台词"],
        castSetup: "本土化重构后的主角身份与核心人物关系张力",
        coreHook: "本土化后的核心戏眼与反转钩子",
        styleTaboos: "本土化台词质感、视觉风格与创作禁区（防翻译腔、防抄原片剧情）",
      },
      beats: [
        {
          clipId: "",
          clipLabel: "联网对标",
          start: 0,
          end: 15,
          role: "开场画面 / 推动钩子",
          tension: 4,
          silenceSec: 2,
          dialogueDensity: "快节奏短促交锋",
          pacingNote: "对照原片结构与运镜特点（如广角跟拍+突然推镜定格）",
          directorIdea: "本土化替换后的具体场景与冲突点",
        },
      ],
    }, null, 2));
  } else if (action === "diagnose_project") {
    const diagStage = targetStage || proj.stage || "script";
    lines.push(JSON.stringify({
      aiReply: "一句话向导演总结本次方法论审片体检得分、最致命的1-2个卡点与优先改稿方向",
      diagnosisReport: {
        stage: diagStage,
        overallScore: 78,
        summary: "整体完成度与核心优缺点总结（2-3句）",
        storyDna: {
          hero: "清晰 / 模糊 — 一句话诊断",
          goal: "清晰 / 模糊 — 一句话诊断",
          obstacles: "清晰 / 模糊 — 一句话诊断",
          stakes: "清晰 / 偏弱 — 一句话诊断",
        },
        issues: [
          {
            severity: "P0",
            target: diagStage === "storyboard" ? "第01段 · 镜2" : "第01段 · 开场钩子",
            basis: "Save the Cat! 推动节拍 / StudioBinder 纵深调度 / ScriptShadow 晚进早出",
            problem: "精准指出具体哪里节奏塌、动机虚、台词太直白或调度缺乏层次",
            suggestion: "给出可以直接丢给 AI 改稿的具象可执行修改方案",
          },
        ],
        stagingTips: [
          "针对本场戏最值得加分的 1 条场面调度/运镜/景别具体方案（结合 StudioBinder 规范）",
        ],
        references: [
          {
            title: "检索到的参考方法论或影片案例标题（若未联网可填本地方法论库条目名）",
            site: "studiobinder.com",
            url: "",
            takeaway: "为什么这个案例能解决当前问题",
          },
        ],
      },
    }, null, 2));
  } else if (action === "analyze_beats") {
    lines.push(JSON.stringify({
      aiReply: "一句话向导演汇报原片结构拆解、情绪波峰位置、留白特点与创作建议（中文）",
      beats: [
        {
          clipId: proj.clips?.[0]?.id || "",
          clipLabel: proj.clips?.[0]?.label || "片A",
          start: 0,
          end: 8,
          role: "悬念冷开场",
          tension: 4,
          silenceSec: 3.5,
          dialogueDensity: "仅10字短句 + 3.5s 纯眼神压迫留白",
          pacingNote: "4镜快切、景别由远及近递进压迫",
          directorIdea: "建议这里替换为你的核心悬念钩子（可由导演修改）",
        },
      ],
    }, null, 2));
  } else if (action === "brainstorm_ideas") {
    lines.push(JSON.stringify({
      aiReply: "已按左片结构骨架生成 3 个风格迥异的原创方向卡，导演可直接采用或混搭 A 的人设 + C 的反转",
      ideaCards: [
        {
          label: "方向 A · 职场反杀爽感版",
          genre: "都市职场 / 高定爽剧",
          castSetup: "冷白皮王牌法务女主 × 表面儒雅实则设局吞并公司的合伙人男主",
          coreHook: "表面是他递来解约协议逼她净身出户，实则她签字落笔瞬间亮出股权反收购确认函",
          twist: "反转不在吵架，而在她递回钢笔时轻声念出他的底牌密码",
          styleTaboos: "台词极短克制、韩剧落地写实质感、绝不降智咆哮",
        },
      ],
    }, null, 2));
  } else if (action === "polish_selection") {
    lines.push(JSON.stringify({
      aiReply: "已按要求局部精修该句，并说明节奏/潜台词优化点",
      selectionPatch: {
        segNo: selection?.segNo || 1,
        originalText: selection?.selectedText || "",
        replacementText: "精修后的那一句完整替换文本",
        summary: "划词精修：压短语速并增强潜台词压迫感",
      },
    }, null, 2));
  } else if (action === "draft_script" || action === "revise_script") {
    lines.push(JSON.stringify({
      aiReply: "向导演汇报本轮剧本创作思路、修改重点以及建议继续讨论的1-2个戏眼问题",
      scriptVersion: {
        summary: "本版剧本改动摘要",
        segments: [
          {
            segNo: 1,
            title: "第01段 · 段落标题",
            refClipId: proj.clips?.[0]?.id || "",
            refClipLabel: proj.clips?.[0]?.label || "片A",
            refStart: 0,
            refEnd: 12,
            targetDuration: 12,
            scene: "具体场景名",
            mood: "情绪基调",
            content: "画面动作描述...\n\n角色A（神态语气）：\"口语化短台词。\"\n\n角色B（反应动作）：\"潜台词回击。\"",
          },
        ],
      },
    }, null, 2));
  } else {
    lines.push(JSON.stringify({
      aiReply: "向导演汇报分镜拆解节奏、如何吃透左片剪辑曲线以及新增资产清点情况",
      storyboardVersion: {
        summary: "基于定稿剧本拆解 X 段 Y 镜",
        segments: [
          {
            segNo: 1,
            title: "第01段 · 段落标题",
            duration: 12,
            scene: "具体场景名",
            sceneLayout: "单向纵深空间与光影布局",
            characters: "角色A，角色B",
            characterState: "服化道与情绪状态",
            props: "关键道具",
            propAppearance: "道具材质与细节",
            timeLightingAnchor: "时段 | 场景 | 柔和漫射窗光锚点",
            voiceAnchors: ["- 角色A（音色：具体音色描述）"],
            shots: [
              {
                shotNo: 1,
                duration: 2.5,
                title: "镜头简题",
                camera: "85mm近景缓推 ⇒ 焦点锁定眼眸",
                visual: "【时段｜场景｜光影】详细画面动作表演描写...",
                vfx: "无特效与碰撞",
                reaction: "对手微表情反馈",
                env: "环境细节反馈",
                sfx: "真实物理音效",
                dialogue: "角色A：“台词内容。”（语速：4.5字/秒，情绪语气）",
                assets: ["S01", "C01"],
              },
            ],
          },
        ],
      },
      assets: [
        {
          code: "C01",
          type: "character",
          name: "角色A",
          summary: "角色一句话定位",
          prompt: "纯中文韩剧高定角色设定图提示词（纯白底、左1/3超大面部特写+右2/3全身三视图）",
        },
        {
          code: "S01",
          type: "scene",
          name: "主场景名",
          summary: "场景一句话定位",
          prompt: "纯中文韩剧高定空镜场景提示词（<=1000字，自然漫射窗光、暗部通透不糊黑）",
        },
      ],
    }, null, 2));
  }
  lines.push("```");
  return lines.join("\n");
}

/**
 * Dispatch a Creation Studio task directly to the local Antigravity ConversationService
 */
export async function dispatchCreationToAntigravity(
  projectId,
  { action, instruction = "", selection = null, webBenchmarkReq = null, targetStage = "", model = "pro", port = 3890 }
) {
  const proj = loadCreationProject(projectId);
  if (!proj) throw new Error("创作项目不存在");

  if (webBenchmarkReq && typeof webBenchmarkReq === "object") {
    proj.webBenchmark = {
      ...(proj.webBenchmark || {}),
      workTitle: String(webBenchmarkReq.workTitle || proj.webBenchmark?.workTitle || "").trim(),
      adaptationGoal: String(webBenchmarkReq.adaptationGoal || proj.webBenchmark?.adaptationGoal || "").trim(),
      notes: String(webBenchmarkReq.notes || proj.webBenchmark?.notes || "").trim(),
    };
  }

  if (instruction && instruction.trim()) {
    proj.discussions = proj.discussions || [];
    proj.discussions.push({
      id: `msg_${Date.now().toString(36)}`,
      role: "director",
      stage:
        action === "diagnose_project"
          ? "diagnosis"
          : action === "web_benchmark" || action.includes("beat")
          ? "beats"
          : action.includes("storyboard")
          ? "storyboard"
          : "script",
      text: instruction.trim(),
      createdAt: nowIso(),
    });
  }

  const ws = getWs();
  const briefMd = buildCreationBriefMarkdown(proj, { action, instruction, selection, webBenchmarkReq, targetStage, port });
  const briefPath = path.join(ws.creationsDir, `${safeId(proj.id)}_brief_${safeId(action)}.md`);
  fs.writeFileSync(briefPath, briefMd, "utf8");
  const relBrief = path.relative(ws.root, briefPath);

  const actionNames = {
    analyze_beats: "拉片拆骨架",
    web_benchmark: "联网片名对标拆解",
    diagnose_project: "方法论审片诊断",
    brainstorm_ideas: "生成3个原创脑洞方向",
    draft_script: "拉片写剧本初稿",
    revise_script: "剧本讨论改稿",
    polish_selection: "划词局部精修",
    draft_storyboard: "定稿剧本拆分镜与资产",
    revise_storyboard: "分镜微调",
  };
  const label = actionNames[action] || action;
  const webEnabled = proj.methodology?.allowWebSearch !== false;

  const dispatchPrompt = [
    `你是导演审片台的「✨ 创作专房」直连 AI 编剧、审片顾问兼分镜导演。请立刻执行任务：**${label}**。`,
    `1. 先用 read_file 完整读取任务简报：\`${briefPath}\`（内含本轮勾选的「📚 方法论调用库」硬规则、联网参考源清单、当前节拍/剧本/分镜与回写 JSON 规范）。`,
    `2. 如有参考片或切镜缩略图，请用 read_file 抽看关键帧；${
      action === "web_benchmark" || (action === "diagnose_project" && webEnabled)
        ? `**本任务要求使用 \`search_web\` 工具**，按简报中的联网参考源（如 savethecat.com / studiobinder.com / scriptshadow.net / 豆瓣与幕后访谈）检索真实拆解资料或案例作为依据（切勿编造 URL）。`
        : webEnabled
        ? `如需补充同类影片的剧作/调度案例，可按简报所列参考源调用 \`search_web\`。`
        : `本轮关闭了联网搜索，请严格依据简报中挂载的本地方法论库与项目素材执行。`
    }`,
    `3. 开始分析前，先用 curl 向 \`http://127.0.0.1:${port}/api/create/ai-status/${encodeURIComponent(proj.id)}\` POST \`{"state":"running","action":"${action}","stage":"正在读取方法论库${action === "web_benchmark" ? "并联网检索对标资料" : "并深度分析"}…"}\` 推送实时进度。`,
    `4. 严格按简报第七节的 JSON 格式，将结果 POST 到 \`http://127.0.0.1:${port}/api/create/ai-pushback/${encodeURIComponent(proj.id)}\`（确保中文内容高质量、完全原创不抄原片剧情、符合所挂载方法论标准）。`,
    `5. 回写成功后确认返回 \`"ok": true\` 即可结束。`,
  ].join("\n");

  const cfg = resolveAntigravityConfig();
  if (cfg.lsAddress && cfg.csrfToken) {
    const lsUrl = `http://${cfg.lsAddress}/product.v1.ConversationService/CreateConversation`;
    const payload = {
      title: `✨创作台 · ${proj.title} · ${label}`,
      model: model === "flash" ? "flash" : "pro",
      tags: ["creation-studio", action],
      prompt: [{ text: dispatchPrompt }],
    };
    if (cfg.projectId) {
      payload.projectId = cfg.projectId;
    }

    try {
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
      if (!resp.ok) {
        throw new Error(json?.message || `HTTP ${resp.status}`);
      }
      agyConnState.lastProbeAt = Date.now();
      agyConnState.lastProbeOk = true;
      agyConnState.lastProbeError = "";
      const convId = json?.conversation?.id || "";
      proj.aiStatus = {
        state: "running",
        action,
        stage: `Antigravity (${payload.model}) 正在后台执行「${label}」…`,
        message: "已直连唤醒本机 Antigravity，无需切窗口，完成后右侧自动刷新",
        conversationId: convId,
        briefPath: relBrief,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      };
      saveCreationProject(proj);
      return {
        ok: true,
        dispatched: true,
        conversationId: convId,
        relBrief,
        aiStatus: proj.aiStatus,
        project: proj,
      };
    } catch (err) {
      agyConnState.lastProbeAt = Date.now();
      agyConnState.lastProbeOk = false;
      agyConnState.lastProbeError = err?.message || "fetch failed";
      proj.aiStatus = {
        state: "queued",
        action,
        stage: `直连调用失败（${err.message}），已降级为一键指令复制`,
        message: "请把指令发给 Antigravity 对话框执行",
        conversationId: "",
        briefPath: relBrief,
        updatedAt: nowIso(),
      };
      saveCreationProject(proj);
      return {
        ok: true,
        dispatched: false,
        error: err.message,
        relBrief,
        fallbackPrompt: dispatchPrompt,
        aiStatus: proj.aiStatus,
        project: proj,
      };
    }
  }

  proj.aiStatus = {
    state: "queued",
    action,
    stage: `任务简报已就绪（手动交接模式），发给 Antigravity 后结果会自动回填`,
    message: relBrief,
    conversationId: "",
    briefPath: relBrief,
    updatedAt: nowIso(),
  };
  saveCreationProject(proj);
  return {
    ok: true,
    dispatched: false,
    relBrief,
    fallbackPrompt: dispatchPrompt,
    aiStatus: proj.aiStatus,
    project: proj,
  };
}

/**
 * Poll Antigravity ConversationService/GetConversation to detect completion/idle if AI didn't push back
 */
export async function pollAntigravityStatus(projectId) {
  const proj = loadCreationProject(projectId);
  if (!proj) throw new Error("创作项目不存在");
  const st = proj.aiStatus || { state: "idle" };
  const cfg = resolveAntigravityConfig();

  if (st.state === "running" && st.conversationId && cfg.lsAddress && cfg.csrfToken) {
    try {
      const resp = await fetch(
        `http://${cfg.lsAddress}/product.v1.ConversationService/GetConversation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": cfg.csrfToken,
          },
          body: JSON.stringify({ conversationId: st.conversationId }),
        }
      );
      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        const runState = data?.conversation?.state?.runState || "";
        st.remoteRunState = runState;
        if (runState === "RUN_STATE_IDLE" && st.state === "running") {
          // If the remote conversation finished without calling pushback, surface a clean hint
          const elapsed = Date.now() - new Date(st.startedAt || st.updatedAt || 0).getTime();
          if (elapsed > 8000) {
            st.stage = "后台会话已结束（如右侧未更新，可点此重新派发或检查 Antigravity 侧栏会话）";
            st.state = "done";
            st.updatedAt = nowIso();
            proj.aiStatus = st;
            saveCreationProject(proj);
          }
        }
      }
    } catch {}
  }

  return { ok: true, aiStatus: proj.aiStatus, project: proj };
}

/**
 * Receive structured AI pushback (beats / scriptVersion / storyboardVersion / assets / aiReply)
 */
export function applyCreationAiPushback(projectId, body = {}) {
  const proj = loadCreationProject(projectId);
  if (!proj) throw new Error("创作项目不存在");

  const ts = nowIso();

  if (body.geneCard && typeof body.geneCard === "object") {
    proj.geneCard = proj.geneCard || {};
    if (Array.isArray(body.geneCard.borrowDims) && body.geneCard.borrowDims.length) {
      proj.geneCard.borrowDims = body.geneCard.borrowDims.map((x) => String(x));
    }
    if (body.geneCard.castSetup) proj.geneCard.castSetup = String(body.geneCard.castSetup);
    if (body.geneCard.coreHook) proj.geneCard.coreHook = String(body.geneCard.coreHook);
    if (body.geneCard.styleTaboos) proj.geneCard.styleTaboos = String(body.geneCard.styleTaboos);
  }

  if (body.webBenchmark && typeof body.webBenchmark === "object") {
    proj.webBenchmark = {
      ...(proj.webBenchmark || {}),
      workTitle: String(body.webBenchmark.workTitle || proj.webBenchmark?.workTitle || ""),
      adaptationGoal: String(body.webBenchmark.adaptationGoal || proj.webBenchmark?.adaptationGoal || ""),
      notes: String(body.webBenchmark.notes || proj.webBenchmark?.notes || ""),
      summary: String(body.webBenchmark.summary || ""),
      stagingPlaybook: String(body.webBenchmark.stagingPlaybook || ""),
      lastFetchedAt: ts,
      sources: Array.isArray(body.webBenchmark.sources)
        ? body.webBenchmark.sources.map((s) => ({
            title: String(s.title || s.site || "参考来源"),
            site: String(s.site || ""),
            url: String(s.url || ""),
            takeaway: String(s.takeaway || ""),
          }))
        : proj.webBenchmark?.sources || [],
    };
  }

  if (body.diagnosisReport && typeof body.diagnosisReport === "object") {
    const r = body.diagnosisReport;
    const normalizedReport = {
      id: r.id || `diag_${Date.now().toString(36)}`,
      createdAt: ts,
      stage: String(r.stage || proj.stage || "script"),
      overallScore: Number.isFinite(Number(r.overallScore)) ? Math.min(100, Math.max(0, Math.round(Number(r.overallScore)))) : null,
      summary: String(r.summary || ""),
      storyDna: r.storyDna && typeof r.storyDna === "object"
        ? {
            hero: String(r.storyDna.hero || ""),
            goal: String(r.storyDna.goal || ""),
            obstacles: String(r.storyDna.obstacles || ""),
            stakes: String(r.storyDna.stakes || ""),
          }
        : null,
      issues: Array.isArray(r.issues)
        ? r.issues.map((it, idx) => ({
            id: it.id || `iss_${idx + 1}`,
            severity: String(it.severity || "P1").toUpperCase(),
            target: String(it.target || "全局"),
            basis: String(it.basis || "方法论调用库"),
            problem: String(it.problem || ""),
            suggestion: String(it.suggestion || ""),
          }))
        : [],
      stagingTips: Array.isArray(r.stagingTips) ? r.stagingTips.map((x) => String(x)).filter(Boolean) : [],
      references: Array.isArray(r.references)
        ? r.references.map((ref) => ({
            title: String(ref.title || ref.site || "参考依据"),
            site: String(ref.site || ""),
            url: String(ref.url || ""),
            takeaway: String(ref.takeaway || ""),
          }))
        : [],
    };
    proj.diagnosisReports = [normalizedReport, ...(proj.diagnosisReports || [])].slice(0, 12);
  }

  if (Array.isArray(body.beats) && body.beats.length) {
    proj.beats = body.beats.map((b, i) => ({
      id: b.id || `beat_${Date.now().toString(36)}_${i + 1}`,
      clipId: b.clipId || proj.clips?.[0]?.id || "",
      clipLabel: b.clipLabel || proj.clips?.[0]?.label || "片A",
      start: Number(b.start) || 0,
      end: Number(b.end) || 10,
      role: String(b.role || `节拍 ${i + 1}`),
      tension: Math.min(5, Math.max(1, Number(b.tension) || 3)),
      silenceSec: Number.isFinite(Number(b.silenceSec)) ? Number(b.silenceSec) : null,
      dialogueDensity: String(b.dialogueDensity || ""),
      pacingNote: String(b.pacingNote || ""),
      directorIdea: String(b.directorIdea || ""),
    }));
  }

  if (Array.isArray(body.ideaCards) && body.ideaCards.length) {
    proj.ideaCards = body.ideaCards.map((c, i) => ({
      id: c.id || `idea_${Date.now().toString(36)}_${i + 1}`,
      label: String(c.label || `方向 ${String.fromCharCode(65 + i)}`),
      genre: String(c.genre || "韩剧高定现代"),
      castSetup: String(c.castSetup || ""),
      coreHook: String(c.coreHook || ""),
      twist: String(c.twist || ""),
      styleTaboos: String(c.styleTaboos || ""),
    }));
  }

  // Surgical selection polish: clone current script into vN+1 and replace only the target phrase
  if (body.selectionPatch && body.selectionPatch.replacementText) {
    const cur = getActiveScript(proj);
    if (cur && Array.isArray(cur.segments)) {
      const prevList = proj.scriptVersions || [];
      const nextVer = (prevList.reduce((m, v) => Math.max(m, Number(v.version) || 0), 0) || 0) + 1;
      const clonedSegs = cur.segments.map((s) => ({ ...s }));
      const targetSeg =
        clonedSegs.find((s) => Number(s.segNo) === Number(body.selectionPatch.segNo)) || clonedSegs[0];
      if (targetSeg) {
        const orig = String(body.selectionPatch.originalText || "");
        const repl = String(body.selectionPatch.replacementText || "");
        if (orig && targetSeg.content.includes(orig)) {
          targetSeg.content = targetSeg.content.replace(orig, repl);
        } else {
          targetSeg.content = repl;
        }
      }
      prevList.push({
        version: nextVer,
        createdAt: ts,
        source: "ai",
        summary: String(body.selectionPatch.summary || `划词局部精修（第0${body.selectionPatch.segNo || 1}段）`),
        segments: clonedSegs,
      });
      proj.scriptVersions = prevList;
      proj.activeScriptVersion = nextVer;
      proj.stage = "script";
    }
  }

  if (body.scriptVersion && Array.isArray(body.scriptVersion.segments)) {
    const prevList = proj.scriptVersions || [];
    const nextVer = (prevList.reduce((m, v) => Math.max(m, Number(v.version) || 0), 0) || 0) + 1;
    const normalizedSegs = body.scriptVersion.segments.map((s, idx) => ({
      id: s.id || `seg_${idx + 1}`,
      segNo: Number(s.segNo) || idx + 1,
      title: String(s.title || `第${String(idx + 1).padStart(2, "0")}段`),
      refClipId: s.refClipId || proj.clips?.[0]?.id || "",
      refClipLabel: s.refClipLabel || proj.clips?.[0]?.label || "",
      refStart: Number(s.refStart ?? 0),
      refEnd: Number(s.refEnd ?? (Number(s.targetDuration) || 15)),
      targetDuration: Number(s.targetDuration) || Math.max(5, Math.round((Number(s.refEnd) || 15) - (Number(s.refStart) || 0))),
      scene: String(s.scene || ""),
      mood: String(s.mood || ""),
      content: String(s.content || ""),
      discussionNote: "",
    }));
    prevList.push({
      version: nextVer,
      createdAt: ts,
      source: "ai",
      summary: String(body.scriptVersion.summary || `AI 生成第 ${nextVer} 版剧本`),
      segments: normalizedSegs,
    });
    proj.scriptVersions = prevList;
    proj.activeScriptVersion = nextVer;
    proj.stage = "script";
  }

  if (body.storyboardVersion && Array.isArray(body.storyboardVersion.segments)) {
    const prevList = proj.storyboardVersions || [];
    const nextVer = (prevList.reduce((m, v) => Math.max(m, Number(v.version) || 0), 0) || 0) + 1;
    const normalizedSegs = body.storyboardVersion.segments.map((seg, idx) => ({
      segNo: Number(seg.segNo) || idx + 1,
      title: String(seg.title || `第${String(idx + 1).padStart(2, "0")}段`),
      duration: Number(seg.duration) || (seg.shots || []).reduce((a, sh) => a + (Number(sh.duration) || 2.5), 0) || 15,
      scene: String(seg.scene || ""),
      sceneLayout: String(seg.sceneLayout || ""),
      characters: String(seg.characters || ""),
      characterState: String(seg.characterState || ""),
      props: String(seg.props || "无"),
      propAppearance: String(seg.propAppearance || "无"),
      timeLightingAnchor: String(seg.timeLightingAnchor || ""),
      voiceAnchors: Array.isArray(seg.voiceAnchors) ? seg.voiceAnchors : [],
      shots: (seg.shots || []).map((sh, sIdx) => ({
        shotNo: Number(sh.shotNo) || sIdx + 1,
        duration: Number(sh.duration) || 2.5,
        title: String(sh.title || `镜头${sIdx + 1}`),
        camera: String(sh.camera || "50mm中景缓推"),
        visual: String(sh.visual || ""),
        vfx: String(sh.vfx || "无特效与碰撞"),
        reaction: String(sh.reaction || "无"),
        env: String(sh.env || ""),
        sfx: String(sh.sfx || ""),
        dialogue: String(sh.dialogue || "无对白"),
        assets: Array.isArray(sh.assets) ? sh.assets : [],
      })),
    }));
    prevList.push({
      version: nextVer,
      createdAt: ts,
      source: "ai",
      summary: String(body.storyboardVersion.summary || `AI 拆解第 ${nextVer} 版分镜`),
      segments: normalizedSegs,
    });
    proj.storyboardVersions = prevList;
    proj.activeStoryboardVersion = nextVer;
    proj.stage = "storyboard";
  }

  if (Array.isArray(body.assets) && body.assets.length) {
    proj.assets = body.assets.map((a, idx) => ({
      code: String(a.code || `A0${idx + 1}`),
      type: ["character", "scene", "prop"].includes(a.type) ? a.type : "character",
      name: String(a.name || `资产${idx + 1}`),
      summary: String(a.summary || ""),
      prompt: String(a.prompt || ""),
    }));
  }

  if (body.aiReply) {
    proj.discussions = proj.discussions || [];
    proj.discussions.push({
      id: `msg_${Date.now().toString(36)}`,
      role: "ai",
      stage: body.diagnosisReport
        ? "diagnosis"
        : body.storyboardVersion
        ? "storyboard"
        : body.scriptVersion
        ? "script"
        : "beats",
      text: String(body.aiReply),
      createdAt: ts,
    });
  }

  proj.aiStatus = {
    ...(proj.aiStatus || {}),
    state: "done",
    stage: body.stage || "AI 已完成创作并回填结果",
    message: body.aiReply ? String(body.aiReply).slice(0, 140) : "结果已写入创作台",
    updatedAt: ts,
  };

  saveCreationProject(proj);
  return proj;
}

/**
 * Export finalized creation project downstream into duanji-momo standard directories
 * + attach reference clips to target drama's review draft (for 🎯 对标)
 */
export function exportCreationDownstream(projectId, { epNo, slug, attachDramaId = "", loadDraftFn = null, saveDraftFn = null } = {}) {
  const ws = getWs();
  const proj = loadCreationProject(projectId);
  if (!proj) throw new Error("创作项目不存在");

  const activeScript = getActiveScript(proj);
  const activeSb = getActiveStoryboard(proj);
  const episodeNum = Number(epNo || proj.episodeNo || 1);
  const epStr = String(episodeNum).padStart(2, "0");
  const cleanSlug = safeId(slug || proj.title || "拉片原创");

  fs.mkdirSync(ws.scriptDir, { recursive: true });
  fs.mkdirSync(ws.storyboardDir, { recursive: true });
  fs.mkdirSync(ws.assetsDir, { recursive: true });

  const outputs = {};

  // 1. Write formal script markdown into 02_拆段大纲/
  if (activeScript && (activeScript.segments || []).length) {
    const scriptFile = `第${epStr}集_${cleanSlug}_拉片剧本.md`;
    const scriptPath = path.join(ws.scriptDir, scriptFile);
    const totalSec = activeScript.segments.reduce((s, seg) => s + (Number(seg.targetDuration) || 15), 0);
    const lines = [
      `# 第 ${epStr} 集：《${proj.title}》`,
      ``,
      `> **【来源：✨ 创作专房 · 拉片共创剧本 v${activeScript.version}｜全集 ${activeScript.segments.length} 段 · 约 ${Math.round(totalSec)} 秒】**`,
      `> **【激活画风预设：自定义 D（韩剧高定真人写实美学）｜16:9 宽银幕】**`,
      ``,
      `## 一、核心设定与基因替换卡`,
      `- **主角与关系**：${proj.geneCard?.castSetup || "见正文"}`,
      `- **核心戏眼**：${proj.geneCard?.coreHook || "见正文"}`,
      `- **风格与禁区**：${proj.geneCard?.styleTaboos || "韩剧高定真人写实"}`,
      ``,
      `---`,
      ``,
      `## 二、分段落剧本正文`,
      ``,
    ];
    for (const seg of activeScript.segments) {
      const nStr = String(seg.segNo || 1).padStart(2, "0");
      lines.push(`### 第${nStr}段（${Math.round(Number(seg.targetDuration) || 15)}秒）· ${seg.title.replace(/^第\d+段\s*[·|：:]?\s*/, "")}`);
      lines.push(`- **场景**：${seg.scene || "待定"} ｜ **情绪基调**：${seg.mood || "待定"}${seg.refClipLabel ? ` ｜ **参考节拍**：${seg.refClipLabel} ${seg.refStart}s–${seg.refEnd}s` : ""}`);
      lines.push(``);
      lines.push(seg.content || "（空白）");
      lines.push(``);
    }
    fs.writeFileSync(scriptPath, lines.join("\n"), "utf8");
    outputs.scriptFile = scriptFile;
    outputs.scriptRelPath = path.relative(ws.root, scriptPath);
  }

  // 2. Write formal storyboard markdown into 03_分镜成品/
  if (activeSb && (activeSb.segments || []).length) {
    const sbFile = `第${epStr}集_${cleanSlug}_拉片分镜.md`;
    const sbPath = path.join(ws.storyboardDir, sbFile);
    const totalShots = activeSb.segments.reduce((a, s) => a + (s.shots || []).length, 0);
    const totalSec = Math.round(activeSb.segments.reduce((a, s) => a + (Number(s.duration) || 0), 0));
    const prefix = readActiveVideoPrefix();
    const lines = [
      `# 第 ${episodeNum} 集《${proj.title}》（全集 ${activeSb.segments.length} 段 · ${totalShots} 镜 · ${totalSec} 秒）`,
      ``,
    ];
    for (const seg of activeSb.segments) {
      const nStr = String(seg.segNo || 1).padStart(2, "0");
      const segDur = Math.round(Number(seg.duration) || (seg.shots || []).reduce((a, sh) => a + (Number(sh.duration) || 2.5), 0) || 15);
      lines.push(`## 第${episodeNum}集 · 第${nStr}段（${segDur}秒）`);
      lines.push(``);
      lines.push(`场景：${seg.scene || "待定场景"}`);
      lines.push(`场景布局：${seg.sceneLayout || "16:9 现代韩剧通透空间布局，柔和漫射窗光，暗部干净通透。"}`);
      lines.push(`人物：${seg.characters || "待定角色"}`);
      lines.push(`人物状态：${seg.characterState || "自然细腻微表情与克制肢体状态"}`);
      lines.push(`道具：${seg.props || "无"}`);
      lines.push(`道具外观：${seg.propAppearance || "无"}`);
      lines.push(``);
      lines.push("```text");
      lines.push(prefix);
      lines.push(``);
      lines.push(`【画幅比例】16:9电影宽银幕 | 【总时长】${segDur}秒（共${(seg.shots || []).length}镜）`);
      lines.push(`【统一时间与光影锚点】`);
      lines.push(seg.timeLightingAnchor || `${seg.scene || "主场景"} | 大面积柔和漫射窗光与自然动机布光，暗部干净通透不糊黑`);
      lines.push(`【出场角色与音色锚点】`);
      if (seg.voiceAnchors && seg.voiceAnchors.length) {
        for (const va of seg.voiceAnchors) lines.push(va);
      } else {
        lines.push(`- ${seg.characters || "主角"}（音色：自然克制电影感人声）`);
      }
      lines.push(``);
      lines.push(`【镜头脚本序列】：`);
      for (const sh of seg.shots || []) {
        lines.push(`[镜头${sh.shotNo}] ${Number(sh.duration || 2.5).toFixed(1)}s | ${sh.title || "镜头"} | ${sh.camera || "50mm中景缓推"}`);
        lines.push(`【极速动势与拆招与肢体表演】：${sh.visual || ""}`);
        lines.push(`【锚定特效与碰撞】：${sh.vfx || "无特效与碰撞"}`);
        lines.push(`【受击反馈与对手反应】：${sh.reaction || "无"}`);
        lines.push(`【环境反馈】：${sh.env || "柔和自然光影与空气感"}`);
        lines.push(`【音效】：${sh.sfx || "真实物理环境音效"}`);
        lines.push(`【台词】：${sh.dialogue || "无对白"}`);
        lines.push(``);
      }
      lines.push("```");
      lines.push(``);
    }
    fs.writeFileSync(sbPath, lines.join("\n"), "utf8");
    outputs.storyboardFile = sbFile;
    outputs.storyboardRelPath = path.relative(ws.root, sbPath);
  }

  // 3. Write extracted asset card drafts into 04_资产与参考图/
  if ((proj.assets || []).length) {
    const assetFile = `第${epStr}集_${cleanSlug}_新增资产出卡草稿.md`;
    const assetPath = path.join(ws.assetsDir, assetFile);
    const lines = [
      `# 第 ${epStr} 集《${proj.title}》新增资产出卡草稿（自定义 D · 韩剧纯中文规范）`,
      ``,
    ];
    for (const a of proj.assets) {
      lines.push(`### ${a.code} · ${a.name}`);
      lines.push(`中文简述：${a.summary || a.name}`);
      lines.push("```text");
      lines.push(a.prompt || "");
      lines.push("```");
      lines.push(``);
    }
    fs.writeFileSync(assetPath, lines.join("\n"), "utf8");
    outputs.assetFile = assetFile;
    outputs.assetRelPath = path.relative(ws.root, assetPath);
  }

  // 4. Automatically carry reference clips into target drama's 🎯 对标 drawer (referenceLibrary)
  if (attachDramaId && loadDraftFn && saveDraftFn && (proj.clips || []).length) {
    try {
      const draft = loadDraftFn(attachDramaId);
      draft.referenceLibrary = draft.referenceLibrary || [];
      const existingUrls = new Set(draft.referenceLibrary.map((r) => r.url));
      let addedRefs = 0;
      for (const c of proj.clips) {
        if (c.url && !existingUrls.has(c.url)) {
          draft.referenceLibrary.unshift({
            id: `ref_from_${c.id}`,
            name: `[拉片原片 · ${c.label || "片"}] ${c.name}`,
            url: c.url,
            relPath: c.relPath || "",
            kind: "video",
            inSec: 0,
            outSec: Math.min(15, Number(c.duration) || 15),
            dimensions: proj.geneCard?.borrowDims || ["光影色调", "剪辑节奏", "景别运镜", "情绪表演"],
            vision: proj.geneCard?.coreHook || "",
            uploadedAt: nowIso(),
          });
          addedRefs++;
        }
      }
      if (addedRefs > 0) saveDraftFn(attachDramaId, draft);
      outputs.attachedRefsCount = addedRefs;
    } catch {}
  }

  proj.lastExport = {
    exportedAt: nowIso(),
    ...outputs,
  };
  saveCreationProject(proj);
  return { ok: true, outputs, project: proj };
}

/**
 * Extract existing Moyuwan drama characters/scenes/props for sequel / episode 2+ creation
 */
export async function extractDramaCastForCreation(dramaId) {
  const drama = await loadDramaData(dramaId);
  const assets = drama?.allAssets || drama?.assets || [];
  const chars = [];
  const scenes = [];
  const props = [];
  for (const a of assets) {
    const kind = String(a.kind || a.category || a.type || "").toLowerCase();
    const item = {
      code: a.code || a.id?.slice(0, 6) || "",
      name: a.name || "未命名",
      summary: String(a.description || a.prompt || "").slice(0, 120),
      prompt: String(a.prompt || ""),
    };
    if (kind.includes("char") || kind.includes("角色") || /^C\d/i.test(item.name)) {
      chars.push({ ...item, type: "character" });
    } else if (kind.includes("scene") || kind.includes("场景") || /^S\d/i.test(item.name)) {
      scenes.push({ ...item, type: "scene" });
    } else {
      props.push({ ...item, type: "prop" });
    }
  }
  const castLine = chars.slice(0, 8).map((c) => c.name).join(" / ");
  const sceneLine = scenes.slice(0, 6).map((s) => s.name).join(" / ");
  return {
    ok: true,
    dramaId: drama.id,
    dramaName: drama.name,
    castSetup: castLine ? `沿用《${drama.name}》既有角色：${castLine}${sceneLine ? `（常用场景：${sceneLine}）` : ""}` : `沿用《${drama.name}》世界观与既有角色`,
    assets: [...chars, ...scenes, ...props].slice(0, 20),
  };
}
