import { createRequire } from "node:module";
import http from "node:http";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
import os from "node:os";
import path from "node:path";
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_PATH,
    "playwright",
    path.join(os.homedir(), ".hermes", "hermes-agent", "node_modules", "playwright"),
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch {}
  }
  throw new Error("未找到 playwright，请设置 PLAYWRIGHT_PATH 或 npm i playwright");
}
const { chromium } = loadPlaywright();

const BASE = process.env.REVIEW_BASE_URL || "http://127.0.0.1:3890";
let WS = process.env.TEST_WS || "";
let DRAMA_ID = process.env.TEST_DRAMA_ID || "";
const SCRATCH_DIR = process.env.TEST_OUT_DIR || os.tmpdir();

function checkSseFirstFrame() {
  return new Promise((resolve, reject) => {
    const req = http.get(`${BASE}/api/videogen/events?ws=${encodeURIComponent(WS)}`, (res) => {
      let buf = "";
      res.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const idx = buf.indexOf("\n\n");
        if (idx !== -1) {
          req.destroy();
          const line = buf.slice(0, idx).replace(/^data:\s*/, "");
          const parsed = JSON.parse(line);
          resolve({ bytes: Buffer.byteLength(line), parsed });
        }
      });
    });
    req.on("error", (e) => {
      if (e.code !== "ECONNRESET") reject(e);
    });
    setTimeout(() => { req.destroy(); reject(new Error("SSE timeout")); }, 8000);
  });
}

