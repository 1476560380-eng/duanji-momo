import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  inferVideoDurationFromPrompt,
  sumExplicitShotDurations,
  syncPromptDurationHeaders,
  analyzeAndAssembleSegment,
} from "../prompt_assembler.mjs";
import { VideoStudioStore } from "../sqlite_store.mjs";
import { AdapterRuntimeHost } from "../adapter_runner.mjs";
import { VideoStudioService } from "../video_gen_service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.resolve(__dirname, "..", "video_gen_ui.html");

function buildSyntheticFixtures(tmpRoot) {
  const settingsPath = path.join(tmpRoot, "settings.json");
  const moyuwanDramaDir = path.join(tmpRoot, "moyuwan_drama");
  const moyuwanMediaDir = path.join(tmpRoot, "moyuwan_media");
  const sbDir = path.join(tmpRoot, "03_分镜成品");
  fs.mkdirSync(moyuwanDramaDir, { recursive: true });
  fs.mkdirSync(moyuwanMediaDir, { recursive: true });
  fs.mkdirSync(sbDir, { recursive: true });

  const samplePrompt = [
    "## 第15集 · 第01段（24秒）",
    "【画面规格】16:9电影宽银幕 | 【总时长】24秒（共3镜）",
    "[镜头1] 8.0s | 第一镜动作",
    "[镜头2] 8.0s | 第二镜动作",
    "[镜头3] 8.0s | 第三镜动作",
  ].join("\n");

  fs.writeFileSync(path.join(sbDir, "第15集.md"), samplePrompt + "\n", "utf8");

  fs.writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        providers: [
          {
            id: "builtin-jimeng",
            name: "即梦 CLI",
            enabled: true,
            protocol: "cli",
            cliService: "jimeng-canvas",
            cliProfile: "default",
            modelCatalog: [
              {
                id: "seedance_2.5",
                name: "Seedance 2.5",
                kind: "video",
                enabled: true,
                available: true,
                minDuration: 4,
                maxDuration: 15,
                ratios: ["16:9", "9:16"],
                resolutions: ["720p", "1080p"],
                cliModes: [
                  {
                    name: "t2v",
                    flags: [
                      { flag: "--prompt", required: true },
                      { flag: "--ratio", required: false, values: ["16:9", "9:16"] },
                      { flag: "--resolution", required: false, values: ["720p", "1080p"] },
                      { flag: "--duration", required: false, min: 4, max: 18 },
                    ],
                    references: { min: 0, max: 0, types: [] },
                  },
                ],
              },
            ],
            videoModels: [
              { id: "seedance_2.5", name: "Seedance 2.5", minDuration: 4, maxDuration: 15 },
            ],
          },
          {
            id: "up-prov",
            name: "Up视频",
            enabled: true,
            protocol: "adapter",
            baseUrl: "https://www.updream.cn/api",
            modelCatalog: [{ id: "happywan", name: "HappyWan", type: "video", minDuration: 4, maxDuration: 35 }],
            videoModels: [{ id: "happywan", name: "HappyWan", minDuration: 4, maxDuration: 35 }],
          },
        ],
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(moyuwanDramaDir, "project.json"),
    JSON.stringify(
      {
        id: "00000000-0000-4000-8000-000000000001",
        name: "测试剧目",
        documents: [{ id: "doc-ch15", name: "第15集.md" }],
        assets: [],
        videos: [
          {
            id: "doc-ch15:01",
            docId: "doc-ch15",
            chapterNumber: 15,
            number: 1,
            title: "第01段",
            content: samplePrompt,
          },
        ],
        videoDrafts: {},
        jobs: [],
      },
      null,
      2
    ),
    "utf8"
  );

  return { settingsPath, moyuwanDramaDir, moyuwanMediaDir, sbDir, samplePrompt };
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vg-credit-dur-test-"));
  try {
    const { settingsPath, moyuwanDramaDir, moyuwanMediaDir, sbDir, samplePrompt } = buildSyntheticFixtures(tmpRoot);

    console.log("=== [1/8] T1: 彻底消灭 ×9 假预估公式（Up视频 / 第三方API 零假积分） ===");
    const upAnalyse = analyzeAndAssembleSegment({
      rawPrompt: samplePrompt,
      assets: [],
      draft: { providerId: "up-prov", modelId: "happywan", resolution: "480P", ratio: "16:9" },
      provider: { id: "up-prov", name: "Up视频", protocol: "adapter", baseUrl: "https://www.updream.cn/api", modelCatalog: [] },
    });
    assert.equal(upAnalyse.duration, 24);
    assert.equal(upAnalyse.estimatedCredits, null, "Up视频 严禁返回假估算 216 积分");
    assert.equal(upAnalyse.quoteSupported, false, "Up视频 无提交前询价接口，quoteSupported 必须为 false");

    const jimengAnalyse = analyzeAndAssembleSegment({
      rawPrompt: samplePrompt,
      assets: [],
      draft: { providerId: "builtin-jimeng", modelId: "seedance_2.5", resolution: "720p", ratio: "16:9" },
      provider: { id: "builtin-jimeng", name: "即梦 CLI", protocol: "cli", cliService: "jimeng-canvas", modelCatalog: [] },
    });
    assert.equal(jimengAnalyse.estimatedCredits, null);
    assert.equal(jimengAnalyse.quoteSupported, true, "即梦画布 CLI 必须开启官方实时询价");
    console.log("  ✓ T1 Passed");

    console.log("=== [2/8] T2: 框内改镜头秒数突破段头（24秒）死锁 + 自动同步段头总秒数 ===");
    assert.equal(inferVideoDurationFromPrompt(samplePrompt), 24);
    const editedShotPrompt = samplePrompt.replace("[镜头2] 8.0s", "[镜头2] 13.0s");
    assert.equal(inferVideoDurationFromPrompt(editedShotPrompt), 29);
    const syncedHeader = syncPromptDurationHeaders(editedShotPrompt, sumExplicitShotDurations(editedShotPrompt).roundedSec);
    assert.ok(syncedHeader.includes("第01段（29秒）"));
    assert.ok(syncedHeader.includes("【总时长】29秒"));
    console.log("  ✓ T2 Passed");

    console.log("=== [3/8] T3: SQLite 历史死锁时长自愈 + 手改框内镜头秒数自动解锁联动 ===");
    const store = new VideoStudioStore(path.join(tmpRoot, "test.sqlite"));
    let currentMockDay = "2026-12-30";
    let mockJimengBalance = 684247;
    let mockPricePerSec = 20;
    let balanceCliCalls = 0;
    let quoteCliCalls = 0;
    let lastQuotedDuration = 0;

    const host = new AdapterRuntimeHost({
      settingsPath,
      moyuwanMediaDir,
      store,
      cliRuntimeRootDir: path.join(tmpRoot, "cli-rt"),
      cliExecutor: async (_prov, args) => {
        await new Promise((r) => setTimeout(r, 8));
        if (args[0] === "auth" && args[1] === "account") {
          balanceCliCalls++;
          return { total_credit: mockJimengBalance };
        }
        if (args[0] === "canvas" && args[1] === "create") {
          return { projectId: "11111111-2222-4333-8444-555555555555" };
        }
        if (args[0] === "resource" && args[1] === "upload") {
          return { ok: true };
        }
        if (args[0] === "node" && (args[1] === "create" || args[1] === "edit")) {
          const dIdx = args.indexOf("--duration");
          if (dIdx !== -1) lastQuotedDuration = Number(args[dIdx + 1]);
          return { ok: true };
        }
        if (args[0] === "node" && args[1] === "quote") {
          quoteCliCalls++;
          const total = lastQuotedDuration * mockPricePerSec;
          return { items: [{ maxCredits: total }], totalMaxCredits: total };
        }
        throw new Error("Unexpected CLI command in test: " + args.join(" "));
      },
    });
    host._getLocalDayStamp = () => currentMockDay;

    const svc = new VideoStudioService({
      workspaceId: "test-ws",
      dramaDir: moyuwanDramaDir,
      moyuwanMediaDir,
      localStoryboardDir: sbDir,
      store,
      adapterHost: host,
      worker: null,
    });
    svc.reloadDramaMetadata();

    const ch15Before = svc.getEpisodeCards(15);
    const seg1Vid = ch15Before.cards[0].videoId;
    const rawInferred0 = ch15Before.cards[0].analysis.inferredDuration;
    store.db.prepare(`UPDATE segment_drafts SET duration_sec = ?, duration_locked = 1 WHERE video_id = ?`).run(rawInferred0, seg1Vid);
    const ch15Healed = svc.getEpisodeCards(15);
    assert.equal(ch15Healed.cards[0].durationLocked, false);

    svc.updateSegmentDraft(seg1Vid, { durationSec: 12, durationLocked: true });
    assert.equal(svc.getEpisodeCards(15).cards[0].analysis.duration, 12);

    const origPrompt = svc.getEpisodeCards(15).cards[0].rawPrompt;
    const bumpedPrompt = origPrompt.replace(/(\[\s*镜头\s*1\s*\]\s*)\d+(?:\.\d+)?s/i, "$19.5s");
    if (bumpedPrompt !== origPrompt) {
      svc.updateSegmentDraft(seg1Vid, { promptText: bumpedPrompt, syncToSourceMarkdown: false });
      const afterPromptEdit = svc.getEpisodeCards(15).cards[0];
      assert.equal(afterPromptEdit.durationLocked, false);
      assert.notEqual(afterPromptEdit.analysis.duration, 12);
    }
    console.log("  ✓ T3 Passed");

    console.log("=== [4/8] T4: 秒数变更实时触发即梦官方 node quote 差价更新 ===");
    const q10 = await host.quoteJimengVideoCredits("builtin-jimeng", {
      model: "seedance_2.5",
      ratio: "16:9",
      resolution: "720p",
      duration: 10,
      references: [],
    });
    const q15 = await host.quoteJimengVideoCredits("builtin-jimeng", {
      model: "seedance_2.5",
      ratio: "16:9",
      resolution: "720p",
      duration: 15,
      references: [],
    });
    assert.equal(q10.ok, true);
    assert.equal(q15.ok, true);
    assert.equal(q10.credits, 200);
    assert.equal(q15.credits, 300);
    console.log("  ✓ T4 Passed");

    console.log("=== [5/8] T5: 即梦每日积分刷新与跨天变价自动失效重询 + 点击强制重询 ===");
    const balDay1 = await host.queryProvidersLiveBalance();
    assert.equal(balDay1.summary.jimengCredits, 684247);
    assert.equal(balDay1.dayStamp, "2026-12-30");

    const q10Cached = await host.quoteJimengVideoCredits("builtin-jimeng", {
      model: "seedance_2.5",
      ratio: "16:9",
      resolution: "720p",
      duration: 10,
      references: [],
    });
    assert.equal(q10Cached.fromCache, true);

    mockPricePerSec = 18;
    const q10Forced = await host.quoteJimengVideoCredits("builtin-jimeng", {
      model: "seedance_2.5",
      ratio: "16:9",
      resolution: "720p",
      duration: 10,
      references: [],
      forceRefresh: true,
    });
    assert.equal(q10Forced.fromCache, undefined);
    assert.equal(q10Forced.credits, 180);

    currentMockDay = "2026-12-31";
    mockJimengBalance = 686000;
    mockPricePerSec = 16;
    const balDay2 = await host.queryProvidersLiveBalance();
    assert.equal(balDay2.fromCache, undefined);
    assert.equal(balDay2.summary.jimengCredits, 686000);

    const q10Day2 = await host.quoteJimengVideoCredits("builtin-jimeng", {
      model: "seedance_2.5",
      ratio: "16:9",
      resolution: "720p",
      duration: 10,
      references: [],
    });
    assert.equal(q10Day2.fromCache, undefined);
    assert.equal(q10Day2.credits, 160);
    console.log("  ✓ T5 Passed");

    console.log("=== [6/8] T6 & T7: 40 并发余额防风暴压测 + 14 次连改秒数压力测试 ===");
    const beforeBalCalls = balanceCliCalls;
    const burstResults = await Promise.all(
      Array.from({ length: 40 }, () => host.queryProvidersLiveBalance({ force: false }))
    );
    assert.ok(burstResults.every((r) => r.summary.jimengCredits === 686000));
    assert.ok(balanceCliCalls - beforeBalCalls <= 1);

    const rapidQuotes = await Promise.all(
      Array.from({ length: 14 }, (_, idx) =>
        host.quoteJimengVideoCredits("builtin-jimeng", {
          model: "seedance_2.5",
          ratio: "16:9",
          resolution: "720p",
          duration: 4 + idx,
          references: [],
        })
      )
    );
    for (let idx = 0; idx < 14; idx++) {
      assert.equal(rapidQuotes[idx].credits, (4 + idx) * 16);
    }
    console.log(`  ✓ T6 & T7 Passed (balanceCliCalls delta=${balanceCliCalls - beforeBalCalls}, quoteCliCalls=${quoteCliCalls})`);

    console.log("=== [8/8] T8: 前端 HTML 内联脚本语法 + 零假积分残留 + 全部事件处理器完整性校验 ===");
    const html = fs.readFileSync(UI_HTML_PATH, "utf8");
    assert.ok(!html.includes("预计 ${a.estimatedCredits} 积分"));
    assert.ok(!html.includes("预计 ${data.totalEstimatedCredits} 积分"));

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    new vm.Script(scriptMatch[1], { filename: "video_gen_ui.inline.js" });

    const fnDefs = new Set();
    for (const m of scriptMatch[1].matchAll(/(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/g)) {
      fnDefs.add(m[1]);
    }
    const builtins = new Set(["event", "document", "window", "alert", "confirm", "S", "localStorage", "this", "if", "closeModal"]);
    const missingHandlers = [];
    for (const m of html.matchAll(/\bon(?:click|change|input|blur|keydown|dragover|drop|mouseenter|mouseleave)="([^"]+)"/g)) {
      const callM = /^\s*(?:void\s+)?([A-Za-z0-9_$]+)\s*\(/.exec(m[1]);
      if (callM && !builtins.has(callM[1]) && !fnDefs.has(callM[1])) {
        missingHandlers.push(callM[1]);
      }
    }
    assert.deepEqual(missingHandlers, [], "Missing handlers: " + missingHandlers.join(","));
    console.log(`  ✓ T8 Passed (${fnDefs.size} functions verified, 0 missing handlers)`);

    store.close();
    console.log("\n🎉 ALL 8 BLIND & STRESS TEST SUITES PASSED 100%!");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
