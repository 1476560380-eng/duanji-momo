/**
 * 只读数据适配层（Moyuwan + duanji-momo Workspace Adapter）
 * 设计目标：
 * 1. 对 墨鱼丸工作台.app 数据目录 100% 只读，绝不写 project.json，防止与运行中的 Electron 冲突；
 * 2. 隔离墨鱼丸存储格式，将来把审片台迁入墨鱼丸侧边栏时，仅需替换前端 reviewApi 适配器即可。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_ROOT, getWs, resolveRulesFile } from "./workspace_context.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = TOOL_ROOT;

export function resolveMoyuwanAppRoot() {
  const envRaw = (process.env.MOYUWAN_APP_PATH || "").trim();
  const candidates = [];
  if (envRaw) {
    candidates.push(envRaw.endsWith(".app") ? path.join(envRaw, "Contents", "Resources", "app") : envRaw);
  }
  const home = os.homedir();
  candidates.push(
    path.join(home, "Desktop", "墨鱼丸工作台.app", "Contents", "Resources", "app"),
    "/Applications/墨鱼丸工作台.app/Contents/Resources/app",
    path.join(home, "Applications", "墨鱼丸工作台.app", "Contents", "Resources", "app")
  );
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

export const APP_ROOT = resolveMoyuwanAppRoot();
export const MOYUWAN_DATA_DIR = path.join(APP_ROOT, "data");
export const MOYUWAN_MEDIA_DIR = path.join(MOYUWAN_DATA_DIR, "media");
export const LIBRARY_FILE = path.join(MOYUWAN_DATA_DIR, "drama-library.json");

export const SCRIPT_DIR = path.join(TOOL_ROOT, "02_拆段大纲");
export const STORYBOARD_DIR = path.join(TOOL_ROOT, "03_分镜成品");
export const ASSETS_DIR = path.join(TOOL_ROOT, "04_资产与参考图");
export const REVIEW_DIR = path.join(TOOL_ROOT, "05_审片复盘");

let _readProjectFn = null;
async function getReadProject() {
  if (_readProjectFn) return _readProjectFn;
  const modPath = path.join(APP_ROOT, "electron", "project-storage.mjs");
  if (fs.existsSync(modPath)) {
    const mod = await import(modPath);
    if (typeof mod.readProject === "function") {
      _readProjectFn = mod.readProject;
      return _readProjectFn;
    }
  }
  _readProjectFn = async (projectFile) => JSON.parse(fs.readFileSync(projectFile, "utf8"));
  return _readProjectFn;
}

export function resolveMoyuwanMediaPath(mediaId) {
  if (!mediaId || typeof mediaId !== "string") return null;
  const clean = path.basename(mediaId.replace(/^studio-media:\/\/local\//, ""));
  if (!clean || clean.includes("..")) return null;
  const full = path.join(MOYUWAN_MEDIA_DIR, clean);
  return fs.existsSync(full) ? full : null;
}

export function listDramas() {
  const result = { activeId: null, dramas: [], moyuwanAvailable: false };
  if (fs.existsSync(LIBRARY_FILE)) {
    try {
      const lib = JSON.parse(fs.readFileSync(LIBRARY_FILE, "utf8"));
      result.moyuwanAvailable = true;
      result.activeId = lib.activeId || null;
      result.dramas = (lib.dramas || []).map((d) => ({
        id: d.id,
        name: d.name,
        active: d.id === lib.activeId,
        documentCount: d.documentCount || 0,
        videoCount: d.videoCount || 0,
        assetCount: d.assetCount || 0,
        updatedAt: d.updatedAt || null,
        source: "moyuwan",
      }));
    } catch {
      // Fallback below
    }
  }
  // Always provide a pure workspace fallback entry so review studio works even without Moyuwan
  result.dramas.push({
    id: "__workspace__",
    name: "本地工作区（03_分镜成品）",
    active: !result.activeId,
    source: "workspace",
  });
  if (!result.activeId) result.activeId = "__workspace__";
  return result;
}

/**
 * 解析单段分镜内容中的逐镜脚本 `[镜头X] X.Xs | 短标题 | 运镜`
 */
