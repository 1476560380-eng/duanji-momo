/**
 * 导演审片台 v2.4.6 · 第 0 步「📖 小说原著」专房后端引擎
 * - 零配置自动发现原著（01_原著小说/ 优先，自动兼容项目根目录合稿 .txt）
 * - 内存按文件 mtime 缓存解码全文，555 章合稿秒级搜索 & 毫秒级按章分页读取
 * - 自动扫描 02_拆段大纲/*.md 建立「剧集 ↔ 原著章节」映射、人物库与原著×剧本对照
 * - 持久化：01_原著小说/原著情报卡.json（世界观铁律 / 伏笔账本 / 人物关系 / 阶段摘要）
 * - 持久化：05_审片复盘/novel_marks.json（导演划重点：⭐必保 / ✂️可略 / 💡备注）
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { TOOL_ROOT, getWs } from "./workspace_context.mjs";
import {
  decodeChineseTextBuffer,
  getNovelStatus,
  indexNovelDirectory,
  saveUploadedNovelFile,
} from "./adaptation_engine.mjs";

// In-memory text cache: fullPath -> { mtimeMs, text }
const _textCache = new Map();

function readDecodedCached(fullPath) {
  if (!fullPath || !fs.existsSync(fullPath)) return "";
  const st = fs.statSync(fullPath);
  const hit = _textCache.get(fullPath);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.text;
  const { text } = decodeChineseTextBuffer(fs.readFileSync(fullPath));
  _textCache.set(fullPath, { mtimeMs: st.mtimeMs, text });
  // Keep cache bounded
  if (_textCache.size > 6) {
    const firstKey = _textCache.keys().next().value;
    if (firstKey && firstKey !== fullPath) _textCache.delete(firstKey);
  }
  return text;
}

function getDossierPath() {
  const ws = getWs();
  const dir = path.join(ws.root, "01_原著小说");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "原著情报卡.json");
}

function getMarksPath() {
  const ws = getWs();
  fs.mkdirSync(ws.reviewDir, { recursive: true });
  return path.join(ws.reviewDir, "novel_marks.json");
}

function cnNumToInt(raw) {
  const s = String(raw || "").trim();
  if (/^\d+$/.test(s)) return Number(s);
  const map = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const unit = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let num = 0;
  for (const ch of s) {
    if (map[ch] !== undefined) num = map[ch];
    else if (unit[ch]) {
      if (num === 0 && ch === "十") num = 1;
      total += num * unit[ch];
      num = 0;
    }
  }
  total += num;
  return total > 0 ? total : null;
}

/**
 * Parse chapter range strings like:
 *   "第1章 - 第3章", "第1~3章", "第 4～6 章（约9200字）", "第1、2、3章", "第1章至第3章"
 */
export function parseChapterRangeList(text) {
  const s = String(text || "");
  if (!s) return [];
  const set = new Set();

  // Range pattern: 第X章（可带《章名》） -/~/～/—/至/到 第Y章  OR  第X-Y章
  const rangeRe = /第\s*([零〇一二三四五六七八九十百千万两0-9]+)\s*章?(?:\s*[《「【（(][^》」】）)\n]{1,36}[》」】）)])?\s*(?:[-~～—–至到]+)\s*第?\s*([零〇一二三四五六七八九十百千万两0-9]+)\s*章/g;
  let m;
  while ((m = rangeRe.exec(s)) !== null) {
    const a = cnNumToInt(m[1]);
    const b = cnNumToInt(m[2]);
    if (a && b && b >= a && b - a <= 50) {
      for (let i = a; i <= b; i++) set.add(i);
    }
  }

  // Enumerated list: "第1、2、3章" or "第1, 2, 3章"
  if (!set.size) {
    const listRe = /第\s*([零〇一二三四五六七八九十百千万两0-9]+(?:\s*[、,，]\s*[零〇一二三四五六七八九十百千万两0-9]+)+)\s*章/g;
    while ((m = listRe.exec(s)) !== null) {
      for (const tok of m[1].split(/[、,，]/)) {
        const n = cnNumToInt(tok.trim());
        if (n) set.add(n);
      }
    }
  }

  // Individual chapters: 第X章
  if (!set.size) {
    const singleRe = /第\s*([零〇一二三四五六七八九十百千万两0-9]+)\s*章/g;
    while ((m = singleRe.exec(s)) !== null) {
      const n = cnNumToInt(m[1]);
      if (n) set.add(n);
    }
  }

  // Fallback bare range: "1-3章" or "4～6章"
  if (!set.size) {
    const bareRe = /(\d+)\s*[-~～至到]\s*(\d+)\s*章/g;
    while ((m = bareRe.exec(s)) !== null) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (a && b && b >= a && b - a <= 50) {
        for (let i = a; i <= b; i++) set.add(i);
      }
    }
  }

  return [...set].sort((a, b) => a - b);
}