function checkFavicon() {
  return new Promise((resolve, reject) => {
    http.get(`${BASE}/favicon.ico`, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
}

async function run() {
  if (!WS || !DRAMA_ID) {
    const r = await fetch(`${BASE}/api/workspaces`);
    const data = await r.json();
    const list = data.workspaces || [];
    const hit = list.find((w) => w.id === data.defaultId && w.moyuwanDramaId)
      || [...list].reverse().find((w) => w.moyuwanDramaId);
    if (!hit) throw new Error("未在 /api/workspaces 找到已绑定墨鱼丸剧目的工作区，请通过 TEST_WS / TEST_DRAMA_ID 指定");
    WS = WS || hit.id;
    DRAMA_ID = DRAMA_ID || hit.moyuwanDramaId;
  }
  console.log("=== [S1] SSE 瘦身 & /favicon.ico 检查 ===");
  const [sseInfo, favStatus] = await Promise.all([checkSseFirstFrame(), checkFavicon()]);
  const jobs = sseInfo.parsed?.queue?.jobs || [];
  const hasPayloadField = jobs.some((j) => "payload" in j);
  const hasRawTokenField = jobs.some((j) => "remoteToken" in j);
  console.log(`  SSE 首帧大小: ${(sseInfo.bytes / 1024).toFixed(1)} KB (${jobs.length} 条任务) | payload残留=${hasPayloadField} | remoteToken残留=${hasRawTokenField} | favicon=${favStatus}`);
  assert.equal(hasPayloadField, false, "SSE jobs MUST NOT include raw payload");
  assert.equal(hasRawTokenField, false, "SSE jobs MUST NOT include raw remoteToken");
  assert.ok(sseInfo.bytes < 250 * 1024, `SSE frame too large: ${sseInfo.bytes}`);
  assert.equal(favStatus, 204, "favicon should return 204");

  console.log("\n=== [S2] 启动真实 Google Chrome 进行外层审片台 + iframe 全链路压测 ===");
  const browser = await chromium.launch({
    executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({ viewport: { width: 1520, height: 960 } });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");

  let crashed = false;
  const pageErrors = [];
  const consoleErrors = [];
  const failedReqs = [];
  let imgBytesTotal = 0;
  let imgCountTotal = 0;

  page.on("crash", () => { crashed = true; console.error("!!! CHROME TAB CRASHED !!!"); });
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
  page.on("response", async (res) => {
    const status = res.status();
    const url = res.url();
    if (status >= 400 && !url.includes("video-poster")) {
      failedReqs.push(`${status} ${url}`);
    }
    const ct = res.headers()["content-type"] || "";
    if (ct.startsWith("image/")) {
      const cl = Number(res.headers()["content-length"] || 0);
      imgBytesTotal += cl;
      imgCountTotal++;
    }
  });

  const getHeapMB = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
    return {
      heapMB: Number(((m.JSHeapUsedSize || 0) / 1048576).toFixed(1)),
      nodes: m.Nodes || 0,
      docs: m.Documents || 0,
    };
  };

  // 打开外层审片台并等待外层 boot() 初始化完毕后再切到 ④ 视频生成
  const outerUrl = `${BASE}/?ws=${encodeURIComponent(WS)}&dramaId=${DRAMA_ID}`;
  await page.goto(outerUrl, { waitUntil: "networkidle", timeout: 30000 });
  await page.waitForFunction(() => {
    const btn = document.querySelector('.dock-tab[data-page="videogen"]');
    return Boolean(btn && typeof btn.onclick === "function");
  }, { timeout: 15000 });
  await page.click('.dock-tab[data-page="videogen"]');
  await page.waitForSelector('#videoGenFrame', { state: "visible", timeout: 15000 });

  // 等待 iframe 加载完成并出现卡片
  const frameHandle = await page.waitForSelector('#videoGenFrame');
  let vgFrame = null;
  for (let i = 0; i < 40; i++) {
    vgFrame = await frameHandle.contentFrame();
    if (vgFrame) {
      const cnt = await vgFrame.locator(".video-card").count().catch(() => 0);
      if (cnt > 0) break;
    }
    await page.waitForTimeout(300);
  }
  assert.ok(vgFrame, "iframe contentFrame should exist");
  await vgFrame.waitForSelector(".video-card", { timeout: 15000 });
  await page.waitForTimeout(1200);

  const memStart = await getHeapMB();
  console.log(`  初始挂载完成: heap=${memStart.heapMB} MB, nodes=${memStart.nodes}, docs=${memStart.docs}`);

  console.log("\n=== [S3] 连续狂切 12 个重章节 (第14章 → 第25章) 内存/显存/解码器/editable 压测 ===");
  const chapStats = [];
  for (let ch = 14; ch <= 25; ch++) {
    await vgFrame.evaluate(async (c) => {
      S.chapter = c;
      await loadChapter(c);
    }, ch);
    await page.waitForTimeout(350);
    const st = await vgFrame.evaluate(() => {
      const cards = document.querySelectorAll(".video-card").length;
      const activeEditables = document.querySelectorAll('.prompt-rich-editor[contenteditable="true"]').length;
      const totalEditors = document.querySelectorAll(".prompt-rich-editor").length;
      const videos = [...document.querySelectorAll("video")];
      const activeDecoders = videos.filter((v) => v.readyState > 0 || !v.paused).length;
      const imgs = [...document.querySelectorAll("img")];
      let decodedMB = 0;
      for (const im of imgs) {
        if (im.naturalWidth && im.naturalHeight) {
          decodedMB += (im.naturalWidth * im.naturalHeight * 4) / 1048576;
        }
      }
      const hiddenDrawerImgs = document.querySelectorAll(".inline-ref-drawer:not(.open) img").length;
      return {
        cards,
        totalEditors,
        activeEditables,
        videoCount: videos.length,
        activeDecoders,
        imgCount: imgs.length,
        decodedMB: Number(decodedMB.toFixed(2)),
        hiddenDrawerImgs,
      };
    });
    const mem = await getHeapMB();
    chapStats.push({ ch, ...st, ...mem });
    assert.equal(st.activeEditables, 0, `Ch ${ch}: idle active contenteditable must be 0, got ${st.activeEditables}`);
    assert.equal(st.activeDecoders, 0, `Ch ${ch}: idle active video decoders must be 0, got ${st.activeDecoders}`);
    assert.equal(st.hiddenDrawerImgs, 0, `Ch ${ch}: hidden drawer imgs must be 0`);
    assert.ok(st.decodedMB < 80, `Ch ${ch}: decoded RGBA too high: ${st.decodedMB} MB`);
  }
  const maxDecodedMB = Math.max(...chapStats.map((x) => x.decodedMB));
  const maxHeapMB = Math.max(...chapStats.map((x) => x.heapMB));
  console.log(`  12 章连切全部通过! 峰值解码显存=${maxDecodedMB} MB (旧版单章 7,371.5 MB) | 峰值JS堆=${maxHeapMB} MB | 闲置activeEditables=0 | 闲置视频解码器=0`);
  for (const s of [chapStats[0], chapStats.find((x) => x.ch === 22), chapStats[chapStats.length - 1]]) {
    console.log(`    Ch ${s.ch}: ${s.cards}卡 | ${s.imgCount}图 (${s.decodedMB}MB RGBA) | ${s.videoCount}播放器(${s.activeDecoders}解码) | heap=${s.heapMB}MB | nodes=${s.nodes}`);
  }

  console.log("\n=== [S4] 单击即编辑 (On-Demand contenteditable) + 省略/速览/抽屉 交互实测 ===");
  await vgFrame.evaluate(async () => { S.chapter = 22; await loadChapter(22); });
  await page.waitForTimeout(400);
  const firstEditor = vgFrame.locator(".prompt-rich-editor").first();
  const beforeCe = await firstEditor.getAttribute("contenteditable");
  assert.equal(beforeCe, "false", "Before click, contenteditable must be false");
  await firstEditor.click({ position: { x: 40, y: 50 } });
  const afterClickCe = await firstEditor.getAttribute("contenteditable");
  assert.equal(afterClickCe, "true", "On first click, contenteditable must immediately activate to true");
  const activeCountNow = await vgFrame.locator('.prompt-rich-editor[contenteditable="true"]').count();
  assert.equal(activeCountNow, 1, "Only the 1 focused card should be contenteditable=true");
  // Blur by clicking header title (no text mutation!)
  await vgFrame.locator("#dramaTitle").click();
  await page.waitForTimeout(350);
  const afterBlurCe = await firstEditor.getAttribute("contenteditable");
  assert.equal(afterBlurCe, "false", "After blur, contenteditable must cleanly return to false");

  // Toggle omit dialogue, omit prefix, brief view, drawer open & close
  await vgFrame.click("#omitDlgAllBtn");
  await vgFrame.click("#omitPrefixAllBtn");
  await vgFrame.click("#briefAllBtn");
  await page.waitForTimeout(200);
  await vgFrame.click("#briefAllBtn");
  await vgFrame.click("#omitPrefixAllBtn");
  await vgFrame.click("#omitDlgAllBtn");
  await page.waitForTimeout(250);
  // Open first ref drawer, verify imgs mount, then close and verify 0 imgs remain — AND verify Card #2 DOM node is NEVER destroyed (single-card surgical patch!)
  const surgicalCheck = await vgFrame.evaluate(() => {
    const cards = [...document.querySelectorAll(".video-card")];
    if (cards.length < 2) return { skipped: true };
    const c1Id = cards[0].id.replace(/^card-/, "");
    const c2NodeRef = cards[1];
    const c2Id = cards[1].id;
    const rawBefore = extractRawPromptFromEditor(document.getElementById(`editor-${c1Id}`));
    toggleCardOmitDialogue(c1Id);
    const sameAfterOmit = document.getElementById(c2Id) === c2NodeRef;
    const rawWhileOmitted = extractRawPromptFromEditor(document.getElementById(`editor-${c1Id}`));
    toggleCardOmitDialogue(c1Id);
    toggleRefDrawer(c1Id);
    const openImgs = document.getElementById(`ref-drawer-${c1Id}`)?.querySelectorAll("img").length || 0;
    const sameAfterDrawer = document.getElementById(c2Id) === c2NodeRef;
    toggleRefDrawer(c1Id);
    const closedImgs = document.getElementById(`ref-drawer-${c1Id}`)?.querySelectorAll("img").length || 0;
    toggleSbCollapse(c1Id);
    const sameAfterSb = document.getElementById(c2Id) === c2NodeRef;
    toggleSbCollapse(c1Id);
    const inlineOnclickPills = document.querySelectorAll(".inline-ref-pill[onclick]").length;
    const inlineImgPills = document.querySelectorAll(".inline-ref-pill img").length;
    const inlineCssAvatars = document.querySelectorAll(".inline-ref-pill .pill-av").length;
    return {
      skipped: false,
      sameAfterOmit,
      sameAfterDrawer,
      sameAfterSb,
      losslessPrompt: rawBefore === rawWhileOmitted,
      openImgs,
      closedImgs,
      inlineOnclickPills,
      inlineImgPills,
      inlineCssAvatars,
      htmlBytesKB: Math.round((document.getElementById("cardsContainer")?.innerHTML?.length || 0) / 1024),
    };
  });
  console.log("  二期单卡局部刷新 + 胶囊轻量化 + 原文无损校验:", surgicalCheck);
  assert.equal(surgicalCheck.sameAfterOmit, true, "Card 2 DOM node must NOT be rebuilt when toggling Card 1 omit");
  assert.equal(surgicalCheck.sameAfterDrawer, true, "Card 2 DOM node must NOT be rebuilt when opening Card 1 drawer");
  assert.equal(surgicalCheck.sameAfterSb, true, "Card 2 DOM node must NOT be rebuilt when toggling Card 1 storyboard");
  assert.equal(surgicalCheck.losslessPrompt, true, "Prompt text extraction must remain 100% lossless");
  assert.equal(surgicalCheck.closedImgs, 0, "Closing drawer must unmount all drawer images");
  assert.equal(surgicalCheck.inlineOnclickPills, 0, "Inline pills must use event delegation (0 inline onclick)");
  assert.equal(surgicalCheck.inlineImgPills, 0, "Inline pills must use CSS avatars (0 <img> tags)");
  assert.ok(surgicalCheck.inlineCssAvatars > 20, "Inline CSS avatars must still render visually");

  // Cross-tab hibernation check (switch away to ③ 精审·二审对照, verify hibernated, switch back to ④ 视频生成)
  await page.click('.dock-tab[data-page="edit"]');
  await page.waitForTimeout(250);
  const hibernated = await vgFrame.evaluate(() => S.stageHibernated);
  await page.click('.dock-tab[data-page="videogen"]');
  await page.waitForTimeout(600);
  const awakeAgain = await vgFrame.evaluate(() => !S.stageHibernated);
  console.log(`  跨标签轻休眠/零延迟唤醒验证: 切离休眠=${hibernated} | 切回唤醒=${awakeAgain}`);
  assert.equal(hibernated, true, "Switching away from videogen must set stageHibernated=true");
  assert.equal(awakeAgain, true, "Switching back to videogen must wake stageHibernated=false");

  // Screenshot of live Ch 22 inside outer studio
  await page.screenshot({ path: `${SCRATCH_DIR}/verify_ch22_zero_crash.png` });

  console.log("\n=== [S5] 80+ 任务列表分页 + 20 轮开关/筛选 + 120 次高频 SSE 并发风暴压测 ===");
  await vgFrame.click('button:has-text("任务列表")');
  await vgFrame.waitForSelector("#mywQueueListBody", { timeout: 10000 });
  await page.waitForTimeout(400);

  const qInit = await vgFrame.evaluate(() => ({
    rowCount: document.querySelectorAll("#mywQueueListBody .myw-q-row").length,
    videoTagsInModal: document.querySelectorAll("#modalMask video").length,
    posterImgsInModal: document.querySelectorAll("#modalMask .myw-q-thumb img").length,
    totalJobs: (S.boot?.queue?.jobs || []).length,
  }));
  console.log(`  任务列表首屏: DOM仅渲染 ${qInit.rowCount} 行 / 总计 ${qInit.totalJobs} 条任务 | <video>解码器=${qInit.videoTagsInModal} | 封面图=${qInit.posterImgsInModal}`);
  assert.ok(qInit.rowCount <= 25, `Paginated queue rows must be <= 25, got ${qInit.rowCount}`);
  assert.equal(qInit.videoTagsInModal, 0, "Queue modal must have 0 <video> decoders");

  // Screenshot of paginated Task Queue Modal
  await page.screenshot({ path: `${SCRATCH_DIR}/verify_queue_modal_paginated.png` });

  // Blast 120 rapid SSE DELTA queue updates (simulating 500 historical jobs + 1.5KB delta frames!) + 20 filter/page cycles + >200 cleanup hint check!
  const burstResult = await vgFrame.evaluate(async () => {
    const t0 = performance.now();
    const baseQ = S.boot?.queue;
    if (!baseQ) return { ok: false };
    const sampleJob = (baseQ.jobs || [])[0] || { jobId: "j_0", videoId: "v_0", chapterNum: 22, segNum: 1, status: "completed", createdAt: new Date().toISOString() };
    // Simulate 500 historical jobs + verify >200 cleanup hint bar & 25-row pagination cap!
    const hugeJobs = Array.from({ length: 500 }, (_, idx) => ({
      ...sampleJob,
      jobId: `sim_job_${idx}`,
      segNum: (idx % 12) + 1,
      status: idx < 10 ? "polling" : "completed",
    }));
    S.boot.queue = { ...baseQ, jobs: hugeJobs, activeCount: 10, pendingCount: 0, counts: { ...baseQ.counts, completed: 490 } };
    for (let i = 0; i < 120; i++) {
      const deltaObj = {
        deltaOnly: true,
        activeCount: i % 10,
        pendingCount: Math.max(0, 20 - (i % 15)),
        maxConcurrency: 10,
        paused: false,
        counts: { ...(baseQ.counts || {}), completed: 490 },
        changedJob: { ...hugeJobs[i % 10], pollAttempts: i + 1, updatedAt: new Date().toISOString() },
      };
      renderQueueDock(mergeQueueDeltaIntoState(deltaObj));
    }
    const deltaBytes = JSON.stringify({
      deltaOnly: true, activeCount: 9, pendingCount: 5, maxConcurrency: 10, paused: false,
      counts: baseQ.counts, changedJob: sampleJob,
    }).length;
    const hasCleanHint = (document.getElementById("mywQueueListBody")?.textContent || "").includes("一键清理已结束");
    const rowsUnder500Jobs = document.querySelectorAll("#mywQueueListBody .myw-q-row").length;
    const filters = ["running", "pending", "completed", "failed", "all"];
    for (let cycle = 0; cycle < 4; cycle++) {
      for (const f of filters) {
        setQueueFilter(f);
      }
      setQueuePage(2);
      setQueuePage(3);
      setQueuePage(1);
    }
    // Restore real queue
    renderQueueDock(baseQ);
    return {
      ok: true,
      elapsedMs: Math.round(performance.now() - t0),
      deltaBytesKB: Number((deltaBytes / 1024).toFixed(2)),
      hasCleanHint,
      rowsUnder500Jobs,
      rowsAfterBurst: document.querySelectorAll("#mywQueueListBody .myw-q-row").length,
    };
  });
  console.log(`  500条历史任务 + 120次增量SSE风暴 + 20轮筛选翻页: 耗时 ${burstResult.elapsedMs}ms | 单帧差量=${burstResult.deltaBytesKB}KB | 500条时DOM行数=${burstResult.rowsUnder500Jobs} | 清理提示条=${burstResult.hasCleanHint}`);
  assert.equal(burstResult.ok, true);
  assert.ok(burstResult.deltaBytesKB < 3, `Delta SSE frame should be < 3KB, got ${burstResult.deltaBytesKB}KB`);
  assert.equal(burstResult.hasCleanHint, true, "Clean hint bar must appear when finished jobs > 200");
  assert.ok(burstResult.rowsUnder500Jobs <= 25, "Even with 500 jobs, DOM rows must stay <= 25");
  assert.ok(burstResult.rowsAfterBurst <= 25);

  // Test video preview modal open -> closeModal explicit decoder release!
  const previewResult = await vgFrame.evaluate(() => {
    const comp = (S.boot?.queue?.jobs || []).find((j) => j.status === "completed" && j.resultVideoUrl);
    if (!comp) return { tested: false };
    openQueueVideoPreview(comp.jobId);
    const duringOpen = document.querySelectorAll("#modalContent video").length;
    closeModal();
    const afterCloseVideos = document.querySelectorAll("#modalContent video").length;
    const afterCloseHtmlLen = (document.getElementById("modalContent")?.innerHTML || "").length;
    return { tested: true, duringOpen, afterCloseVideos, afterCloseHtmlLen };
  });
  console.log(`  弹窗视频解码器显式释放验证:`, previewResult);
  if (previewResult.tested) {
    assert.equal(previewResult.duringOpen, 1);
    assert.equal(previewResult.afterCloseVideos, 0);
    assert.equal(previewResult.afterCloseHtmlLen, 0);
  }

  const memEnd = await getHeapMB();
  const heapDeltaMB = Number((memEnd.heapMB - memStart.heapMB).toFixed(1));
  console.log(`\n=== [S6] 最终压测体检报告 ===`);
  console.log(`  Chrome 崩溃次数: ${crashed ? 1 : 0}`);
  console.log(`  PageError: ${pageErrors.length} | ConsoleError: ${consoleErrors.length} | 异常HTTP请求: ${failedReqs.length}`);
  console.log(`  全程 12 章累计图片流量: ${(imgBytesTotal / 1048576).toFixed(2)} MB (${imgCountTotal} 次图片响应)`);
  console.log(`  JS Heap 起点 → 终点: ${memStart.heapMB} MB → ${memEnd.heapMB} MB (净变化 ${heapDeltaMB >= 0 ? "+" : ""}${heapDeltaMB} MB)`);
  console.log(`  DOM Nodes 起点 → 终点: ${memStart.nodes} → ${memEnd.nodes}`);

  if (pageErrors.length) console.log("  pageErrors:", pageErrors);
  if (consoleErrors.length) console.log("  consoleErrors:", consoleErrors);
  if (failedReqs.length) console.log("  failedReqs:", failedReqs.slice(0, 10));

  await browser.close();

  assert.equal(crashed, false, "Chrome MUST NOT crash");
  assert.equal(pageErrors.length, 0, "Page errors must be 0");
  assert.equal(consoleErrors.length, 0, "Console errors must be 0");
  assert.equal(failedReqs.length, 0, "Failed HTTP requests must be 0");
  assert.ok(memEnd.heapMB < 180, `Final JS heap too high: ${memEnd.heapMB} MB`);
  console.log("\n🎉 REAL CHROME ZERO-CRASH SOAK & STRESS TEST PASSED 100%!");
}

run().catch((err) => {
  console.error("❌ STRESS TEST FAILED:", err);
  process.exit(1);
});
