#!/usr/bin/env node
/**
 * FrameThrower 省分本地缓存引擎 & 共享客户端（审片台 + Antigravity 对话共用）
 *
 * 六大省分硬护栏：
 *  1. 代码级禁止 size=full (5分) 与 size=large (2分)，看图/挑构图/AI 读图一律用免费 480px/640px 缩略图；
 *  2. 所有查询结果、缩略图、Depth 深度图、按需 MP4 永久缓存至 <workspace>/05_审片复盘/refs/framethrower/，
 *     彻底规避官方 1 小时签名 URL 过期导致的重复扣分；
 *  3. 动画 /sequence 默认 before=2, after=2 (5帧=5分), clips=false，MP4 仅用户手动点击时按需加载；
 *  4. Depth 深度图 (2分) 仅支持手动触发，且命中本地缓存 0 扣分；
 *  5. 每次请求实时捕获 X-Credits-Remaining 并写入本地账本 tools/.framethrower_state.json；
 *  6. API Key 仅存本地 tools/.framethrower_config.json (0600 + .gitignore)，永不暴露给前端。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { getWs, resolveWorkspaceEntry, buildWorkspacePaths } from "./workspace_context.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = path.join(__dirname, ".framethrower_config.json");
export const STATE_PATH = path.join(__dirname, ".framethrower_state.json");
const DEFAULT_BASE_URL = "https://framethrower.ai/api/v1";

export const CREDIT_PRICES = {
  film_search: 2,
  film_color: 2,
  film_similar: 2,
  film_depth: 2,
  animation_search: 4,
  animation_similar: 2,
  animation_sequence_per_frame: 1,
  commercial_search: 2,
  clip_per_video: 1,
  image_search: 10,
};

export function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return { configured: false, apiKey: "", baseUrl: DEFAULT_BASE_URL };
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    const apiKey = String(raw?.apiKey || process.env.FRAMETHROWER_API_KEY || "").trim();
    const baseUrl = String(raw?.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    return { configured: Boolean(apiKey), apiKey, baseUrl };
  } catch {
    return { configured: false, apiKey: "", baseUrl: DEFAULT_BASE_URL };
  }
}

export function loadState() {
  const defaults = {
    creditsRemaining: null,
    lastCheckedAt: "",
    totalSpentLocal: 0,
    history: [],
  };
  try {
    if (!fs.existsSync(STATE_PATH)) return defaults;
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return {
      ...defaults,
      ...(raw || {}),
      history: Array.isArray(raw?.history) ? raw.history : [],
    };
  } catch {
    return defaults;
  }
}

function saveState(state) {
  const tmp = `${STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, STATE_PATH);
}

function recordApiLedger({ endpoint, summary, creditsCharged = 0, creditsRemaining = null, cached = false }) {
  const st = loadState();
  if (typeof creditsRemaining === "number" && Number.isFinite(creditsRemaining)) {
    st.creditsRemaining = creditsRemaining;
    st.lastCheckedAt = new Date().toISOString();
  }
  if (!cached && creditsCharged > 0) {
    st.totalSpentLocal = Number((Number(st.totalSpentLocal || 0) + creditsCharged).toFixed(2));
  }
  st.history.unshift({
    at: new Date().toISOString(),
    endpoint,
    summary: String(summary || "").slice(0, 120),
    creditsCharged: cached ? 0 : creditsCharged,
    creditsRemaining: st.creditsRemaining,
    cached: Boolean(cached),
  });
  st.history = st.history.slice(0, 80);
  saveState(st);
  return st;
}

export function getCacheDirs(wsCtx = null) {
  const ws = wsCtx || getWs();
  const base = path.join(ws.subdirs.refs, "framethrower");
  const dirs = {
    base,
    queries: path.join(base, "queries"),
    thumbs: path.join(base, "thumbs"),
    depth: path.join(base, "depth"),
    clips: path.join(base, "clips"),
    bindingsFile: path.join(base, "bindings.json"),
    ws,
  };
  for (const d of [dirs.base, dirs.queries, dirs.thumbs, dirs.depth, dirs.clips]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return dirs;
}

function sha1(str) {
  return crypto.createHash("sha1").update(String(str)).digest("hex").slice(0, 16);
}

function safeFilePart(str) {
  return String(str || "item")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64);
}

function inferExtFromContentType(ct, fallback = ".webp") {
  const s = String(ct || "").toLowerCase();
  if (s.includes("image/png")) return ".png";
  if (s.includes("image/jpeg") || s.includes("image/jpg")) return ".jpg";
  if (s.includes("image/webp")) return ".webp";
  if (s.includes("video/mp4")) return ".mp4";
  if (s.includes("video/webm")) return ".webm";
  return fallback;
}

function toReviewMediaUrl(relInsideRefs) {
  const parts = String(relInsideRefs || "")
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map((p) => encodeURIComponent(p));
  return `/api/review-media/refs/${parts.join("/")}`;
}

async function ftFetch(endpointPath, { method = "GET", params = null, body = null, expectBinary = false } = {}) {
  const cfg = loadConfig();
  if (!cfg.configured) {
    throw new Error("未配置 FrameThrower API Key（请检查 tools/.framethrower_config.json）");
  }
  const url = new URL(`${cfg.baseUrl}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`);
  if (params && typeof params === "object") {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") continue;
      url.searchParams.set(k, String(v));
    }
  }
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    Accept: expectBinary ? "*/*" : "application/json",
  };
  const fetchInit = {
    method,
    headers,
    signal: AbortSignal.timeout(25_000),
  };
  if (body && method !== "GET") {
    headers["Content-Type"] = "application/json";
    fetchInit.body = JSON.stringify(body);
  }
  const resp = await fetch(url.toString(), fetchInit);
  const remHdr = resp.headers.get("x-credits-remaining");
  const chargedHdr = resp.headers.get("x-credits-charged") || resp.headers.get("x-credits-cost");
  const creditsRemaining = remHdr !== null && remHdr !== "" ? Number(remHdr) : null;
  const creditsCharged = chargedHdr !== null && chargedHdr !== "" ? Number(chargedHdr) : null;

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    let msg = `FrameThrower API ${resp.status}`;
    try {
      const parsed = JSON.parse(errText);
      msg = parsed?.detail || parsed?.error || parsed?.message || msg;
    } catch {
      if (errText) msg += `: ${errText.slice(0, 200)}`;
    }
    throw new Error(msg);
  }

  if (expectBinary) {
    const contentType = resp.headers.get("content-type") || "application/octet-stream";
    if (contentType.includes("application/json")) {
      const json = await resp.json();
      return { json, buffer: null, contentType, creditsRemaining, creditsCharged };
    }
    const arrayBuf = await resp.arrayBuffer();
    return { json: null, buffer: Buffer.from(arrayBuf), contentType, creditsRemaining, creditsCharged };
  }

  const json = await resp.json();
  return { json, creditsRemaining, creditsCharged };
}

