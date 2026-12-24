#!/usr/bin/env node
/**
 * 将工作区 03_分镜成品/ 中的分镜文档 (.md / .txt)
 * 与 04_资产与参考图/出卡结果.md 中的素材卡提示词
 * 安全同步写入 墨鱼丸工作台.app 的指定目标剧目。
 *
 * 多项目防撞安全闸门：
 * 1. 严禁默认写入当前激活剧 activeId（必须通过 --drama 或工作区 drama.meta.json 锁死剧目）；
 * 2. 写入/重启前自动检查目标剧及全剧库是否有 running/queued 在跑视频任务，有则熔断拦截；
 * 3. 支持 --workspace <项目目录> 与 --preflight 无损预检；
 * 4. sync-backups/ 自动滚动仅保留最近 20 份备份。
 *
 * 用法：
 *   node sync_to_moyuwan.mjs --drama "美强惨经纪人·测试"
 *   node sync_to_moyuwan.mjs --workspace "/path/to/项目B" --drama "项目B"
 *   node sync_to_moyuwan.mjs --preflight [--workspace ...] [--drama ...]
 *   node sync_to_moyuwan.mjs --dry-run --drama "剧名"
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveMoyuwanAppRoot() {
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

const APP_ROOT = resolveMoyuwanAppRoot();
const DATA_DIR = path.join(APP_ROOT, "data");
const LIBRARY_FILE = path.join(DATA_DIR, "drama-library.json");
const ACTIVE_JOB_STATUSES = new Set(["running", "queued", "pending", "submitting", "processing"]);
const MAX_BACKUPS_KEEP = 20;

function loadDramaMeta(workspaceRoot) {
  const p = path.join(workspaceRoot, "drama.meta.json");
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function findActiveJobs(state) {
  const jobs = Array.isArray(state?.jobs) ? state.jobs : [];
  return jobs.filter((j) => ACTIVE_JOB_STATUSES.has(String(j?.status || "").toLowerCase()));
}

function pruneOldBackups(backupsRoot, keepCount = MAX_BACKUPS_KEEP) {
  if (!fs.existsSync(backupsRoot)) return;
  try {
    const dirs = fs
      .readdirSync(backupsRoot)
      .map((name) => {
        const full = path.join(backupsRoot, name);
        try {
          const st = fs.statSync(full);
          return st.isDirectory() ? { name, full, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of dirs.slice(keepCount)) {
      fs.rmSync(old.full, { recursive: true, force: true });
    }
  } catch {}
}

function stripMjModeTag(name) {
  return String(name || "")
    .replace(/【测试版[^】]*】/g, "")
    .replace(/\s*[\[\【]\s*(?:MJ|MG|GPT)(?:\s*[·:：\-]\s*[^\]\】]*)?\s*[\]\】]/gi, "")
    .trim();
}

function stripMjBadgePrefix(desc) {
  return String(desc || "")
    .replace(/^\[MJ\s*(?:①|②|✔)[^\]]*\]\s*/i, "")
    .replace(/\n\n【MJ 抽卡提示词】\n[\s\S]*$/m, "")
    .trim();
}

function assetHasReferenceImages(a) {
  return Array.isArray(a?.referenceImages) && a.referenceImages.length > 0;
}

function deriveDirectPromptFromTurnaround(turnaround) {
  const raw = String(turnaround || "").trim();
  if (!raw) return "";
  return raw
    .replace(/^Use the attached\s+(?:MG|MJ)\s+[^.]*?\.\s*/i, "")
    .replace(/^Use the attached\s+(?:MG|MJ)\s+[^,]*?,\s*and\s+(?:refine it into|create)\s+/i, "")
    .replace(/^([a-z])/, (m) => m.toUpperCase())
    .trim();
}

