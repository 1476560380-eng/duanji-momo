#!/usr/bin/env node
/**
 * 导演审片台 v2.2 · 路线 3（漫剧/短剧精改）底层引擎
 * - 01_原著小说/ UTF-8/GBK 兼容分章轻量索引 (_novel_index.json)
 * - 05_审片复盘/episode_map.json 非单调多对多事件水位映射 + 溢出 3 选 1 消解
 * - 05_审片复盘/adaptation_ledger.md 跨集改编变动账本
 * - 05_审片复盘/source_transcripts/ 原片台词时间轴（支持外挂 .srt + FFmpeg 抽轻音轨 + 本机 gemini CLI 看片听音 + Antigravity 直连回写）
 * - 跨项目可复用「常用技法/打斗参考库」+ 3 预设 / 4 维 / 画风隔离墙配置
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { TOOL_ROOT, getWs } from "./workspace_context.mjs";

const FFMPEG_BIN = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"].find((p) =>
  p === "ffmpeg" ? true : fs.existsSync(p)
);
const GEMINI_CLI_BIN = [
  (process.env.GEMINI_CLI_BIN || "").trim(),
  path.join(os.homedir(), ".npm-global", "bin", "gemini"),
  path.join(os.homedir(), ".local", "bin", "gemini"),
  "/opt/homebrew/bin/gemini",
  "/usr/local/bin/gemini",
  "gemini",
].filter(Boolean).find((p) => (p === "gemini" ? true : fs.existsSync(p)));

export const TECHNIQUE_PRESETS = {
  fight_action: {
    id: "fight_action",
    label: "打斗/动作戏",
    blocking: ["攻防走位节奏", "一镜到底调度", "近身压迫站位"],
    camera: ["手持贴身跟拍", "低角度仰拍压迫", "甩镜转场"],
    time: ["动作接切点(Action Cut)", "发力前微停顿+撞击升格"],
    vfx: ["气浪尘土物理冲击", "冷硬刀光/火花点缀"],
    vfxMode: "practical_realism",
    forbid: ["严禁照搬原片人物服装与脸型", "严禁抄袭原片台词与台词梗", "严禁照搬原片具体场景陈设"],
  },
  emotion_pressure: {
    id: "emotion_pressure",
    label: "情绪/压迫感",
    blocking: ["步步紧逼压迫走位", "高低位视线压制", "留白停顿呼吸"],
    camera: ["缓慢推镜逼近微表情", "双人过肩移焦(Rack Focus)", "侧逆光轮廓特写"],
    time: ["反应镜延后 0.6s 憋劲", "声画先行(J/L-Cut)"],
    vfx: ["极克制空气微尘与冷暖光晕"],
    vfxMode: "practical_realism",
    forbid: ["严禁照搬原片人物服装与脸型", "严禁抄袭原片台词", "严禁廉价卡通情绪特效"],
  },
  vfx_transition: {
    id: "vfx_transition",
    label: "炫酷转场/特效",
    blocking: ["前景遮挡穿镜走位", "主体同构衔接"],
    camera: ["匹配剪辑(Match Cut)", "遮挡擦除(Wipe Cut)", "高速推拉变焦"],
    time: ["卡点重鼓硬切", "局部升格慢动作"],
    vfx: ["能量/粒子/光影变形转场", "环境光线联动反射"],
    vfxMode: "stylized_vfx",
    forbid: ["严禁照搬原片人物与世界观", "严禁带入原片水印/花字/字幕"],
  },
};

export const STYLE_FIREWALL_RULES = {
  comic_to_live: {
    id: "comic_to_live",
    label: "漫剧/2D → 真人高定写实（画风隔离墙）",
    stripTerms: ["二次元", "动漫感", "漫画分格", "速度线", "Q版", "对话框", "线稿", "网点纸", "卡通夸张汗滴", "CG塑料脸"],
    enforcePrefix: "严格执行本剧真人电影实拍画风与纯中文资产卡，原片仅提取镜头构图、调度走位与剪辑节拍，严禁带入任何二维漫感/动画渲染词。",
  },
  live_to_live: {
    id: "live_to_live",
    label: "真人短剧 → 真人高定升级",
    stripTerms: ["廉价影楼光", "网红过度磨皮", "平台花字", "硬字幕水印"],
    enforcePrefix: "保留原片有效叙事节拍，全面升级为电影级大光圈实拍光影、细腻肤质与本剧锁定的纯中文资产卡。",
  },
  comic_to_comic: {
    id: "comic_to_comic",
    label: "漫剧 → 精品漫剧升级",
    stripTerms: ["廉价PPT平移", "崩坏透视", "硬字幕水印"],
    enforcePrefix: "保留动态漫表现张力，全面提升镜头动势、光影层次与本剧锁定角色设定一致性。",
  },
};

function nowIso() {
  return new Date().toISOString();
}

function getNovelDir() {
  const ws = getWs();
  const dir = path.join(ws.root, "01_原著小说");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getTranscriptsDir() {
  const ws = getWs();
  const dir = path.join(ws.reviewDir, "source_transcripts");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getEpisodeMapPath() {
  return path.join(getWs().reviewDir, "episode_map.json");
}

function getLedgerPath() {
  return path.join(getWs().reviewDir, "adaptation_ledger.md");
}

function getTechniqueLibPath() {
  return path.join(TOOL_ROOT, "05_审片复盘", "technique_library.json");
}

/**
 * Smart UTF-8 / GB18030 text decoder for Chinese novels
 */