/**
 * 下载任意免费签名缩略图或按需 MP4 到本地缓存（不消耗额外 API 积分）
 */
async function cacheRemoteFile(remoteUrl, targetDir, baseName, defaultExt = ".webp") {
  if (!remoteUrl || typeof remoteUrl !== "string") return null;
  const cleanBase = safeFilePart(baseName);
  // 若本地已存在任意常见扩展名缓存，直接命中 0 网络请求
  const extsToCheck = defaultExt === ".mp4" ? [".mp4", ".webm"] : [".webp", ".jpg", ".png", ".jpeg"];
  for (const ext of extsToCheck) {
    const existing = path.join(targetDir, `${cleanBase}${ext}`);
    if (fs.existsSync(existing) && fs.statSync(existing).size > 200) {
      return { absPath: existing, fileName: `${cleanBase}${ext}`, cached: true };
    }
  }
  try {
    const resp = await fetch(remoteUrl, { signal: AbortSignal.timeout(20_000) });
    if (!resp.ok) return null;
    const ct = resp.headers.get("content-type") || "";
    const ext = inferExtFromContentType(ct, defaultExt);
    const fileName = `${cleanBase}${ext}`;
    const absPath = path.join(targetDir, fileName);
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 100) return null;
    fs.writeFileSync(absPath, buf);
    return { absPath, fileName, cached: false };
  } catch {
    return null;
  }
}

function extractRemoteThumbUrl(raw) {
  if (!raw || typeof raw !== "object") return "";
  return (
    raw.thumbUrl ||
    raw.thumbnailUrl ||
    raw.thumbnail_url ||
    raw.thumb_url ||
    raw.stillUrl ||
    raw.still_url ||
    raw.previewUrl ||
    raw.preview_url ||
    raw.imageUrl ||
    raw.image_url ||
    raw.url ||
    raw.images?.thumb ||
    raw.images?.thumbnail ||
    raw.images?.small ||
    raw.images?.medium ||
    (Array.isArray(raw.stills) ? raw.stills[0]?.thumbUrl || raw.stills[0]?.url || raw.stills[0] : "") ||
    ""
  );
}

