/**
 * 导演审片台 2.0 · 后台常驻队列调度器 (Sandbox Verified Edition)
 *
 * 核心保障：
 * 1. 两阶段事务防双扣积分：Queued -> Submitting(落盘锁死) -> Polling(存妥 tsv2: 令牌)
 *    - 提交期断网/超时 (AMBIGUOUS_SUBMIT_ERROR) 一律锁入 unconfirmed_manual，严禁盲目重发扣二次钱
 *    - 明确的 HTTP 429 / VIDEO_QUEUE_FULL (未扣费) 自动进入 relay_wait_429 等位池，空出槽位自动接力
 * 2. 并发阀门 + 墨鱼丸活跃槽位动态避让 + 1.5s 平滑错峰限流器
 * 3. 尾帧有向图 (DAG) 自动等待锁：上段刚出片 0.5s 自动抽真末帧 PNG 唤醒下段发车
 * 4. 启动自动续领 (Boot Resume) + 成片流式落盘 + ffprobe 音画校验 + 跑片期间改稿旧版黄标提醒
 * 5. 桌面导出夹 (~/Desktop/墨鱼丸视频导出) 实时同步 + macOS caffeinate 防半夜休眠护航 + SSE 零耗电事件广播
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { extractExactVideoTailPng, resolveMediaBin } from "./adapter_runner.mjs";

const execFileAsync = promisify(execFile);

export function isQuota429Error(err) {
  const msg = String(err?.message || err || "");
  return (
    /\b429\b/.test(msg) ||
    /VIDEO_QUEUE_FULL/i.test(msg) ||
    /TOO_MANY_REQUESTS/i.test(msg) ||
    /排队已满|队列已满|并发已满|rate\s*limit/i.test(msg)
  );
}

export function isAmbiguousSubmitNetworkError(err) {
  const msg = String(err?.message || err || "");
  // 凡是在 POST generate 阶段发生断网、超时、连接重置，云端可能已收单扣费，绝不可盲目自动重发！
  return (
    /ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|AbortError|TimeoutError|socket hang up|fetch failed|NETWORK_DROP_DURING_SUBMIT/i.test(
      msg
    ) && !isQuota429Error(err)
  );
}

export async function probeLocalVideoFile(filePath, ffprobeBin = "") {
  const bin = ffprobeBin || resolveMediaBin("ffprobe");
  const { stdout } = await execFileAsync(
    bin,
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,width,height",
      "-of",
      "json",
      filePath,
    ],
    { timeout: 15000 }
  );
  const parsed = JSON.parse(stdout || "{}");
  const streams = parsed.streams || [];
  const vStream = streams.find((s) => s.codec_type === "video");
  if (!vStream) throw new Error("下载的视频文件缺少有效视频流");
  const durationSec = Number(parsed.format?.duration || 0);
  if (!(durationSec > 0.2)) throw new Error(`下载的视频时长异常 (${durationSec}s)`);
  return {
    durationSec,
    width: Number(vStream.width || 0),
    height: Number(vStream.height || 0),
  };
}

export function formatCanonicalVideoBaseName(chapterNum, segNum, tag = "") {
  const ch = Number(chapterNum || 1);
  const seg = String(Number(segNum || 1)).padStart(2, "0");
  const cleanTag = String(tag || "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_").trim();
  return `第${ch}章 · 视频${seg} · 第${seg}段${cleanTag ? ` (${cleanTag})` : ""}`;
}

export function allocateCleanVideoFilename(outputDir, { chapterNum, segNum, tag = "", ext = ".mp4" } = {}) {
  fs.mkdirSync(outputDir, { recursive: true });
  const cleanExt = String(ext || ".mp4").startsWith(".") ? String(ext || ".mp4") : `.${ext}`;
  const baseFirst = formatCanonicalVideoBaseName(chapterNum, segNum, tag);
  const firstCandidate = `${baseFirst}${cleanExt}`;
  if (!fs.existsSync(path.join(outputDir, firstCandidate))) {
    return firstCandidate;
  }
  for (let v = 2; v < 500; v++) {
    const verTag = tag ? `${tag}-v${v}` : `v${v}`;
    const candidate = `${formatCanonicalVideoBaseName(chapterNum, segNum, verTag)}${cleanExt}`;
    if (!fs.existsSync(path.join(outputDir, candidate))) {
      return candidate;
    }
  }
  return `${baseFirst} (${Date.now()})${cleanExt}`;
}

export function extractReadableRemoteId(remoteToken = "") {
  const raw = String(remoteToken || "").trim();
  if (!raw) return "";
  try {
    if (raw.startsWith("tsv2:")) {
      const json = JSON.parse(Buffer.from(raw.slice(5), "base64").toString("utf8"));
      return String(json?.task?.id || json?.id || json?.taskId || "").trim();
    }
    if (raw.startsWith("cli:")) {
      const json = JSON.parse(Buffer.from(raw.slice(4), "base64url").toString("utf8"));
      return String(json?.submitId || json?.nodeId || json?.updateId || "").trim();
    }
  } catch {}
  return raw.length > 44 ? `${raw.slice(0, 40)}...` : raw;
}

export class VideoQueueWorker extends EventEmitter {
  constructor({
    store,
    adapterHost,
    mediaOutputDir,
    tailCacheDir,
    desktopExportDir = null, // 默认生产指向 ~/Desktop/墨鱼丸视频导出，沙盒测试指向沙盒导出目录
    maxConcurrency = 10,
    staggerMs = 1300,
    pollIntervalMs = 4000,
    relay429BackoffMs = 25000,
    enableCaffeinate = false,
    getMoyuwanActiveVideoCount = () => 0,
    rebuildLatestPayloadIfChanged = null, // (job) => { promptHash, payload } | null
    getCurrentPromptHash = null, // (job) => string
    downloadVideoFn = null, // 可注入沙盒本地下载器
    onRetakeCompletedSplice = null, // 局部补拍出片后自动触发 0 积分无缝拼回回调
    onVideoCompleted = null, // 成片入库后自动增量同步（如桌面统一原件总汇夹 APFS 零空间克隆）
  }) {
    super();
    this.store = store;
    this.adapterHost = adapterHost;
    this.mediaOutputDir = mediaOutputDir;
    this.tailCacheDir = tailCacheDir;
    this.desktopExportDir = desktopExportDir;
    this.maxConcurrency = maxConcurrency;
    this.staggerMs = staggerMs;
    this.pollIntervalMs = pollIntervalMs;
    this.relay429BackoffMs = relay429BackoffMs;
    this.enableCaffeinate = enableCaffeinate;
    this.getMoyuwanActiveVideoCount = getMoyuwanActiveVideoCount;
    this.rebuildLatestPayloadIfChanged = rebuildLatestPayloadIfChanged;
    this.getCurrentPromptHash = getCurrentPromptHash;
    this.downloadVideoFn = downloadVideoFn;
    this.onRetakeCompletedSplice = onRetakeCompletedSplice;
    this.onVideoCompleted = onVideoCompleted;

    fs.mkdirSync(this.mediaOutputDir, { recursive: true });
    fs.mkdirSync(this.tailCacheDir, { recursive: true });
    if (this.desktopExportDir) fs.mkdirSync(this.desktopExportDir, { recursive: true });

    this.paused = false;
    this.stopped = false;
    this._activePollers = new Map(); // jobId -> Promise
    this._inFlightSubmits = new Set(); // jobId
    this._relayTimers = new Map(); // jobId -> Timeout
    this._lastSubmitAt = 0;
    this._lastSubmitByProvider = new Map(); // providerId -> last submit ms (每通道独立错峰)
    this._pumpTimer = null;
    this._caffeinateProc = null;

    // 从 SQLite 永久加载用户设置的「默认并发」与「各通道独立并发 (1~20)」，重启绝不丢失！
    const savedConc = this.store?.getSetting?.("queue_concurrency_config", null);
    if (savedConc && typeof savedConc === "object") {
      if (Number.isFinite(Number(savedConc.defaultConcurrency))) {
        this.maxConcurrency = Math.max(1, Math.min(20, Number(savedConc.defaultConcurrency)));
      }
      this.providerConcurrencyMap = {};
      if (savedConc.byProvider && typeof savedConc.byProvider === "object") {
        for (const [pid, val] of Object.entries(savedConc.byProvider)) {
          const n = Math.max(1, Math.min(20, Number(val)));
          if (pid && Number.isFinite(n)) this.providerConcurrencyMap[pid] = n;
        }
      }
    } else {
      this.providerConcurrencyMap = {};
    }
  }

  /**
   * 启动守护调度器 + 自动执行 Boot Resume 断线续领与防双扣费围栏
   */
  start() {
    this.stopped = false;
    const bootReport = this.store.recoverOnBoot();
    if (bootReport.fencedSubmittingCount > 0) {
      this._broadcast("boot_fenced", { count: bootReport.fencedSubmittingCount });
    }
    for (const job of bootReport.resumablePollingJobs) {
      this._ensurePoller(job.jobId);
    }
    // 恢复重启前处于 relay_wait_429 的等位任务
    for (const job of this.store.listJobsByStatus("relay_wait_429")) {
      this._schedule429Relay(job.jobId, Math.min(this.relay429BackoffMs, 3000));
    }
    // 检查 waiting_prev_tail 是否其实上段已经完成
    this._tryWakeTailDependents();
    this.kick();
    return bootReport;
  }

  stop() {
    this.stopped = true;
    if (this._pumpTimer) clearTimeout(this._pumpTimer);
    for (const t of this._relayTimers.values()) clearTimeout(t);
    this._relayTimers.clear();
    this._releaseCaffeinate();
  }

  pause() {
    this.paused = true;
    this._broadcast("queue_paused", { paused: true });
  }

  resume() {
    this.paused = false;
    this._broadcast("queue_paused", { paused: false });
    this.kick();
  }

  _persistConcurrencyConfig() {
    try {
      this.store?.setSetting?.("queue_concurrency_config", {
        defaultConcurrency: this.maxConcurrency,
        byProvider: this.providerConcurrencyMap || {},
      });
    } catch {}
  }

  getProviderConcurrency(providerId) {
    const pid = String(providerId || "").trim();
    if (pid && this.providerConcurrencyMap && Number.isFinite(Number(this.providerConcurrencyMap[pid]))) {
      return Math.max(1, Math.min(20, Number(this.providerConcurrencyMap[pid])));
    }
    return Math.max(1, Math.min(20, Number(this.maxConcurrency || 10)));
  }

  setMaxConcurrency(n) {
    this.maxConcurrency = Math.max(1, Math.min(20, Number(n || 10)));
    this._persistConcurrencyConfig();
    this._broadcast("queue_concurrency_changed", {
      maxConcurrency: this.maxConcurrency,
      providerConcurrencyMap: { ...(this.providerConcurrencyMap || {}) },
    });
    this.kick();
  }

  setProviderConcurrency(providerId, n) {
    const pid = String(providerId || "").trim();
    if (!pid) return this.setMaxConcurrency(n);
    const num = Number(n);
    if (!Number.isFinite(num) || num <= 0) {
      delete this.providerConcurrencyMap[pid];
    } else {
      this.providerConcurrencyMap[pid] = Math.max(1, Math.min(20, Math.round(num)));
    }
    this._persistConcurrencyConfig();
    this._broadcast("queue_concurrency_changed", {
      providerId: pid,
      limit: this.getProviderConcurrency(pid),
      maxConcurrency: this.maxConcurrency,
      providerConcurrencyMap: { ...(this.providerConcurrencyMap || {}) },
    });
    this.kick();
  }

  clearRelayTimersForJobs(jobIds = []) {
    for (const jid of jobIds || []) {
      if (this._relayTimers.has(jid)) {
        clearTimeout(this._relayTimers.get(jid));
        this._relayTimers.delete(jid);
      }
    }
  }

  getQueueSummary({ workspaceId = "", dramaId = "" } = {}) {
    const jobs = this.store.listJobs({ workspaceId, dramaId, limit: 300 });
    const counts = {
      queued: 0,
      waiting_prev_tail: 0,
      submitting: 0,
      relay_wait_429: 0,
      polling: 0,
      downloading: 0,
      unconfirmed_manual: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    const activeByProvider = {};
    const pendingByProvider = {};
    for (const j of jobs) {
      counts[j.status] = (counts[j.status] || 0) + 1;
      const pid = j.providerId || "";
      if (pid) {
        if (["submitting", "polling", "downloading"].includes(j.status)) {
          activeByProvider[pid] = (activeByProvider[pid] || 0) + 1;
        } else if (["queued", "waiting_prev_tail", "relay_wait_429"].includes(j.status)) {
          pendingByProvider[pid] = (pendingByProvider[pid] || 0) + 1;
        }
      }
    }
    const activeCount = counts.submitting + counts.polling + counts.downloading;
    const pendingCount = counts.queued + counts.waiting_prev_tail + counts.relay_wait_429;
    return {
      paused: this.paused,
      maxConcurrency: this.maxConcurrency,
      defaultProviderConcurrency: this.maxConcurrency,
      providerConcurrencyMap: { ...(this.providerConcurrencyMap || {}) },
      activeByProvider,
      pendingByProvider,
      moyuwanExternalActive: Number(this.getMoyuwanActiveVideoCount() || 0),
      activeCount,
      pendingCount,
      caffeinateActive: Boolean(this._caffeinateProc),
      counts,
      jobs,
    };
  }

  kick() {
    if (this.stopped) return;
    if (this._pumpTimer) clearTimeout(this._pumpTimer);
    this._pumpTimer = setTimeout(() => this._pump(), 10);
  }

  /**
   * 墨鱼丸同款「批量继续查询」：继续使用原有远端任务编号 (remoteToken) 立即催查在途或轮询中断的任务，0 重复扣费！
   */
  pollActiveJobsNow({ workspaceId = "", dramaId = "", jobId = "" } = {}) {
    const all = jobId
      ? [this.store.getJob(jobId)].filter(Boolean)
      : this.store.listJobs({ workspaceId, dramaId, limit: 300 });
    let triggeredPolling = 0;
    let promoted429 = 0;

    for (const j of all) {
      if (j.status === "relay_wait_429") {
        if (this._relayTimers.has(j.jobId)) {
          clearTimeout(this._relayTimers.get(j.jobId));
          this._relayTimers.delete(j.jobId);
        }
        const requeued = this.store.updateJobState(j.jobId, {
          status: "queued",
          errorMsg: "已手动立即触发 429 接力探位（未重复扣费）",
        });
        this._broadcast("job_updated", { job: requeued });
        promoted429++;
        continue;
      }
      if (!j.remoteToken) continue;
      if (j.status === "polling" || j.status === "unconfirmed_manual" || (jobId && j.status === "failed")) {
        const resumed = this.store.updateJobState(j.jobId, {
          status: "polling",
          pollAttempts: 0,
          errorMsg: "正在使用原有远端任务编号立即查询云端结果...",
        });
        this._broadcast("job_updated", { job: resumed });
        this._ensurePoller(j.jobId);
        triggeredPolling++;
      }
    }
    if (promoted429 > 0) this.kick();
    return { ok: true, triggeredPolling, promoted429 };
  }

  _updateCaffeinateGuard() {
    if (!this.enableCaffeinate || process.platform !== "darwin") return;
    const hasWork =
      this._inFlightSubmits.size > 0 ||
      this._activePollers.size > 0 ||
      this.store.listJobsByStatus("queued").length > 0 ||
      this.store.listJobsByStatus("relay_wait_429").length > 0 ||
      this.store.listJobsByStatus("waiting_prev_tail").length > 0;

    if (hasWork && !this._caffeinateProc) {
      try {
        this._caffeinateProc = spawn("caffeinate", ["-i"], { stdio: "ignore" });
        this._caffeinateProc.unref();
      } catch {}
    } else if (!hasWork && this._caffeinateProc) {
      this._releaseCaffeinate();
    }
  }

  _releaseCaffeinate() {
    if (this._caffeinateProc) {
      try {
        this._caffeinateProc.kill();
      } catch {}
      this._caffeinateProc = null;
    }
  }

  _broadcast(event, data) {
    this.emit("sse", { event, data, ts: Date.now() });
  }

  async _pump() {
    if (this.stopped) return;
    this._updateCaffeinateGuard();
    if (this.paused) return;

    this._tryWakeTailDependents();

    const queuedJobs = this.store.listJobsByStatus("queued");
    if (!queuedJobs.length) return;

    // 按服务商通道统计当前在途占用数（每个通道独立并发车道，Up视频2 跑满 10 个绝不堵住 即梦 CLI！）
    const activeByProvider = new Map();
    for (const st of ["submitting", "polling", "downloading"]) {
      for (const aj of this.store.listJobsByStatus(st)) {
        const pid = aj.providerId || "__default__";
        activeByProvider.set(pid, (activeByProvider.get(pid) || 0) + 1);
      }
    }

    const now = Date.now();
    let minWaitMs = Infinity;
    let launchedAny = false;
    let moreEligibleRemain = false;

    for (const cand of queuedJobs) {
      const pid = cand.providerId || "__default__";
      const limit = this.getProviderConcurrency(pid);
      const curActive = activeByProvider.get(pid) || 0;
      if (curActive >= limit) continue;

      const lastAt = this._lastSubmitByProvider.get(pid) || 0;
      const elapsed = now - lastAt;
      if (elapsed < this.staggerMs) {
        minWaitMs = Math.min(minWaitMs, this.staggerMs - elapsed + 5);
        continue;
      }

      const claimed = this.store.claimNextQueuedJob(cand.jobId);
      if (!claimed) continue;

      activeByProvider.set(pid, curActive + 1);
      this._lastSubmitAt = now;
      this._lastSubmitByProvider.set(pid, now);
      this._inFlightSubmits.add(claimed.jobId);
      this._broadcast("job_updated", { job: claimed });
      launchedAny = true;

      this._submitClaimedJob(claimed).finally(() => {
        this._inFlightSubmits.delete(claimed.jobId);
        this._updateCaffeinateGuard();
        this.kick();
      });

      // 检查该通道是否还有多余空位可按错峰节流继续泵送
      if (curActive + 1 < limit) {
        moreEligibleRemain = true;
      }
    }

    if (Number.isFinite(minWaitMs) && minWaitMs < Infinity) {
      if (this._pumpTimer) clearTimeout(this._pumpTimer);
      this._pumpTimer = setTimeout(() => this._pump(), Math.max(20, minWaitMs));
    } else if (launchedAny && moreEligibleRemain) {
      if (this._pumpTimer) clearTimeout(this._pumpTimer);
      this._pumpTimer = setTimeout(() => this._pump(), this.staggerMs + 5);
    }
  }

  async _submitClaimedJob(job) {
    try {
      let activePayload = job.payload;
      let activePromptHash = job.promptHash;

      // 若排队期间导演在 ③ 精审 改了分镜词，发车前最后一刻自动刷新为最新词！
      if (typeof this.rebuildLatestPayloadIfChanged === "function") {
        const refreshed = await this.rebuildLatestPayloadIfChanged(job);
        if (refreshed && refreshed.payload) {
          activePayload = refreshed.payload;
          activePromptHash = refreshed.promptHash || activePromptHash;
          this.store.db.prepare(`
            UPDATE video_jobs SET payload_json = ?, prompt_hash = ?, updated_at = ? WHERE job_id = ?
          `).run(JSON.stringify(activePayload), activePromptHash, new Date().toISOString(), job.jobId);
        }
      }

      // 若尚未发车的排队任务指向的旧通道已在墨鱼丸被停用（如 Up视频 → Up视频2），发车前自动无缝切换至新启用的同源通道
      let effectiveProviderId = job.providerId;
      if (typeof this.adapterHost.resolveActiveVideoProvider === "function") {
        const resolved = this.adapterHost.resolveActiveVideoProvider(job.providerId, activePayload?.model);
        if (resolved?.provider?.id && resolved.provider.id !== job.providerId) {
          effectiveProviderId = resolved.provider.id;
          if (resolved.modelId && activePayload) activePayload = { ...activePayload, model: resolved.modelId };
          this.store.db.prepare(`
            UPDATE video_jobs SET provider_id = ?, model_id = ?, payload_json = ?, updated_at = ? WHERE job_id = ?
          `).run(effectiveProviderId, activePayload?.model || job.modelId, JSON.stringify(activePayload), new Date().toISOString(), job.jobId);
          job.providerId = effectiveProviderId;
        }
      }

      const submitRes = await this.adapterHost.submitVideo(effectiveProviderId, activePayload);

      if (submitRes.immediateCompleted && submitRes.videoUrl) {
        const dlJob = this.store.updateJobState(job.jobId, {
          status: "downloading",
          remoteToken: submitRes.remoteToken,
          errorMsg: "",
        });
        this._broadcast("job_updated", { job: dlJob });
        await this._finalizeDownloadAndComplete(dlJob, submitRes.videoUrl, submitRes.downloadHeaders);
        return;
      }

      const pollingJob = this.store.updateJobState(job.jobId, {
        status: "polling",
        remoteToken: submitRes.remoteToken,
        errorMsg: "",
      });
      this._broadcast("job_updated", { job: pollingJob });
      this._ensurePoller(pollingJob.jobId);
    } catch (err) {
      if (isQuota429Error(err)) {
        // 429 队列已满（未扣费！）-> 不标失败红叉，自动退入等位接力池
        const nextCount = (job.relay429Count || 0) + 1;
        const relayJob = this.store.updateJobState(job.jobId, {
          status: "relay_wait_429",
          relay429Count: nextCount,
          errorMsg: `云端队列已满 (429)，正在自动等空位接力（第 ${nextCount} 次探位，未重复扣费）`,
        });
        this._broadcast("job_updated", { job: relayJob });
        this._schedule429Relay(job.jobId, this.relay429BackoffMs);
        return;
      }

      if (isAmbiguousSubmitNetworkError(err)) {
        // 提交期断网 -> 锁入人工核对态，严禁自动重发双扣积分！
        const fencedJob = this.store.updateJobState(job.jobId, {
          status: "unconfirmed_manual",
          errorMsg: `提交瞬间网络异常 (${err.message})；为防重复扣积分已暂停自动重试，请核对云端记录后手动确认`,
        });
        this._broadcast("job_updated", { job: fencedJob });
        return;
      }

      const failedJob = this.store.updateJobState(job.jobId, {
        status: "failed",
        errorMsg: String(err?.message || err),
        completedAt: new Date().toISOString(),
      });
      this._broadcast("job_updated", { job: failedJob });
    }
  }

  _schedule429Relay(jobId, delayMs) {
    if (this._relayTimers.has(jobId)) clearTimeout(this._relayTimers.get(jobId));
    const timer = setTimeout(() => {
      this._relayTimers.delete(jobId);
      if (this.stopped) return;
      const cur = this.store.getJob(jobId);
      if (cur && cur.status === "relay_wait_429") {
        const requeued = this.store.updateJobState(jobId, {
          status: "queued",
          errorMsg: `等位结束，重新排队接力 (已避让 ${cur.relay429Count} 次 429)`,
        });
        this._broadcast("job_updated", { job: requeued });
        this.kick();
      }
    }, delayMs);
    this._relayTimers.set(jobId, timer);
  }

  _ensurePoller(jobId) {
    if (this._activePollers.has(jobId)) return;
    const p = this._pollLoop(jobId).finally(() => {
      this._activePollers.delete(jobId);
      this._updateCaffeinateGuard();
      this.kick();
    });
    this._activePollers.set(jobId, p);
  }

  async _pollLoop(jobId) {
    while (!this.stopped) {
      const job = this.store.getJob(jobId);
      if (!job || job.status !== "polling") return;

      try {
        const res = await this.adapterHost.pollVideo(job.providerId, job.remoteToken);
        const attempts = (job.pollAttempts || 0) + 1;

        if (res?.status === "completed") {
          const videoUrl = res.url || res.urls?.[0];
          if (!videoUrl) throw new Error("云端返回已完成但缺少视频 URL");
          const dlJob = this.store.updateJobState(jobId, {
            status: "downloading",
            pollAttempts: attempts,
          });
          this._broadcast("job_updated", { job: dlJob });
          await this._finalizeDownloadAndComplete(dlJob, videoUrl, res.downloadHeaders || res.headers);
          return;
        }

        if (res?.status === "failed" || res?.status === "cancelled") {
          const failedJob = this.store.updateJobState(jobId, {
            status: "failed",
            pollAttempts: attempts,
            errorMsg: res.error || res.message || "云端渲染失败",
            completedAt: new Date().toISOString(),
          });
          this._broadcast("job_updated", { job: failedJob });
          return;
        }

        // 仍在 running / pending / queued -> 更新轮询次数，间隔后继续查
        this.store.updateJobState(jobId, { pollAttempts: attempts });
      } catch (pollErr) {
        // 轮询查询（非提交！）遇到偶发网络抖动可安全重试，绝不会双扣费！连续超过 25 次再报错
        const cur = this.store.getJob(jobId);
        const nextAttempts = (cur?.pollAttempts || 0) + 1;
        if (nextAttempts >= 25) {
          const failedJob = this.store.updateJobState(jobId, {
            status: "unconfirmed_manual",
            pollAttempts: nextAttempts,
            errorMsg: `连续轮询失败 (${pollErr.message})，保留远端令牌供稍后手动续领`,
          });
          this._broadcast("job_updated", { job: failedJob });
          return;
        }
        this.store.updateJobState(jobId, {
          pollAttempts: nextAttempts,
          errorMsg: `轮询网络波动重试中 (${nextAttempts}/25): ${pollErr.message}`,
        });
      }

      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
  }

  async _finalizeDownloadAndComplete(job, remoteVideoUrl, downloadHeaders = undefined) {
    const filename = allocateCleanVideoFilename(this.mediaOutputDir, {
      chapterNum: job.chapterNum,
      segNum: job.segNum,
      tag: job.jobType === "retake" ? "补拍素材" : "",
      ext: ".mp4",
    });
    const destPath = path.join(this.mediaOutputDir, filename);

    if (this.downloadVideoFn) {
      await this.downloadVideoFn(remoteVideoUrl, destPath, job, downloadHeaders);
    } else if (String(remoteVideoUrl).startsWith("file://")) {
      const localPath = decodeURIComponent(new URL(remoteVideoUrl).pathname);
      if (!fs.existsSync(localPath)) throw new Error(`CLI 本地输出视频不存在: ${localPath}`);
      fs.copyFileSync(localPath, destPath);
      if (typeof this.adapterHost?.cleanupCliTempToken === "function" && job.remoteToken) {
        await this.adapterHost.cleanupCliTempToken(job.remoteToken).catch(() => {});
      }
    } else if (path.isAbsolute(String(remoteVideoUrl)) && fs.existsSync(String(remoteVideoUrl))) {
      fs.copyFileSync(String(remoteVideoUrl), destPath);
      if (typeof this.adapterHost?.cleanupCliTempToken === "function" && job.remoteToken) {
        await this.adapterHost.cleanupCliTempToken(job.remoteToken).catch(() => {});
      }
    } else if (String(remoteVideoUrl).startsWith("data:")) {
      const m = /^data:[^;,]*;base64,([\s\S]*)$/.exec(remoteVideoUrl);
      if (!m) throw new Error("无效的返回视频 data URL");
      fs.writeFileSync(destPath, Buffer.from(m[1], "base64"));
    } else {
      const resp = await fetch(remoteVideoUrl, {
        headers: downloadHeaders && typeof downloadHeaders === "object" ? downloadHeaders : undefined,
        signal: AbortSignal.timeout(180000),
      });
      if (!resp.ok) throw new Error(`下载成片失败 HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(destPath, buf);
    }

    // ffprobe 强校验视频流与时长，杜绝 0 字节坏文件或过期 HTML 错误页被误标为完成！
    const probe = await probeLocalVideoFile(destPath);

    // 检测跑片期间导演是否在 ③ 精审 修改了该段分镜正文
    let isStalePrompt = false;
    if (typeof this.getCurrentPromptHash === "function" && job.promptHash) {
      const latestHash = this.getCurrentPromptHash(job);
      if (latestHash && latestHash !== job.promptHash) {
        isStalePrompt = true;
      }
    }

    let finalVersionId;
    if (job.jobType === "retake" && typeof this.onRetakeCompletedSplice === "function") {
      // 局部补拍任务完成 -> 自动触发本地 0 积分 ffmpeg 无缝拼回为新版 v(N+1)！
      finalVersionId = await this.onRetakeCompletedSplice({
        job,
        retakeClipPath: destPath,
        probe,
        isStalePrompt,
      });
    } else {
      finalVersionId = this.store.addVersion({
        workspaceId: job.workspaceId,
        dramaId: job.dramaId,
        videoId: job.videoId,
        chapterNum: job.chapterNum,
        segNum: job.segNum,
        sourceKind: "generated",
        mediaId: filename,
        mediaRelPath: `generated-videos/${filename}`,
        durationSec: probe.durationSec,
        width: probe.width,
        height: probe.height,
        promptHash: job.promptHash,
        isStalePrompt,
        snapshot: {
          jobId: job.jobId,
          providerId: job.providerId,
          modelId: job.modelId,
          references: job.payload?.references || [],
          prompt: job.payload?.prompt || "",
          rawPrompt: job.payload?._rawPromptSnapshot || "",
        },
        makeActive: true,
      });
    }

    // 自动同步一份至工作区 06_成片导出 目录（采用与墨鱼丸一致的干净 15-1.mp4 命名规范，绝无乱码）
    if (this.desktopExportDir) {
      try {
        const verList = this.store.getVideoVersions(job.workspaceId, job.dramaId, job.videoId);
        const verObj = verList.find((v) => v.versionId === finalVersionId) || verList[0];
        const verNo = verObj?.versionNo || 1;
        const dramaDir = path.join(this.desktopExportDir, job.workspaceId || job.dramaId);
        fs.mkdirSync(dramaDir, { recursive: true });
        const exportName = verNo > 1
          ? `${Number(job.chapterNum)}-${Number(job.segNum)}-${verNo}.mp4`
          : `${Number(job.chapterNum)}-${Number(job.segNum)}.mp4`;
        fs.copyFileSync(destPath, path.join(dramaDir, exportName));
      } catch {}
    }

    // 方案 A：全新段落出片后自动以 APFS cp -c 零空间克隆追加进桌面总汇文件夹（绝不静默覆盖桌面已有旧文件）
    if (typeof this.onVideoCompleted === "function") {
      try {
        const verList = this.store.getVideoVersions(job.workspaceId, job.dramaId, job.videoId);
        const verObj = verList.find((v) => v.versionId === finalVersionId) || verList[0];
        const resolvedFinalPath = (verObj && this._resolveVersionLocalFile(verObj)) || destPath;
        this.onVideoCompleted({
          job,
          chapterNum: job.chapterNum,
          segNum: job.segNum,
          videoId: job.videoId,
          versionId: finalVersionId,
          filePath: resolvedFinalPath,
        });
      } catch {}
    }

    const doneJob = this.store.updateJobState(job.jobId, {
      status: "completed",
      resultVersionId: finalVersionId,
      errorMsg: isStalePrompt ? "⚠️ 注意：跑片期间分镜有新修改，本片基于修改前旧稿生成" : "",
      completedAt: new Date().toISOString(),
    });

    // 精确局部 SSE 推送：前端按 videoId 就地刷新播放器，绝不整页重刷！
    this._broadcast("segment_video_ready", {
      job: doneJob,
      videoId: job.videoId,
      chapterNum: job.chapterNum,
      segNum: job.segNum,
      versionId: finalVersionId,
      isStalePrompt,
    });

    // 立即检查并唤醒依赖本段尾帧的下一段任务！
    await this._tryWakeTailDependents();
  }

  async _tryWakeTailDependents() {
    const waitingList = this.store.listJobsByStatus("waiting_prev_tail");
    for (const wJob of waitingList) {
      if (!wJob.dependsOnVideoId) continue;
      const prevDraft = this.store.getDraft(wJob.workspaceId, wJob.dramaId, wJob.dependsOnVideoId);
      const prevVersions = this.store.getVideoVersions(wJob.workspaceId, wJob.dramaId, wJob.dependsOnVideoId);
      const activePrev =
        prevVersions.find((v) => v.versionId === prevDraft?.activeVersionId) || prevVersions[0];
      if (!activePrev) continue;

      const prevVideoFile = this._resolveVersionLocalFile(activePrev);
      if (!prevVideoFile || !fs.existsSync(prevVideoFile)) continue;

      try {
        const tailFileName = `tail_${activePrev.versionId.replace(/[^a-zA-Z0-9_-]/g, "_")}.png`;
        const tailOutPath = path.join(this.tailCacheDir, tailFileName);
        if (!fs.existsSync(tailOutPath)) {
          await extractExactVideoTailPng(prevVideoFile, tailOutPath);
        }
        const tailStudioUrl = `studio-media://local/${tailFileName}`;
        const updatedPayload = { ...(wJob.payload || {}) };
        if (Array.isArray(updatedPayload.references) && updatedPayload.references.length > 0) {
          if (updatedPayload.references[0].role === "tail_frame" || String(updatedPayload.references[0].url).startsWith("pending://")) {
            updatedPayload.references[0] = {
              ...updatedPayload.references[0],
              url: tailStudioUrl,
            };
          } else {
            updatedPayload.references.unshift({
              kind: "image",
              role: "tail_frame",
              name: "上段衔接尾帧",
              url: tailStudioUrl,
            });
          }
        }
        const promoted = this.store.updateJobState(wJob.jobId, {
          status: "queued",
          payload: updatedPayload,
          errorMsg: "",
        });
        this._broadcast("job_updated", { job: promoted });
      } catch (err) {
        const failed = this.store.updateJobState(wJob.jobId, {
          status: "failed",
          errorMsg: `提取上段尾帧失败: ${err.message}`,
          completedAt: new Date().toISOString(),
        });
        this._broadcast("job_updated", { job: failed });
      }
    }
  }

  _resolveVersionLocalFile(ver) {
    if (!ver) return null;
    if (ver.mediaRelPath?.startsWith("generated-videos/")) {
      return path.join(this.mediaOutputDir, path.basename(ver.mediaRelPath));
    }
    if (ver.mediaId && this.adapterHost?.moyuwanMediaDir) {
      return path.join(this.adapterHost.moyuwanMediaDir, path.basename(ver.mediaId));
    }
    return null;
  }
}