export function parseShotsFromContent(content) {
  if (!content || typeof content !== "string") return [];
  const shots = [];
  const shotRe = /\[镜头\s*(\d+)\]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)\s*\|\s*([^|\n]+?)(?:\s*\|\s*([^\n]+))?\n([\s\S]*?)(?=\n\[镜头\s*\d+\]|\n【负面提示】|\n```|$)/gi;
  let cursor = 0;
  let m;
  while ((m = shotRe.exec(content)) !== null) {
    const shotNo = Number(m[1]);
    const duration = Number(m[2]);
    const title = (m[3] || "").trim();
    const camera = (m[4] || "").trim();
    const body = (m[5] || "").trim();

    const extractField = (label) => {
      const fm = body.match(new RegExp(`【${label}】[：:]\\s*([^\\n]+)`));
      return fm ? fm[1].trim() : "";
    };

    const action = extractField("极速动势与拆招与肢体表演") || extractField("画面与动作");
    const vfx = extractField("锚定特效与碰撞");
    const reaction = extractField("受击反馈与对手反应");
    const env = extractField("环境反馈");
    const sfx = extractField("音效");
    const infoAudio = extractField("信息音频");
    const dialogue = extractField("台词");

    const startSec = Number(cursor.toFixed(2));
    cursor += duration;
    const endSec = Number(cursor.toFixed(2));

    shots.push({
      shotNo,
      duration,
      startSec,
      endSec,
      title,
      camera,
      action,
      vfx,
      reaction,
      env,
      sfx,
      infoAudio,
      dialogue,
      isSilent: !dialogue || /^(无对白|（无对白）|\(无对白\)|无)$/.test(dialogue),
    });
  }
  return shots;
}

function parseEpisodeOverview(raw) {
  const titleM = raw.match(/^#\s+(.+)$/m);
  const pickQuote = (re) => {
    const m = raw.match(re);
    return m ? m[1].trim() : "";
  };
  const overview = {
    title: titleM ? titleM[1].trim() : "",
    novelRange: pickQuote(/\*\*改编原著范围\*\*[：:]\s*(.+)/),
    scale: pickQuote(/\*\*全集规模\*\*[：:]\s*(.+)/),
    oneLiner: pickQuote(/\*\*一句话主线\*\*[：:]\s*(.+)/),
    openingHook: pickQuote(/\*\*开篇钩子\*\*[：:]\s*(.+)/),
    endingHook: pickQuote(/\*\*集尾钩子\*\*[：:]\s*(.+)/),
    visualTone: pickQuote(/\*\*视觉基调\*\*[：:]\s*(.+)/),
    outlineRows: [],
    characters: [],
  };

  // Parse markdown table rows for outline (## 一、...)
  const parseMdTable = (sectionText) => {
    const rows = [];
    const lines = String(sectionText || "").split(/\r?\n/);
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("|") || !t.endsWith("|")) continue;
      if (/^\|\s*:?-{2,}/.test(t)) continue;
      const cells = t.slice(1, -1).split("|").map((c) => c.trim());
      rows.push(cells);
    }
    return rows;
  };

  // Pre-parse section IV script blocks (### 第0X段 · 标题) for titles, 【人物：...】 and optional director beat tags
  const scriptMetaBySeg = new Map();
  const sec4 = raw.match(/##\s+四、[^\n]*\n([\s\S]*)$/)?.[1] || "";
  if (sec4) {
    const segChunks = sec4.split(/(?=^###\s+第\s*0*\d+\s*段)/m);
    for (const chunk of segChunks) {
      const hm = chunk.match(/^###\s+第\s*0*(\d+)\s*段(?:\s*[·\-—：:]\s*([^（(\n]+))?/);
      if (!hm) continue;
      const sn = Number(hm[1]);
      const title = (hm[2] || "").trim();
      const charM = chunk.match(/【(?:出场)?人物[：:]\s*([^】\n]+)】/);
      const segChars = charM
        ? charM[1]
            .split(/[、,，\s]+/)
            .map((x) => x.replace(/[（(][^）)]*[）)]/g, "").trim())
            .filter(Boolean)
        : [];
      const pickMeta = (re) => {
        const m = chunk.match(re);
        return m ? m[1].trim() : "";
      };
      const tagLine = pickMeta(/>\s*\*\*戏份标签\*\*[：:]\s*([^\n|｜]+)/);
      const energyRaw = pickMeta(/\*\*爽感强度\*\*[：:]\s*(\d{1,3})/);
      const thrill = pickMeta(/>\s*\*\*爽感抓力\*\*[：:]\s*([^\n]+)/);
      const actionsLine = pickMeta(/>\s*\*\*人物行动\*\*[：:]\s*([^\n]+)/);
      const actions = actionsLine
        ? actionsLine
            .split(/[｜|]/)
            .map((p) => {
              const mm = p.trim().match(/^([^：:]+)[：:]\s*(.+)$/);
              return mm ? { who: mm[1].trim(), act: mm[2].trim() } : null;
            })
            .filter(Boolean)
        : [];
      scriptMetaBySeg.set(sn, {
        title,
        chars: segChars,
        tag: tagLine,
        energy: energyRaw ? Math.max(25, Math.min(100, Number(energyRaw))) : 0,
        thrill,
        actions,
      });
    }
  }

  const inferBeatMeta = (summary, hook, idx, total) => {
    const txt = `${summary || ""} ${hook || ""}`;
    if (/偏平|可压短|算账|过渡|念账本|独角戏/.test(txt)) {
      return { tag: "🟡 偏平·可压短/加梗", shortTag: "偏平警告", energy: 46, tone: "warn", warn: true };
    }
    if (/吞噬|守墓人|团灭|黑雾|暗黑|集尾大钩子|强钩第/.test(txt) || idx === total - 1) {
      return { tag: "💥 暗黑反转/强钩", shortTag: "暗黑绝杀", energy: 96, tone: "dark", warn: false };
    }
    if (/爆笑|巴掌|抢注|笑疯|默哀|太刑|卧龙凤雏|沙雕|狂喜/.test(txt)) {
      return { tag: "😂 爆笑解压", shortTag: "爆笑解压", energy: 90, tone: "comedy", warn: false };
    }
    if (/查无此人|悬疑|敲门|诡异|惊悚|蒸发/.test(txt)) {
      return { tag: "🧊 悬疑惊吓", shortTag: "悬疑惊吓", energy: 84, tone: "suspense", warn: false };
    }
    if (/造界|虚无空间|黑曜石|巨塔|奇观|幽蓝火炬|长廊/.test(txt)) {
      return { tag: "⚡ 奇观反差", shortTag: "奇观反差", energy: 88, tone: "epic", warn: false };
    }
    if (idx === 0 || /冷开场|开场|辞职|打脸|头号玩家/.test(txt)) {
      return { tag: "🔥 开场抓人", shortTag: "开场抓人", energy: 84, tone: "hot", warn: false };
    }
    if (/群像|合拢|热血|基建|科技树/.test(txt)) {
      return { tag: "🔥 群像抬升", shortTag: "群像抬升", energy: 82, tone: "hot", warn: false };
    }
    return { tag: "🎬 剧情推进", shortTag: "剧情推进", energy: 74, tone: "normal", warn: false };
  };

  const sec1 = raw.match(/##\s+一、[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || raw;
  const rawOutlineRows = parseMdTable(sec1).filter((cells) => cells[0]?.match(/第\s*0*(\d+)\s*段/));
  rawOutlineRows.forEach((cells, idx) => {
    const segM = cells[0].match(/第\s*0*(\d+)\s*段/);
    const sn = Number(segM[1]);
    const sm = scriptMetaBySeg.get(sn) || {};
    const inferred = inferBeatMeta(cells[4], cells[5], idx, rawOutlineRows.length);
    const finalTag = sm.tag || inferred.tag;
    const isWarn = /偏平|警告|🟡|⚠️/.test(finalTag) || (inferred.warn && !sm.tag);
    const tone = isWarn
      ? "warn"
      : /🧊|悬疑|惊吓|冷静|真相/.test(finalTag)
      ? "suspense"
      : /💥|暗黑|残酷|绝杀|大钩/.test(finalTag)
      ? "dark"
      : /😂|爆笑|喜剧|解压/.test(finalTag)
      ? "comedy"
      : /⚡|奇观|造界/.test(finalTag)
      ? "epic"
      : /🔥|开场|打脸|高能|群像|抬升|高燃|觉醒/.test(finalTag)
      ? "hot"
      : inferred.tone;
    const shortTag = finalTag.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, "").split(/[·×/／(（]/)[0].trim().slice(0, 6) || inferred.shortTag;
    const durNumM = String(cells[1] || "").match(/(\d+(?:\.\d+)?)/);
    overview.outlineRows.push({
      segNum: sn,
      title: sm.title || `第${String(sn).padStart(2, "0")}段`,
      duration: cells[1] || "",
      durationSec: durNumM ? Number(durNumM[1]) : 25,
      shotCount: cells[2] || "",
      scene: cells[3] || "",
      summary: cells[4] || "",
      hook: cells[5] || "",
      chars: sm.chars || [],
      tag: finalTag,
      shortTag,
      tone,
      warn: isWarn,
      energy: sm.energy || inferred.energy,
      thrill: sm.thrill || "",
      actions: sm.actions || [],
    });
  });

  // Parse character appearance bullets from ## 二、...角色资产 so every character card also shows "长什么样/什么气质"
  const appearanceMap = new Map();
  const assetSec = raw.match(/##\s+二、[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || "";
  for (const line of assetSec.split(/\r?\n/)) {
    const m = line.match(/^-\s+\*\*C\d+\s*[·\-]\s*([^*]+)\*\*(?:\s*`\[([^\]]+)\]`)?(?:[：:]\s*|（)([\s\S]*)$/);
    if (!m) continue;
    const rawNm = m[1].trim();
    const baseNm = rawNm.replace(/[（(][^）)]*[）)]/g, "").trim();
    const desc = m[3].replace(/）\s*$/, "").trim();
    if (baseNm && desc) appearanceMap.set(baseNm, { roleHint: (m[2] || "").trim(), desc });
  }

  // Parse character mission table (## 三、...人物与任务清单 or any ## ...人物/角色 table)
  const charSec =
    raw.match(/##\s+[^\n]*(?:人物与任务|人物清单|角色任务|人物档案)[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || "";
  const charTableRows = parseMdTable(charSec);
  for (const cells of charTableRows) {
    if (!cells.length || /^角色|^人物/.test(cells[0])) continue;
    const clean = (s) => String(s || "").replace(/\*\*/g, "").trim();
    const nm = clean(cells[0]);
    const baseNm = nm.replace(/[（(][^）)]*[）)]/g, "").trim();
    const segMatches = [...String(cells[4] || "").matchAll(/第\s*0*(\d+)\s*段/g)].map((m) => Number(m[1]));
    overview.characters.push({
      name: nm,
      role: clean(cells[1]),
      relation: clean(cells[2]),
      mission: clean(cells[3]),
      segNums: [...new Set(segMatches)],
      outcome: clean(cells[5]),
      appearance: appearanceMap.get(baseNm)?.desc || "",
    });
  }

  // Fallback: if no mission table yet, build cards from ## 二、...角色资产
  if (!overview.characters.length && appearanceMap.size) {
    for (const [baseNm, info] of appearanceMap.entries()) {
      overview.characters.push({
        name: baseNm,
        role: info.roleHint || "出场角色",
        relation: "",
        mission: info.desc,
        segNums: [],
        outcome: "",
        appearance: info.desc,
      });
    }
  }
  return overview;
}

/**
 * 从 02_拆段大纲/ 读取对应的分集剧本，按段号（1, 2, 3...）切分出干净的剧本表演流，同时解析大纲与人物任务清单
 */
export function findMatchingScript(docName) {
  const scriptDir = getWs().scriptDir;
  if (!fs.existsSync(scriptDir)) return { fileName: null, segments: {}, overview: null };
  const files = fs
    .readdirSync(scriptDir)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_") && !f.includes("台词审校单") && !/第\s*\d+\s*[-~～—]\s*\d+\s*集/.test(f));

  if (!files.length) return { fileName: null, segments: {}, overview: null };

  const baseStem = (docName || "").replace(/\.(md|txt)$/i, "").replace(/_?测试分镜$|_?分镜$/, "");
  const epMatch = (docName || "").match(/第\s*0*(\d+)\s*集/);
  const epNum = epMatch ? Number(epMatch[1]) : null;

  let chosen =
    files.find((f) => baseStem && f.includes(baseStem)) ||
    (epNum != null
      ? files.find((f) => {
          const fm = f.match(/第\s*0*(\d+)\s*集/);
          return fm && Number(fm[1]) === epNum;
        })
      : null) ||
    (epNum != null
      ? files.find((f) => {
          const fm = f.match(/第\s*0*(\d+)\s*章/);
          return fm && Number(fm[1]) === epNum;
        })
      : null) ||
    null;

  if (!chosen) return { fileName: null, segments: {}, overview: null };

  const raw = fs.readFileSync(path.join(scriptDir, chosen), "utf8");
  const overview = parseEpisodeOverview(raw);
  const bodySection = raw.includes("## 四、")
    ? raw.split("## 四、", 2)[1].split(/\n## 五、/, 1)[0]
    : raw.match(/##\s+[^\n]*剧本[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || raw;

  const segments = {};
  const parts = bodySection.split(/\n(?=###?\s+第\s*\d+\s*段)/);
  for (const part of parts) {
    const hm = part.match(/^###?\s+第\s*0*(\d+)\s*段[^\n]*\n([\s\S]*)/);
    if (!hm) continue;
    const segNum = Number(hm[1]);
    const headerLine = part.split("\n")[0];
    segments[segNum] = {
      heading: headerLine.replace(/^###?\s+/, "").trim(),
      text: hm[2]
        .replace(/^>\s*\*\*(?:戏份标签|爽感抓力|人物行动)\*\*[^\n]*\n?/gm, "")
        .replace(/\n---\s*$/, "")
        .trim(),
    };
  }
  return { fileName: chosen, segments, overview };
}

/**
 * 从本地 03_分镜成品/<docName> 补充读取外框 6 行与【本段节奏设计原因】
 */
export function loadWorkspaceStoryboardMeta(docName) {
  const storyboardDir = getWs().storyboardDir;
  if (!docName || !fs.existsSync(storyboardDir)) return {};
  const fp = path.join(storyboardDir, path.basename(docName));
  if (!fs.existsSync(fp)) return {};
  const text = fs.readFileSync(fp, "utf8");
  const blocks = text.split(/\n(?=##\s+第\d+集)/);
  const map = {};
  for (const blk of blocks) {
    const hm = blk.match(/^##\s+第(\d+)集\s*·\s*第0*(\d+)段（(\d+(?:\.\d+)?)秒）/);
    if (!hm) continue;
    const segNum = Number(hm[2]);
    const getOuter = (k) => {
      const m = blk.match(new RegExp(`^${k}：(.+)$`, "m"));
      return m ? m[1].trim() : "";
    };
    const reasonM = blk.match(/\*\*【本段节奏设计原因】\*\*\s*\n([\s\S]*?)(?=\n```|\n##|$)/);
    map[segNum] = {
      scene: getOuter("场景"),
      sceneLayout: getOuter("场景布局"),
      characters: getOuter("人物"),
      characterState: getOuter("人物状态"),
      props: getOuter("道具"),
      propLook: getOuter("道具外观"),
      directorNote: reasonM ? reasonM[1].trim() : "",
      rawBlock: blk,
    };
  }
  return map;
}