function extractPalette(raw) {
  const m = raw?.metadata || {};
  const candidates =
    m.colorPalette ||
    m.color_palette ||
    m.colors ||
    raw?.colorPalette ||
    raw?.color_palette ||
    raw?.colors ||
    raw?.palette ||
    raw?.dominant_colors ||
    raw?.craft?.colors;
  if (!Array.isArray(candidates)) return [];
  return candidates
    .map((c) => {
      if (typeof c === "string") return c;
      if (c && typeof c === "object") return c.hex || c.color || c.value || "";
      return "";
    })
    .filter((s) => /^#?[0-9a-fA-F]{3,8}$/.test(String(s).trim()))
    .map((s) => (s.startsWith("#") ? s.toUpperCase() : `#${s.toUpperCase()}`))
    .slice(0, 6);
}

function extractCraftTags(raw) {
  const m = raw?.metadata || {};
  const tags = [];
  const push = (val) => {
    if (!val) return;
    if (Array.isArray(val)) {
      val.slice(0, 3).forEach((v) => {
        if (v) tags.push(String(v).trim());
      });
    } else if (typeof val === "string" && val.trim()) {
      tags.push(val.trim());
    }
  };
  push(m.shotType || raw.shotType || raw.shot_type || raw.shot_size || raw.framing || raw.craft?.shot_size);
  push(m.cameraAngle || raw.cameraAngle || raw.camera_angle || raw.angle || raw.craft?.camera_angle);
  push(m.lighting || raw.lighting || raw.lighting_style || raw.craft?.lighting);
  push(m.timeOfDay || raw.timeOfDay || raw.time_of_day);
  push(m.setting || raw.setting);
  push(m.moods || raw.moods || raw.mood || raw.tone || raw.craft?.mood);
  push(m.lensCharacter || raw.lens || raw.focal_length || raw.craft?.lens);
  push(m.composition || raw.composition);
  push(raw.camera_movement || raw.movement || raw.craft?.camera_movement);
  return [...new Set(tags)].slice(0, 6);
}

function extractTitle(raw, lib) {
  if (lib === "film") {
    return raw.film?.title || raw.film_title || raw.movie_title || raw.title || raw.movie?.title || `Film #${raw.film_id || raw.id || ""}`;
  }
  if (lib === "animation") {
    return raw.animation?.title || raw.title_name || raw.animation_title || raw.series_title || raw.title || raw.show_title || `Animation #${raw.id || ""}`;
  }
  return raw.commercial?.title || raw.spot?.title || raw.commercial_title || raw.brand || raw.title || `Commercial #${raw.id || ""}`;
}

function normalizeFrameItem(raw, lib, dirs) {
  const m = raw?.metadata || {};
  const id = String(raw.id ?? raw.frame_id ?? raw.shot_id ?? sha1(JSON.stringify(raw).slice(0, 200)));
  const title = extractTitle(raw, lib);
  const year = raw.film?.year || raw.animation?.year || raw.year || raw.release_year || "";
  const director = raw.film?.director || raw.commercial?.director || raw.director || "";
  const cinematographer = raw.film?.dp || raw.cinematographer || raw.dp || raw.film?.cinematographer || "";
  const description = String(
    m.sceneDescription ||
    raw.sceneDescription ||
    raw.description ||
    raw.caption ||
    raw.prompt ||
    raw.visual_description ||
    raw.scene_description ||
    raw.summary ||
    ""
  ).replace(/[\u200B-\u200D\u2060\uFEFF]/g, "");
  const remoteThumbUrl = extractRemoteThumbUrl(raw);
  const clipUrl = raw.clipUrl || raw.clip_url || raw.videoUrl || raw.video_url || "";
  const runUrl = raw.runUrl || raw.run_url || "";
  const palette = extractPalette(raw);
  const craftTags = extractCraftTags(raw);

  // 检查是否已有本地深度图缓存
  let localDepthUrl = "";
  let localDepthAbsPath = "";
  for (const ext of [".png", ".webp", ".jpg"]) {
    const p = path.join(dirs.depth, `${safeFilePart(id)}_depth${ext}`);
    if (fs.existsSync(p) && fs.statSync(p).size > 200) {
      localDepthAbsPath = p;
      localDepthUrl = toReviewMediaUrl(`framethrower/depth/${path.basename(p)}`);
      break;
    }
  }

  return {
    id,
    library: lib,
    title,
    year,
    director,
    cinematographer,
    deepLink: raw.deepLink || "",
    timecode: raw.timecode || raw.timestamp || raw.frame_number || "",
    description,
    palette,
    craftTags,
    remoteThumbUrl,
    localThumbUrl: "",
    localThumbAbsPath: "",
    localDepthUrl,
    localDepthAbsPath,
    clipUrl,
    runUrl,
    localClipUrl: "",
    score: raw.score ?? raw.similarity ?? null,
    supportsDepth: lib === "film",
    supportsSequence: lib === "animation",
    rawMeta: {
      shot_size: m.shotType || raw.shotType || raw.shot_size || "",
      lighting: m.lighting || raw.lighting || "",
      camera_angle: m.cameraAngle || raw.cameraAngle || raw.camera_angle || "",
      setting: m.setting || raw.setting || "",
      time_of_day: m.timeOfDay || raw.timeOfDay || "",
      mood: Array.isArray(m.moods) ? m.moods.join(", ") : raw.mood || "",
      lens: m.lensCharacter || raw.lens || "",
      composition: m.composition || "",
      film_slug: raw.film?.slug || "",
      film_id: raw.film_id || raw.film?.id || "",
      animation_id: raw.animation_id || raw.animation?.id || "",
      commercial_id: raw.commercial_id || raw.commercial?.id || "",
    },
  };
}

function pickItemsArray(json) {
  if (!json) return [];
  if (Array.isArray(json)) return json;
  for (const key of ["frames", "results", "shots", "items", "data", "sequence"]) {
    if (Array.isArray(json[key])) return json[key];
  }
  return [];
}

async function hydrateThumbs(items, dirs, concurrency = 6) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      if (!item || !item.remoteThumbUrl) continue;
      const baseName = `${item.library}_${item.id}`;
      const cached = await cacheRemoteFile(item.remoteThumbUrl, dirs.thumbs, baseName, ".webp");
      if (cached) {
        item.localThumbAbsPath = cached.absPath;
        item.localThumbUrl = toReviewMediaUrl(`framethrower/thumbs/${cached.fileName}`);
      }
    }
  });
  await Promise.all(workers);
  return items;
}