export function decodeChineseTextBuffer(buf) {
  const utf8 = buf.toString("utf8");
  const badCount = (utf8.match(/\uFFFD/g) || []).length;
  if (badCount === 0 || badCount < Math.min(8, utf8.length * 0.002)) {
    return { text: utf8.replace(/^\uFEFF/, ""), encoding: "utf-8" };
  }
  try {
    const dec = new TextDecoder("gb18030");
    const gbk = dec.decode(buf);
    return { text: gbk.replace(/^\uFEFF/, ""), encoding: "gb18030" };
  } catch {
    return { text: utf8.replace(/^\uFEFF/, ""), encoding: "utf-8-fallback" };
  }
}

function extractSimpleKeywords(text) {
  const cleaned = String(text || "").replace(/[“”"'《》【】（）()\s，。！？、：；…—\-]+/g, " ");
  const freq = new Map();
  const tokens = cleaned.match(/[\u4e00-\u9fa5]{2,4}/g) || [];
  const stop = new Set(["什么", "怎么", "自己", "没有", "一个", "不是", "这个", "那个", "他们", "我们", "你们", "可是", "但是", "因为", "所以", "已经", "知道", "觉得", "看着", "说道", "突然", "时候", "现在", "这样", "那样", "这里", "那里", "如果", "虽然", "还是", "就是", "一下", "一点", "声音", "眼神", "转身"]);
  for (const t of tokens) {
    if (stop.has(t)) continue;
    freq.set(t, (freq.get(t) || 0) + 1);
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([w]) => w);
}

function listNovelSourceFiles() {
  const ws = getWs();
  const novelDir = getNovelDir();
  const isNovelCandidate = (f) =>
    /\.(txt|md|markdown)$/i.test(f) &&
    !f.startsWith(".") &&
    !f.startsWith("_") &&
    !/^(readme|changelog|license|claude|agents)\./i.test(f) &&
    !/原著情报卡|宏观图谱|全书图谱|审片|复盘|大纲|分镜|提示词/.test(f);

  const inSubdir = fs.existsSync(novelDir)
    ? fs
        .readdirSync(novelDir)
        .filter(isNovelCandidate)
        .sort()
        .map((f) => ({ file: f, fullPath: path.join(novelDir, f), source: "01_原著小说" }))
    : [];

  if (inSubdir.length) return inSubdir;

  // Fallback: discover full-novel .txt files placed directly at workspace root (e.g., *合稿.txt)
  if (fs.existsSync(ws.root)) {
    const rootFiles = fs
      .readdirSync(ws.root)
      .filter((f) => /\.txt$/i.test(f) && isNovelCandidate(f))
      .map((f) => {
        const fullPath = path.join(ws.root, f);
        let size = 0;
        try {
          const st = fs.statSync(fullPath);
          if (!st.isFile()) return null;
          size = st.size;
        } catch {
          return null;
        }
        return { file: f, fullPath, source: "workspace_root", size };
      })
      .filter((x) => x && x.size > 1000)
      .sort((a, b) => b.size - a.size);
    if (rootFiles.length) return rootFiles.map(({ file, fullPath, source }) => ({ file, fullPath, source }));
  }

  return [];
}

function parseChineseChapterNumber(raw) {
  const s = String(raw || "").trim();
  if (/^\d+$/.test(s)) return Number(s);
  const map = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const unit = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let num = 0;
  for (const ch of s) {
    if (map[ch] !== undefined) {
      num = map[ch];
    } else if (unit[ch]) {
      if (num === 0 && ch === "十") num = 1;
      total += num * unit[ch];
      num = 0;
    }
  }
  total += num;
  return total > 0 ? total : null;
}

/**
 * Scan 01_原著小说/ (or fallback workspace root .txt) and build lightweight _novel_index.json
 */
export function indexNovelDirectory() {
  const novelDir = getNovelDir();
  const sources = listNovelSourceFiles();

  const chapters = [];
  const fileSummaries = [];
  let globalIdx = 0;

  for (const src of sources) {
    const fname = src.file;
    const full = src.fullPath;
    const buf = fs.readFileSync(full);
    const { text, encoding } = decodeChineseTextBuffer(buf);
    const headingRe = /^(?:##?\s*)?(第\s*([零〇一二三四五六七八九十百千万两0-9]+)\s*[章回节][^\n]{0,60}|Chapter\s*(\d+)[^\n]{0,60})/gim;
    const matches = [...text.matchAll(headingRe)];

    fileSummaries.push({
      file: fname,
      fullPath: full,
      source: src.source,
      encoding,
      charCount: text.length,
      chapterMatches: matches.length,
    });

    if (matches.length >= 1) {
      for (let i = 0; i < matches.length; i++) {
        const start = matches[i].index;
        const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
        const chunk = text.slice(start, end).trim();
        const titleLine = matches[i][1].trim().replace(/\s+/g, " ");
        const bodyOnly = chunk.slice(matches[i][0].length).trim();
        const rawNum = parseChineseChapterNumber(matches[i][2] || matches[i][3]);
        globalIdx += 1;
        chapters.push({
          chapterNo: globalIdx,
          rawChapterNum: rawNum || globalIdx,
          title: titleLine,
          file: fname,
          fullPath: full,
          charCount: bodyOnly.length,
          startOffset: start,
          endOffset: end,
          summary: bodyOnly.replace(/\s+/g, " ").slice(0, 120),
          keywords: extractSimpleKeywords(bodyOnly.slice(0, 1500)),
        });
      }
    } else if (text.trim().length > 0) {
      // Split long unheaded text into ~2500-char virtual chapters
      const step = 2500;
      for (let pos = 0; pos < text.length; pos += step) {
        const end = Math.min(text.length, pos + step);
        const chunk = text.slice(pos, end).trim();
        if (!chunk) continue;
        globalIdx += 1;
        chapters.push({
          chapterNo: globalIdx,
          rawChapterNum: globalIdx,
          title: `${fname.replace(/\.[^.]+$/, "")} · 第${globalIdx}节`,
          file: fname,
          fullPath: full,
          charCount: chunk.length,
          startOffset: pos,
          endOffset: end,
          summary: chunk.replace(/\s+/g, " ").slice(0, 120),
          keywords: extractSimpleKeywords(chunk.slice(0, 1500)),
        });
      }
    }
  }

  const indexData = {
    version: 2,
    indexedAt: nowIso(),
    novelDir,
    files: fileSummaries,
    totalChapters: chapters.length,
    totalChars: fileSummaries.reduce((a, f) => a + f.charCount, 0),
    chapters,
  };
  fs.writeFileSync(path.join(novelDir, "_novel_index.json"), JSON.stringify(indexData, null, 2), "utf8");
  return indexData;
}

export function getNovelStatus({ autoIndex = true } = {}) {
  const novelDir = getNovelDir();
  const idxFile = path.join(novelDir, "_novel_index.json");
  const sources = listNovelSourceFiles();

  if (!sources.length) {
    return {
      mounted: false,
      novelDir,
      files: [],
      totalChapters: 0,
      totalChars: 0,
      chapters: [],
    };
  }

  let needReindex = !fs.existsSync(idxFile);
  let cached = null;
  if (!needReindex) {
    try {
      cached = JSON.parse(fs.readFileSync(idxFile, "utf8"));
      if ((cached.version || 1) < 2) needReindex = true;
      const idxMtime = fs.statSync(idxFile).mtimeMs;
      const cachedPaths = (cached.files || []).map((f) => f.fullPath || path.join(novelDir, f.file)).sort().join("|");
      const curPaths = sources.map((s) => s.fullPath).sort().join("|");
      if (cachedPaths !== curPaths) needReindex = true;
      for (const s of sources) {
        if (fs.statSync(s.fullPath).mtimeMs > idxMtime) {
          needReindex = true;
          break;
        }
      }
    } catch {
      needReindex = true;
    }
  }

  let data;
  if (needReindex && autoIndex) {
    data = indexNovelDirectory();
  } else if (cached) {
    data = cached;
  } else if (fs.existsSync(idxFile)) {
    data = JSON.parse(fs.readFileSync(idxFile, "utf8"));
  } else {
    data = { files: [], totalChapters: 0, totalChars: 0, chapters: [] };
  }

  return {
    mounted: (data.files || []).length > 0,
    ...data,
  };
}

export function saveUploadedNovelFile(filename, buffer) {
  const novelDir = getNovelDir();
  const cleanName = path.basename(String(filename || "原著小说.txt")).replace(/[<>:"/\\|?*]/g, "_");
  const dst = path.join(novelDir, cleanName);
  fs.writeFileSync(dst, buffer);
  const idx = indexNovelDirectory();
  return { ok: true, file: cleanName, path: dst, index: idx };
}

export function readNovelChapterText(chapterNo) {
  const status = getNovelStatus({ autoIndex: true });
  const ch = (status.chapters || []).find((c) => Number(c.chapterNo) === Number(chapterNo));
  if (!ch) return null;
  const full = ch.fullPath && fs.existsSync(ch.fullPath) ? ch.fullPath : path.join(getNovelDir(), ch.file);
  if (!fs.existsSync(full)) return null;
  const { text } = decodeChineseTextBuffer(fs.readFileSync(full));
  return {
    ...ch,
    content: text.slice(ch.startOffset, ch.endOffset).trim(),
  };
}

/**
 * Rolling Episode Watermark & Non-Monotonic Event Map (episode_map.json)
 */
export function loadEpisodeMap() {
  const p = getEpisodeMapPath();
  let map = {
    version: 1,
    updatedAt: nowIso(),
    episodes: [],
    overflowQueue: [],
  };
  if (fs.existsSync(p)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      if (parsed && typeof parsed === "object") {
        map = {
          version: 1,
          updatedAt: parsed.updatedAt || nowIso(),
          episodes: Array.isArray(parsed.episodes) ? parsed.episodes : [],
          overflowQueue: Array.isArray(parsed.overflowQueue) ? parsed.overflowQueue : [],
        };
      }
    } catch {}
  }
  return decorateEpisodeMap(map);
}

function decorateEpisodeMap(map) {
  // Compute main watermark strictly ignoring flashback / original scenes
  let mainWatermarkChapter = 0;
  for (const ep of map.episodes || []) {
    for (const tag of ep.chapterTags || []) {
      const scope = String(tag.scope || "full");
      if (scope === "flashback" || scope === "original") continue;
      const chNum = Number(tag.chapter || 0);
      if (Number.isFinite(chNum) && chNum > mainWatermarkChapter) {
        mainWatermarkChapter = chNum;
      }
    }
  }
  const pendingOverflows = (map.overflowQueue || []).filter((o) => o && o.status !== "resolved");
  return {
    ...map,
    mainWatermarkChapter,
    pendingOverflowCount: pendingOverflows.length,
    pendingOverflows,
  };
}

export function saveEpisodeMap(map) {
  const p = getEpisodeMapPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const clean = {
    version: 1,
    updatedAt: nowIso(),
    episodes: Array.isArray(map.episodes) ? map.episodes : [],
    overflowQueue: Array.isArray(map.overflowQueue) ? map.overflowQueue : [],
  };
  clean.episodes.sort((a, b) => Number(a.newEp || 0) - Number(b.newEp || 0));
  fs.writeFileSync(p, JSON.stringify(clean, null, 2), "utf8");
  return decorateEpisodeMap(clean);
}

export function upsertEpisodeMapping(entry) {
  const map = loadEpisodeMap();
  const newEp = Math.max(1, Number(entry?.newEp || 1));
  const idx = map.episodes.findIndex((e) => Number(e.newEp) === newEp);
  const existing = idx >= 0 ? map.episodes[idx] : {};
  const merged = {
    newEp,
    origEp: entry?.origEp !== undefined ? Number(entry.origEp) : existing.origEp ?? newEp,
    title: String(entry?.title ?? existing.title ?? `第${String(newEp).padStart(2, "0")}集`),
    status: String(entry?.status ?? existing.status ?? "draft"), // draft | reviewed | locked | exported
    origDurationSec: Number(entry?.origDurationSec ?? existing.origDurationSec ?? 0),
    newDurationSec: Number(entry?.newDurationSec ?? existing.newDurationSec ?? 0),
    chapterTags: Array.isArray(entry?.chapterTags) ? entry.chapterTags : existing.chapterTags || [],
    overflowSummary: String(entry?.overflowSummary ?? existing.overflowSummary ?? ""),
    overflowStrategy: String(entry?.overflowStrategy ?? existing.overflowStrategy ?? ""),
    updatedAt: nowIso(),
  };
  if (idx >= 0) map.episodes[idx] = merged;
  else map.episodes.push(merged);

  // If caller reported an overflow summary and not yet resolved, register into overflowQueue
  if (merged.overflowSummary && !merged.overflowStrategy) {
    const existingOv = map.overflowQueue.find((o) => Number(o.sourceNewEp) === newEp && o.status !== "resolved");
    if (!existingOv) {
      map.overflowQueue.push({
        id: `ov_${newEp}_${Date.now().toString(36)}`,
        sourceNewEp: newEp,
        targetNewEp: newEp + 1,
        summary: merged.overflowSummary,
        status: "pending",
        createdAt: nowIso(),
      });
    } else {
      existingOv.summary = merged.overflowSummary;
    }
  }
  return saveEpisodeMap(map);
}

export function resolveEpisodeOverflow({ overflowId, sourceNewEp, strategy }) {
  const map = loadEpisodeMap();
  const ov = (map.overflowQueue || []).find(
    (o) => (overflowId && o.id === overflowId) || (sourceNewEp && Number(o.sourceNewEp) === Number(sourceNewEp) && o.status !== "resolved")
  );
  const epNo = Number(ov?.sourceNewEp || sourceNewEp || 1);
  const ep = map.episodes.find((e) => Number(e.newEp) === epNo);

  if (strategy === "absorb") {
    // Strategy A: push overflow to next episode opening, mark symmetry restored after next ep
    const nextNo = epNo + 1;
    let nextEp = map.episodes.find((e) => Number(e.newEp) === nextNo);
    if (!nextEp) {
      nextEp = {
        newEp: nextNo,
        origEp: (ep?.origEp || epNo) + 1,
        title: `第${String(nextNo).padStart(2, "0")}集（吸收上集溢出并抹平）`,
        status: "planned",
        origDurationSec: 0,
        newDurationSec: 0,
        chapterTags: [{ chapter: 0, scope: "part", note: `承接第${epNo}集溢出：${ov?.summary || "顺延高能段"}，并砍原第${nextNo}集等量注水` }],
        overflowSummary: "",
        overflowStrategy: "absorbed_from_prev",
        updatedAt: nowIso(),
      };
      map.episodes.push(nextEp);
    } else {
      nextEp.chapterTags = [
        { chapter: 0, scope: "part", note: `承接第${epNo}集溢出：${ov?.summary || "顺延高能段"}（本集删水抹平）` },
        ...(nextEp.chapterTags || []),
      ];
      nextEp.updatedAt = nowIso();
    }
    if (ep) ep.overflowStrategy = "absorb";
  } else if (strategy === "split_ep") {
    // Strategy B: insert new standalone episode, shift all subsequent newEp +1 while keeping origEp intact
    for (const item of map.episodes) {
      if (Number(item.newEp) > epNo) {
        item.newEp = Number(item.newEp) + 1;
      }
    }
    map.episodes.push({
      newEp: epNo + 1,
      origEp: ep?.origEp || epNo,
      title: `第${String(epNo + 1).padStart(2, "0")}集（独立加集 · 承接第${epNo}集扩写）`,
      status: "planned",
      origDurationSec: 0,
      newDurationSec: 0,
      chapterTags: [{ chapter: 0, scope: "part", note: `独立加集承接：${ov?.summary || "高能扩写段落"}` }],
      overflowSummary: "",
      overflowStrategy: "split_ep_child",
      updatedAt: nowIso(),
    });
    if (ep) ep.overflowStrategy = "split_ep";
  } else if (strategy === "trim") {
    // Strategy C: keep 1:1 alignment by trimming filler in current ep
    if (ep) {
      ep.overflowStrategy = "trim";
      ep.overflowSummary = "";
    }
  }

  if (ov) {
    ov.status = "resolved";
    ov.strategy = strategy;
    ov.resolvedAt = nowIso();
  }
  return saveEpisodeMap(map);
}

/**
 * Cross-episode Adaptation Ledger (05_审片复盘/adaptation_ledger.md)
 */
export function loadAdaptationLedger() {
  const p = getLedgerPath();
  if (!fs.existsSync(p)) return { path: p, content: "" };
  return { path: p, content: fs.readFileSync(p, "utf8") };
}

export function appendAdaptationLedgerEntry({ episodeNo, title, foreshadowAdded, castOrOrderChanged, trimmedLines }) {
  const p = getLedgerPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  let prev = fs.existsSync(p)
    ? fs.readFileSync(p, "utf8")
    : `# 全剧跨集改编变动账本（AI 后续集数自动读取防穿帮）\n\n`;
  const block = [
    `## 第 ${String(episodeNo || 1).padStart(2, "0")} 集 · ${title || "未命名"} (${nowIso().slice(0, 16).replace("T", " ")})`,
    `- **补回原著伏笔**：${foreshadowAdded || "无"}`,
    `- **人设/出场顺序调整**：${castOrOrderChanged || "无"}`,
    `- **删减/合并段落**：${trimmedLines || "无"}`,
    ``,
  ].join("\n");
  fs.writeFileSync(p, `${prev.trimEnd()}\n\n${block}\n`, "utf8");
  return { ok: true, path: p, content: fs.readFileSync(p, "utf8") };
}

/**
 * Source Transcripts: SRT parser + FFmpeg lightweight audio extraction + Local Gemini CLI multimodal watch
 */
export function getClipTranscript(clipId) {
  const p = path.join(getTranscriptsDir(), `${String(clipId || "clip").replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function saveClipTranscript(clipId, data) {
  const safe = String(clipId || "clip").replace(/[^a-zA-Z0-9_.-]/g, "_");
  const p = path.join(getTranscriptsDir(), `${safe}.json`);
  const payload = {
    clipId: safe,
    updatedAt: nowIso(),
    engine: data?.engine || "manual",
    sourceKind: data?.sourceKind || "live",
    chapterHints: Array.isArray(data?.chapterHints) ? data.chapterHints : [],
    pacingDiagnosis: String(data?.pacingDiagnosis || ""),
    lines: Array.isArray(data?.lines) ? data.lines : [],
    audioRelPath: data?.audioRelPath || "",
  };
  fs.writeFileSync(p, JSON.stringify(payload, null, 2), "utf8");
  return payload;
}

function parseSrtTimeToSec(tc) {
  const m = String(tc || "").trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

export function importSrtTranscript(clipId, rawText) {
  const text = String(rawText || "").replace(/\r\n/g, "\n").trim();
  const blocks = text.split(/\n{2,}/);
  const lines = [];
  for (const b of blocks) {
    const rows = b.split("\n").map((r) => r.trim()).filter(Boolean);
    const tcIdx = rows.findIndex((r) => r.includes("-->"));
    if (tcIdx >= 0) {
      const [sStr, eStr] = rows[tcIdx].split("-->");
      const content = rows.slice(tcIdx + 1).join(" ").trim();
      if (content) {
        lines.push({
          start: Number(parseSrtTimeToSec(sStr).toFixed(2)),
          end: Number(parseSrtTimeToSec(eStr).toFixed(2)),
          speaker: "",
          tone: "",
          text: content,
        });
      }
    }
  }
  if (!lines.length && text) {
    // Plain text fallback
    text.split("\n").map((l) => l.trim()).filter(Boolean).forEach((l, i) => {
      lines.push({ start: i * 3, end: (i + 1) * 3, speaker: "", tone: "", text: l });
    });
  }
  return saveClipTranscript(clipId, { engine: "srt_import", lines });
}

export function extractClipAudioForAi(absVideoPath, clipId) {
  return new Promise((resolve, reject) => {
    if (!absVideoPath || !fs.existsSync(absVideoPath)) {
      return reject(new Error("原视频文件不存在"));
    }
    const safe = String(clipId || "clip").replace(/[^a-zA-Z0-9_.-]/g, "_");
    const outAudio = path.join(getTranscriptsDir(), `${safe}.mp3`);
    if (fs.existsSync(outAudio) && fs.statSync(outAudio).size > 2048) {
      return resolve({
        audioPath: outAudio,
        audioRelPath: path.relative(getWs().root, outAudio),
        cached: true,
      });
    }
    execFile(
      FFMPEG_BIN,
      ["-y", "-i", absVideoPath, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", outAudio],
      { timeout: 60000 },
      (err) => {
        if (err) return reject(new Error(`FFmpeg 抽取轻音轨失败: ${err.message}`));
        resolve({
          audioPath: outAudio,
          audioRelPath: path.relative(getWs().root, outAudio),
          cached: false,
        });
      }
    );
  });
}

/**
 * Local Gemini CLI watch-and-transcribe (0 extra API cost; graceful fallback to Antigravity)
 */
export async function runLocalGeminiCliAnalyze({ clipId, absVideoPath, cuts = [], directorNote = "", sourceKind = "live" }) {
  const audioInfo = await extractClipAudioForAi(absVideoPath, clipId);
  if (!GEMINI_CLI_BIN) {
    return {
      ok: false,
      fallback: "antigravity",
      audioRelPath: audioInfo.audioRelPath,
      error: "本机未检测到 gemini CLI，已抽好轻音轨，请直接在 Antigravity 对话窗口让我看片听词。",
    };
  }

  const novel = getNovelStatus({ autoIndex: true });
  const novelIndexSnippet = (novel.chapters || [])
    .slice(0, 60)
    .map((c) => `第${c.chapterNo}章 ${c.title}：${c.summary.slice(0, 50)}`)
    .join("\n");

  const cutsSummary = (cuts || [])
    .slice(0, 50)
    .map((c, idx) => `镜${idx + 1} (${Number(c.start || 0).toFixed(1)}s-${Number(c.end || 0).toFixed(1)}s)`)
    .join(", ");

  const prompt = [
    `你是资深短剧/漫剧执行导演。请读取音轨文件 @${audioInfo.audioPath} ，结合下方原著章节索引与切镜时间点，严格输出纯 JSON（不要 markdown 代码块外壳）：`,
    `{"chapterHints":[{"chapter":1,"scope":"full","note":"对应剧情说明"}],"pacingDiagnosis":"一句话诊断原片节奏优缺点","lines":[{"start":0.0,"end":3.2,"speaker":"角色名","tone":"语气/潜台词","text":"校对好原著人名的台词"}]}`,
    cutsSummary ? `\n【原片切镜时间点】${cutsSummary}` : "",
    directorNote ? `\n【导演口述要求】${directorNote}` : "",
    novelIndexSnippet ? `\n【原著章节目录（用于校对人名与溯源，勿编造）】\n${novelIndexSnippet}` : "",
  ].join("\n");

  return new Promise((resolve) => {
    execFile(
      GEMINI_CLI_BIN,
      ["-p", prompt, "--output-format", "text"],
      { cwd: getWs().root, timeout: 90000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          return resolve({
            ok: false,
            fallback: "antigravity",
            audioRelPath: audioInfo.audioRelPath,
            error: `本机 gemini CLI 调用未完成（${err.message || stderr || "超时/未登录"}），已抽好轻音轨并自动降级为 Antigravity 窗口接管。`,
          });
        }
        const raw = String(stdout || "").trim();
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (!jsonMatch) {
          return resolve({
            ok: false,
            fallback: "antigravity",
            audioRelPath: audioInfo.audioRelPath,
            rawPreview: raw.slice(0, 400),
            error: "gemini CLI 返回非结构化文本，已自动降级为 Antigravity 窗口精修。",
          });
        }
        try {
          const parsed = JSON.parse(jsonMatch[0]);
          const saved = saveClipTranscript(clipId, {
            engine: "gemini-cli",
            sourceKind,
            audioRelPath: audioInfo.audioRelPath,
            chapterHints: parsed.chapterHints || [],
            pacingDiagnosis: parsed.pacingDiagnosis || "",
            lines: parsed.lines || [],
          });
          resolve({ ok: true, engine: "gemini-cli", transcript: saved });
        } catch (parseErr) {
          resolve({
            ok: false,
            fallback: "antigravity",
            audioRelPath: audioInfo.audioRelPath,
            error: `JSON 解析失败（${parseErr.message}），已降级为 Antigravity 接管。`,
          });
        }
      }
    );
  });
}

/**
 * Reusable Technique / Fight Clip Library (shared across projects in TOOL_ROOT)
 */
export function listTechniqueLibrary() {
  const p = getTechniqueLibPath();
  let custom = [];
  if (fs.existsSync(p)) {
    try {
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      if (Array.isArray(raw?.items)) custom = raw.items;
    } catch {}
  }
  return {
    presets: Object.values(TECHNIQUE_PRESETS),
    firewalls: Object.values(STYLE_FIREWALL_RULES),
    items: custom,
  };
}

export function saveTechniqueLibraryItem(item) {
  const p = getTechniqueLibPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const lib = listTechniqueLibrary();
  const id = item?.id || `tech_${crypto.randomBytes(4).toString("hex")}`;
  const entry = {
    id,
    name: String(item?.name || "常用技法片段").trim(),
    presetId: String(item?.presetId || "fight_action"),
    sourceType: String(item?.sourceType || "text"), // video | text
    clipUrl: String(item?.clipUrl || ""),
    clipRelPath: String(item?.clipRelPath || ""),
    inSec: Number(item?.inSec || 0),
    outSec: Number(item?.outSec || 10),
    description: String(item?.description || ""),
    blocking: Array.isArray(item?.blocking) ? item.blocking : [],
    camera: Array.isArray(item?.camera) ? item.camera : [],
    time: Array.isArray(item?.time) ? item.time : [],
    vfx: Array.isArray(item?.vfx) ? item.vfx : [],
    vfxMode: String(item?.vfxMode || "practical_realism"),
    forbid: Array.isArray(item?.forbid) ? item.forbid : [],
    applyMode: String(item?.applyMode || "replace"), // replace | mix
    savedAt: nowIso(),
  };
  const items = [entry, ...lib.items.filter((x) => x.id !== id)].slice(0, 60);
  fs.writeFileSync(p, JSON.stringify({ updatedAt: nowIso(), items }, null, 2), "utf8");
  return entry;
}

export function deleteTechniqueLibraryItem(id) {
  const p = getTechniqueLibPath();
  const lib = listTechniqueLibrary();
  const items = lib.items.filter((x) => x.id !== id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ updatedAt: nowIso(), items }, null, 2), "utf8");
  return { ok: true, count: items.length };
}

export function getCliEngineStatus() {
  return {
    geminiCliAvailable: Boolean(GEMINI_CLI_BIN && fs.existsSync(GEMINI_CLI_BIN)),
    geminiCliPath: GEMINI_CLI_BIN || "",
    ffmpegAvailable: Boolean(FFMPEG_BIN),
  };
}

/**
 * Next-episode lightweight continuity handoff note (05_审片复盘/ep_handoff.json)
 * Never pollutes episode storyboard markdown; read silently by AI when opening next episode.
 */
function getEpHandoffPath() {
  return path.join(getWs().reviewDir, "ep_handoff.json");
}

export function loadEpisodeHandoff() {
  const p = getEpHandoffPath();
  if (!fs.existsSync(p)) return { version: 1, notes: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    return { version: 1, notes: Array.isArray(raw?.notes) ? raw.notes : [] };
  } catch {
    return { version: 1, notes: [] };
  }
}

export function saveEpisodeHandoffNote({ fromEp, endingState, openForeshadow, watermarkChapter }) {
  const p = getEpHandoffPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const data = loadEpisodeHandoff();
  const ep = Math.max(1, Number(fromEp || 1));
  const entry = {
    fromEp: ep,
    toEp: ep + 1,
    endingState: String(endingState || "").trim(),
    openForeshadow: String(openForeshadow || "").trim(),
    watermarkChapter: Number(watermarkChapter || 0),
    updatedAt: nowIso(),
  };
  data.notes = [entry, ...data.notes.filter((n) => Number(n.fromEp) !== ep)].sort((a, b) => a.fromEp - b.fromEp);
  fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
  return data;
}

/**
 * Build unified Dual-Deck Pass 2 context from active_marks.json + latest creation project
 * So Pass 2 Review automatically inherits Route 3 primary clip A, technique clips B, and shot badges.
 */
export function getDualDeckContext() {
  const ws = getWs();
  let activeMarks = null;
  if (fs.existsSync(ws.activeMarksFile)) {
    try {
      activeMarks = JSON.parse(fs.readFileSync(ws.activeMarksFile, "utf8"));
    } catch {}
  }

  let project = null;
  const creationsDir = ws.creationsDir;
  if (activeMarks?.projectId && fs.existsSync(path.join(creationsDir, `${activeMarks.projectId}.json`))) {
    try {
      project = JSON.parse(fs.readFileSync(path.join(creationsDir, `${activeMarks.projectId}.json`), "utf8"));
    } catch {}
  }
  if (!project && fs.existsSync(creationsDir)) {
    try {
      const files = fs
        .readdirSync(creationsDir)
        .filter((f) => f.endsWith(".json") && !f.startsWith("."))
        .map((f) => ({ f, m: fs.statSync(path.join(creationsDir, f)).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      if (files[0]) {
        project = JSON.parse(fs.readFileSync(path.join(creationsDir, files[0].f), "utf8"));
      }
    } catch {}
  }

  const clips = Array.isArray(project?.clips) ? project.clips : [];
  const marks = Array.isArray(project?.marks) ? project.marks : [];
  const remix = project?.remixConfig || null;
  const primaryClip = clips[0] || null;
  const primaryTranscript = primaryClip?.id ? getClipTranscript(primaryClip.id) : null;

  return {
    mode: project?.mode || activeMarks?.mode || "adapt",
    projectId: project?.id || "",
    projectTitle: project?.title || "",
    episodeNo: project?.episodeNo || 1,
    clips: clips.map((c) => ({
      id: c.id,
      label: c.label || "原短剧 A",
      name: c.name || "参考视频",
      url: c.url || "",
      duration: Number(c.duration || 0),
      cutCount: (c.cuts || []).length,
    })),
    marks: marks.map((m, idx) => ({
      index: idx + 1,
      id: m.id,
      clipId: m.clipId,
      clipLabel: m.clipLabel || "片A",
      start: Number(m.start || 0),
      end: Number(m.end || 0),
      duration: Number(m.duration || 0),
      sliceUrl: m.sliceUrl || "",
      note: m.note || "",
    })),
    techniqueOverrides: Array.isArray(remix?.techniqueOverrides) ? remix.techniqueOverrides : [],
    shotOverrides: remix?.shotOverrides || {},
    seams: remix?.seams || {},
    primaryTranscript,
    episodeMap: loadEpisodeMap(),
    handoff: loadEpisodeHandoff(),
  };
}