function loadPureWorkspaceDrama() {
  const storyboardDir = getWs().storyboardDir;
  const docs = [];
  const videos = [];
  if (fs.existsSync(storyboardDir)) {
    const files = fs
      .readdirSync(storyboardDir)
      .filter((f) => f.endsWith(".md") && !f.startsWith("_"))
      .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));

    for (const file of files) {
      const docId = `ws:${file}`;
      docs.push({ id: docId, name: file });
      const text = fs.readFileSync(path.join(storyboardDir, file), "utf8");
      const blocks = text.split(/\n(?=##\s+第\d+集)/);
      const scriptInfo = findMatchingScript(file);
      const wsMeta = loadWorkspaceStoryboardMeta(file);

      for (const blk of blocks) {
        const hm = blk.match(/^##\s+第(\d+)集\s*·\s*第0*(\d+)段（(\d+(?:\.\d+)?)秒）/);
        if (!hm) continue;
        const epNum = Number(hm[1]);
        const segNum = Number(hm[2]);
        const dur = Number(hm[3]);
        const fenceM = blk.match(/```(?:text)?\s*\n([\s\S]*?)\n```/);
        const promptContent = fenceM ? fenceM[1].trim() : blk;
        const videoId = `${docId}:${String(segNum).padStart(2, "0")}`;
        videos.push({
          id: videoId,
          docId,
          docName: file,
          chapterNumber: epNum,
          segNum,
          number: String(segNum).padStart(2, "0"),
          title: `第${String(segNum).padStart(2, "0")}段`,
          duration: dur,
          content: promptContent,
          shots: parseShotsFromContent(promptContent),
          script: scriptInfo.segments[segNum] || null,
          scriptFileName: scriptInfo.fileName,
          scriptOverview: scriptInfo.overview || null,
          outerMeta: wsMeta[segNum] || null,
          moyuwanVideos: [],
          activeMoyuwanVideoId: null,
          boundAssets: [],
        });
      }
    }
  }

  // v2.4.7: 0 分镜纯剧本直审模式 —— 自动纳入 02_拆段大纲/ 中尚未拆分镜的单集剧本
  const scriptDir = getWs().scriptDir;
  if (scriptDir && fs.existsSync(scriptDir)) {
    const existingEpNums = new Set();
    for (const d of docs) {
      const m = String(d.name || "").match(/第\s*0*(\d+)\s*集/);
      if (m) existingEpNums.add(Number(m[1]));
    }
    const scriptFiles = fs
      .readdirSync(scriptDir)
      .filter(
        (f) =>
          f.endsWith(".md") &&
          !f.startsWith("_") &&
          !f.includes("台词审校单") &&
          !/第\s*\d+\s*[-~～—]\s*\d+\s*集/.test(f)
      )
      .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));

    for (const sf of scriptFiles) {
      const epM = sf.match(/第\s*0*(\d+)\s*集/);
      const epNum = epM ? Number(epM[1]) : null;
      if (epNum != null && existingEpNums.has(epNum)) continue;

      const raw = fs.readFileSync(path.join(scriptDir, sf), "utf8");
      const overview = parseEpisodeOverview(raw);
      const bodySection = raw.includes("## 四、")
        ? raw.split("## 四、", 2)[1].split(/\n## 五、/, 1)[0]
        : raw.match(/##\s+[^\n]*剧本[^\n]*\n([\s\S]*?)(?=\n##\s+|$)/)?.[1] || raw;

      const segMap = {};
      const parts = bodySection.split(/\n(?=###?\s+第\s*\d+\s*段)/);
      for (const part of parts) {
        const hm = part.match(/^###?\s+第\s*0*(\d+)\s*段[^\n]*\n([\s\S]*)/);
        if (!hm) continue;
        const segNum = Number(hm[1]);
        const headerLine = part.split("\n")[0];
        segMap[segNum] = {
          heading: headerLine.replace(/^###?\s+/, "").trim(),
          text: hm[2]
            .replace(/^>\s*\*\*(?:戏份标签|爽感抓力|人物行动)\*\*[^\n]*\n?/gm, "")
            .replace(/\n---\s*$/, "")
            .trim(),
        };
      }

      const segNums = Object.keys(segMap)
        .map(Number)
        .sort((a, b) => a - b);
      if (!segNums.length && overview?.outlineRows?.length) {
        for (const r of overview.outlineRows) {
          segNums.push(r.segNum);
          segMap[r.segNum] = {
            heading: `第${String(r.segNum).padStart(2, "0")}段 · ${r.title || r.scene || ""}`,
            text: r.summary || "",
          };
        }
      }
      if (!segNums.length) continue;

      const docId = `script:${sf}`;
      docs.push({ id: docId, name: sf, isScriptOnly: true });
      for (const segNum of segNums) {
        const row = (overview?.outlineRows || []).find((r) => r.segNum === segNum);
        const dur = Number(row?.durationSec) || 28;
        const cleanRowTitle = row?.title && !/^第\s*\d+\s*段$/.test(row.title) ? row.title : "";
        const videoId = `${docId}:${String(segNum).padStart(2, "0")}`;
        videos.push({
          id: videoId,
          docId,
          docName: sf,
          chapterNumber: epNum || 1,
          segNum,
          number: String(segNum).padStart(2, "0"),
          title: cleanRowTitle ? `第${String(segNum).padStart(2, "0")}段 · ${cleanRowTitle}` : `第${String(segNum).padStart(2, "0")}段`,
          duration: dur,
          content: "",
          shots: [],
          script: segMap[segNum] || null,
          scriptFileName: sf,
          scriptOverview: overview || null,
          outerMeta: null,
          moyuwanVideos: [],
          activeMoyuwanVideoId: null,
          boundAssets: [],
          isScriptOnly: true,
        });
      }
    }
  }

  return {
    id: "__workspace__",
    name: "本地工作区（剧本与分镜）",
    source: "workspace",
    documents: docs,
    videos,
    allAssets: [],
  };
}

export async function loadDramaData(dramaId) {
  if (!dramaId || dramaId === "__workspace__") {
    return loadPureWorkspaceDrama();
  }

  const dramaDir = path.join(MOYUWAN_DATA_DIR, "dramas", path.basename(dramaId));
  const projectFile = path.join(dramaDir, "project.json");
  if (!fs.existsSync(projectFile)) {
    throw new Error(`找不到墨鱼丸剧目数据: ${dramaId}`);
  }

  const readProject = await getReadProject();
  const state = await readProject(projectFile);

  const docById = new Map();
  const documents = (state.documents || []).map((d) => {
    const info = { id: d.id, name: d.name || "未命名分镜" };
    docById.set(d.id, info);
    return info;
  });

  // Pre-load matching scripts and workspace outer-frame metadata per document
  const scriptByDoc = new Map();
  const wsMetaByDoc = new Map();
  for (const d of documents) {
    scriptByDoc.set(d.id, findMatchingScript(d.name));
    wsMetaByDoc.set(d.id, loadWorkspaceStoryboardMeta(d.name));
  }

  // Group completed video jobs by assetId (= video.id)
  const videoJobsByVideoId = new Map();
  for (const job of state.jobs || []) {
    if (job.kind !== "video" || job.status !== "completed" || !Array.isArray(job.result)) continue;
    const key = job.assetId || job.videoId;
    if (!key) continue;
    const list = videoJobsByVideoId.get(key) || [];
    for (const r of job.result) {
      if (!r?.id) continue;
      if (resolveMoyuwanMediaPath(r.id)) {
        list.push({
          id: r.id,
          url: `/api/moyuwan-media/${encodeURIComponent(r.id)}`,
          completedAt: job.completedAt || job.createdAt || null,
          model: job.model || "",
          source: "moyuwan",
        });
      }
    }
    videoJobsByVideoId.set(key, list);
  }

  // Normalize all assets and map to videoId
  const assetsByVideoId = new Map();
  const knownAssetMediaIds = new Set();
  const allAssets = (state.assets || []).map((a) => {
    const mainImgId = a.videoImageId || a.images?.[0]?.id || null;
    if (mainImgId) knownAssetMediaIds.add(path.basename(mainImgId));
    for (const img of a.images || []) {
      if (img?.id) knownAssetMediaIds.add(path.basename(img.id));
    }
    const hasFile = mainImgId && resolveMoyuwanMediaPath(mainImgId);
    const normalized = {
      id: a.id,
      code: a.code || "",
      name: a.name || "",
      type: a.type || "asset",
      description: a.description || "",
      prompt: a.prompt || "",
      imageUrl: hasFile ? `/api/moyuwan-media/${encodeURIComponent(mainImgId)}` : null,
      imageId: hasFile ? mainImgId : null,
      refs: a.refs || [],
    };
    for (const ref of a.refs || []) {
      if (!ref?.videoId) continue;
      const arr = assetsByVideoId.get(ref.videoId) || [];
      arr.push(normalized);
      assetsByVideoId.set(ref.videoId, arr);
    }
    return normalized;
  });

  // Auto-discover generated storyboard grid images in Moyuwan data/media/<dramaId>--*.png/jpg/webp
  const moyuwanStoryboardPool = [];
  if (fs.existsSync(MOYUWAN_MEDIA_DIR)) {
    const prefix = `${dramaId}--`;
    for (const file of fs.readdirSync(MOYUWAN_MEDIA_DIR)) {
      if (!file.startsWith(prefix)) continue;
      const ext = path.extname(file).toLowerCase();
      if (![".png", ".jpg", ".jpeg", ".webp"].includes(ext)) continue;
      if (knownAssetMediaIds.has(file)) continue;
      try {
        const st = fs.statSync(path.join(MOYUWAN_MEDIA_DIR, file));
        moyuwanStoryboardPool.push({
          id: file,
          name: file.slice(prefix.length),
          url: `/api/moyuwan-media/${encodeURIComponent(file)}`,
          absPath: path.join(MOYUWAN_MEDIA_DIR, file),
          mtimeMs: st.mtimeMs,
          bytes: st.size,
        });
      } catch {
        // ignore
      }
    }
    moyuwanStoryboardPool.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  const videoDrafts = state.videoDrafts || {};

  const videos = (state.videos || [])
    .filter((v) => {
      const segNum = Number(v.number) || 1;
      const wsMeta = wsMetaByDoc.get(v.docId);
      if (wsMeta && Object.keys(wsMeta).length > 0) {
        const localNums = Object.keys(wsMeta).map((k) => Number(k)).filter((n) => Number.isFinite(n) && n > 0);
        const maxLocalSeg = localNums.length ? Math.max(...localNums) : 0;
        if (maxLocalSeg > 0 && segNum > maxLocalSeg) return false;
      }
      return true;
    })
    .map((v) => {
    const doc = docById.get(v.docId) || { id: v.docId, name: "未命名文档" };
    const segNum = Number(v.number) || 1;
    const scriptInfo = scriptByDoc.get(v.docId) || { fileName: null, segments: {} };
    const wsMeta = wsMetaByDoc.get(v.docId) || {};
    const moyuwanVideos = (videoJobsByVideoId.get(v.id) || []).sort((a, b) =>
      String(b.completedAt || "").localeCompare(String(a.completedAt || ""))
    );
    const draft = videoDrafts[v.id] || {};
    const activeMoyuwanVideoId =
      draft.activeResultId && resolveMoyuwanMediaPath(draft.activeResultId)
        ? draft.activeResultId
        : moyuwanVideos[0]?.id || null;

    // Ensure activeResultId is in moyuwanVideos if it came from manual upload inside Moyuwan
    if (activeMoyuwanVideoId && !moyuwanVideos.some((x) => x.id === activeMoyuwanVideoId)) {
      moyuwanVideos.unshift({
        id: activeMoyuwanVideoId,
        url: `/api/moyuwan-media/${encodeURIComponent(activeMoyuwanVideoId)}`,
        completedAt: null,
        model: "moyuwan-active",
        source: "moyuwan",
      });
    }

    const wsBlock = wsMeta[segNum]?.rawBlock || "";
    const wsFence = wsBlock ? wsBlock.match(/```(?:text)?\s*\n([\s\S]*?)\n```/) : null;
    const effectiveContent = wsFence ? wsFence[1].trim() : v.content || "";
    const shots = parseShotsFromContent(effectiveContent);
    const shotsSum = Math.round(shots.reduce((acc, s) => acc + (s.duration || 0), 0));
    const computedDuration = wsFence && shotsSum > 0 ? shotsSum : Number(v.duration) || shotsSum || 0;

    return {
      id: v.id,
      docId: v.docId,
      docName: doc.name,
      chapterNumber: v.chapterNumber || 1,
      segNum,
      number: String(v.number || segNum).padStart(2, "0"),
      title: v.title || `第${String(segNum).padStart(2, "0")}段`,
      duration: computedDuration,
      content: effectiveContent,
      shots,
      script: scriptInfo.segments[segNum] || null,
      scriptFileName: scriptInfo.fileName,
      scriptOverview: scriptInfo.overview || null,
      outerMeta: wsMeta[segNum] || null,
      moyuwanVideos,
      activeMoyuwanVideoId,
      boundAssets: assetsByVideoId.get(v.id) || [],
    };
  });

  // 自动合并当前工作区 03_分镜成品/ 中尚未同步到墨鱼丸的新集数（不再要求用户手切数据源）
  try {
    const wsDrama = loadPureWorkspaceDrama();
    const existingNames = new Set(documents.map((d) => String(d.name || "").trim()));
    const epOf = (nm) => {
      const m = String(nm || "").match(/第\s*0*(\d+)\s*集/);
      return m ? Number(m[1]) : null;
    };
    const existingEps = new Set(documents.map((d) => epOf(d.name)).filter((n) => n != null));
    for (const wDoc of wsDrama.documents || []) {
      if (!wDoc?.name || existingNames.has(String(wDoc.name).trim())) continue;
      // 纯剧本集：若墨鱼丸里已有同集分镜，则不重复挂出剧本占位集
      if (wDoc.isScriptOnly && existingEps.has(epOf(wDoc.name))) continue;
      documents.push({ ...wDoc, isLocalUnsynced: true });
      const wVideos = (wsDrama.videos || [])
        .filter((v) => v.docId === wDoc.id)
        .map((v) => ({ ...v, isLocalUnsynced: true }));
      videos.push(...wVideos);
    }
  } catch {}

  return {
    id: dramaId,
    name: state.name || dramaId,
    source: "moyuwan",
    documents,
    videos,
    allAssets,
    moyuwanStoryboardPool,
  };
}

export function loadTasteFiles() {
  const readSafe = (rel) => {
    const p = resolveRulesFile(rel);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  };
  return {
    scriptTaste: readSafe("rules_and_guides/taste_script.md"),
    storyboardTaste: readSafe("rules_and_guides/taste_storyboard.md"),
    styleConfig: readSafe("rules_and_guides/project_style_and_rules.md"),
  };
}