export async function getStatus({ liveCheck = false } = {}) {
  const cfg = loadConfig();
  const state = loadState();
  let liveBalance = state.creditsRemaining;
  if (liveCheck && cfg.configured) {
    // /films/stats 或 /animation/stats 等免费元数据接口，若不可用则不消耗积分直接返回本地账本
    try {
      const r = await ftFetch("/health");
      if (typeof r.creditsRemaining === "number") {
        liveBalance = r.creditsRemaining;
        recordApiLedger({ endpoint: "/health", summary: "状态检测", creditsCharged: 0, creditsRemaining: liveBalance, cached: true });
      }
    } catch {}
  }
  const dirs = getCacheDirs();
  const thumbCount = fs.readdirSync(dirs.thumbs).filter((f) => !f.startsWith(".")).length;
  const depthCount = fs.readdirSync(dirs.depth).filter((f) => !f.startsWith(".")).length;
  const queryCount = fs.readdirSync(dirs.queries).filter((f) => f.endsWith(".json")).length;
  const bindings = listBindings();
  return {
    configured: cfg.configured,
    creditsRemaining: liveBalance,
    lastCheckedAt: state.lastCheckedAt,
    totalSpentLocal: state.totalSpentLocal,
    prices: CREDIT_PRICES,
    guardrails: {
      fullOriginalDisabled: true,
      largeOriginalDisabled: true,
      defaultThumbFree: true,
      sequenceDefaultWindow: "before=2&after=2 (5帧=5分, 默认不拉MP4)",
      depthManualOnly: true,
    },
    cacheStats: {
      thumbs: thumbCount,
      depthMaps: depthCount,
      queries: queryCount,
      bindings: bindings.length,
      cacheDir: dirs.base,
    },
    recentHistory: state.history.slice(0, 12),
  };
}

/**
 * 统一省分搜索接口（支持 film / animation / commercial + color / similar）
 */
