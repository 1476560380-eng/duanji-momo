/**
 * 单服务原生多工作区上下文引擎（基于 Node.js AsyncLocalStorage）
 * - TOOL_ROOT（全局共享母库 = duanji-momo）：共享 rules_and_guides / methodology_kb / 全局参考片与 BGM 素材箱（Power Bin）
 * - WORKSPACE_ROOT（单项目私有仓）：按项目隔离 02_拆段大纲 / 03_分镜成品 / 04_资产与参考图 / 05_审片复盘 / drama.meta.json
 * - 并发安全：每个 HTTP 请求通过 X-Workspace 或 ?ws= 绑定独立上下文，多标签同时跑项目 A/B 零串线！
 */

import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const TOOL_ROOT = path.resolve(__dirname, "..");
export const PROJECTS_PARENT_DIR = path.dirname(TOOL_ROOT);
export const WORKSPACES_REGISTRY_FILE = path.join(__dirname, "workspaces.json");

const PALETTE = ["#3b82f6", "#a855f7", "#10b981", "#f59e0b", "#ec4899", "#06b6d4"];
const wsStorage = new AsyncLocalStorage();

function safeSlug(str) {
  return String(str || "project")
    .trim()
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 48) || `proj_${Date.now().toString(36)}`;
}

function readMetaFile(rootDir) {
  const p = path.join(rootDir, "drama.meta.json");
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function buildDefaultEntry() {
  const defaultRoot = process.env.REVIEW_WORKSPACE ? path.resolve(process.env.REVIEW_WORKSPACE) : TOOL_ROOT;
  const meta = readMetaFile(defaultRoot);
  return {
    id: "default",
    name: meta?.name || meta?.moyuwanDramaName || path.basename(defaultRoot) || "默认主项目",
    root: defaultRoot,
    color: meta?.color || "#3b82f6",
    moyuwanDramaId: meta?.moyuwanDramaId || "",
    moyuwanDramaName: meta?.moyuwanDramaName || "",
    isDefault: true,
  };
}

function loadRegistryRaw() {
  if (fs.existsSync(WORKSPACES_REGISTRY_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(WORKSPACES_REGISTRY_FILE, "utf8"));
      if (Array.isArray(parsed?.workspaces)) return parsed.workspaces;
    } catch {}
  }
  return [];
}

function saveRegistryRaw(list) {
  const cleaned = list
    .filter((w) => w && w.id && w.id !== "default" && w.root)
    .map((w) => ({
      id: String(w.id),
      name: String(w.name || w.id),
      root: path.resolve(w.root),
      color: String(w.color || "#a855f7"),
      moyuwanDramaId: String(w.moyuwanDramaId || ""),
      moyuwanDramaName: String(w.moyuwanDramaName || ""),
      createdAt: w.createdAt || new Date().toISOString(),
    }));
  fs.writeFileSync(
    WORKSPACES_REGISTRY_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), workspaces: cleaned }, null, 2),
    "utf8"
  );
}

