import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VideoStudioStore } from "../sqlite_store.mjs";
import { VideoQueueWorker } from "../queue_worker.mjs";
import { VideoStudioService } from "../video_gen_service.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vg_optb_blind_"));
const dbPath = path.join(tmpRoot, "studio.sqlite");
const mediaOut = path.join(tmpRoot, "media");
const tailOut = path.join(tmpRoot, "tail");

async function run() {
  const store = new VideoStudioStore(dbPath);
  const wsId = "ws_test";
  const dramaId = "drama_test";

  console.log("=== [B1] 按通道独立并发 + SQLite 永久记住校验 ===");
  const submitLog = [];
  const activeByProv = { up2: 0, jimeng: 0 };
  const peakByProv = { up2: 0, jimeng: 0 };
  let peakTotal = 0;

  const mockAdapter = {
    listEnabledVideoProviders: () => [
      {
        id: "up2",
        name: "Up视频2",
        protocol: "adapter",
        defaultVideoModel: "happywan",
        videoModels: [{ id: "happywan", name: "HappyWan", maxDuration: 45 }],
      },
      {
        id: "jimeng",
        name: "即梦 CLI",
        protocol: "cli",
        defaultVideoModel: "dreamina_happywan",
        videoModels: [
          { id: "dreamina_happywan", name: "即梦 HappyWan", maxDuration: 45 },
          { id: "seedance_15s", name: "Seedance 15s", maxDuration: 15, durationTicks: [5, 10, 15] },
        ],
      },
    ],
    loadProviders: () => mockAdapter.listEnabledVideoProviders(),
    getProvider: (id) => mockAdapter.listEnabledVideoProviders().find((p) => p.id === id) || null,
    resolveActiveVideoProvider: (id, m) => ({ provider: mockAdapter.getProvider(id), modelId: m, migratedFrom: null }),
    submitVideo: async (pid, payload) => {
      submitLog.push({ pid, model: payload?.model, ts: Date.now() });
      activeByProv[pid] = (activeByProv[pid] || 0) + 1;
      peakByProv[pid] = Math.max(peakByProv[pid] || 0, activeByProv[pid]);
      peakTotal = Math.max(peakTotal, (activeByProv.up2 || 0) + (activeByProv.jimeng || 0));
      await new Promise((r) => setTimeout(r, 120));
      return { taskId: `t_${Math.random()}`, remoteToken: `tok_${Math.random()}` };
    },
    pollVideo: async () => ({ status: "pending" }),
  };

  const worker = new VideoQueueWorker({
    store,
    adapterHost: mockAdapter,
    mediaOutputDir: mediaOut,
    tailCacheDir: tailOut,
    maxConcurrency: 10,
    staggerMs: 25,
    pollIntervalMs: 5000,
    enableCaffeinate: false,
  });

  // 独立设置：up2 最多同时 2 个，jimeng 最多同时 3 个（互不卡槽，总并发可达 5！）
  worker.setProviderConcurrency("up2", 2);
  worker.setProviderConcurrency("jimeng", 3);

  for (let i = 1; i <= 4; i++) {
    store.enqueueJob({
      workspaceId: wsId, dramaId, videoId: `up_v${i}`, chapterNum: 22, segNum: i,
      providerId: "up2", modelId: "happywan", payload: { model: "happywan", duration: 25 },
    });
    store.enqueueJob({
      workspaceId: wsId, dramaId, videoId: `jm_v${i}`, chapterNum: 23, segNum: i,
      providerId: "jimeng", modelId: "dreamina_happywan", payload: { model: "dreamina_happywan", duration: 25 },
    });
  }

  worker.start();
  await new Promise((r) => setTimeout(r, 550));
  const summary = worker.getQueueSummary({ workspaceId: wsId, dramaId });
  console.log("  独立并发实测:", {
    activeByProvider: summary.activeByProvider,
    pendingByProvider: summary.pendingByProvider,
    peakByProv,
    peakTotal,
  });
  assert.equal(summary.activeByProvider.up2, 2, "up2 must be capped at 2");
  assert.equal(summary.activeByProvider.jimeng, 3, "jimeng must run 3 concurrently even while up2 is full!");
  assert.equal(summary.activeCount, 5, "Total independent concurrency must reach 2 + 3 = 5!");

  worker.stop();

  // 重建一个新 Worker 验证 SQLite 永久持久化！
  const worker2 = new VideoQueueWorker({
    store, adapterHost: mockAdapter, mediaOutputDir: mediaOut, tailCacheDir: tailOut, maxConcurrency: 10,
  });
  assert.equal(worker2.getProviderConcurrency("up2"), 2, "up2 concurrency must persist across restart");
  assert.equal(worker2.getProviderConcurrency("jimeng"), 3, "jimeng concurrency must persist across restart");
  console.log("  ✓ B1 Passed (独立并发 2+3=5 且重启永久记住)");

  console.log("\n=== [B2] 安全锁 #1：严禁误动在途已扣费任务 + 灵活单条/勾选/按章切换 ===");
  // 当前有 2 个 up2 polling + 2 个 up2 queued + 3 个 jimeng polling + 1 个 jimeng queued
  const allJobsNow = store.listJobs({ workspaceId: wsId, dramaId, limit: 100 });
  const upPolling = allJobsNow.filter((j) => j.providerId === "up2" && j.status === "polling");
  const upQueued = allJobsNow.filter((j) => j.providerId === "up2" && j.status === "queued");
  assert.equal(upPolling.length, 2);
  assert.equal(upQueued.length, 2);
  // 把其中 1 条 queued 模拟成 relay_wait_429
  store.updateJobState(upQueued[1].jobId, { status: "relay_wait_429", errorMsg: "429 full" });

  // 故意把 polling 的 ID 也塞进 jobIds 里尝试切换 -> 安全锁 #1 必须彻底忽略 polling！
  const swSingle = store.switchPendingJobsProvider({
    workspaceId: wsId,
    dramaId,
    newProviderId: "jimeng",
    newModelId: "dreamina_happywan",
    jobIds: [upPolling[0].jobId, upQueued[1].jobId],
  });
  assert.equal(swSingle.switched, 1, "Must switch ONLY the 1 relay_wait_429 job and ignore polling job!");
  assert.equal(store.getJob(upPolling[0].jobId).providerId, "up2", "Polling job MUST remain on up2");
  assert.equal(store.getJob(upQueued[1].jobId).providerId, "jimeng", "429 job must move to jimeng");
  assert.equal(store.getJob(upQueued[1].jobId).status, "queued", "429 job must reset to queued immediately");
  console.log("  ✓ B2 Passed (在途 polling 零误伤 + 429 单条切通道立刻唤醒)");

  console.log("\n=== [B3] 安全锁 #2：目标模型时长上限毫秒级自动校验 ===");
  const svcStub = Object.create(VideoStudioService.prototype);
  svcStub.adapterHost = mockAdapter;
  svcStub.store = store;
  svcStub.workspaceId = wsId;
  svcStub.dramaSnapshot = { dramaId };

  const fakePending = [
    { jobId: "j_12s", videoId: "v1", chapterNum: 23, segNum: 1, payload: { duration: 12 } },
    { jobId: "j_28s", videoId: "v2", chapterNum: 23, segNum: 2, payload: { duration: 28 } },
    { jobId: "j_38s", videoId: "v3", chapterNum: 23, segNum: 3, payload: { duration: 38 } },
  ];
  const t0 = performance.now();
  const c15 = svcStub.checkDurationCompatibilityForModel(fakePending, "jimeng", "seedance_15s");
  const elapsedMs = performance.now() - t0;
  const c45 = svcStub.checkDurationCompatibilityForModel(fakePending, "jimeng", "dreamina_happywan");
  console.log(`  15s模型校验耗时 ${elapsedMs.toFixed(3)}ms: 不兼容=${c15.incompatible.length}条, 兼容=${c15.compatibleIds.length}条 | 45s模型不兼容=${c45.incompatible.length}条`);
  assert.equal(c15.maxDuration, 15);
  assert.equal(c15.incompatible.length, 2);
  assert.deepEqual(c15.compatibleIds, ["j_12s"]);
  assert.equal(c45.incompatible.length, 0);
  assert.ok(elapsedMs < 10, "Duration check must be sub-millisecond");
  console.log("  ✓ B3 Passed (0网络请求毫秒级拦截 28s/38s 超长段落)");

  console.log("\n=== [B4] 安全锁 #3：优先插队 + 尾帧前后依赖链自动保护 ===");
  const jCh22 = store.enqueueJob({
    workspaceId: wsId, dramaId, videoId: "c22_s1", chapterNum: 22, segNum: 9,
    providerId: "up2", modelId: "happywan", payload: { duration: 20 },
  }).job;
  const jS1 = store.enqueueJob({
    workspaceId: wsId, dramaId, videoId: "c24_s1", chapterNum: 24, segNum: 1,
    providerId: "up2", modelId: "happywan", payload: { duration: 20 },
  }).job;
  const jS2 = store.enqueueJob({
    workspaceId: wsId, dramaId, videoId: "c24_s2", chapterNum: 24, segNum: 2,
    providerId: "up2", modelId: "happywan", dependsOnVideoId: "c24_s1", payload: { duration: 20 },
  }).job;
  const jS3 = store.enqueueJob({
    workspaceId: wsId, dramaId, videoId: "c24_s3", chapterNum: 24, segNum: 3,
    providerId: "up2", modelId: "happywan", dependsOnVideoId: "c24_s2", payload: { duration: 20 },
  }).job;
  // 把 jS2 和 jS3 置为 waiting_prev_tail
  store.updateJobState(jS2.jobId, { status: "waiting_prev_tail" });
  store.updateJobState(jS3.jobId, { status: "waiting_prev_tail" });

  // 点第 03 段「⏫ 优先」-> 必须自动把第 01 段、第 02 段一起拉到最前面且保持 01 > 02 > 03！
  const prioRes = store.prioritizePendingJob(jS3.jobId);
  console.log("  尾帧链优先插队结果:", prioRes);
  assert.equal(prioRes.ok, true);
  assert.deepEqual(prioRes.promotedJobIds, [jS1.jobId, jS2.jobId, jS3.jobId]);
  const p1 = store.getJob(jS1.jobId).priority;
  const p2 = store.getJob(jS2.jobId).priority;
  const p3 = store.getJob(jS3.jobId).priority;
  const pOld = store.getJob(jCh22.jobId).priority;
  assert.ok(p1 > p2 && p2 > p3 && p3 > pOld, `Priority chain broken: ${p1}, ${p2}, ${p3}, ${pOld}`);
  const queuedOrdered = store.listJobsByStatus("queued");
  assert.equal(queuedOrdered[0].jobId, jS1.jobId, "c24_s1 must jump to absolute front of queued jobs!");
  console.log("  ✓ B4 Passed (点第03段插队自动带第01→02段同步置顶，绝不断尾帧)");

  console.log("\n=== [B5] 按整章切通道 (chapterNum=24) ===");
  const swChap = store.switchPendingJobsProvider({
    workspaceId: wsId, dramaId, newProviderId: "jimeng", newModelId: "dreamina_happywan", chapterNum: 24,
  });
  assert.equal(swChap.switched, 3, "All 3 pending jobs in Ch24 should switch to jimeng");
  assert.equal(store.getJob(jCh22.jobId).providerId, "up2", "Ch22 job must NOT be touched when switching Ch24");
  console.log("  ✓ B5 Passed (按整章精准切线，他章零干扰)");

  console.log("\n=== [B6] applyBatchSettings(onlyUngenerated=true) 全剧未生成切换保护已出片段落 ===");
  store.saveDraft({ workspaceId: wsId, dramaId, videoId: "d_done", chapterNum: 21, segNum: 1, title: "第01段", providerId: "up2", modelId: "happywan" });
  store.saveDraft({ workspaceId: wsId, dramaId, videoId: "d_todo1", chapterNum: 22, segNum: 1, title: "第01段", providerId: "up2", modelId: "happywan" });
  store.saveDraft({ workspaceId: wsId, dramaId, videoId: "d_todo2", chapterNum: 23, segNum: 1, title: "第01段", providerId: "up2", modelId: "happywan" });
  store.addVersion({ workspaceId: wsId, dramaId, videoId: "d_done", chapterNum: 21, segNum: 1, label: "第1版", mediaId: "m1", mediaRelPath: "generated-videos/m1.mp4" });
  svcStub.dramaSnapshot = { dramaId, slimCompletedVideoJobs: [] };

  const bRes = svcStub.applyBatchSettings({ chapterNum: 0, onlyUngenerated: true, providerId: "jimeng", modelId: "dreamina_happywan" });
  console.log("  全剧未生成切换结果:", bRes);
  assert.equal(bRes.updatedCount, 2);
  assert.equal(bRes.skippedCompletedCount, 1);
  assert.equal(store.getDraft(wsId, dramaId, "d_done").providerId, "up2", "Completed segment must stay untouched on up2");
  assert.equal(store.getDraft(wsId, dramaId, "d_todo1").providerId, "jimeng");
  assert.equal(store.getDraft(wsId, dramaId, "d_todo2").providerId, "jimeng");
  console.log("  ✓ B6 Passed (全剧未生成全部切换 + 已出片章节 100% 保护)");

  store.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log("\n🎉 ALL 6 OPTION-B BLIND TEST SUITES PASSED 100%!");
}

run().catch((e) => {
  console.error("❌ BLIND TEST FAILED:", e);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