export async function searchLibrary(options = {}) {
  const lib = ["film", "animation", "commercial"].includes(options.library) ? options.library : "film";
  const mode = ["text", "color", "similar"].includes(options.mode) ? options.mode : "text";
  const q = String(options.q || "").trim();
  const hex = String(options.hex || "").trim();
  const frameId = String(options.frameId || "").trim();
  const limit = Math.max(1, Math.min(24, Number(options.limit || 24)));
  const refresh = Boolean(options.refresh);

  // 额外摄影过滤项（免费附加在同一次搜索中）
  const extraParams = {};
  for (const k of ["shot_type", "shot_size", "lighting", "camera_angle", "mood", "color", "time_of_day", "year_min", "year_max", "style", "genre"]) {
    if (options[k]) extraParams[k] = String(options[k]).trim();
  }

  let endpoint = "/search";
  let estCost = CREDIT_PRICES.film_search;
  const reqBody = { limit, ...extraParams };

  if (mode === "color") {
    if (!hex) throw new Error("请提供目标色值（如 #1E3A5F）");
    endpoint = "/search/color";
    reqBody.color = hex.startsWith("#") ? hex : `#${hex}`;
    estCost = CREDIT_PRICES.film_color;
  } else if (mode === "similar") {
    if (!frameId) throw new Error("请提供参考帧 ID");
    if (lib === "animation") {
      endpoint = "/animation/frames/similar";
      reqBody.frame_ids = [frameId];
      reqBody.clips = false;
      estCost = CREDIT_PRICES.animation_similar;
    } else if (lib === "commercial") {
      endpoint = "/commercials/shots/similar";
      reqBody.shot_ids = [frameId];
      reqBody.clips = false;
      estCost = CREDIT_PRICES.film_similar;
    } else {
      endpoint = "/similar";
      reqBody.frameId = frameId;
      estCost = CREDIT_PRICES.film_similar;
    }
  } else {
    if (!q && !Object.keys(extraParams).length) {
      throw new Error("请输入英文或中文关键词（建议使用英文影视词，命中率最高）");
    }
    if (lib === "film") {
      endpoint = "/search";
      reqBody.query = q;
      estCost = CREDIT_PRICES.film_search;
    } else if (lib === "animation") {
      endpoint = "/animation/frames/search";
      reqBody.query = q;
      reqBody.clips = false;
      estCost = CREDIT_PRICES.animation_search;
    } else {
      endpoint = "/commercials/shots/search";
      reqBody.query = q;
      reqBody.clips = false;
      estCost = CREDIT_PRICES.commercial_search;
    }
  }

  const dirs = getCacheDirs();
  const cacheKeyObj = { lib, mode, endpoint, reqBody };
  const cacheHash = sha1(JSON.stringify(cacheKeyObj));
  const cacheFile = path.join(dirs.queries, `${lib}_${mode}_${cacheHash}.json`);

  // 1. 优先命中本地缓存（0 积分、秒开、永不过期）
  if (!refresh && fs.existsSync(cacheFile)) {
    try {
      const cachedDoc = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      // 若之前有缺失缩略图且本地已有则自动补齐 URL
      const items = (cachedDoc.items || []).map((it) => {
        if (it.localThumbAbsPath && fs.existsSync(it.localThumbAbsPath)) {
          it.localThumbUrl = toReviewMediaUrl(`framethrower/thumbs/${path.basename(it.localThumbAbsPath)}`);
        }
        // 重新检查本地 Depth 缓存
        for (const ext of [".png", ".webp", ".jpg"]) {
          const dp = path.join(dirs.depth, `${safeFilePart(it.id)}_depth${ext}`);
          if (fs.existsSync(dp) && fs.statSync(dp).size > 200) {
            it.localDepthAbsPath = dp;
            it.localDepthUrl = toReviewMediaUrl(`framethrower/depth/${path.basename(dp)}`);
            break;
          }
        }
        return it;
      });
      const st = loadState();
      return {
        ok: true,
        cached: true,
        cacheId: path.basename(cacheFile, ".json"),
        library: lib,
        mode,
        query: q || hex || frameId,
        creditsCharged: 0,
        creditsRemaining: st.creditsRemaining,
        total: items.length,
        items,
      };
    } catch {}
  }

  // 2. 真实请求 FrameThrower API (POST JSON)
  const { json, creditsRemaining, creditsCharged } = await ftFetch(endpoint, { method: "POST", body: reqBody });
  const rawList = pickItemsArray(json);
  const items = rawList.map((r) => normalizeFrameItem(r, lib, dirs));
  await hydrateThumbs(items, dirs, 6);

  const actualCost = typeof creditsCharged === "number" ? creditsCharged : estCost;
  const st = recordApiLedger({
    endpoint,
    summary: `[${lib}/${mode}] ${q || hex || frameId} (${items.length}张)`,
    creditsCharged: actualCost,
    creditsRemaining,
    cached: false,
  });

  const savedDoc = {
    cacheId: path.basename(cacheFile, ".json"),
    savedAt: new Date().toISOString(),
    library: lib,
    mode,
    endpoint,
    reqBody,
    query: q || hex || frameId,
    creditsCharged: actualCost,
    items,
  };
  fs.writeFileSync(cacheFile, JSON.stringify(savedDoc, null, 2), "utf8");

  return {
    ok: true,
    cached: false,
    cacheId: savedDoc.cacheId,
    library: lib,
    mode,
    query: savedDoc.query,
    creditsCharged: actualCost,
    creditsRemaining: st.creditsRemaining,
    total: items.length,
    items,
  };
}

