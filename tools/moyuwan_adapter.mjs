/**
 * 只读数据适配层（Moyuwan + duanji-momo Workspace Adapter）
 * 设计目标：
 * 1. 对 墨鱼丸工作台.app 数据目录 100% 只读，绝不写 project.json，防止与运行中的 Electron 冲突；
 * 2. 隔离墨鱼丸存储格式，将来把审片台迁入墨鱼丸侧边栏时，仅需替换前端 reviewApi 适配器即可。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_ROOT, getWs, resolveRulesFile } from "./workspace_context.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = TOOL_ROOT;

export const APP_ROOT = "/Users/zhishu/Desktop/墨鱼丸工作台.app/Contents/Resources/app";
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
  const shotRe = /\[镜头\s*(\d+)\]\s*(\d+(?:\.\d+)?)s\s*\|\s*([^|\n]+?)(?:\s*\|\s*([^\n]+))?\n([\s\S]*?)(?=\n\[镜头\s*\d+\]|\n【负面提示】|\n```|$)/g;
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

/**
 * 从 02_拆段大纲/ 读取对应的分集剧本，按段号（1, 2, 3...）切分出干净的剧本表演流
 */
export function findMatchingScript(docName) {
  const scriptDir = getWs().scriptDir;
  if (!fs.existsSync(scriptDir)) return { fileName: null, segments: {} };
  const files = fs
    .readdirSync(scriptDir)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_") && !f.includes("台词审校单"));

  if (!files.length) return { fileName: null, segments: {} };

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

  if (!chosen) return { fileName: null, segments: {} };

  const raw = fs.readFileSync(path.join(scriptDir, chosen), "utf8");
  const bodySection = raw.includes("## 四、")
    ? raw.split("## 四、", 2)[1].split(/\n## 五、/, 1)[0]
    : raw;

  const segments = {};
  const parts = bodySection.split(/\n(?=###?\s+第\s*\d+\s*段)/);
  for (const part of parts) {
    const hm = part.match(/^###?\s+第\s*0*(\d+)\s*段[^\n]*\n([\s\S]*)/);
    if (!hm) continue;
    const segNum = Number(hm[1]);
    const headerLine = part.splitlines ? part.splitlines()[0] : part.split("\n")[0];
    segments[segNum] = {
      heading: headerLine.replace(/^###?\s+/, "").trim(),
      text: hm[2].replace(/\n---\s*$/, "").trim(),
    };
  }
  return { fileName: chosen, segments };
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
          outerMeta: wsMeta[segNum] || null,
          moyuwanVideos: [],
          activeMoyuwanVideoId: null,
          boundAssets: [],
        });
      }
    }
  }
  return {
    id: "__workspace__",
    name: "本地工作区（03_分镜成品）",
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

  const videos = (state.videos || []).map((v) => {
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
    const computedDuration =
      Number(v.duration) ||
      Math.round(shots.reduce((acc, s) => acc + (s.duration || 0), 0)) ||
      0;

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
    for (const wDoc of wsDrama.documents || []) {
      if (!wDoc?.name || existingNames.has(String(wDoc.name).trim())) continue;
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