export function listWorkspaces() {
  const def = buildDefaultEntry();
  const seenRoots = new Set([path.resolve(def.root)]);
  const extras = [];
  for (const [idx, w] of loadRegistryRaw().entries()) {
    const resolved = path.resolve(w.root);
    if (seenRoots.has(resolved)) continue;
    seenRoots.add(resolved);
    const meta = fs.existsSync(resolved) ? readMetaFile(resolved) : null;
    extras.push({
      id: w.id,
      name: meta?.label || meta?.name || meta?.moyuwanDramaName || w.name || w.id,
      root: resolved,
      color: meta?.color || w.color || PALETTE[(idx + 1) % PALETTE.length],
      moyuwanDramaId: meta?.moyuwanDramaId || w.moyuwanDramaId || "",
      moyuwanDramaName: meta?.moyuwanDramaName || w.moyuwanDramaName || "",
      stylePreset: meta?.stylePreset || w.stylePreset || "",
      styleName: meta?.styleName || w.styleName || "",
      styleHint: meta?.styleHint || w.styleHint || "",
      quickTags: meta?.quickTags || w.quickTags || null,
      exists: fs.existsSync(resolved),
      isDefault: false,
    });
  }
  // Auto-discover Moyuwan-managed drama folders in <parent>/剧目工作区/*
  const managedDir = path.join(path.dirname(TOOL_ROOT), "剧目工作区");
  if (fs.existsSync(managedDir)) {
    try {
      let idx = extras.length;
      for (const ent of fs.readdirSync(managedDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const full = path.resolve(path.join(managedDir, ent.name));
        if (seenRoots.has(full)) continue;
        const meta = readMetaFile(full);
        if (!meta && !fs.existsSync(path.join(full, "03_分镜成品"))) continue;
        seenRoots.add(full);
        extras.push({
          id: ent.name,
          name: meta?.label || meta?.moyuwanDramaName || ent.name,
          root: full,
          color: meta?.color || PALETTE[(idx + 1) % PALETTE.length],
          moyuwanDramaId: meta?.moyuwanDramaId || meta?.dramaId || "",
          moyuwanDramaName: meta?.moyuwanDramaName || meta?.dramaName || "",
          stylePreset: meta?.stylePreset || "",
          styleName: meta?.styleName || "",
          styleHint: meta?.styleHint || "",
          quickTags: meta?.quickTags || null,
          exists: true,
          isDefault: false,
        });
        idx++;
      }
    } catch {}
  }
  return [{ ...def, exists: fs.existsSync(def.root) }, ...extras];
}

export function resolveWorkspaceEntry(wsId) {
  const all = listWorkspaces();
  const key = String(wsId || "default").trim();
  return all.find((w) => w.id === key || w.name === key) || all[0];
}

export function buildWorkspacePaths(entry, { ensureDirs = false } = {}) {
  const root = path.resolve(entry.root || TOOL_ROOT);
  const reviewDir = path.join(root, "05_审片复盘");
  const creationsDir = path.join(reviewDir, "creations");
  const subdirs = {
    media: path.join(reviewDir, "media"),
    refs: path.join(reviewDir, "refs"),
    frames: path.join(reviewDir, "frames"),
    storyboards: path.join(reviewDir, "storyboards"),
    audio: path.join(reviewDir, "audio"),
    tts: path.join(reviewDir, "tts"),
    drafts: path.join(reviewDir, "drafts"),
    snapshots: path.join(reviewDir, "snapshots"),
    creations: creationsDir,
    clips: path.join(reviewDir, "clips"),
  };
  const cutThumbsDir = path.join(creationsDir, "thumbs");

  if (ensureDirs) {
    fs.mkdirSync(path.join(root, "02_拆段大纲"), { recursive: true });
    fs.mkdirSync(path.join(root, "03_分镜成品"), { recursive: true });
    fs.mkdirSync(path.join(root, "04_资产与参考图"), { recursive: true });
    for (const d of Object.values(subdirs)) fs.mkdirSync(d, { recursive: true });
    fs.mkdirSync(cutThumbsDir, { recursive: true });
  }

  return {
    ...entry,
    root,
    scriptDir: path.join(root, "02_拆段大纲"),
    storyboardDir: path.join(root, "03_分镜成品"),
    assetsDir: path.join(root, "04_资产与参考图"),
    reviewDir,
    subdirs,
    creationsDir,
    cutThumbsDir,
    clipsDir: subdirs.clips,
    activeMarksFile: path.join(reviewDir, "active_marks.json"),
    activeFrameReqFile: path.join(reviewDir, "active_frame_requests.json"),
  };
}

export function runWithWorkspace(wsId, fn) {
  const entry = resolveWorkspaceEntry(wsId);
  const ctx = buildWorkspacePaths(entry, { ensureDirs: true });
  return wsStorage.run(ctx, fn);
}

export function getWs() {
  const store = wsStorage.getStore();
  if (store) return store;
  return buildWorkspacePaths(resolveWorkspaceEntry("default"), { ensureDirs: false });
}

/**
 * 优先读当前项目自己的 rules_and_guides/<rel>，若不存在则继承全局母库 TOOL_ROOT/rules_and_guides/<rel>
 */
export function resolveRulesFile(relPath) {
  const ws = getWs();
  const localPath = path.join(ws.root, relPath);
  if (fs.existsSync(localPath)) return localPath;
  const globalPath = path.join(TOOL_ROOT, relPath);
  if (fs.existsSync(globalPath)) return globalPath;
  return localPath;
}

/**
 * 达芬奇全局素材箱（Power Bin）兜底：
 * refs / audio 优先读当前工作区，若不存在则自动回退到全局母库 TOOL_ROOT/05_审片复盘/<folder>
 */
export function resolveReviewMediaFile(folder, relFile) {
  const ws = getWs();
  const cleanRel = String(relFile || "").replace(/^\/+/, "");
  if (!cleanRel || cleanRel.includes("..")) return null;
  const wsBase = ws.subdirs[folder];
  if (wsBase) {
    const localAbs = path.join(wsBase, cleanRel);
    if (localAbs.startsWith(wsBase) && fs.existsSync(localAbs)) return localAbs;
  }
  if (folder === "refs" || folder === "audio") {
    const globalBase = path.join(TOOL_ROOT, "05_审片复盘", folder);
    const globalAbs = path.join(globalBase, cleanRel);
    if (globalAbs.startsWith(globalBase) && fs.existsSync(globalAbs)) return globalAbs;
  }
  return null;
}

export function createOrRegisterWorkspace({ id: requestedId = "", name, customRoot = "", moyuwanDramaId = "", moyuwanDramaName = "", color = "" }) {
  const cleanName = String(name || "").trim();
  if (!cleanName) throw new Error("请填写项目工作区名称");

  const existing = listWorkspaces();
  const id = safeSlug(requestedId || cleanName);
  if (id === "default") throw new Error("名称不能为 default，请换一个项目名称");

  const rootDir = customRoot
    ? path.resolve(customRoot)
    : path.join(PROJECTS_PARENT_DIR, `项目_${id}`);

  fs.mkdirSync(rootDir, { recursive: true });
  const chosenColor = color || PALETTE[existing.length % PALETTE.length];

  const prevMeta = readMetaFile(rootDir) || {};
  const meta = {
    ...prevMeta,
    workspaceId: id,
    name: cleanName,
    label: prevMeta.label || cleanName,
    moyuwanDramaId: String(moyuwanDramaId || prevMeta.moyuwanDramaId || ""),
    moyuwanDramaName: String(moyuwanDramaName || prevMeta.moyuwanDramaName || ""),
    color: chosenColor,
    createdAt: prevMeta.createdAt || new Date().toISOString(),
  };
  fs.writeFileSync(path.join(rootDir, "drama.meta.json"), JSON.stringify(meta, null, 2), "utf8");

  const paths = buildWorkspacePaths({ ...meta, id, root: rootDir, isDefault: false }, { ensureDirs: true });

  const reg = loadRegistryRaw().filter((w) => w.id !== id);
  reg.push({
    id,
    name: cleanName,
    root: rootDir,
    color: chosenColor,
    moyuwanDramaId: meta.moyuwanDramaId,
    moyuwanDramaName: meta.moyuwanDramaName,
    createdAt: meta.createdAt,
  });
  saveRegistryRaw(reg);
  return paths;
}

export function removeWorkspaceRegistration(wsId) {
  const id = String(wsId || "").trim();
  if (!id || id === "default") throw new Error("默认主工作区不可移除");
  const reg = loadRegistryRaw().filter((w) => w.id !== id);
  saveRegistryRaw(reg);
  return { removed: id };
}

/**
 * 列出跨项目全局共享素材箱（达芬奇 Power Bin：refs 参考片 / audio BGM）
 */
export function listSharedPowerBinMedia() {
  const seen = new Set();
  const items = [];
  const allWs = listWorkspaces();
  for (const w of allWs) {
    for (const kind of ["refs", "audio"]) {
      const dir = path.join(w.root, "05_审片复盘", kind);
      if (!fs.existsSync(dir)) continue;
      let files = [];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (f.startsWith(".")) continue;
        const full = path.join(dir, f);
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) continue;
          const key = `${kind}:${f}:${st.size}`;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({
            id: f,
            name: f,
            kind: kind === "refs" ? "video" : "audio",
            folder: kind,
            sourceWorkspaceId: w.id,
            sourceWorkspaceName: w.name,
            bytes: st.size,
            mtimeMs: st.mtimeMs,
            url: `/api/review-media/${kind}/${encodeURIComponent(f)}?ws=${encodeURIComponent(w.id)}`,
            absPath: full,
          });
        } catch {}
      }
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, 80);
}