/**
 * 动画连镜序列提取：默认 before=2, after=2 (5帧=5积分), clips=false（按需才拉 MP4）
 */
export async function getAnimationSequence({ frameId, before = 2, after = 2, clips = false, refresh = false }) {
  const id = String(frameId || "").trim();
  if (!id) throw new Error("缺少动画帧 frameId");
  const b = Math.max(0, Math.min(5, Number(before)));
  const a = Math.max(0, Math.min(5, Number(after)));
  const withClips = Boolean(clips);

  const dirs = getCacheDirs();
  const cacheHash = sha1(JSON.stringify({ id, b, a, withClips }));
  const cacheFile = path.join(dirs.queries, `anim_seq_${safeFilePart(id)}_${cacheHash}.json`);

  if (!refresh && fs.existsSync(cacheFile)) {
    try {
      const cachedDoc = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      const st = loadState();
      return {
        ok: true,
        cached: true,
        frameId: id,
        creditsCharged: 0,
        creditsRemaining: st.creditsRemaining,
        frames: cachedDoc.frames || [],
        runUrl: cachedDoc.localRunUrl || cachedDoc.runUrl || "",
        localRunUrl: cachedDoc.localRunUrl || "",
      };
    } catch {}
  }

  const params = { before: b, after: a };
  if (withClips) params.clips = "true";
  const endpoint = `/animation/frames/${encodeURIComponent(id)}/sequence`;
  const { json, creditsRemaining, creditsCharged } = await ftFetch(endpoint, { method: "GET", params });
  const rawList = pickItemsArray(json);
  const frames = rawList.map((r) => normalizeFrameItem(r, "animation", dirs));
  await hydrateThumbs(frames, dirs, 6);

  let localRunUrl = "";
  const runUrl = json?.run_url || "";
  if (withClips && runUrl) {
    const cachedRun = await cacheRemoteFile(runUrl, dirs.clips, `anim_run_${id}_${b}_${a}`, ".mp4");
    if (cachedRun) localRunUrl = toReviewMediaUrl(`framethrower/clips/${cachedRun.fileName}`);
  }
  if (withClips) {
    for (const f of frames) {
      if (f.clipUrl) {
        const cachedClip = await cacheRemoteFile(f.clipUrl, dirs.clips, `anim_clip_${f.id}`, ".mp4");
        if (cachedClip) f.localClipUrl = toReviewMediaUrl(`framethrower/clips/${cachedClip.fileName}`);
      }
    }
  }

  const estCost = frames.length * CREDIT_PRICES.animation_sequence_per_frame + (withClips ? 1 : 0);
  const actualCost = typeof creditsCharged === "number" ? creditsCharged : estCost;
  const st = recordApiLedger({
    endpoint,
    summary: `[动画连帧] #${id} (${frames.length}帧${withClips ? "+MP4" : ""})`,
    creditsCharged: actualCost,
    creditsRemaining,
    cached: false,
  });

  const savedDoc = {
    savedAt: new Date().toISOString(),
    frameId: id,
    before: b,
    after: a,
    clips: withClips,
    frames,
    runUrl,
    localRunUrl,
  };
  fs.writeFileSync(cacheFile, JSON.stringify(savedDoc, null, 2), "utf8");

  return {
    ok: true,
    cached: false,
    frameId: id,
    creditsCharged: actualCost,
    creditsRemaining: st.creditsRemaining,
    frames,
    runUrl: localRunUrl || runUrl,
    localRunUrl,
  };
}

/**
 * 手动按需获取黑白 Depth 深度图（2 积分；绝对禁止 full/large 原图）
 */
