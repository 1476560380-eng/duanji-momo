/**
 * 导演审片台 · ④ 视频生成生产路由与多工作区引擎管理器 (v2.6.0)
 * - 100% 挂载到 review_server.mjs (http://127.0.0.1:3890)
 * - 按工作区 (ws.id + ws.moyuwanDramaId) 严格隔离 SQLite 与成片目录，零串剧
 * - 100% 只读热同步墨鱼丸 settings.json / project-parts / media
 * - 实盘通道需在右上角「🔑 通道密钥绑定」粘贴一次 Key（本地 0600 权限保存），未绑 Key 前安全拦截不乱跑
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { VideoStudioStore } from "./sqlite_store.mjs";
import { AdapterRuntimeHost, guessMimeType, resolveMediaBin } from "./adapter_runner.mjs";
import { VideoQueueWorker, extractReadableRemoteId } from "./queue_worker.mjs";
import { VideoStudioService } from "./video_gen_service.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const _mediaJobInflight = new Map();
let _mediaJobActive = 0;
const _mediaJobWaiters = [];
function runBoundedMediaTask(fn, maxConcurrent = 6) {
  return new Promise((resolve, reject) => {
    const start = () => {
      _mediaJobActive++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          _mediaJobActive--;
          if (_mediaJobWaiters.length > 0) _mediaJobWaiters.shift()();
        });
    };
    if (_mediaJobActive < maxConcurrent) start();
    else _mediaJobWaiters.push(start);
  });
}

const _thumbPruneLastMs = new Map();
function scheduleThumbCachePrune(thumbCacheDir, maxFiles = 2500, targetFiles = 2000) {
  if (!thumbCacheDir) return;
  const now = Date.now();
  const prev = _thumbPruneLastMs.get(thumbCacheDir) || 0;
  if (now - prev < 10 * 60 * 1000) return;
  _thumbPruneLastMs.set(thumbCacheDir, now);
  setImmediate(async () => {
    try {
      const names = await fs.promises.readdir(thumbCacheDir);
      if (names.length <= maxFiles) return;
      const stats = await Promise.all(
        names.map(async (name) => {
          const full = path.join(thumbCacheDir, name);
          try {
            const st = await fs.promises.stat(full);
            return { full, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
      );
      const valid = stats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
      const toDelete = valid.slice(0, Math.max(0, valid.length - targetFiles));
      for (const item of toDelete) {
        try { await fs.promises.unlink(item.full); } catch {}
      }
    } catch {}
  });
}

function stripHeavyJobFields(j) {
  if (!j || typeof j !== "object") return j;
  // payload (~2.1MB/80条) 与 raw remoteToken (~1.3MB/80条) 仅后台 worker 使用，严禁随 SSE/bootstrap 下发至浏览器，防 Chromium Mojo IPC 崩溃！
  const { payload: _dropPayload, remoteToken: _dropRawToken, ...slim } = j;
  return slim;
}

function snapThumbBucket(rawW) {
  const n = Number(rawW || 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n <= 96) return 64;
  if (n <= 320) return 240;
  return 640;
}

function serveFileWithRange(req, res, filePath, cacheControl = "") {
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }
  const stat = fs.statSync(filePath);
  const mime = guessMimeType(filePath);
  const range = req.headers.range;
  const extraHeaders = cacheControl ? { "Cache-Control": cacheControl } : {};

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    if (start >= stat.size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Type": mime,
      ...extraHeaders,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    "Accept-Ranges": "bytes",
    "Content-Length": stat.size,
    "Content-Type": mime,
    ...extraHeaders,
  });
  fs.createReadStream(filePath).pipe(res);
}

async function serveImageOrThumb(req, res, srcPath, thumbCacheDir, rawW) {
  if (!srcPath || !fs.existsSync(srcPath)) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }
  const bucket = snapThumbBucket(rawW);
  const ext = path.extname(srcPath).toLowerCase();
  const isResizableImg = [".png", ".jpg", ".jpeg", ".webp"].includes(ext);
  if (!bucket || !isResizableImg || !thumbCacheDir) {
    serveFileWithRange(req, res, srcPath, "public, max-age=86400");
    return;
  }
  const stat = fs.statSync(srcPath);
  const key = crypto
    .createHash("sha1")
    .update(`${srcPath}:${Math.floor(stat.mtimeMs)}:${stat.size}:${bucket}`)
    .digest("hex");
  const outPath = path.join(thumbCacheDir, `th_${bucket}_${key}.jpg`);

  if (fs.existsSync(outPath)) {
    serveFileWithRange(req, res, outPath, "public, max-age=604800, immutable");
    return;
  }

  try {
    let p = _mediaJobInflight.get(outPath);
    if (!p) {
      p = runBoundedMediaTask(async () => {
        if (fs.existsSync(outPath)) return outPath;
        fs.mkdirSync(thumbCacheDir, { recursive: true });
        const tmpOut = `${outPath}.${process.pid}.${Date.now()}.tmp.jpg`;
        try {
          if (process.platform === "darwin" && ext !== ".webp") {
            await execFileAsync(
              "sips",
              ["-Z", String(bucket), "-s", "format", "jpeg", "-s", "formatOptions", "80", srcPath, "--out", tmpOut],
              { timeout: 12000 }
            );
          } else {
            await execFileAsync(
              resolveMediaBin("ffmpeg"),
              ["-hide_banner", "-loglevel", "error", "-y", "-i", srcPath, "-vf", `scale='min(${bucket},iw)':-2`, "-q:v", "4", tmpOut],
              { timeout: 12000 }
            );
          }
          if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 0) {
            fs.renameSync(tmpOut, outPath);
            scheduleThumbCachePrune(thumbCacheDir);
            return outPath;
          }
        } catch {
          try { fs.unlinkSync(tmpOut); } catch {}
        }
        return srcPath;
      });
      _mediaJobInflight.set(outPath, p);
      p.finally(() => {
        if (_mediaJobInflight.get(outPath) === p) _mediaJobInflight.delete(outPath);
      });
    }
    const finalPath = await p;
    serveFileWithRange(req, res, finalPath, "public, max-age=604800");
  } catch {
    serveFileWithRange(req, res, srcPath, "public, max-age=86400");
  }
}

async function serveVideoPoster(req, res, videoPath, thumbCacheDir) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }
  const stat = fs.statSync(videoPath);
  const key = crypto
    .createHash("sha1")
    .update(`poster:${videoPath}:${Math.floor(stat.mtimeMs)}:${stat.size}`)
    .digest("hex");
  const outPath = path.join(thumbCacheDir, `vp_${key}.jpg`);

  if (fs.existsSync(outPath)) {
    serveFileWithRange(req, res, outPath, "public, max-age=604800, immutable");
    return;
  }

  try {
    let p = _mediaJobInflight.get(outPath);
    if (!p) {
      p = runBoundedMediaTask(async () => {
        if (fs.existsSync(outPath)) return outPath;
        fs.mkdirSync(thumbCacheDir, { recursive: true });
        const tmpOut = `${outPath}.${process.pid}.${Date.now()}.tmp.jpg`;
        try {
          await execFileAsync(
            resolveMediaBin("ffmpeg"),
            ["-hide_banner", "-loglevel", "error", "-y", "-ss", "0.2", "-i", videoPath, "-vframes", "1", "-vf", "scale=360:-2", "-q:v", "4", tmpOut],
            { timeout: 12000 }
          );
          if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 0) {
            fs.renameSync(tmpOut, outPath);
            scheduleThumbCachePrune(thumbCacheDir);
            return outPath;
          }
        } catch {
          try { fs.unlinkSync(tmpOut); } catch {}
        }
        return "";
      }, 4);
      _mediaJobInflight.set(outPath, p);
      p.finally(() => {
        if (_mediaJobInflight.get(outPath) === p) _mediaJobInflight.delete(outPath);
      });
    }
    const finalPath = await p;
    if (finalPath && fs.existsSync(finalPath)) {
      serveFileWithRange(req, res, finalPath, "public, max-age=604800");
      return;
    }
  } catch {}
  res.writeHead(404);
  res.end("Poster Not Available");
}

async function readJson(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  return JSON.parse(body || "{}");
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Workspace",
  });
  res.end(JSON.stringify(data));
}

export function createVideoGenHandler({ moyuwanDataDir, toolsDir }) {
  const settingsPath = path.join(moyuwanDataDir, "settings.json");
  const moyuwanMediaDir = path.join(moyuwanDataDir, "media");
  const providerKeysPath = path.join(toolsDir, ".videogen_provider_keys.json");

  const contexts = new Map(); // cacheKey -> { store, adapterHost, worker, service, dirs, sseClients, timer }

  function resolveDramaIdForWs(ws) {
    const candidate = String(ws?.moyuwanDramaId || "").trim();
    if (candidate && candidate !== "__workspace__") {
      const dramaDir = path.join(moyuwanDataDir, "dramas", candidate);
      if (fs.existsSync(dramaDir)) return candidate;
    }
    // 兜底：若当前工作区未显式绑定剧目 ID，尝试按名称在墨鱼丸 dramas 目录下匹配
    const dramasRoot = path.join(moyuwanDataDir, "dramas");
    if (fs.existsSync(dramasRoot)) {
      const dirs = fs.readdirSync(dramasRoot).filter((d) => fs.existsSync(path.join(dramasRoot, d, "project.json")));
      for (const d of dirs) {
        try {
          const pj = JSON.parse(fs.readFileSync(path.join(dramasRoot, d, "project.json"), "utf8"));
          const nm = String(pj.name || pj.title || "").trim();
          if (nm && (nm === ws?.name || nm === ws?.moyuwanDramaName || nm.includes(ws?.id || ""))) {
            return d;
          }
        } catch {}
      }
      if (dirs.length > 0) return dirs[0];
    }
    return "";
  }

  function getOrCreateContext(ws) {
    const dramaId = resolveDramaIdForWs(ws);
    if (!dramaId) {
      throw new Error(`当前工作区「${ws?.name || ws?.id || "default"}」尚未绑定墨鱼丸剧目目录`);
    }
    const wsId = String(ws?.id || "default");
    const cacheKey = `${wsId}::${dramaId}`;
    if (contexts.has(cacheKey)) return contexts.get(cacheKey);

    const reviewDir = ws?.reviewDir || path.join(ws?.root || toolsDir, "05_审片复盘");
    const storyboardDir = ws?.storyboardDir || path.join(ws?.root || toolsDir, "03_分镜成品");
    const storageRoot = path.join(reviewDir, "video_studio");
    fs.mkdirSync(storageRoot, { recursive: true });

    const dirs = {
      storageRoot,
      dbPath: path.join(storageRoot, "video_studio.sqlite"),
      mediaOutputDir: path.join(storageRoot, "generated-videos"),
      tailCacheDir: path.join(storageRoot, "tail-frames"),
      desktopExportDir: path.join(ws?.root || storageRoot, "06_成片导出"),
      reviewBoardsDir: path.join(reviewDir, "storyboards"),
      reviewFramesDir: path.join(reviewDir, "frames"),
      sandboxStoryboardsDir: path.join(storageRoot, "storyboards"),
      extractedVoicesDir: path.join(storageRoot, "extracted-voices"),
      customRefsDir: path.join(storageRoot, "custom-refs"),
      tempUploadsDir: path.join(storageRoot, "tmp-uploads"),
      thumbCacheDir: path.join(storageRoot, "thumb-cache"),
    };
    for (const d of [
      dirs.mediaOutputDir,
      dirs.tailCacheDir,
      dirs.desktopExportDir,
      dirs.sandboxStoryboardsDir,
      dirs.extractedVoicesDir,
      dirs.customRefsDir,
      dirs.tempUploadsDir,
      dirs.thumbCacheDir,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const dramaDir = path.join(moyuwanDataDir, "dramas", dramaId);
    const store = new VideoStudioStore(dirs.dbPath);
    const adapterHost = new AdapterRuntimeHost({
      settingsPath,
      providerKeysPath,
      moyuwanMediaDir,
      extraLocalMediaDirs: [
        dirs.tailCacheDir,
        dirs.mediaOutputDir,
        dirs.reviewBoardsDir,
        dirs.reviewFramesDir,
        dirs.sandboxStoryboardsDir,
        dirs.extractedVoicesDir,
        dirs.customRefsDir,
      ].filter(Boolean),
      store,
      allowLiveNetwork: true,
    });

    let serviceRef = null;
    const worker = new VideoQueueWorker({
      store,
      adapterHost,
      mediaOutputDir: dirs.mediaOutputDir,
      tailCacheDir: dirs.tailCacheDir,
      desktopExportDir: dirs.desktopExportDir,
      maxConcurrency: 10,
      staggerMs: 1300,
      pollIntervalMs: 4500,
      relay429BackoffMs: 15000,
      enableCaffeinate: true,
      getMoyuwanActiveVideoCount: () => serviceRef?.getActiveExternalCount() || 0,
      getCurrentPromptHash: (job) => serviceRef?.getCurrentPromptHashForJob(job) || "",
      rebuildLatestPayloadIfChanged: async (job) => {
        if (!serviceRef) return null;
        serviceRef.ensureFreshMoyuwanSync();
        const dry = serviceRef.previewSegmentDryRun(job.videoId);
        return dry
          ? { payload: dry.activePayload, promptHash: serviceRef.getCurrentPromptHashForJob(job) }
          : null;
      },
      onVideoCompleted: ({ chapterNum, segNum, filePath }) => {
        try {
          serviceRef?.autoAppendUnifiedClip({ chapterNum, segNum, srcPath: filePath });
        } catch {}
      },
    });

    const service = new VideoStudioService({
      workspaceId: wsId,
      dramaDir,
      localStoryboardDir: storyboardDir,
      localReviewDir: reviewDir,
      moyuwanMediaDir,
      store,
      adapterHost,
      worker,
      exportConfigPath: path.join(toolsDir, ".videogen_export_config.json"),
    });
    service.sandboxStoryboardsDir = dirs.sandboxStoryboardsDir;
    service.extractedVoicesDir = dirs.extractedVoicesDir;
    service.customRefsDir = dirs.customRefsDir;
    serviceRef = service;
    void adapterHost._probeMoyuwanBridgeProxySupported();
    worker.start();

    const buildAllProviderMap = () => {
      const m = new Map();
      for (const pv of adapterHost.loadProviders()) {
        if (pv?.id) m.set(pv.id, pv);
      }
      for (const pv of adapterHost.listEnabledVideoProviders()) {
        if (pv?.id) m.set(pv.id, { ...(m.get(pv.id) || {}), ...pv });
      }
      return m;
    };

    const enrichSingleJob = (j, provById, effMarks) => {
      if (!j) return null;
      const pv = provById.get(j.providerId);
      const mdl = (pv?.videoModels || pv?.modelCatalog || []).find((m) => m.id === j.modelId);
      const disabledSuffix = pv && pv.enabled === false ? " (已停用)" : "";
      let resultFilePath = "";
      let resultVideoUrl = "";
      let resolvedVersionId = j.resultVersionId || "";
      const markInfo = effMarks.get(j.videoId) || null;
      let isMarked = false;

      if (j.status === "completed") {
        const vers = store.getVideoVersions(wsId, dramaId, j.videoId);
        const hitVer = (j.resultVersionId && vers.find((v) => v.versionId === j.resultVersionId)) || vers[0];
        if (hitVer) {
          resolvedVersionId = hitVer.versionId;
          isMarked = Boolean(
            markInfo &&
            (markInfo.source === "moyuwan" || !markInfo.versionId || markInfo.versionId === hitVer.versionId)
          );
          resultFilePath = service.resolveBestRevealFilePath(
            hitVer,
            { videoId: j.videoId, chapterNum: j.chapterNum, segNum: j.segNum },
            isMarked ? markInfo : null
          );
          resultVideoUrl = String(hitVer.mediaRelPath || "").startsWith("generated-videos/")
            ? `/api/videogen/gen-media/${encodeURIComponent(hitVer.mediaId)}`
            : `/api/videogen/media/${encodeURIComponent(hitVer.mediaId)}`;
        }
      }
      return {
        ...stripHeavyJobFields(j),
        providerName: pv?.name ? `${pv.name}${disabledSuffix}` : (j.providerId || "未知通道"),
        modelName: mdl?.name || j.modelId || "默认模型",
        remoteDisplayId: extractReadableRemoteId(j.remoteToken),
        resultVersionId: resolvedVersionId,
        resultFilePath,
        resultVideoUrl,
        isMarked,
        markedExportPath: isMarked && markInfo?.existsOnDisk ? markInfo.absPath : "",
      };
    };

    const enrichQueueSummary = () => {
      const rawQ = worker.getQueueSummary({ workspaceId: wsId, dramaId });
      const provById = buildAllProviderMap();
      const effMarks = service.getEffectiveMarkedMap();
      const markedExport = service.getMarkedExportSummary();

      const richJobs = (rawQ.jobs || []).map((j) => enrichSingleJob(j, provById, effMarks));
      return {
        ...rawQ,
        markedExport,
        outputDirs: {
          mediaOutputDir: dirs.mediaOutputDir,
          desktopExportDir: dirs.desktopExportDir,
          markedExportDir: markedExport.targetDir,
        },
        jobs: richJobs,
      };
    };

    // 二期增量差量推送：仅下发变更的 1 条 job + 统计计数（~1.5 KB），500~1000 条任务也恒定极速！
    const enrichQueueDeltaSummary = (changedRawJob) => {
      const rawQ = worker.getQueueSummary({ workspaceId: wsId, dramaId });
      const provById = buildAllProviderMap();
      const effMarks = service.getEffectiveMarkedMap();
      const markedExport = service.getMarkedExportSummary();
      const { jobs: _omitAllJobs, ...metaOnly } = rawQ;
      const latestRaw = (rawQ.jobs || []).find((x) => x.jobId === changedRawJob?.jobId) || changedRawJob;
      return {
        ...metaOnly,
        deltaOnly: true,
        totalJobCount: (rawQ.jobs || []).length,
        markedExport,
        outputDirs: {
          mediaOutputDir: dirs.mediaOutputDir,
          desktopExportDir: dirs.desktopExportDir,
          markedExportDir: markedExport.targetDir,
        },
        changedJob: latestRaw ? enrichSingleJob(latestRaw, provById, effMarks) : null,
      };
    };

    const sseClients = new Set();
    const broadcastSseFrame = (obj) => {
      if (sseClients.size === 0) return;
      const payload = JSON.stringify(obj);
      for (const clientRes of sseClients) {
        if (clientRes.writableEnded || clientRes.destroyed) {
          sseClients.delete(clientRes);
          continue;
        }
        try {
          clientRes.write(`data: ${payload}\n\n`);
        } catch {
          sseClients.delete(clientRes);
        }
      }
    };

    // 25 秒轻量心跳，彻底杜绝笔记本合盖休眠再唤醒后的 SSE 假在线状态
    const sseHeartbeatTimer = setInterval(() => {
      if (sseClients.size === 0) return;
      broadcastSseFrame({ event: "ping", ts: Date.now() });
    }, 25000);
    sseHeartbeatTimer.unref?.();

    let _sseCoalesceTimer = null;
    let _pendingSseEvt = null;
    const emitSlimWorkerSse = (evt) => {
      if (!evt || sseClients.size === 0) return;
      const rawJob = evt.data?.job || null;
      const queuePayload = rawJob ? enrichQueueDeltaSummary(rawJob) : enrichQueueSummary();
      const slimData = rawJob
        ? { ...evt.data, job: queuePayload.changedJob || { ...stripHeavyJobFields(rawJob), remoteDisplayId: extractReadableRemoteId(rawJob.remoteToken) } }
        : evt.data;
      broadcastSseFrame({
        ...evt,
        data: slimData,
        queue: queuePayload,
      });
    };
    const flushCoalescedSse = () => {
      if (_sseCoalesceTimer) {
        clearTimeout(_sseCoalesceTimer);
        _sseCoalesceTimer = null;
      }
      const evt = _pendingSseEvt;
      _pendingSseEvt = null;
      emitSlimWorkerSse(evt);
    };

    worker.on("sse", (evt) => {
      if (sseClients.size === 0) return;
      const st = evt?.data?.job?.status || "";
      const isImmediate =
        evt?.event === "segment_video_ready" ||
        evt?.event === "queue_paused" ||
        evt?.event === "queue_resumed" ||
        ["completed", "failed", "cancelled", "unconfirmed_manual"].includes(st);
      if (isImmediate) {
        if (_sseCoalesceTimer) {
          clearTimeout(_sseCoalesceTimer);
          _sseCoalesceTimer = null;
          _pendingSseEvt = null;
        }
        emitSlimWorkerSse(evt);
        return;
      }
      // 高并发轮询（10/10 并发每 4.5s）自动 280ms 合并发包 + 1.5KB 增量差量推送，彻底避免浏览器 SSE/IPC 风暴
      _pendingSseEvt = evt;
      if (!_sseCoalesceTimer) {
        _sseCoalesceTimer = setTimeout(flushCoalescedSse, 280);
        _sseCoalesceTimer.unref?.();
      }
    });

    const syncTimer = setInterval(() => {
      try {
        const prevSettingsMtime = adapterHost._settingsMtimeMs;
        adapterHost.loadProviders();
        const settingsChanged = prevSettingsMtime > 0 && adapterHost._settingsMtimeMs > prevSettingsMtime;
        const dramaChanged = service.ensureFreshMoyuwanSync();
        if (settingsChanged || dramaChanged) {
          broadcastSseFrame({
            event: "external_source_synced",
            data: { settingsChanged, dramaChanged },
            queue: enrichQueueSummary(),
          });
        }
      } catch {}
    }, 2000);
    syncTimer.unref?.();

    const ctx = { wsId, dramaId, store, adapterHost, worker, service, dirs, sseClients, syncTimer, enrichQueueSummary };
    contexts.set(cacheKey, ctx);
    return ctx;
  }

  async function handleRequest(req, res, urlObj, ws) {
    const p = decodeURIComponent(urlObj.pathname);
    if (p !== "/videogen" && !p.startsWith("/api/videogen/")) {
      return false;
    }

    if (p === "/videogen" && req.method === "GET") {
      const html = fs.readFileSync(path.join(__dirname, "video_gen_ui.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return true;
    }

    try {
      if (p === "/api/videogen/ping") {
        sendJson(res, 200, { ok: true, ts: Date.now(), pid: process.pid });
        return true;
      }

      // 支持墨鱼丸全部 6 部剧跨域快速查询各章资产缺图统计（即使该剧尚未建审片台工作区也能直读墨鱼丸分片秒回）
      if (p === "/api/videogen/chapter-grid-stats") {
        const reqDramaId = String(urlObj.searchParams.get("dramaId") || "").trim();
        const reqDramaName = String(urlObj.searchParams.get("dramaName") || "").trim();
        const wsMatchesReq =
          (!reqDramaId && !reqDramaName) ||
          (reqDramaId && reqDramaId === ws?.moyuwanDramaId) ||
          (reqDramaName && (reqDramaName === ws?.name || reqDramaName === ws?.moyuwanDramaName));

        if (wsMatchesReq) {
          try {
            const ctx = getOrCreateContext(ws);
            sendJson(res, 200, ctx.service.getChapterGridStats());
            return true;
          } catch {}
        }

        // 兜底：任意墨鱼丸剧目直读分片轻量计算各章资产完备度
        const dramasRoot = path.join(moyuwanDataDir, "dramas");
        let targetDir = reqDramaId ? path.join(dramasRoot, path.basename(reqDramaId)) : "";
        if ((!targetDir || !fs.existsSync(path.join(targetDir, "project.json"))) && reqDramaName && fs.existsSync(dramasRoot)) {
          for (const d of fs.readdirSync(dramasRoot)) {
            const pjFile = path.join(dramasRoot, d, "project.json");
            if (!fs.existsSync(pjFile)) continue;
            try {
              const pj = JSON.parse(fs.readFileSync(pjFile, "utf8"));
              if (String(pj.name || pj.title || "").trim() === reqDramaName) {
                targetDir = path.join(dramasRoot, d);
                break;
              }
            } catch {}
          }
        }
        if (targetDir && fs.existsSync(path.join(targetDir, "project.json"))) {
          const { loadMoyuwanDramaReadOnly } = await import("./video_gen_service.mjs");
          const { pickCanonicalAssetImage } = await import("./prompt_assembler.mjs");
          const snap = loadMoyuwanDramaReadOnly(targetDir);
          const imgOk = new Map(snap.assets.map((a) => [a.id, pickCanonicalAssetImage(a, moyuwanMediaDir).hasImage]));
          const docIdsByChap = new Map();
          const segsByChap = new Map();
          const doneVids = new Set(snap.slimCompletedVideoJobs.map((j) => j.assetId || j.videoId).filter(Boolean));
          const doneByChap = new Map();
          for (const v of snap.videos) {
            if (!v.chapterNumber) continue;
            const ch = Number(v.chapterNumber);
            if (!docIdsByChap.has(ch)) docIdsByChap.set(ch, new Set());
            if (v.docId) docIdsByChap.get(ch).add(v.docId);
            segsByChap.set(ch, (segsByChap.get(ch) || 0) + 1);
            if (doneVids.has(v.id)) doneByChap.set(ch, (doneByChap.get(ch) || 0) + 1);
          }
          const chapters = {};
          for (const [ch, dSet] of docIdsByChap.entries()) {
            const linked = snap.assets.filter((a) =>
              (a.refs || []).some((r) => (r.docId && dSet.has(r.docId)) || Number(r.chapterNumber) === ch)
            );
            let missingCore = 0;
            let missingUi = 0;
            for (const a of linked) {
              if (!imgOk.get(a.id)) {
                if (String(a.name || "").startsWith("UI·") || a.uiRole) missingUi++;
                else missingCore++;
              }
            }
            chapters[ch] = {
              chapter: ch,
              segments: segsByChap.get(ch) || 0,
              completedVideos: doneByChap.get(ch) || 0,
              outdatedVideos: 0,
              totalLinked: linked.length,
              missingAll: missingCore + missingUi,
              missingCore,
              missingUi,
            };
          }
          sendJson(res, 200, { ok: true, dramaId: snap.dramaId, dramaName: snap.name, totalAssets: snap.assets.length, chapters });
          return true;
        }
        sendJson(res, 200, { ok: false, chapters: {} });
        return true;
      }

      const ctx = getOrCreateContext(ws);
      const { wsId, dramaId, store, adapterHost, worker, service, dirs, sseClients, enrichQueueSummary } = ctx;

      if (p === "/api/videogen/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ event: "connected", queue: enrichQueueSummary() })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return true;
      }

      if (p === "/api/videogen/bootstrap") {
        const boot = service.getBootstrap();
        sendJson(res, 200, {
          ...boot,
          runtimeMode: "production",
          outputDirs: {
            mediaOutputDir: dirs.mediaOutputDir,
            desktopExportDir: dirs.desktopExportDir,
            unifiedExportDir: service.getUnifiedExportTargetDir(),
          },
          unifiedExport: service.getUnifiedExportSummary(),
          queue: enrichQueueSummary(),
        });
        return true;
      }
      if (p === "/api/videogen/unified-export/status") {
        sendJson(res, 200, { ok: true, ...service.getUnifiedExportSummary() });
        return true;
      }
      if (p === "/api/videogen/unified-export/sync" && req.method === "POST") {
        const data = await readJson(req);
        const result = service.syncUnifiedDesktopFolder({
          overwriteChanged: data.overwriteChanged !== false,
        });
        if (data.openInFinder === true && process.platform === "darwin" && result.targetDir) {
          try { execFileSync("open", [result.targetDir], { timeout: 5000 }); } catch {}
        }
        sendJson(res, 200, {
          ...result,
          unifiedExport: service.getUnifiedExportSummary(),
        });
        return true;
      }
      if (p === "/api/videogen/asset-audit") {
        const force = urlObj.searchParams.get("force") !== "0";
        sendJson(res, 200, service.getAssetSyncAudit({ forceReload: force }));
        return true;
      }
      if (p === "/api/videogen/open-folder" && req.method === "POST") {
        const data = await readJson(req);
        const markedCfg = service.getMarkedExportConfig();
        const target = data.target === "unified"
          ? service.getUnifiedExportTargetDir()
          : data.target === "marked"
            ? markedCfg.targetDir
            : (data.target === "export" ? dirs.desktopExportDir : dirs.mediaOutputDir);
        fs.mkdirSync(target, { recursive: true });
        if (data.openInFinder !== false && process.platform === "darwin") {
          try { execFileSync("open", [target], { timeout: 5000 }); } catch {}
        }
        const files = fs.readdirSync(target).filter((f) => !f.startsWith("."));
        sendJson(res, 200, { ok: true, folderPath: target, fileCount: files.length });
        return true;
      }
      if (p === "/api/videogen/mark-action" && req.method === "POST") {
        const data = await readJson(req);
        let out = { ok: true };
        if (data.action === "toggle") {
          out = service.toggleMarkVideo({
            videoId: data.videoId || "",
            versionId: data.versionId || "",
            jobId: data.jobId || "",
            marked: data.marked,
          });
        } else if (data.action === "batchEpisode") {
          out = service.batchMarkEpisodeVideos({
            chapterNum: Number(data.chapterNum || 1),
            marked: data.marked !== false,
          });
        } else if (data.action === "syncFolder") {
          const syncResult = service.syncMarkedVideosToFolder();
          out = { ok: true, markedSummary: service.getMarkedExportSummary(), syncResult };
        } else if (data.action === "openFolder") {
          const cfg = service.getMarkedExportConfig();
          fs.mkdirSync(cfg.targetDir, { recursive: true });
          if (data.openInFinder !== false && process.platform === "darwin") {
            try { execFileSync("open", [cfg.targetDir], { timeout: 5000 }); } catch {}
          }
          out = { ok: true, targetDir: cfg.targetDir, markedSummary: service.getMarkedExportSummary() };
        } else if (data.action === "chooseDir") {
          let chosenDir = typeof data.baseDir === "string" ? data.baseDir.trim() : "";
          if (!chosenDir && data.resetDefault) {
            out = service.setMarkedExportBaseDir("");
          } else if (chosenDir) {
            out = service.setMarkedExportBaseDir(chosenDir);
          } else if (process.platform === "darwin" && data.useNativePicker !== false) {
            try {
              const curCfg = service.getMarkedExportConfig();
              const defaultLoc = fs.existsSync(curCfg.baseDir) ? curCfg.baseDir : path.dirname(curCfg.defaultBaseDir);
              const script = `POSIX path of (choose folder with prompt "选择已标记成品导出根目录" default location (POSIX file ${JSON.stringify(defaultLoc)}))`;
              const stdout = execFileSync("osascript", ["-e", script], { encoding: "utf8", timeout: 60000 }).trim();
              if (stdout) {
                out = service.setMarkedExportBaseDir(stdout.replace(/\/+$/, ""));
              } else {
                out = { ok: false, canceled: true, markedSummary: service.getMarkedExportSummary() };
              }
            } catch {
              out = { ok: false, canceled: true, markedSummary: service.getMarkedExportSummary() };
            }
          }
        }
        sendJson(res, 200, { ...out, queue: enrichQueueSummary() });
        return true;
      }
      if (p === "/api/videogen/episode") {
        const ch = Number(urlObj.searchParams.get("chapter") || 1);
        sendJson(res, 200, service.getEpisodeCards(ch));
        return true;
      }
      if (p === "/api/videogen/dry-run") {
        const vid = urlObj.searchParams.get("videoId") || "";
        const out = service.previewSegmentDryRun(vid);
        const prov = adapterHost.getProvider(out.providerId);
        if (prov && prov.protocol === "cli" && (prov.cliService || "jimeng-canvas") === "jimeng-canvas") {
          try {
            const q = await adapterHost.quoteJimengVideoCredits(prov.id, {
              model: out.activePayload?.model,
              ratio: out.activePayload?.ratio,
              resolution: out.activePayload?.resolution,
              duration: out.activePayload?.duration,
              references: out.activePayload?.references || [],
            });
            if (q?.ok) out.liveOfficialQuote = q;
          } catch {}
        }
        sendJson(res, 200, out);
        return true;
      }
      if (p === "/api/videogen/draft" && req.method === "POST") {
        const data = await readJson(req);
        const updated = service.updateSegmentDraft(data.videoId, data);
        sendJson(res, 200, { ok: true, draft: updated });
        return true;
      }
      if (p === "/api/videogen/enqueue" && req.method === "POST") {
        const data = await readJson(req);
        // 生产安全门禁：发车前先确认目标通道已在审片台绑定独立 API Key，防止未绑 Key 报错空跑
        const ep = service.getEpisodeCards(Number(data.chapterNum || 1));
        const targetCards = Array.isArray(data.videoIds) && data.videoIds.length
          ? ep.cards.filter((c) => data.videoIds.includes(c.videoId))
          : ep.cards.filter((c) =>
              (!data.onlyUngenerated || !c.versions?.length) &&
              (!data.onlyReviewOutdated || c.promptSync?.mode === "video_outdated_by_review")
            );
        await adapterHost._probeMoyuwanBridgeProxySupported();
        const missingKeyProviders = new Set();
        const missingReasons = new Set();
        for (const c of targetCards) {
          if (c.analysis.overallLight === "red") continue;
          const prov = adapterHost.getProvider(c.analysis.providerId);
          if (prov && prov.protocol === "adapter") {
            const auth = adapterHost.resolveProviderAuthInfo(prov);
            if (!auth.ready) {
              missingKeyProviders.add(prov.name || prov.id);
              if (auth.label) missingReasons.add(`${prov.name || prov.id}：${auth.label}`);
            }
          }
        }
        if (missingKeyProviders.size > 0) {
          sendJson(res, 200, {
            ok: false,
            requireApiKey: true,
            missingProviders: [...missingKeyProviders],
            error: missingReasons.size
              ? `已安全拦截防误扣旧账号 —— ${[...missingReasons].join("；")}`
              : `通道「${[...missingKeyProviders].join("、")}」当前尚未就绪：请保持墨鱼丸开启以自动共享通道（或在右上角 🔑 绑定独立 Key）。`,
            enqueued: [],
            skippedRed: [],
            skippedAlreadyGenerated: [],
            deduplicated: [],
          });
          return true;
        }
        const out = service.enqueueEpisodeOrSegments(data);
        sendJson(res, 200, { ok: true, ...out });
        return true;
      }
      if (p === "/api/videogen/assets") {
        const q = urlObj.searchParams.get("q") || "";
        const type = urlObj.searchParams.get("type") || "";
        sendJson(res, 200, { ok: true, items: service.searchAssets(q, type) });
        return true;
      }
      if (p === "/api/videogen/batch-settings" && req.method === "POST") {
        const data = await readJson(req);
        const batchOut = service.applyBatchSettings(data);
        const updatedCount = typeof batchOut === "number" ? batchOut : Number(batchOut?.updatedCount || 0);
        const skippedCompletedCount = typeof batchOut === "object" ? Number(batchOut?.skippedCompletedCount || 0) : 0;
        sendJson(res, 200, { ok: true, updatedCount, skippedCompletedCount });
        return true;
      }
      if (p === "/api/videogen/queue-action" && req.method === "POST") {
        const data = await readJson(req);
        let out = { ok: true };
        if (data.action === "pause") worker.pause();
        else if (data.action === "resume") worker.resume();
        else if (data.action === "setConcurrency") worker.setMaxConcurrency(data.maxConcurrency);
        else if (data.action === "setProviderConcurrency") {
          worker.setProviderConcurrency(data.providerId, data.limit ?? data.maxConcurrency);
          out = { ok: true, providerId: data.providerId, limit: worker.getProviderConcurrency(data.providerId) };
        } else if (data.action === "prioritizeJob") {
          const prioOut = store.prioritizePendingJob(data.jobId);
          if (prioOut.ok && prioOut.promotedJobIds?.length) {
            worker.clearRelayTimersForJobs(prioOut.promotedJobIds);
            worker.kick();
          }
          out = prioOut;
        } else if (data.action === "cancelJob") out = store.cancelJob(data.jobId, { force: Boolean(data.force) });
        else if (data.action === "cancelAll") {
          const resAll = store.cancelAllPendingJobs({
            workspaceId: wsId,
            dramaId,
            forceCharged: Boolean(data.force),
          });
          out = { ok: true, ...resAll };
        } else if (data.action === "clearFinished") {
          const cleared = store.clearFinishedJobs({
            workspaceId: wsId,
            dramaId,
            includeFailed: Boolean(data.includeFailed),
          });
          out = { ok: true, cleared };
        } else if (data.action === "deleteJob") {
          const deleted = store.deleteFinishedJob(data.jobId);
          out = { ok: deleted, deleted };
        } else if (data.action === "retryJob") {
          // 发车门禁：若旧任务绑在已停用通道（如 Up视频），自动识别映射为新启用通道（Up视频2）再验密钥
          await adapterHost._probeMoyuwanBridgeProxySupported();
          const oldJob = store.getJob(data.jobId);
          if (oldJob) {
            const resolved = adapterHost.resolveActiveVideoProvider(oldJob.providerId, oldJob.modelId);
            const prov = resolved.provider || adapterHost.getProvider(oldJob.providerId);
            if (prov && prov.protocol === "adapter") {
              const auth = adapterHost.resolveProviderAuthInfo(prov);
              if (!auth.ready) {
                sendJson(res, 200, {
                  ok: false,
                  requireApiKey: true,
                  error: `通道「${prov.name || prov.id}」${auth.label || "当前尚未就绪：请重启墨鱼丸激活桥接或在 🔑 绑定独立 Key"}`,
                  queue: enrichQueueSummary(),
                });
                return true;
              }
            }
          }
          out = service.retryQueueJob(data.jobId);
        } else if (data.action === "switchProvider") {
          await adapterHost._probeMoyuwanBridgeProxySupported();
          const targetProv = adapterHost.getProvider(data.newProviderId);
          if (targetProv && targetProv.protocol === "adapter") {
            const auth = adapterHost.resolveProviderAuthInfo(targetProv);
            if (!auth.ready) {
              sendJson(res, 200, {
                ok: false,
                requireApiKey: true,
                error: `目标通道「${targetProv.name || targetProv.id}」${auth.label || "尚未就绪，无法切换"}`,
                queue: enrichQueueSummary(),
              });
              return true;
            }
          }
          // 安全锁 #1 & #2：仅筛查未发车任务 + 毫秒级校验目标模型最大支持秒数
          const allJobs = store.listJobs({ workspaceId: wsId, dramaId, limit: 300 });
          const reqIds = Array.isArray(data.jobIds) && data.jobIds.length ? new Set(data.jobIds.map(String)) : null;
          const chFilter = Number(data.chapterNum || 0);
          const candidatePending = allJobs.filter((j) => {
            if (!["queued", "relay_wait_429", "waiting_prev_tail"].includes(j.status)) return false;
            if (reqIds && !reqIds.has(j.jobId)) return false;
            if (chFilter > 0 && Number(j.chapterNum) !== chFilter) return false;
            return true;
          });
          const compat = service.checkDurationCompatibilityForModel(candidatePending, data.newProviderId, data.newModelId);
          if (compat.incompatible.length > 0 && !data.force && !data.skipIncompatible) {
            sendJson(res, 200, {
              ok: false,
              durationWarning: true,
              maxDuration: compat.maxDuration,
              targetProviderName: compat.targetProviderName,
              targetModelName: compat.targetModelName,
              incompatible: compat.incompatible,
              compatibleCount: compat.compatibleIds.length,
              totalCandidateCount: candidatePending.length,
              queue: enrichQueueSummary(),
            });
            return true;
          }
          const finalJobIds = data.skipIncompatible ? compat.compatibleIds : (reqIds ? [...reqIds] : null);
          const swRes = finalJobIds && finalJobIds.length === 0
            ? { switched: 0, switchedJobIds: [] }
            : store.switchPendingJobsProvider({
                workspaceId: wsId,
                dramaId,
                newProviderId: data.newProviderId,
                newModelId: data.newModelId,
                jobIds: finalJobIds,
                chapterNum: chFilter,
              });
          worker.clearRelayTimersForJobs(swRes.switchedJobIds || []);
          worker.kick();
          out = {
            ok: true,
            switched: swRes.switched,
            switchedJobIds: swRes.switchedJobIds,
            skippedIncompatible: data.skipIncompatible ? compat.incompatible.length : 0,
          };
        } else if (data.action === "clearMarks") {
          out = { ok: true, cleared: service.clearAllContinuityMarks() };
        } else if (data.action === "retryMarked") {
          out = { ok: true, ...service.retryAllContinuityMarked() };
        } else if (data.action === "pollActiveNow") {
          out = worker.pollActiveJobsNow({
            workspaceId: wsId,
            dramaId,
            jobId: data.jobId || "",
          });
        }
        sendJson(res, 200, { ...out, queue: enrichQueueSummary() });
        return true;
      }
      if (p === "/api/videogen/trim" && req.method === "POST") {
        const data = await readJson(req);
        const trimOut = await service.trimVersionZeroCredit(data);
        sendJson(res, 200, { ok: true, ...trimOut });
        return true;
      }
      if (p === "/api/videogen/provider-key" && req.method === "POST") {
        const data = await readJson(req);
        adapterHost.saveProviderApiKey(data.providerId, data.apiKey);
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (p === "/api/videogen/storyboard-action" && req.method === "POST") {
        const data = await readJson(req);
        let out = { ok: true };
        if (data.action === "generate") {
          out = await service.generateSandboxStoryboard({
            videoId: data.videoId,
            modelKey: data.modelKey || "",
            withRefs: Boolean(data.withRefs),
          });
        } else if (data.action === "batchGenerate") {
          const ep = service.getEpisodeCards(Number(data.chapterNum || 1));
          const targets = data.overwrite
            ? ep.cards
            : ep.cards.filter((c) => !c.reviewBoardUrl && !(c.shotFrameUrls && c.shotFrameUrls.length));
          const generated = [];
          for (const c of targets) {
            const g = await service.generateSandboxStoryboard({
              videoId: c.videoId,
              modelKey: data.modelKey || "",
              withRefs: Boolean(data.withRefs),
            });
            generated.push(g.videoId);
          }
          out = { ok: true, generatedCount: generated.length, generated };
        } else if (data.action === "clear") {
          service.clearOrRestoreStoryboard({ videoId: data.videoId, restore: false });
        } else if (data.action === "restore") {
          service.clearOrRestoreStoryboard({ videoId: data.videoId, restore: true });
        }
        sendJson(res, 200, out);
        return true;
      }
      if (p === "/api/videogen/tail-frame" && req.method === "POST") {
        const data = await readJson(req);
        const out = await service.inspectOrLockTailFrame(data);
        sendJson(res, 200, out);
        return true;
      }
      if (p === "/api/videogen/upload-video" && req.method === "POST") {
        const headerVid = decodeURIComponent(String(req.headers["x-video-id"] || ""));
        const headerName = decodeURIComponent(String(req.headers["x-file-name"] || "upload.mp4"));
        let tmpFile = "";
        let targetVid = headerVid;
        let origName = headerName;

        if (headerVid && !String(req.headers["content-type"] || "").includes("application/json")) {
          tmpFile = path.join(dirs.tempUploadsDir, `up_${Date.now()}_${path.basename(headerName)}`);
          await new Promise((resolve, reject) => {
            const wsStream = fs.createWriteStream(tmpFile);
            req.pipe(wsStream);
            wsStream.on("finish", resolve);
            wsStream.on("error", reject);
          });
        } else {
          const data = await readJson(req);
          targetVid = data.videoId;
          origName = data.fileName || "upload.mp4";
          if (data.localFilePath && fs.existsSync(data.localFilePath)) {
            tmpFile = data.localFilePath;
          } else if (data.base64Data) {
            tmpFile = path.join(dirs.tempUploadsDir, `up_${Date.now()}_${path.basename(origName)}`);
            fs.writeFileSync(tmpFile, Buffer.from(data.base64Data, "base64"));
          }
        }
        const out = await service.uploadLocalVideoForSegment({
          videoId: targetVid,
          srcFilePath: tmpFile,
          originalFileName: origName,
        });
        if (tmpFile.startsWith(dirs.tempUploadsDir) && fs.existsSync(tmpFile)) {
          try { fs.unlinkSync(tmpFile); } catch {}
        }
        sendJson(res, 200, out);
        return true;
      }
      if (p === "/api/videogen/extract-voice" && req.method === "POST") {
        const data = await readJson(req);
        const out = await service.extractVoiceAndBindCharacter(data);
        sendJson(res, 200, out);
        return true;
      }
      if (p === "/api/videogen/chapter-lock" && req.method === "POST") {
        const data = await readJson(req);
        const out = service.toggleChapterAssetLock(data);
        sendJson(res, 200, out);
        return true;
      }
      if (p === "/api/videogen/export-episode" && req.method === "POST") {
        const data = await readJson(req);
        const out = service.exportEpisodeVideos(data);
        sendJson(res, 200, out);
        return true;
      }
      if (p === "/api/videogen/custom-ref" && req.method === "POST") {
        const headerVid = decodeURIComponent(String(req.headers["x-video-id"] || ""));
        const headerName = decodeURIComponent(String(req.headers["x-file-name"] || "pasted.png"));
        const headerMime = String(req.headers["x-mime-type"] || req.headers["content-type"] || "image/png");
        if (headerVid && !headerMime.includes("application/json")) {
          const tmpFile = path.join(dirs.tempUploadsDir, `cref_${Date.now()}_${path.basename(headerName)}`);
          await new Promise((resolve, reject) => {
            const wsStream = fs.createWriteStream(tmpFile);
            req.pipe(wsStream);
            wsStream.on("finish", resolve);
            wsStream.on("error", reject);
          });
          const out = service.addCustomReferenceFile({
            videoId: headerVid,
            srcFilePath: tmpFile,
            originalName: headerName,
            mimeType: headerMime,
          });
          try { fs.unlinkSync(tmpFile); } catch {}
          sendJson(res, 200, out);
          return true;
        }
        const data = await readJson(req);
        let out;
        if (data.action === "remove") {
          out = service.removeCustomReferenceFile({ videoId: data.videoId, customRefId: data.customRefId });
        } else {
          const tmpFile = path.join(dirs.tempUploadsDir, `cref_${Date.now()}_${path.basename(data.fileName || "pasted.png")}`);
          fs.writeFileSync(tmpFile, Buffer.from(data.base64Data || "", "base64"));
          out = service.addCustomReferenceFile({
            videoId: data.videoId,
            srcFilePath: tmpFile,
            originalName: data.fileName || "pasted.png",
            mimeType: data.mimeType || "image/png",
          });
          try { fs.unlinkSync(tmpFile); } catch {}
        }
        sendJson(res, 200, out);
        return true;
      }
      if (p === "/api/videogen/reveal-file" && req.method === "POST") {
        const data = await readJson(req);
        const fp = String(data.filePath || "");
        const exists = Boolean(fp && fs.existsSync(fp));
        if (exists && data.openInFinder && process.platform === "darwin") {
          try { execFileSync("open", ["-R", fp], { timeout: 5000 }); } catch {}
        }
        sendJson(res, 200, { ok: exists, exists, filePath: fp });
        return true;
      }
      if (p === "/api/videogen/check-balance") {
        const force = urlObj.searchParams.get("force") === "1";
        sendJson(res, 200, await service.checkProvidersAccountStatus({ force }));
        return true;
      }
      if (p === "/api/videogen/sync-shot-ledger") {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        if (req.method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return true;
        }
        if (req.method === "POST") {
          const data = await readJson(req);
          const out = service.ingestMoyuwanShotLedger(data?.ledger || data || {});
          sendJson(res, 200, { ok: true, ...out });
          return true;
        }
      }
      if (p === "/api/videogen/live-quote" && req.method === "POST") {
        const data = await readJson(req);
        const forceRefresh = Boolean(data.forceRefresh);
        const ep = service.getEpisodeCards(Number(data.chapterNum || 1));
        const targetIds = Array.isArray(data.videoIds) && data.videoIds.length ? new Set(data.videoIds) : null;
        const quotes = {};
        for (const c of ep.cards) {
          if (targetIds && !targetIds.has(c.videoId)) continue;
          const prov = adapterHost.getProvider(c.analysis.providerId);
          if (!prov || prov.protocol !== "cli") continue;
          if ((prov.cliService || "jimeng-canvas") !== "jimeng-canvas") {
            quotes[c.videoId] = { ok: false, supported: false, reason: "对话CLI不支持提交前报价" };
            continue;
          }
          try {
            const q = await adapterHost.quoteJimengVideoCredits(prov.id, {
              model: c.analysis.modelId,
              ratio: c.analysis.ratio,
              resolution: c.analysis.resolution,
              duration: c.analysis.duration,
              references: c.analysis.submissionInput?.references || [],
              forceRefresh,
            });
            quotes[c.videoId] = q || { ok: false, supported: true, reason: "未返回报价" };
          } catch (e) {
            quotes[c.videoId] = { ok: false, supported: true, reason: e?.message || "实时报价异常" };
          }
        }
        sendJson(res, 200, { ok: true, dayStamp: adapterHost._getLocalDayStamp(), quotes });
        return true;
      }

      const thumbW = urlObj.searchParams.get("w") || "";
      if (p.startsWith("/api/videogen/video-poster/")) {
        const rest = p.slice("/api/videogen/video-poster/".length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx > 0) {
          const srcKind = rest.slice(0, slashIdx);
          const fname = path.basename(decodeURIComponent(rest.slice(slashIdx + 1)));
          const baseDir = srcKind === "gen" ? dirs.mediaOutputDir : moyuwanMediaDir;
          await serveVideoPoster(req, res, path.join(baseDir, fname), dirs.thumbCacheDir);
          return true;
        }
      }
      if (p.startsWith("/api/videogen/tail-media/")) {
        const fname = path.basename(decodeURIComponent(p.slice("/api/videogen/tail-media/".length)));
        await serveImageOrThumb(req, res, path.join(dirs.tailCacheDir, fname), dirs.thumbCacheDir, thumbW);
        return true;
      }
      if (p.startsWith("/api/videogen/voice-media/")) {
        const fname = path.basename(decodeURIComponent(p.slice("/api/videogen/voice-media/".length)));
        serveFileWithRange(req, res, path.join(dirs.extractedVoicesDir, fname));
        return true;
      }
      if (p.startsWith("/api/videogen/custom-ref-media/")) {
        const fname = path.basename(decodeURIComponent(p.slice("/api/videogen/custom-ref-media/".length)));
        await serveImageOrThumb(req, res, path.join(dirs.customRefsDir, fname), dirs.thumbCacheDir, thumbW);
        return true;
      }
      if (p.startsWith("/api/videogen/review-board/")) {
        const fname = path.basename(decodeURIComponent(p.slice("/api/videogen/review-board/".length)));
        await serveImageOrThumb(req, res, path.join(dirs.reviewBoardsDir, fname), dirs.thumbCacheDir, thumbW);
        return true;
      }
      if (p.startsWith("/api/videogen/review-frame/")) {
        const fname = path.basename(decodeURIComponent(p.slice("/api/videogen/review-frame/".length)));
        await serveImageOrThumb(req, res, path.join(dirs.reviewFramesDir, fname), dirs.thumbCacheDir, thumbW);
        return true;
      }
      if (p.startsWith("/api/videogen/sandbox-board/")) {
        const fname = path.basename(decodeURIComponent(p.slice("/api/videogen/sandbox-board/".length)));
        await serveImageOrThumb(req, res, path.join(dirs.sandboxStoryboardsDir, fname), dirs.thumbCacheDir, thumbW);
        return true;
      }
      if (p.startsWith("/api/videogen/media/")) {
        const fname = path.basename(decodeURIComponent(p.slice("/api/videogen/media/".length)));
        await serveImageOrThumb(req, res, path.join(moyuwanMediaDir, fname), dirs.thumbCacheDir, thumbW);
        return true;
      }
      if (p.startsWith("/api/videogen/gen-media/")) {
        const fname = path.basename(decodeURIComponent(p.slice("/api/videogen/gen-media/".length)));
        serveFileWithRange(req, res, path.join(dirs.mediaOutputDir, fname), "public, max-age=86400");
        return true;
      }

      sendJson(res, 404, { ok: false, error: `Unknown videogen route: ${p}` });
      return true;
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
      return true;
    }
  }

  return { handleRequest, getOrCreateContext };
}