function parseAssetCardPromptBlocks(blk, isMj) {
  const named = [];
  const reBlock = /```(?:text)?\s*\r?\n([\s\S]*?)\r?\n```/g;
  let lastEnd = 0;
  let m;
  while ((m = reBlock.exec(blk)) !== null) {
    const body = m[1].trim();
    const between = blk.slice(lastEnd, m.index);
    const headings = [...between.matchAll(/^####\s*([^\n]+)$/gm)];
    const heading = headings.length ? headings[headings.length - 1][1].trim() : "";
    lastEnd = reBlock.lastIndex;
    if (body) named.push({ heading, body });
  }
  if (!named.length) return { directPrompt: "", mjSeedPrompt: "", turnaroundPrompt: "" };
  if (!isMj) {
    return { directPrompt: named[0].body, mjSeedPrompt: "", turnaroundPrompt: "" };
  }
  let directPrompt = "";
  let mjSeedPrompt = "";
  let turnaroundPrompt = "";
  for (const item of named) {
    const h = item.heading;
    if (/完整|一键|直出|常规|默认|GPT/i.test(h)) {
      if (!directPrompt) directPrompt = item.body;
    } else if (/①|Seed|抽卡|(?:MJ|MG)\s*(?:Prompt|提示词)/i.test(h)) {
      if (!mjSeedPrompt) mjSeedPrompt = item.body;
    } else if (/②|Reference|Turnaround|三转|精修|Final/i.test(h)) {
      if (!turnaroundPrompt) turnaroundPrompt = item.body;
    }
  }
  if (named.length >= 3) {
    if (!directPrompt) directPrompt = named[0].body;
    if (!mjSeedPrompt) mjSeedPrompt = named[1].body;
    if (!turnaroundPrompt) turnaroundPrompt = named[2].body;
  } else if (named.length === 2) {
    if (!mjSeedPrompt && !turnaroundPrompt) {
      if (/--profile\b/i.test(named[0].body) && !/--profile\b/i.test(named[1].body)) {
        mjSeedPrompt = named[0].body;
        if (/Use the attached/i.test(named[1].body)) turnaroundPrompt = named[1].body;
        else directPrompt = named[1].body;
      } else if (/--profile\b/i.test(named[1].body)) {
        directPrompt = named[0].body;
        mjSeedPrompt = named[1].body;
      } else {
        mjSeedPrompt = named[0].body;
        turnaroundPrompt = named[1].body;
      }
    } else if (directPrompt && !mjSeedPrompt) {
      mjSeedPrompt = named.find((x) => x.body !== directPrompt)?.body || "";
    } else if (mjSeedPrompt && !turnaroundPrompt && !directPrompt) {
      const other = named.find((x) => x.body !== mjSeedPrompt)?.body || "";
      if (/Use the attached/i.test(other)) turnaroundPrompt = other;
      else directPrompt = other;
    }
  } else if (named.length === 1) {
    if (/--profile\b/i.test(named[0].body)) {
      mjSeedPrompt = named[0].body;
      directPrompt = named[0].body.replace(/\s*--(?:p|profile)\s+\S+/gi, "").trim();
    } else {
      directPrompt = named[0].body;
    }
  }
  if (!directPrompt && turnaroundPrompt) {
    directPrompt = deriveDirectPromptFromTurnaround(turnaroundPrompt);
  }
  if (!directPrompt && mjSeedPrompt) {
    directPrompt = mjSeedPrompt.replace(/\s*--(?:p|profile)\s+\S+/gi, "").trim();
  }
  return { directPrompt, mjSeedPrompt, turnaroundPrompt };
}

function applyAssetCardToAsset(assetObj, card) {
  if (!card) return false;
  const baseDesc = stripMjBadgePrefix(card.description || assetObj.description || "");
  if (card.isMj) {
    let changed = false;
    if (card.mjSeedPrompt && assetObj.mjSeedPrompt !== card.mjSeedPrompt) {
      assetObj.mjSeedPrompt = card.mjSeedPrompt;
      changed = true;
    }
    if (card.turnaroundPrompt && assetObj.turnaroundPrompt !== card.turnaroundPrompt) {
      assetObj.turnaroundPrompt = card.turnaroundPrompt;
      changed = true;
    }
    if (assetHasReferenceImages(assetObj)) {
      const targetPrompt = card.turnaroundPrompt || card.prompt || "";
      const targetDesc = baseDesc ? `[MJ ② 待转三视图] ${baseDesc}` : "[MJ ② 待转三视图]";
      if (targetPrompt && assetObj.prompt !== targetPrompt) {
        assetObj.prompt = targetPrompt;
        changed = true;
      }
      if (assetObj.description !== targetDesc) {
        assetObj.description = targetDesc;
        changed = true;
      }
      return changed;
    }
    const seedBlock = card.mjSeedPrompt ? `\n\n【MJ 抽卡提示词】\n${card.mjSeedPrompt}` : "";
    const targetDesc = (baseDesc
      ? `[MJ ① 可一键直出 · 附MG词] ${baseDesc}`
      : "[MJ ① 可一键直出 · 附MG词]") + seedBlock;
    const directTargetPrompt = card.prompt || card.turnaroundPrompt || card.mjSeedPrompt || "";
    if (directTargetPrompt && assetObj.prompt !== directTargetPrompt) {
      assetObj.prompt = directTargetPrompt;
      changed = true;
    }
    if (assetObj.description !== targetDesc) {
      assetObj.description = targetDesc;
      changed = true;
    }
    return changed;
  }
  let changed = false;
  if (card.prompt && assetObj.prompt !== card.prompt) {
    assetObj.prompt = card.prompt;
    changed = true;
  }
  if (card.description && assetObj.description !== card.description) {
    assetObj.description = card.description;
    changed = true;
  }
  return changed;
}

function loadAssetCardPrompts(filePath) {
  const map = new Map();
  if (!fs.existsSync(filePath)) return map;
  const text = fs.readFileSync(filePath, "utf8");
  const blocks = text.split(/(?=^###\s+)/m);
  for (const blk of blocks) {
    const h = blk.match(/^###\s+(?:([^·\n]+?)\s*·\s*)?(.+?)\s*$/m);
    if (!h) continue;
    const rawName = (h[2] || "").trim();
    const cleanName = stripMjModeTag(rawName);
    const isMj =
      /[\[\【]\s*(?:MJ|MG)\b/i.test(rawName) ||
      /^[-*]?\s*(?:生成模式|生成引擎)\s*[：:]\s*(?:MJ|MG)\b/im.test(blk) ||
      /^####\s*①\s*(?:MJ|MG)\b/im.test(blk);
    const descM = blk.match(/^[-*]?\s*中文简述[：:]\s*(.+)$/m);
    const { directPrompt, mjSeedPrompt, turnaroundPrompt } = parseAssetCardPromptBlocks(blk, isMj);
    if (directPrompt || mjSeedPrompt || turnaroundPrompt || isMj) {
      const entry = {
        isMj,
        description: descM ? descM[1].trim() : "",
        prompt: directPrompt,
        mjSeedPrompt,
        turnaroundPrompt,
      };
      map.set(rawName, entry);
      if (cleanName) map.set(cleanName, entry);
    }
  }
  return map;
}

const { appendImportedStoryboards } = await import(
  path.join(APP_ROOT, "electron/storyboard-asset-pipeline.mjs")
);
const { normalizeHeadings, stripSegmentNotes } = await import(
  path.join(__dirname, "scripts", "normalize_headings.mjs")
);
const { readProject, writeProject } = await import(
  path.join(APP_ROOT, "electron/project-storage.mjs")
);
const { removeStoryboardDocuments } = await import(
  path.join(APP_ROOT, "electron/storyboard-removal.mjs")
);
const { organizeDocuments, groupChapters } = await import(
  path.join(APP_ROOT, "electron/chapters.mjs")
);
const { captureStoryboardSource } = await import(
  path.join(APP_ROOT, "electron/storyboard-source.mjs")
);

function isAppRunning() {
  try {
    const out = execSync('pgrep -f "墨鱼丸工作台.app/Contents/MacOS/Electron"', {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const args = {
    dryRun: false,
    force: false,
    preflight: false,
    staging: false,
    direct: false,
    overwriteAssets: false,
    useActive: false,
    drama: null,
    workspace: process.env.REVIEW_WORKSPACE || __dirname,
    files: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--force") args.force = true;
    else if (a === "--preflight") args.preflight = true;
    else if (a === "--staging") args.staging = true;
    else if (a === "--direct") args.direct = true;
    else if (a === "--overwrite-assets") args.overwriteAssets = true;
    else if (a === "--use-active") args.useActive = true;
    else if (a === "--drama" && argv[i + 1]) args.drama = argv[++i];
    else if (a === "--workspace" && argv[i + 1]) args.workspace = path.resolve(argv[++i]);
    else args.files.push(a);
  }
  return args;
}

function readLiveBridgeInfo() {
  const p = path.join(DATA_DIR, ".runtime-bridge.json");
  if (!fs.existsSync(p)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!info?.port || !info?.token || !info?.pid) return null;
    try {
      process.kill(Number(info.pid), 0);
    } catch {
      return null;
    }
    return info;
  } catch {
    return null;
  }
}

async function tryPushViaLiveBridge({ dramaId, dramaName, workspaceRoot, storyboardNames }) {
  const bridge = readLiveBridgeInfo();
  if (!bridge) return { used: false, reason: "bridge_unavailable" };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 800);
    const resp = await fetch(`http://127.0.0.1:${bridge.port}/staging/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": bridge.token,
      },
      body: JSON.stringify({
        dramaId,
        workspaceDir: workspaceRoot,
        storyboards: storyboardNames,
        sourceLabel: `CLI 静默推送 · ${dramaName}`,
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const data = await resp.json();
    if (resp.ok && data?.ok) {
      return { used: true, ok: true, data };
    }
    return { used: false, reason: data?.error || `HTTP ${resp.status}` };
  } catch (err) {
    return { used: false, reason: err?.name === "AbortError" ? "bridge_timeout_800ms" : err?.message || String(err) };
  }
}

function writePendingStagingFallback({ dramaDir, dramaId, workspaceRoot, storyboardNames }) {
  const revDir = path.join(dramaDir, "revisions");
  fs.mkdirSync(revDir, { recursive: true });
  const pendingPath = path.join(revDir, "pending_staging.json");
  writeAtomic(pendingPath, {
    dramaId,
    workspaceDir: workspaceRoot,
    storyboards: storyboardNames,
    sourceLabel: "离线/繁忙降级缓存，墨鱼丸启动后自动入候选轨",
    createdAt: new Date().toISOString(),
  });
  return pendingPath;
}

function collectFiles(storyboardDir, targets) {
  const cleanTargets = targets.filter((t) => typeof t === "string" && t.trim().length > 0);
  if (cleanTargets.length > 0) {
    return cleanTargets.map((t) => {
      const p = path.isAbsolute(t) ? t : path.join(storyboardDir, t);
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
        throw new Error(`找不到指定文件: ${p}`);
      }
      return p;
    });
  }
  if (!fs.existsSync(storyboardDir)) {
    throw new Error(`找不到分镜目录: ${storyboardDir}`);
  }
  return fs
    .readdirSync(storyboardDir)
    .filter((f) => /\.(md|txt|markdown)$/i.test(f) && !f.startsWith(".") && !f.startsWith("_") && f.toLowerCase() !== "readme.md")
    .map((f) => path.join(storyboardDir, f))
    .filter((p) => fs.statSync(p).isFile())
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }));
}

function writeAtomic(filePath, dataObj) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(dataObj), "utf8");
  fs.renameSync(tmp, filePath);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const WORKSPACE_ROOT = path.resolve(args.workspace || __dirname);
  const STORYBOARD_DIR = path.join(WORKSPACE_ROOT, "03_分镜成品");
  const ASSET_CARDS_FILE = path.join(WORKSPACE_ROOT, "04_资产与参考图", "出卡结果.md");
  const dramaMeta = loadDramaMeta(WORKSPACE_ROOT);

  if (!fs.existsSync(LIBRARY_FILE)) throw new Error(`找不到剧目索引文件: ${LIBRARY_FILE}`);
  const library = JSON.parse(fs.readFileSync(LIBRARY_FILE, "utf8"));

  // 安全闸门 1：严禁默认往 activeId 盲写！必须由 --drama 或 drama.meta.json 明确锁定目标剧目
  const explicitKey = args.drama || dramaMeta?.moyuwanDramaId || dramaMeta?.dramaId || dramaMeta?.moyuwanDramaName || null;
  let targetDrama = null;
  if (explicitKey) {
    targetDrama = library.dramas.find((d) => d.id === explicitKey || d.name === explicitKey) || null;
    if (!targetDrama) {
      const names = (library.dramas || []).map((d) => `  - ${d.name} (${d.id})`).join("\n");
      console.error(`❌ 未在墨鱼丸剧库中找到目标剧目: ${explicitKey}\n当前墨鱼丸可用剧目：\n${names}`);
      process.exit(1);
    }
  } else if (args.useActive) {
    targetDrama = library.dramas.find((d) => d.id === library.activeId) || library.dramas[0];
  } else {
    const activeObj = (library.dramas || []).find((d) => d.id === library.activeId);
    const names = (library.dramas || []).map((d) => `  - ${d.name} (${d.id})`).join("\n");
    console.error(
      `❌ 安全拦截：未锁定目标剧目（拒绝默认写入当前激活剧「${activeObj?.name || library.activeId}」，防止多项目写串）！\n` +
        `   请通过以下任一方式锁定目标剧目：\n` +
        `   1) 命令行传入 --drama "剧名或ID"\n` +
        `   2) 在工作区根目录放置 drama.meta.json（写入 moyuwanDramaId）\n` +
        `当前墨鱼丸可用剧目：\n${names}`
    );
    process.exit(2);
  }

  const dramaDir = path.join(DATA_DIR, "dramas", targetDrama.id);
  const projectFile = path.join(dramaDir, "project.json");
  if (!fs.existsSync(projectFile)) throw new Error(`找不到剧目数据文件: ${projectFile}`);

  // 优先走免重启 Live Bridge 静默推送到 Staging 候选轨（不杀墨鱼丸、不打断在跑视频、不刷新其他项目）
  if (!args.preflight && !args.dryRun && !args.direct) {
    const filesForBridge = collectFiles(STORYBOARD_DIR, args.files).map((fp) => path.basename(fp));
    if (filesForBridge.length > 0) {
      const br = await tryPushViaLiveBridge({
        dramaId: targetDrama.id,
        dramaName: targetDrama.name,
        workspaceRoot: WORKSPACE_ROOT,
        storyboardNames: filesForBridge,
      });
      if (br.used && br.ok) {
        if (br.data?.skipped) {
          console.log(`ℹ️ 「${targetDrama.name}」候选轨核对完成：${br.data.reason || "与当前正式轨一致"}（免重启）`);
        } else if (br.data?.deduplicated) {
          console.log(`ℹ️ 「${targetDrama.name}」候选轨已有相同待合入版本，无需重复推送（免重启）`);
        } else {
          const s = br.data?.summary || {};
          console.log(`✅ 免重启热推送成功！已静默写入「${targetDrama.name}」Staging 候选轨（ID: ${br.data?.revisionId || ""}）`);
          console.log(`   变动：更新 ${s.totalModified || 0} 段 / 新增 ${s.totalAdded || 0} 段 / 已出片自动保护 ${s.totalCompletedProtected || 0} 段`);
          console.log(`   → 绝不打断其他剧目与在跑视频；切入「${targetDrama.name}」时顶栏可一键对比合入。`);
        }
        return;
      }
      if (args.staging) {
        const fallbackPath = writePendingStagingFallback({
          dramaDir,
          dramaId: targetDrama.id,
          workspaceRoot: WORKSPACE_ROOT,
          storyboardNames: filesForBridge,
        });
        console.log(`⏳ 墨鱼丸本地事务桥暂不可用（${br.reason}），已自动降级写入离线候选缓存：`);
        console.log(`   ${fallbackPath}`);
        console.log(`   → 下次打开墨鱼丸时将自动收进「${targetDrama.name}」Staging 候选轨。`);
        return;
      }
    }
  }

  // 安全闸门 2：在跑视频任务熔断检查（preflight 扫描全剧库防止误杀重启；普通同步扫描目标剧）
  if (!args.force && !args.dryRun) {
    const dramasToInspect = args.preflight ? (library.dramas || []) : [targetDrama];
    const busyList = [];
    for (const d of dramasToInspect) {
      const pf = path.join(DATA_DIR, "dramas", d.id, "project.json");
      if (!fs.existsSync(pf)) continue;
      try {
        const st = await readProject(pf);
        const activeJobs = findActiveJobs(st);
        if (activeJobs.length > 0) {
          busyList.push({ dramaName: d.name, dramaId: d.id, count: activeJobs.length });
        }
      } catch {}
    }
    if (busyList.length > 0) {
      const desc = busyList.map((b) => `  - 「${b.dramaName}」有 ${b.count} 个进行中/排队中任务`).join("\n");
      console.error(
        `🛑 安全熔断：检测到墨鱼丸后台存在正在出片/排队的任务，已取消本次同步与重启，保护你的任务不被中断：\n${desc}\n` +
          `   → 你的新分镜已安全保存在本地目录：${STORYBOARD_DIR}\n` +
          `   → 请等上述出片任务完成后再执行同步（如确需强制执行请加 --force）。`
      );
      process.exit(2);
    }
  }

  if (args.preflight) {
    console.log(`✅ 预检通过：目标剧目已锁定为「${targetDrama.name}」(${targetDrama.id})，当前无在跑视频任务，可安全同步。`);
    console.log(`   工作区目录：${WORKSPACE_ROOT}`);
    return;
  }

  if (!args.dryRun && !args.force && isAppRunning()) {
    console.error(
      "❌ 检测到「墨鱼丸工作台」正在运行！\n" +
        "   为避免软件退出时用内存覆盖磁盘数据，请先退出墨鱼丸后再运行本脚本（或通过「一键同步到墨鱼丸.command」先预检再安全同步，或加 --dry-run 预览）。"
    );
    process.exit(1);
  }

  const files = collectFiles(STORYBOARD_DIR, args.files);
  if (files.length === 0) {
    console.log(`ℹ️ ${STORYBOARD_DIR} 中暂无可同步的 .md / .txt 分镜文件（目标剧目：${targetDrama.name}）。`);
    return;
  }

  let state = await readProject(projectFile);
  state.documents ||= [];
  state.videos ||= [];

  const incoming = files.map((fp) => ({
    fp,
    name: path.basename(fp),
    content: stripSegmentNotes(
      normalizeHeadings(fs.readFileSync(fp, "utf8"), path.basename(fp)).text
    ).text,
  }));

  const stripInfoAudioMeta = (segText) =>
    segText
      .replace(/^[ \t]*【信息音频(?:】\s*[：:]|[：:])[^\n]+\r?\n/gm, "")
      .replace(/\[\s*\d+(?:\.\d+)?\s*[-–~～]\s*\d+(?:\.\d+)?\s*(?:s|秒)?\s*\]\s*/gi, "");
  const stripOuterSixAndFence = (segText) =>
    stripInfoAudioMeta(
      segText.replace(
        /(^#{2,6}[ \t]*[^\n]*第\s*\d+\s*段[^\n]*\n)(?:(?!^#{1,6}[ \t]).*\r?\n)*?```(?:text)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gm,
        "$1\n$2"
      )
    );
  const legacyStripOuterSixAndFence = (segText) =>
    stripInfoAudioMeta(
      segText.replace(
        /(^#{1,6}[ \t]*第[^\n]+\n)[\s\S]*?```(?:text)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gm,
        "$1\n$2"
      )
    );

  const existingByName = new Map();
  for (const d of state.documents) {
    if (!d.manualStoryboard && !d.sourceOwnerId) existingByName.set(d.name, d);
  }
  const replaceIds = [];
  const toImport = [];
  const unchanged = [];
  for (const item of incoming) {
    const old = existingByName.get(item.name);
    const oldSource = old?.sourceSnapshot?.content ?? old?.content;
    const cleanedItem = stripOuterSixAndFence(item.content);
    const legacyCleaned = legacyStripOuterSixAndFence(item.content);
    const expectedSegCount = (item.content.match(/^#{2,6}[ \t]*[^\n]*第\s*\d+\s*段[^\n]*/gm) || []).length;
    const oldVideoCount = old ? (state.videos || []).filter((v) => v.docId === old.id).length : 0;
    const segCountOk = expectedSegCount === 0 || oldVideoCount === expectedSegCount;
    if (
      old &&
      segCountOk &&
      (oldSource === cleanedItem ||
        old.content === cleanedItem ||
        oldSource === legacyCleaned ||
        old.content === legacyCleaned)
    ) {
      unchanged.push(item.name);
      continue;
    }
    if (old) replaceIds.push(old.id);
    toImport.push(item);
  }

  const nowIso = new Date().toISOString();
  let nextState = state;
  let added = [];

  if (toImport.length > 0) {
    if (replaceIds.length) state = removeStoryboardDocuments(state, replaceIds);

    const raw = toImport.map((item) => {
      const id = randomUUID();
      const dir = path.join(dramaDir, "documents", id);
      const originalPath = path.join(dir, item.name);
      if (!args.dryRun) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(originalPath, item.content, "utf8");
      }
      return { id, name: item.name, content: item.content, originalPath };
    });
    const newDocs = organizeDocuments(raw).map((d) =>
      captureStoryboardSource({ ...d, importedAt: nowIso })
    );
    const res = appendImportedStoryboards(state, newDocs);
    nextState = res.state;
    added = res.added;

    const addedDocIds = new Set(added.map((d) => d.id));
    for (const v of nextState.videos || []) {
      if (!addedDocIds.has(v.docId) || typeof v.content !== "string") continue;
      const m = v.content.match(/```(?:text)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
      if (m) v.content = stripInfoAudioMeta(m[1]).trim();
    }
    for (const d of nextState.documents || []) {
      if (!addedDocIds.has(d.id)) continue;
      if (typeof d.content === "string") d.content = stripOuterSixAndFence(d.content);
      if (d.sourceSnapshot && typeof d.sourceSnapshot.content === "string") {
        d.sourceSnapshot.content = stripOuterSixAndFence(d.sourceSnapshot.content);
      }
    }
  }

  const assetCards = loadAssetCardPrompts(ASSET_CARDS_FILE);
  let assetsUpdated = 0;
  for (const a of nextState.assets || []) {
    if (a.locked || (!args.overwriteAssets && Array.isArray(a.images) && a.images.length > 0)) continue;
    const card = assetCards.get(a.name);
    if (!card) continue;
    if (applyAssetCardToAsset(a, card)) assetsUpdated++;
  }

  if (toImport.length === 0 && assetsUpdated === 0) {
    console.log("ℹ️ 所有分镜与资产提示词均已是最新，无需重复写入。");
    return;
  }

  const chapters = groupChapters(nextState.documents || [], nextState.videos || []);
  const summary = {
    drama: `${targetDrama.name} (${targetDrama.id})`,
    新导入: added.map((d) => d.name),
    替换旧版: replaceIds.length,
    未变化跳过: unchanged,
    回填资产提示词: assetsUpdated,
    totalDocuments: (nextState.documents || []).length,
    totalChapters: chapters.length,
    totalVideos: (nextState.videos || []).length,
    totalAssets: (nextState.assets || []).length,
  };

  if (args.dryRun) {
    console.log("🔍 [Dry Run] 解析预览结果（未写入磁盘）：");
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const backupsRoot = path.join(dramaDir, "sync-backups");
  const backupDir = path.join(backupsRoot, nowIso.replace(/[:.]/g, "-"));
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(projectFile, path.join(backupDir, "project.json"));
  const partsDir = path.join(dramaDir, "project-parts");
  if (fs.existsSync(partsDir)) {
    fs.cpSync(partsDir, path.join(backupDir, "project-parts"), { recursive: true });
  }
  pruneOldBackups(backupsRoot, MAX_BACKUPS_KEEP);

  await writeProject(projectFile, nextState);

  const nextLibrary = {
    ...library,
    dramas: library.dramas.map((d) =>
      d.id === targetDrama.id
        ? {
            ...d,
            updatedAt: nowIso,
            documentCount: summary.totalDocuments,
            chapterCount: summary.totalChapters,
            videoCount: summary.totalVideos,
            assetCount: summary.totalAssets,
          }
        : d
    ),
  };
  writeAtomic(LIBRARY_FILE, nextLibrary);

  console.log("✅ 已成功同步写入墨鱼丸工作台！");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("❌ 同步失败：", err?.message || err);
  process.exit(1);
});