export async function fetchDepthMap({ frameId }) {
  const id = String(frameId || "").trim();
  if (!id) throw new Error("缺少电影帧 frameId");
  const dirs = getCacheDirs();

  // 先查永久本地缓存
  for (const ext of [".png", ".webp", ".jpg"]) {
    const existing = path.join(dirs.depth, `${safeFilePart(id)}_depth${ext}`);
    if (fs.existsSync(existing) && fs.statSync(existing).size > 200) {
      const st = loadState();
      return {
        ok: true,
        cached: true,
        frameId: id,
        creditsCharged: 0,
        creditsRemaining: st.creditsRemaining,
        localDepthUrl: toReviewMediaUrl(`framethrower/depth/${path.basename(existing)}`),
        absPath: existing,
      };
    }
  }

  const endpoint = `/frames/${encodeURIComponent(id)}/image`;
  const res = await ftFetch(endpoint, { method: "GET", params: { size: "depth" }, expectBinary: true });

  let savedAbs = "";
  let fileName = "";
  if (res.buffer && res.buffer.length > 200) {
    const ext = inferExtFromContentType(res.contentType, ".png");
    fileName = `${safeFilePart(id)}_depth${ext}`;
    savedAbs = path.join(dirs.depth, fileName);
    fs.writeFileSync(savedAbs, res.buffer);
  } else if (res.json) {
    const remoteUrl = res.json.url || res.json.image_url || res.json.depth_url || "";
    if (!remoteUrl) throw new Error("Depth 接口未返回有效图片或下载链接");
    const dl = await cacheRemoteFile(remoteUrl, dirs.depth, `${safeFilePart(id)}_depth`, ".png");
    if (!dl) throw new Error("Depth 深度图下载缓存失败");
    savedAbs = dl.absPath;
    fileName = dl.fileName;
  } else {
    throw new Error("Depth 深度图返回为空");
  }

  const actualCost = typeof res.creditsCharged === "number" ? res.creditsCharged : CREDIT_PRICES.film_depth;
  const st = recordApiLedger({
    endpoint: `${endpoint}?size=depth`,
    summary: `[Depth深度图] 帧 #${id}`,
    creditsCharged: actualCost,
    creditsRemaining: res.creditsRemaining,
    cached: false,
  });

  return {
    ok: true,
    cached: false,
    frameId: id,
    creditsCharged: actualCost,
    creditsRemaining: st.creditsRemaining,
    localDepthUrl: toReviewMediaUrl(`framethrower/depth/${fileName}`),
    absPath: savedAbs,
  };
}

/**
 * 列出当前工作区已缓存的所有历史查询（0 积分反复回看）
 */
export function listCachedQueries(limit = 20) {
  const dirs = getCacheDirs();
  const files = fs
    .readdirSync(dirs.queries)
    .filter((f) => f.endsWith(".json") && !f.startsWith("anim_seq_"))
    .map((f) => {
      const full = path.join(dirs.queries, f);
      try {
        const doc = JSON.parse(fs.readFileSync(full, "utf8"));
        return {
          cacheId: doc.cacheId || path.basename(f, ".json"),
          savedAt: doc.savedAt || fs.statSync(full).mtime.toISOString(),
          library: doc.library || "film",
          mode: doc.mode || "text",
          query: doc.query || "",
          total: Array.isArray(doc.items) ? doc.items.length : 0,
          previewUrl: doc.items?.[0]?.localThumbUrl || "",
          items: doc.items || [],
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)))
    .slice(0, limit);
  return files;
}

/**
 * 绑定参考帧到当前剧目 / 段落 / 封面，并同步写入 active_marks.json 供 AI 直接读取
 */
export function listBindings({ dramaId = "", videoId = "" } = {}) {
  const dirs = getCacheDirs();
  let list = [];
  if (fs.existsSync(dirs.bindingsFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(dirs.bindingsFile, "utf8"));
      if (Array.isArray(raw?.bindings)) list = raw.bindings;
    } catch {}
  }
  return list.filter((b) => {
    if (dramaId && b.dramaId && b.dramaId !== dramaId) return false;
    if (videoId && b.videoId && b.videoId !== videoId) return false;
    return true;
  });
}

function syncBindingsToActiveMarks(dirs, allBindings) {
  try {
    const amFile = dirs.ws.activeMarksFile;
    let cur = {};
    if (fs.existsSync(amFile)) {
      cur = JSON.parse(fs.readFileSync(amFile, "utf8"));
    }
    cur.framethrowerRefs = allBindings.slice(0, 60);
    cur.framethrowerUpdatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(amFile), { recursive: true });
    fs.writeFileSync(amFile, JSON.stringify(cur, null, 2), "utf8");
  } catch {}
}