function parseMdTable(sectionText) {
  const rows = [];
  for (const line of String(sectionText || "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("|") || !t.endsWith("|")) continue;
    if (/^\|\s*:?-{2,}/.test(t)) continue;
    rows.push(t.slice(1, -1).split("|").map((c) => c.trim()));
  }
  return rows;
}

/**
 * Scan 02_拆段大纲/*.md for all episodes' outline, characters, novel range, and segment script text
 */
export function scanWorkspaceEpisodes() {
  const ws = getWs();
  const scriptDir = ws.scriptDir;
  if (!scriptDir || !fs.existsSync(scriptDir)) return [];

  const files = fs
    .readdirSync(scriptDir)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_") && !f.includes("台词审校单") && !/第\s*\d+\s*[-~～—]\s*\d+\s*集/.test(f))
    .sort();

  const episodes = [];
  for (const fileName of files) {
    const fullPath = path.join(scriptDir, fileName);
    let raw = "";
    try {
      raw = fs.readFileSync(fullPath, "utf8");
    } catch {
      continue;
    }

    const epMatch = fileName.match(/第\s*0*(\d+)\s*集/) || raw.match(/^#\s+[^\n]*第\s*0*(\d+)\s*集/m);
    const epNum = epMatch ? Number(epMatch[1]) : episodes.length + 1;
    const titleM = raw.match(/^#\s+(.+)$/m);
    const pick = (re) => {
      const mm = raw.match(re);
      return mm ? mm[1].trim() : "";
    };

    const novelRangeText =
      pick(/\*\*改编原著范围\*\*[：:]\s*(.+)/) ||
      pick(/\*\*原著范围\*\*[：:]\s*(.+)/) ||
      pick(/改编原著范围[：:]\s*(.+)/);
    const chapters = parseChapterRangeList(novelRangeText);

    const outlineRows = [];
    const sec1 = raw.match(/##\s+一、[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || "";
    for (const cells of parseMdTable(sec1)) {
      const segM = cells[0]?.match(/第\s*0*(\d+)\s*段/);
      if (!segM) continue;
      outlineRows.push({
        segNum: Number(segM[1]),
        duration: cells[1] || "",
        shotCount: cells[2] || "",
        scene: cells[3] || "",
        summary: cells[4] || "",
        hook: cells[5] || "",
      });
    }

    // Parse appearance hints
    const appearanceMap = new Map();
    const assetSec = raw.match(/##\s+二、[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || "";
    for (const line of assetSec.split(/\r?\n/)) {
      const m = line.match(/^-\s+\*\*C\d+\s*[·\-]\s*([^*]+)\*\*(?:\s*`\[([^\]]+)\]`)?(?:[：:]\s*|（)([\s\S]*)$/);
      if (!m) continue;
      const baseNm = m[1].trim().replace(/[（(][^）)]*[）)]/g, "").trim();
      const desc = m[3].replace(/）\s*$/, "").trim();
      if (baseNm && desc) appearanceMap.set(baseNm, { roleHint: (m[2] || "").trim(), desc });
    }

    // Parse characters table
    const characters = [];
    const charSec =
      raw.match(/##\s+[^\n]*(?:人物与任务|人物清单|角色任务|人物档案)[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || "";
    for (const cells of parseMdTable(charSec)) {
      if (!cells.length || /^角色|^人物/.test(cells[0])) continue;
      const clean = (s) => String(s || "").replace(/\*\*/g, "").trim();
      const nm = clean(cells[0]);
      const baseNm = nm.replace(/[（(][^）)]*[）)]/g, "").trim();
      const segNums = [...String(cells[4] || "").matchAll(/第\s*0*(\d+)\s*段/g)].map((m) => Number(m[1]));
      characters.push({
        name: nm,
        baseName: baseNm,
        role: clean(cells[1]),
        relation: clean(cells[2]),
        mission: clean(cells[3]),
        segNums: [...new Set(segNums)],
        outcome: clean(cells[5]),
        appearance: appearanceMap.get(baseNm)?.desc || "",
        epNum,
      });
    }

    // Parse per-segment script sections (### 第01段 ...)
    const scriptSections = [];
    const segRe = /^###\s+(第\s*0*(\d+)\s*段[^\n]*)\n([\s\S]*?)(?=^###\s+第\s*0*\d+\s*段|^##\s+|$)/gm;
    let sm;
    while ((sm = segRe.exec(raw)) !== null) {
      const segNum = Number(sm[2]);
      const heading = sm[1].trim();
      const text = sm[3].trim();
      const outlineRow = outlineRows.find((r) => r.segNum === segNum) || null;
      scriptSections.push({
        segNum,
        heading,
        duration: outlineRow?.duration || "",
        scene: outlineRow?.scene || "",
        summary: outlineRow?.summary || "",
        hook: outlineRow?.hook || "",
        text,
      });
    }

    episodes.push({
      epNum,
      fileName,
      title: titleM ? titleM[1].trim() : fileName.replace(/\.md$/i, ""),
      novelRangeText,
      chapters,
      scale: pick(/\*\*全集规模\*\*[：:]\s*(.+)/),
      oneLiner: pick(/\*\*一句话主线\*\*[：:]\s*(.+)/),
      openingHook: pick(/\*\*开篇钩子\*\*[：:]\s*(.+)/),
      endingHook: pick(/\*\*集尾钩子\*\*[：:]\s*(.+)/),
      outlineRows,
      characters,
      scriptSections,
    });
  }

  episodes.sort((a, b) => a.epNum - b.epNum);
  return episodes;
}

export function loadNovelDossier() {
  const p = getDossierPath();
  if (!fs.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function saveNovelDossier(dossierObj) {
  const p = getDossierPath();
  const prev = loadNovelDossier() || {};
  const merged = {
    ...prev,
    ...(dossierObj || {}),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(p, JSON.stringify(merged, null, 2), "utf8");
  return merged;
}

export function loadNovelMarks() {
  const p = getMarksPath();
  if (!fs.existsSync(p)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return Array.isArray(parsed?.marks) ? parsed.marks : Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveNovelMarks(marks) {
  const p = getMarksPath();
  const payload = { version: 1, updatedAt: new Date().toISOString(), marks };
  fs.writeFileSync(p, JSON.stringify(payload, null, 2), "utf8");
  return marks;
}

export function upsertNovelMark(mark) {
  const marks = loadNovelMarks();
  const chapterNo = Number(mark.chapterNo || 0);
  const paraIdx = Number(mark.paraIdx ?? -1);
  if (!chapterNo) throw new Error("缺少有效章号");
  const kind = ["must_keep", "trim", "note"].includes(mark.kind) ? mark.kind : "must_keep";
  const quote = String(mark.quote || "").trim().slice(0, 400);
  const note = String(mark.note || "").trim().slice(0, 400);
  const chapterTitle = String(mark.chapterTitle || "").trim();

  // Match existing by id or by (chapterNo + paraIdx) when paraIdx >= 0
  let idx = -1;
  if (mark.id) idx = marks.findIndex((m) => m.id === mark.id);
  if (idx < 0 && paraIdx >= 0) idx = marks.findIndex((m) => Number(m.chapterNo) === chapterNo && Number(m.paraIdx) === paraIdx);

  const entry = {
    id: idx >= 0 ? marks[idx].id : `nm_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`,
    chapterNo,
    chapterTitle,
    paraIdx,
    quote: quote || (idx >= 0 ? marks[idx].quote : ""),
    kind,
    note,
    updatedAt: new Date().toISOString(),
    createdAt: idx >= 0 ? marks[idx].createdAt : new Date().toISOString(),
  };
  if (idx >= 0) marks[idx] = entry;
  else marks.push(entry);
  saveNovelMarks(marks);
  return { mark: entry, marks };
}

export function deleteNovelMark(id) {
  const marks = loadNovelMarks();
  const next = marks.filter((m) => m.id !== id);
  saveNovelMarks(next);
  return { ok: true, marks: next };
}

function splitParagraphs(content) {
  const lines = String(content || "").split(/\r?\n/);
  const paras = [];
  let idx = 0;
  for (const rawLine of lines) {
    const t = rawLine.trim();
    if (!t) continue;
    // Skip duplicate chapter heading on first line
    if (idx === 0 && /^(?:##?\s*)?(第\s*[零〇一二三四五六七八九十百千万两0-9]+\s*[章回节]|Chapter\s*\d+)/i.test(t) && t.length < 70) {
      continue;
    }
    const isDialogue = /[“"「『].+[”"」』]/.test(t);
    paras.push({ idx, text: t, isDialogue });
    idx += 1;
  }
  return paras;
}

/**
 * Build merged character directory combining dossier characters + all episodes' characters
 */
function buildMergedCharacters(dossier, episodes) {
  const map = new Map();
  const norm = (name) => String(name || "").replace(/[（(][^）)]*[）)]/g, "").trim();

  for (const c of dossier?.characters || []) {
    const key = norm(c.name);
    if (!key) continue;
    map.set(key, {
      name: c.name,
      baseName: key,
      aliases: Array.isArray(c.aliases) ? c.aliases : [],
      role: c.role || "核心角色",
      relation: c.relation || "",
      firstChapter: c.firstChapter || 1,
      motivation: c.motivation || "",
      arc: c.arc || "",
      status: c.status || "",
      appearance: c.appearance || "",
      epNums: [],
      segNotes: [],
    });
  }

  for (const ep of episodes) {
    for (const c of ep.characters || []) {
      const key = norm(c.name);
      if (!key) continue;
      const existing = map.get(key);
      if (existing) {
        if (!existing.epNums.includes(ep.epNum)) existing.epNums.push(ep.epNum);
        if (!existing.appearance && c.appearance) existing.appearance = c.appearance;
        if (!existing.relation && c.relation) existing.relation = c.relation;
        if (c.mission) existing.segNotes.push(`第${String(ep.epNum).padStart(2, "0")}集：${c.mission}`);
      } else {
        map.set(key, {
          name: c.name,
          baseName: key,
          aliases: [],
          role: c.role || "出场角色",
          relation: c.relation || "",
          firstChapter: ep.chapters?.[0] || 1,
          motivation: c.mission || "",
          arc: c.outcome || "",
          status: c.outcome || "",
          appearance: c.appearance || "",
          epNums: [ep.epNum],
          segNotes: c.mission ? [`第${String(ep.epNum).padStart(2, "0")}集：${c.mission}`] : [],
        });
      }
    }
  }

  return [...map.values()];
}

/**
 * Main overview payload for Novel Studio UI
 */
export function getNovelOverview({ docName = "", forceReindex = false } = {}) {
  const ws = getWs();
  const status = forceReindex
    ? { mounted: true, ...indexNovelDirectory() }
    : getNovelStatus({ autoIndex: true });
  const episodes = scanWorkspaceEpisodes();
  const dossier = loadNovelDossier();
  const marks = loadNovelMarks();

  // Map chapterNo -> episodes[] and mark counts
  const chEpMap = new Map();
  let maxAdaptedCh = 0;
  for (const ep of episodes) {
    for (const chNo of ep.chapters || []) {
      if (!chEpMap.has(chNo)) chEpMap.set(chNo, []);
      chEpMap.get(chNo).push(ep.epNum);
      if (chNo > maxAdaptedCh) maxAdaptedCh = chNo;
    }
  }

  const chMarkStats = new Map();
  for (const m of marks) {
    const no = Number(m.chapterNo);
    const st = chMarkStats.get(no) || { total: 0, mustKeep: 0, trim: 0, note: 0 };
    st.total += 1;
    if (m.kind === "must_keep") st.mustKeep += 1;
    else if (m.kind === "trim") st.trim += 1;
    else st.note += 1;
    chMarkStats.set(no, st);
  }

  const dossierChSum = dossier?.chapterSummaries || {};

  // Lightweight TOC (NO full text!)
  const toc = (status.chapters || []).map((c) => {
    const num = Number(c.rawChapterNum || c.chapterNo);
    const eps = chEpMap.get(num) || chEpMap.get(c.chapterNo) || [];
    const ms = chMarkStats.get(c.chapterNo) || chMarkStats.get(num) || null;
    return {
      chapterNo: c.chapterNo,
      rawChapterNum: num,
      title: c.title,
      charCount: c.charCount,
      episodes: eps,
      summary: dossierChSum[String(num)] || dossierChSum[String(c.chapterNo)] || c.summary || "",
      marks: ms,
    };
  });

  // Resolve current episode from topbar docName
  const docEpMatch = String(docName || "").match(/第\s*0*(\d+)\s*集/);
  const activeEpNum = docEpMatch ? Number(docEpMatch[1]) : episodes[0]?.epNum || 1;
  const currentEpisode = episodes.find((e) => e.epNum === activeEpNum) || episodes[0] || null;

  // Next preview chapters (3 chapters after maxAdaptedCh)
  const totalChapters = toc.length;
  const nextStart = maxAdaptedCh > 0 ? maxAdaptedCh + 1 : 1;
  const nextPreviewChapters = [];
  for (let n = nextStart; n <= Math.min(totalChapters, nextStart + 2); n++) {
    nextPreviewChapters.push(n);
  }

  const characters = buildMergedCharacters(dossier, episodes);
  const sourceFile = status.files?.[0] || null;
  const bookTitle =
    dossier?.bookTitle ||
    (sourceFile?.file ? sourceFile.file.replace(/\.(txt|md)$/i, "").replace(/_.*$/, "") : ws.name || "未命名原著");

  // Enrich episodes with dossier adaptation notes if present
  const enrichedEpisodes = episodes.map((ep) => {
    const dEp = (dossier?.episodeGuides || []).find((g) => Number(g.epNum) === Number(ep.epNum)) || null;
    return {
      ...ep,
      dossierGuide: dEp,
    };
  });

  const unitOutlines = scanUnitOutlines();
  let controllerListening = false;
  try {
    const hb = JSON.parse(fs.readFileSync(path.join(ws.reviewDir, "controller_heartbeat.json"), "utf8"));
    controllerListening = Boolean(hb?.ts && Date.now() - Number(hb.ts) < 20_000);
  } catch {}

  return {
    controllerListening,
    mounted: Boolean(status.mounted && toc.length > 0),
    workspaceId: ws.id,
    workspaceName: ws.name,
    bookTitle,
    sourceFile: sourceFile ? { file: sourceFile.file, source: sourceFile.source, encoding: sourceFile.encoding } : null,
    totalChapters,
    totalChars: status.totalChars || 0,
    maxAdaptedChapter: maxAdaptedCh,
    nextEpNum: episodes.length ? Math.max(...episodes.map((e) => e.epNum)) + 1 : 1,
    activeEpNum,
    currentEpisode: enrichedEpisodes.find((e) => e.epNum === activeEpNum) || enrichedEpisodes[0] || null,
    nextPreviewChapters,
    episodes: enrichedEpisodes,
    unitOutlines,
    toc,
    dossier,
    characters,
    marks,
  };
}

/**
 * Read one or multiple chapters on demand with paragraphs + attached marks
 */
export function getNovelChapters(chapterNos = []) {
  const status = getNovelStatus({ autoIndex: true });
  const allChs = status.chapters || [];
  const marks = loadNovelMarks();
  const episodes = scanWorkspaceEpisodes();

  const chEpMap = new Map();
  for (const ep of episodes) {
    for (const n of ep.chapters || []) {
      if (!chEpMap.has(n)) chEpMap.set(n, []);
      chEpMap.get(n).push(ep.epNum);
    }
  }

  const requested = [...new Set(chapterNos.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 12);
  const result = [];

  for (const target of requested) {
    const ch =
      allChs.find((c) => Number(c.rawChapterNum || c.chapterNo) === target) ||
      allChs.find((c) => Number(c.chapterNo) === target);
    if (!ch) continue;
    const fullPath = ch.fullPath && fs.existsSync(ch.fullPath) ? ch.fullPath : path.join(status.novelDir, ch.file);
    const fullText = readDecodedCached(fullPath);
    if (!fullText) continue;
    const content = fullText.slice(ch.startOffset, ch.endOffset).trim();
    const paragraphs = splitParagraphs(content);
    const num = Number(ch.rawChapterNum || ch.chapterNo);
    const chMarks = marks.filter((m) => Number(m.chapterNo) === ch.chapterNo || Number(m.chapterNo) === num);
    result.push({
      chapterNo: ch.chapterNo,
      rawChapterNum: num,
      title: ch.title,
      charCount: ch.charCount,
      episodes: chEpMap.get(num) || chEpMap.get(ch.chapterNo) || [],
      paragraphs,
      marks: chMarks,
    });
  }
  return result;
}

/**
 * Fast server-side full-book search across all chapters
 */
export function searchNovel(query, { limit = 40 } = {}) {
  const q = String(query || "").trim();
  if (!q) return { query: "", totalMatches: 0, hitChapters: 0, results: [] };
  const status = getNovelStatus({ autoIndex: true });
  const allChs = status.chapters || [];
  if (!allChs.length) return { query: q, totalMatches: 0, hitChapters: 0, results: [] };

  const episodes = scanWorkspaceEpisodes();
  const chEpMap = new Map();
  for (const ep of episodes) {
    for (const n of ep.chapters || []) {
      if (!chEpMap.has(n)) chEpMap.set(n, []);
      chEpMap.get(n).push(ep.epNum);
    }
  }

  const qLower = q.toLowerCase();
  const results = [];
  let totalMatches = 0;
  let hitChapters = 0;

  // Group chapters by file so each file is fetched once from cache
  const fileTextMap = new Map();
  for (const ch of allChs) {
    const fullPath = ch.fullPath && fs.existsSync(ch.fullPath) ? ch.fullPath : path.join(status.novelDir, ch.file);
    if (!fileTextMap.has(fullPath)) fileTextMap.set(fullPath, readDecodedCached(fullPath));
    const fullText = fileTextMap.get(fullPath) || "";
    const slice = fullText.slice(ch.startOffset, ch.endOffset);
    const sliceLower = slice.toLowerCase();
    let pos = sliceLower.indexOf(qLower);
    if (pos < 0) continue;

    hitChapters += 1;
    let chHits = 0;
    const snippets = [];
    while (pos >= 0) {
      chHits += 1;
      totalMatches += 1;
      if (snippets.length < 3) {
        const sStart = Math.max(0, pos - 42);
        const sEnd = Math.min(slice.length, pos + q.length + 68);
        const rawSnip = slice.slice(sStart, sEnd).replace(/\s+/g, " ").trim();
        snippets.push((sStart > 0 ? "…" : "") + rawSnip + (sEnd < slice.length ? "…" : ""));
      }
      pos = sliceLower.indexOf(qLower, pos + qLower.length);
    }

    if (results.length < limit) {
      const num = Number(ch.rawChapterNum || ch.chapterNo);
      results.push({
        chapterNo: ch.chapterNo,
        rawChapterNum: num,
        title: ch.title,
        episodes: chEpMap.get(num) || chEpMap.get(ch.chapterNo) || [],
        matchCount: chHits,
        snippets,
      });
    }
  }

  return { query: q, totalMatches, hitChapters, results };
}

/**
 * Compact review-pack context slice: inject full-novel macro vision (anti-tunnel-vision!),
 * locked world rules & director's ⭐ must-keep novel marks.
 * @param {number} epNum
 * @param {{ macroMode?: boolean }} [opts]
 */
export function buildNovelReviewSliceBlock(epNum, opts = {}) {
  const { macroMode = false } = opts || {};
  const ws = getWs();
  const dossier = loadNovelDossier();
  const marks = loadNovelMarks();
  const episodes = scanWorkspaceEpisodes();
  const curEp = episodes.find((e) => Number(e.epNum) === Number(epNum)) || null;
  const epChSet = new Set(curEp?.chapters || []);

  const out = [];

  // 0. Full-novel macro vision (prevents AI from being trapped inside episodes 1~4!)
  const macroMapCandidates = [
    dossier?.macroMapFile ? path.resolve(ws.root, dossier.macroMapFile) : "",
    path.join(ws.root, "01_原著小说", "全书宏观图谱.md"),
  ].filter(Boolean);
  const macroMapPath = macroMapCandidates.find((p) => fs.existsSync(p)) || "";
  const macroArcs = Array.isArray(dossier?.macroArcs) ? dossier.macroArcs : [];
  const sigMoments = Array.isArray(dossier?.signatureMoments) ? dossier.signatureMoments : [];
  const hasMacroData = Boolean(macroMapPath || macroArcs.length || sigMoments.length || dossier?.coreHook);

  if (hasMacroData) {
    out.push(`### 🌍 全书宏观视野与长线节奏总图谱（打破单集近视眼 · 做开场/人物小传/节奏选材必读）`);
    if (dossier?.totalChapters) {
      out.push(`- **全书体量**：共 **${dossier.totalChapters} 章**（绝不仅限于当前 1～4 集！）`);
    }
    if (dossier?.oneLiner) out.push(`- **全书一句话总纲**：${dossier.oneLiner}`);
    if (dossier?.coreHook) out.push(`- **全书真正迷人的底层钩子**：${dossier.coreHook}`);
    if (macroMapPath) {
      out.push(`- **完整全书宏观图谱路径**：\`${macroMapPath}\``);
    }
    if (macroArcs.length) {
      out.push(`- **全书阶段演进地图（选材与埋钩可跨全书化用，严禁当剧透说明书直白念稿）**：`);
      for (const a of macroArcs) {
        out.push(`  - **${a.stage}**（${a.chapters}）：${a.summary}`);
      }
    }
    if (sigMoments.length) {
      const pickedMoments = macroMode ? sigMoments : sigMoments.slice(0, 6);
      out.push(`- **全书高光母题与名场面坐标（可用 \`locate_chapters.py --extract 章号\` 直接抽读原文）**：`);
      for (const m of pickedMoments) {
        out.push(`  - 第${m.chapter}章《${m.title}》：${m.hook}`);
      }
    }
    if (macroMode && macroMapPath) {
      try {
        const rawMap = fs.readFileSync(macroMapPath, "utf8").trim();
        // Embed character full-book bios section directly when in macro/character-bio/opening mode
        const charSec = rawMap.match(/##\s*三、[^\n]*\n([\s\S]*?)(?=\n##\s+四、|$)/)?.[0] || "";
        const adviceSec = rawMap.match(/##\s*四、[^\n]*\n([\s\S]*)$/)?.[0] || "";
        if (charSec) {
          out.push("");
          out.push(charSec.trim().slice(0, 2600));
        }
        if (adviceSec) {
          out.push("");
          out.push(adviceSec.trim().slice(0, 1200));
        }
      } catch {}
    }
    out.push("");
  }

  const rules = (dossier?.worldRules || []).slice(0, 10);
  const openForeshadow = (dossier?.foreshadowing || []).filter((f) => f.status !== "resolved").slice(0, 6);
  const epMarks = marks.filter((m) => epChSet.size && epChSet.has(Number(m.chapterNo)));

  if (!rules.length && !openForeshadow.length && !epMarks.length) return out;

  out.push(`### 📖 原著硬设定铁律与导演原著标记（防改偏原著/防数值穿帮）`);
  if (rules.length) {
    out.push(`- **🔒 世界观与数值铁律（严禁擅自篡改）**：`);
    for (const r of rules) {
      out.push(`  - [${r.tag || "铁律"}] ${r.rule}${r.sourceChapter ? `（原著第${r.sourceChapter}章）` : ""}`);
    }
  }
  if (openForeshadow.length) {
    out.push(`- **🟡 跨集未回收伏笔（注意保留衔接）**：`);
    for (const f of openForeshadow) {
      out.push(`  - ${f.title}（第${f.plantedChapter || "?"}章埋）：${f.detail || ""}`);
    }
  }
  if (epMarks.length) {
    out.push(`- **⭐ 导演在本集原著亲划标记**：`);
    for (const m of epMarks.slice(0, 12)) {
      const icon = m.kind === "must_keep" ? "⭐必保" : m.kind === "trim" ? "✂️可略" : "💡备注";
      out.push(`  - [${icon} · 第${m.chapterNo}章] 「${m.quote.slice(0, 100)}」${m.note ? ` → 导演要求：${m.note}` : ""}`);
    }
  }
  out.push("");
  return out;
}

/**
 * Build Antigravity Pro prompt for generating the next episode outline/script from selected novel chapters
 */
export function buildNextEpisodePrompt({ chapterNos = [], nextEpNum = 3, extraNote = "" } = {}) {
  const ws = getWs();
  const overview = getNovelOverview();
  const sortedChs = [...new Set(chapterNos.map((x) => Number(x)).filter(Boolean))].sort((a, b) => a - b);
  const firstCh = sortedChs[0] || overview.nextPreviewChapters?.[0] || 1;
  const lastCh = sortedChs[sortedChs.length - 1] || firstCh + 2;
  const epStr = String(nextEpNum || overview.nextEpNum || 1).padStart(2, "0");

  const chSet = new Set(sortedChs);
  const selectedMarks = (overview.marks || []).filter((m) => chSet.has(Number(m.chapterNo)));
  const prevEp = (overview.episodes || []).find((e) => e.epNum === Number(nextEpNum) - 1) || overview.episodes?.[overview.episodes.length - 1] || null;
  const rules = (overview.dossier?.worldRules || []).slice(0, 10);
  const openForeshadow = (overview.dossier?.foreshadowing || []).filter((f) => f.status !== "resolved").slice(0, 8);

  const lines = [
    `请在工作区 \`${ws.root}\` 中，按咱们当前「手动审片台直通工作流」生成 **第${epStr}集** 的《拆段大纲与节拍表》（落盘至 \`${path.join(ws.scriptDir, `第${epStr}集_大纲与节拍表.md`)}\`）。`,
    ``,
    `### 一、本次改编原著范围`,
    `- **书名**：${overview.bookTitle}`,
    `- **选定章节**：第 ${firstCh} 章 ～ 第 ${lastCh} 章（共 ${sortedChs.length} 章：${sortedChs.map((n) => `第${n}章`).join("、")}）`,
    `- **原著抽读命令**：\`python3 "${path.join(TOOL_ROOT, "scripts", "locate_chapters.py")}" --workspace "${ws.root}" --range ${firstCh} ${lastCh}\``,
    ``,
  ];

  if (prevEp) {
    lines.push(`### 二、上一集交接锚点（第${String(prevEp.epNum).padStart(2, "0")}集）`);
    if (prevEp.oneLiner) lines.push(`- 上集主线：${prevEp.oneLiner}`);
    if (prevEp.endingHook) lines.push(`- 上集结尾大钩子：${prevEp.endingHook}`);
    lines.push(`- 上集大纲文件：\`${path.join(ws.scriptDir, prevEp.fileName)}\``);
    lines.push(``);
  }

  if (selectedMarks.length) {
    lines.push(`### 三、导演在原著中亲划的改编红线（最高优先级）`);
    for (const m of selectedMarks) {
      const tag = m.kind === "must_keep" ? "⭐ 必保名场面/原话" : m.kind === "trim" ? "✂️ 注水可压缩略写" : "💡 导演备注";
      lines.push(`- **[${tag} · 第${m.chapterNo}章]** 「${m.quote}」${m.note ? `\n  - 导演补充：${m.note}` : ""}`);
    }
    lines.push(``);
  }

  if (rules.length || openForeshadow.length) {
    lines.push(`### 四、原著世界观铁律与待回收伏笔（防穿帮）`);
    for (const r of rules) lines.push(`- 🔒 [${r.tag || "铁律"}] ${r.rule}`);
    for (const f of openForeshadow) lines.push(`- 🟡 [待收伏笔·第${f.plantedChapter}章] ${f.title}：${f.detail}`);
    lines.push(``);
  }

  if (extraNote && extraNote.trim()) {
    lines.push(`### 五、导演本次额外指示`);
    lines.push(extraNote.trim());
    lines.push(``);
  }

  lines.push(`### 执行要求`);
  lines.push(`1. 先用 \`locate_chapters.py\` 完整读完第 ${firstCh}～${lastCh} 章原文与上集大纲末尾，确保零幻觉、零设定漂移；`);
  lines.push(`2. 严格按现有 \`02_拆段大纲/第01集_大纲与节拍表.md\` 的标准格式输出：包含「改编原著范围」「一句话主线 / 开篇钩子 / 集尾钩子」「一、逐段节拍表」「二、新增角色与场景资产」「三、本集人物与任务清单（含出场段号）」「四、完整分集表演剧本（按第01段～末段划分）」；`);
  lines.push(`3. 同步更新 \`01_原著小说/原著情报卡.json\` 中第 ${firstCh}～${lastCh} 章摘要、人物变化与第${epStr}集改编取舍记录；`);
  lines.push(`4. 落盘后汇报完成，等导演在审片台「② 剧本分镜」审定大纲与剧本后再拆分镜。`);

  return {
    title: `📖原著开集 · 第${epStr}集 (第${firstCh}-${lastCh}章)`,
    prompt: lines.join("\n"),
    chapters: sortedChs,
    nextEpNum: Number(epStr),
  };
}

/**
 * Build Antigravity Pro prompt for generating / extending 01_原著小说/原著情报卡.json
 */
export function buildDossierGenPrompt({ fromChapter = 1, toChapter = 15 } = {}) {
  const ws = getWs();
  const overview = getNovelOverview();
  const dossierPath = getDossierPath();
  const a = Math.max(1, Number(fromChapter) || 1);
  const b = Math.min(overview.totalChapters || 999, Math.max(a, Number(toChapter) || a + 11));

  const prompt = [
    `请为工作区 \`${ws.root}\` 生成/续写原著情报卡 \`${dossierPath}\`（覆盖原著 **第 ${a} 章 ～ 第 ${b} 章**）。`,
    ``,
    `1. 先运行 \`python3 "${path.join(TOOL_ROOT, "scripts", "locate_chapters.py")}" --workspace "${ws.root}" --range ${a} ${b}\` 真实通读第 ${a}～${b} 章原文，并核对 \`02_拆段大纲/\` 中已有剧集大纲；`,
    `2. 读取现有 \`${dossierPath}\`（若存在则在其基础上增量合并，严禁覆盖丢失已有章节/人物/伏笔），更新以下 JSON 字段：`,
    `   - \`bookTitle\`, \`oneLiner\`, \`coreHook\`, \`worldTone\``,
    `   - \`worldRules\`: \`[{"id":"wr1","tag":"铁律类型","rule":"精确设定/数值","sourceChapter":1}]\``,
    `   - \`foreshadowing\`: \`[{"id":"fs1","title":"伏笔标题","status":"open|resolved","plantedChapter":4,"resolvedEpisode":null,"detail":"..."}]\``,
    `   - \`characters\`: \`[{"name":"角色名","aliases":[],"role":"定位","relation":"与主角关系","firstChapter":1,"motivation":"核心动机","arc":"当前成长/命运","status":"当前状态"}]\``,
    `   - \`chapterSummaries\`: \`{"1":"一句话精炼剧情摘要", ...}\``,
    `   - \`episodeGuides\`: \`[{"epNum":1,"chapters":[1,2,3],"keptPoints":[...],"compressedPoints":[...],"deferredPoints":[...]}]\``,
    `   - \`upcomingArcs\`: \`[{"label":"第03集预读建议","chapters":[7,8,9],"summary":"...","highlights":["..."]}]\``,
    `3. 写回有效 UTF-8 JSON 至 \`${dossierPath}\` 后，校验 \`JSON.parse\` 无语法错误即可结束。`,
  ].join("\n");

  return {
    title: `📖生成原著情报卡 · 第${a}-${b}章`,
    prompt,
    dossierPath,
  };
}

function getUnitApprovalsPath() {
  const ws = getWs();
  fs.mkdirSync(ws.reviewDir, { recursive: true });
  return path.join(ws.reviewDir, "unit_outline_approvals.json");
}

function loadUnitApprovals() {
  const p = getUnitApprovalsPath();
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) || {};
  } catch {
    return {};
  }
}

export function saveUnitOutlineApproval({ fileName, approved = true, note = "" } = {}) {
  const cleanName = path.basename(String(fileName || "").trim());
  if (!cleanName) throw new Error("缺少单元大纲文件名");
  const all = loadUnitApprovals();
  all[cleanName] = {
    approved: Boolean(approved),
    note: String(note || "").trim(),
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(getUnitApprovalsPath(), JSON.stringify(all, null, 2), "utf8");
  return all[cleanName];
}

/**
 * 扫描 02_拆段大纲/ 中的 Stage 0 单元分集大纲（如 第01-05集_分集大纲.md）
 */
export function scanUnitOutlines() {
  const ws = getWs();
  const scriptDir = ws.scriptDir;
  if (!scriptDir || !fs.existsSync(scriptDir)) return [];
  const approvals = loadUnitApprovals();

  const files = fs
    .readdirSync(scriptDir)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_") && /第\s*\d+\s*[-~～—]\s*\d+\s*集/.test(f))
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));

  const out = [];
  for (const fileName of files) {
    const fullPath = path.join(scriptDir, fileName);
    let raw = "";
    let mtimeMs = 0;
    try {
      raw = fs.readFileSync(fullPath, "utf8");
      mtimeMs = fs.statSync(fullPath).mtimeMs;
    } catch {
      continue;
    }
    const titleM = raw.match(/^#\s+(.+)$/m);
    const rangeM = fileName.match(/第\s*0*(\d+)\s*[-~～—]\s*0*(\d+)\s*集/);
    const startEp = rangeM ? Number(rangeM[1]) : 1;
    const endEp = rangeM ? Number(rangeM[2]) : startEp + 4;

    const episodes = [];
    const stripMd = (s) =>
      String(s || "")
        .replace(/\*\*/g, "")
        .replace(/`/g, "")
        .replace(/\s*[（(]\s*L\d+\s*[–\-~～]\s*L\d+[^）)]*[）)]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    const epBlocks = raw.split(/\n(?=###\s+(?:【)?第\s*\d+\s*集)/);
    for (const blk of epBlocks) {
      const hm = blk.match(/^###\s+(?:【)?第\s*0*(\d+)\s*集(?:】)?[\s·:：-]*(.+)?$/m);
      if (!hm) continue;
      const epNum = Number(hm[1]);
      const epTitle = (hm[2] || "").replace(/^】\s*/, "").trim();
      const pickB = (re) => {
        const m = blk.match(re);
        return m ? m[1].trim() : "";
      };
      const chaptersText =
        pickB(/\*\*【?本集章节】?\*\*[：:]\s*(.+)/) ||
        pickB(/\*\*【?锁定原著章节】?\*\*[：:]\s*(.+)/) ||
        pickB(/\*\*【?改编原著范围】?\*\*[：:]\s*(.+)/);
      const tone =
        pickB(/\*\*【?本集主基调】?\*\*[：:]\s*(.+)/) ||
        pickB(/\*\*【?情绪主基调】?\*\*[：:]\s*(.+)/);
      const oneLiner =
        pickB(/\*\*【?核心一句话爽点】?\*\*[：:]\s*(.+)/) ||
        pickB(/\*\*【?一句话主线】?\*\*[：:]\s*(.+)/);

      const hookSec = blk.match(/####\s*[^\n]*黄金开场[^\n]*\n([\s\S]*?)(?=\n####|\n---|$)/)?.[1] || "";
      const openingHook = hookSec
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
        .filter((l) => l && !l.startsWith("**画面"))
        .slice(0, 3)
        .join(" ")
        .slice(0, 180);

      const cliffSec =
        blk.match(/\*\*【切片[：:][^\]]*】\*\*[：:]?\s*\n([\s\S]*?)(?=\n####|\n---|$)/)?.[1] || "";
      const endingHook = cliffSec
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(" ")
        .slice(0, 180);

      const segTitles = [];
      const segRe = /^\s*\d+\.\s*\*\*(第\s*\d+\s*段[^*]+)\*\*/gm;
      let sm;
      while ((sm = segRe.exec(blk)) !== null) {
        segTitles.push(sm[1].trim());
      }

      episodes.push({
        epNum,
        title: stripMd(epTitle),
        chaptersText: stripMd(chaptersText),
        chapters: parseChapterRangeList(chaptersText),
        tone: stripMd(tone),
        oneLiner: stripMd(oneLiner),
        openingHook: stripMd(openingHook),
        endingHook: stripMd(endingHook),
        segTitles: segTitles.map(stripMd),
      });
    }

    const ap = approvals[fileName] || {};
    out.push({
      fileName,
      title: titleM ? titleM[1].trim() : fileName.replace(/\.md$/, ""),
      startEp,
      endEp,
      mtimeMs,
      approved: Boolean(ap.approved),
      approvalNote: ap.note || "",
      approvedAt: ap.updatedAt || null,
      episodes,
      rawMarkdown: raw,
    });
  }
  return out;
}

export function buildStage1ScriptFromUnitPrompt({ fileName, epNum = 1, action = "approve", note = "" } = {}) {
  const ws = getWs();
  const unitPath = path.join(ws.scriptDir, path.basename(String(fileName || "")));
  const epStr = String(Number(epNum) || 1).padStart(2, "0");

  if (action === "revise") {
    return {
      title: `✏️修订单元大纲 · ${path.basename(String(fileName || "分集大纲"))}`,
      prompt: [
        `导演已在审片台「📖 小说原著 · 📋 单元大纲拍板卡」对 Stage 0 单元大纲 \`${unitPath}\` 提交了修改意见，请按大觉工作流 Stage 0 规范精准修订并落盘：`,
        ``,
        `### 导演修改意见`,
        note.trim() || "请根据工作区最新品味库优化节奏与钩子。",
        ``,
        `### 执行要求`,
        `1. 完整读取 \`${unitPath}\` 与 \`${path.join(ws.root, "rules_and_guides", "taste_script.md")}\`；`,
        `2. 严格保留《单元四维锁死表》的时钟与数值一致性，局部精准修改受影响集数与跨集断头台咬合；`,
        `3. 落盘保存后审片台会自动热刷新，无需改动已拍板以外的无关集数。`,
      ].join("\n"),
    };
  }

  return {
    title: `✍️Wave 1 正式剧本＋V6.3拆段 · 第${epStr}集（大纲已拍板）`,
    prompt: [
      `导演已在审片台「📖 小说原著」正式拍板通过单元大纲 \`${unitPath}\`${note.trim() ? `（附加指示：${note.trim()}）` : ""}！`,
      `请立即按大觉工作流 v3.1.0 manual 启动 **Wave 1（script_writer）**，单集直出 **第 ${epStr} 集正式分集剧本 ＋ V6.3 事件拆段 ＋ 第三节 SSOT 唯一纯资产白名单与固定音色表**！`,
      ``,
      `### 必读文件（严禁读取 director_skill/SKILL.md）`,
      `1. 编排总纲：\`${path.join(ws.root, "rules_and_guides", "multi_agent_workflow.md")}\``,
      `2. 已拍板单元大纲：\`${unitPath}\``,
      `3. 剧本改编规范：\`${path.join(ws.root, "rules_and_guides", "script_adaptation_guide.md")}\``,
      `4. V6.3 纯拆分计时规范：\`${path.join(ws.root, "rules_and_guides", "segment_splitter_v63.md")}\``,
      `5. 本剧专属品味 DNA：\`${path.join(ws.root, "rules_and_guides", "taste_script.md")}\``,
      `6. 资产与进度账本：\`${path.join(ws.root, "context_and_assets", "assets_and_progress.md")}\``,
      `7. 用 \`python3 "${path.join(ws.root, "scripts", "locate_chapters.py")}" --workspace "${ws.root}"\` 定位并读完第 ${epStr} 集对应原著章节原文。`,
      ``,
      `### 落盘与质检要求`,
      `1. 直接落盘正式文件 \`${path.join(ws.scriptDir, `第${epStr}集_分集剧本.md`)}\`（含第三节 SSOT 唯一资产白名单＋去情绪化固定音色、第四节 V6.3 拆段正文 17～30s 装箱、第五节 15s→5s 同帧断头台与第六节《本集交接因果卡》）；`,
      `2. 落盘后实跑 \`python3 "${path.join(ws.root, "scripts", "validate_script.py")}" "${path.join(ws.scriptDir, `第${epStr}集_分集剧本.md`)}"\` 确保 0 Error 0 Warning；`,
      `3. 落盘后按 v3.1.0 三路并行（A前半段分镜 + B后半段分镜 + C增量资产卡，签发 5 项切缝硬契约）推进或等待审片台确认。`,
    ].join("\n"),
  };
}

export { saveUploadedNovelFile };