export function saveBinding(payload = {}) {
  const dirs = getCacheDirs();
  const existing = listBindings();
  const entry = {
    bindId: payload.bindId || `ft_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
    createdAt: new Date().toISOString(),
    dramaId: String(payload.dramaId || ""),
    docName: String(payload.docName || ""),
    videoId: String(payload.videoId || ""),
    segLabel: String(payload.segLabel || "全剧/封面参考"),
    usage: String(payload.usage || "构图与布光参考"),
    note: String(payload.note || ""),
    frame: {
      id: String(payload.frame?.id || ""),
      library: String(payload.frame?.library || "film"),
      title: String(payload.frame?.title || ""),
      year: payload.frame?.year || "",
      director: payload.frame?.director || "",
      description: String(payload.frame?.description || ""),
      palette: Array.isArray(payload.frame?.palette) ? payload.frame.palette : [],
      craftTags: Array.isArray(payload.frame?.craftTags) ? payload.frame.craftTags : [],
      localThumbUrl: String(payload.frame?.localThumbUrl || ""),
      localThumbAbsPath: String(payload.frame?.localThumbAbsPath || ""),
      localDepthUrl: String(payload.frame?.localDepthUrl || ""),
      localDepthAbsPath: String(payload.frame?.localDepthAbsPath || ""),
      sequenceThumbs: Array.isArray(payload.frame?.sequenceThumbs) ? payload.frame.sequenceThumbs : [],
      localRunUrl: String(payload.frame?.localRunUrl || ""),
    },
  };
  const next = [entry, ...existing.filter((x) => x.bindId !== entry.bindId)];
  fs.writeFileSync(dirs.bindingsFile, JSON.stringify({ updatedAt: new Date().toISOString(), bindings: next }, null, 2), "utf8");
  syncBindingsToActiveMarks(dirs, next);
  return entry;
}

export function deleteBinding(bindId) {
  const dirs = getCacheDirs();
  const existing = listBindings();
  const next = existing.filter((x) => x.bindId !== bindId);
  fs.writeFileSync(dirs.bindingsFile, JSON.stringify({ updatedAt: new Date().toISOString(), bindings: next }, null, 2), "utf8");
  syncBindingsToActiveMarks(dirs, next);
  return { ok: true, remaining: next.length };
}

// === CLI 入口（供 Antigravity 对话直接调用，与审片台共享同一份本地缓存与积分账本） ===
async function runCli() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "status";
  const getArg = (flag, fallback = "") => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
  };
  const hasFlag = (flag) => args.includes(flag);

  const wsId = getArg("--ws", "default");
  const customRoot = getArg("--workspace-dir", "");
  let wsCtx = null;
  if (customRoot) {
    wsCtx = buildWorkspacePaths({ id: path.basename(customRoot), name: path.basename(customRoot), root: customRoot }, { ensureDirs: true });
  } else {
    wsCtx = buildWorkspacePaths(resolveWorkspaceEntry(wsId), { ensureDirs: true });
  }

  // 临时覆盖 getCacheDirs 所读 workspace
  const { runWithWorkspace } = await import("./workspace_context.mjs");
  const runInCtx = (fn) => (customRoot ? fn() : runWithWorkspace(wsCtx.id, fn));

  if (cmd === "status") {
    const out = await runInCtx(() => getStatus({ liveCheck: hasFlag("--live") }));
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === "search") {
    const out = await runInCtx(() =>
      searchLibrary({
        library: getArg("--lib", "film"),
        mode: getArg("--mode", "text"),
        q: getArg("--q", ""),
        hex: getArg("--hex", ""),
        frameId: getArg("--id", ""),
        limit: Number(getArg("--limit", "24")),
        lighting: getArg("--lighting", ""),
        shot_size: getArg("--shot-size", ""),
        mood: getArg("--mood", ""),
        refresh: hasFlag("--refresh"),
      })
    );
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === "sequence") {
    const out = await runInCtx(() =>
      getAnimationSequence({
        frameId: getArg("--id", ""),
        before: Number(getArg("--before", "2")),
        after: Number(getArg("--after", "2")),
        clips: hasFlag("--clips"),
        refresh: hasFlag("--refresh"),
      })
    );
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === "depth") {
    const out = await runInCtx(() => fetchDepthMap({ frameId: getArg("--id", "") }));
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.error("用法: node tools/framethrower_client.mjs [status|search|sequence|depth] [--lib film|animation|commercial] [--q ...] [--ws ...]");
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((err) => {
    console.error("❌ FrameThrower CLI 错误:", err?.message || err);
    process.exit(1);
  });
}
