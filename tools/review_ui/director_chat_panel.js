/**
 * 导演聊天改稿窗（右侧栏终极融合版）
 *  - 顶部范围锁：整段 / 跟播选镜头（多选）/ I-O(Q) 划段 / 封面与新建资产
 *  - 中间聊天消息流：原地点击改错字 + 直接拖图到已发气泡上追加 + AI 改完一键左/右对比
 *  - 底部极简输入台：语音口述（自动暂停播片+锁当前镜+可选松手即发）+ 拖图自动展开 1 行智能胶囊摘要（点微调才展开完整胶囊）
 *  - 100% 写入 state.draft.annotations 与 active_marks.json，旧版表单默认折叠兼容
 */
(function initDirectorChatPanel() {
  const BORROW_OPTS = ["📐 构图机位", "💡 光影色板", "⚡ 动作节奏"];

  const dc = {
    scopeMode: "auto", // auto | episode | segment | shots | io
    episodeAction: "review_all", // review_all | insert_before_1 | insert_after_N | append_end | delete_current | cover
    shotIntent: "edit_split", // edit_split | insert_before | insert_after | delete_shot
    selectedShots: new Set(),
    manualShotPick: false,
    viewFilter: "discuss", // discuss | seg | all (默认进入轻量讨论，防误触改稿)
    pendingRef: null, // image or video ref
    autoSendVoice: true,
    wantTwoVariants: false,
    recording: false,
    recognition: null,
    legacyOpen: false,
    lastVideoId: "",
    discussStore: null, // { [segKey]: [{ id, role: 'user'|'assistant'|'divider', content, shotHint, model, ttftMs, createdAt }] }
    discussStreaming: false,
    discussStreamingKey: "",
    discussSummarizing: false,
    discussPlan: null, // { segKey, summary, model, items: [...] }
    discussSyncedScope: "",
    discussSyncInFlight: null,
    discussPushChain: Promise.resolve(),
    knownApprovedIds: null,
    autoApproveFast: (() => {
      try {
        const v = localStorage.getItem("myw_dc_auto_approve_fast_v1");
        return v === null ? true : v === "1";
      } catch {
        return true;
      }
    })(),
    editEngine: (() => {
      try {
        const v = localStorage.getItem("myw_dc_edit_engine_v1");
        return v === "zhipu" || v === "cli" || v === "auto" ? v : "auto";
      } catch {
        return "auto";
      }
    })(),
  };

  const DISCUSS_STORAGE_KEY = "myw_director_discuss_v1";
  const DISCUSS_MIGRATED_KEY = "myw_director_discuss_migrated_v1";
  const DISCUSS_CLIENT_ID = `dc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  function loadDiscussMigratedMap() {
    try {
      const raw = localStorage.getItem(DISCUSS_MIGRATED_KEY);
      return raw ? JSON.parse(raw) || {} : {};
    } catch {
      return {};
    }
  }

  function markDiscussMigrated(scopeKey) {
    try {
      const m = loadDiscussMigratedMap();
      m[scopeKey] = true;
      localStorage.setItem(DISCUSS_MIGRATED_KEY, JSON.stringify(m));
    } catch {}
  }

  function loadDiscussStore() {
    if (dc.discussStore) return dc.discussStore;
    try {
      const raw = localStorage.getItem(DISCUSS_STORAGE_KEY);
      dc.discussStore = raw ? JSON.parse(raw) || {} : {};
    } catch {
      dc.discussStore = {};
    }
    return dc.discussStore;
  }

  function persistDiscussLocalCache() {
    if (!dc.discussStore) return;
    try {
      // 控制存储体积，每段最多保留最近 60 条
      for (const k of Object.keys(dc.discussStore)) {
        if (Array.isArray(dc.discussStore[k]) && dc.discussStore[k].length > 60) {
          dc.discussStore[k] = dc.discussStore[k].slice(-60);
        }
      }
      localStorage.setItem(DISCUSS_STORAGE_KEY, JSON.stringify(dc.discussStore));
    } catch {}
  }

  function pushDiscussKeyToServer(dramaId, key, messages) {
    if (!key) return;
    const dId = String(dramaId || key.split("::")[0] || "default");
    const snapshot = Array.isArray(messages) ? messages.slice(-60) : [];
    dc.discussPushChain = dc.discussPushChain
      .catch(() => {})
      .then(async () => {
        try {
          await fetch(withWs("/api/discuss/store"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              dramaId: dId,
              mode: "set_key",
              key,
              messages: snapshot,
              clientId: DISCUSS_CLIENT_ID,
            }),
          });
        } catch {}
      });
  }

  function saveDiscussStore(syncKey = null) {
    if (!dc.discussStore) return;
    persistDiscussLocalCache();
    if (syncKey) {
      const dramaId = bridge()?.state?.currentDramaId || String(syncKey).split("::")[0] || "default";
      pushDiscussKeyToServer(dramaId, syncKey, dc.discussStore[syncKey] || []);
    }
  }

  function applyRemoteDiscussThreads(dramaId, remoteThreads) {
    const store = loadDiscussStore();
    const prefix = `${dramaId}::`;
    const remote = remoteThreads && typeof remoteThreads === "object" ? remoteThreads : {};
    let changed = false;

    for (const k of Object.keys(store)) {
      if (dramaId !== "default" && !k.startsWith(prefix)) continue;
      if (dc.discussStreaming && dc.discussStreamingKey === k) continue;
      if (!(k in remote) && Array.isArray(store[k]) && store[k].length > 0) {
        store[k] = [];
        changed = true;
      }
    }
    for (const [k, list] of Object.entries(remote)) {
      if (dramaId !== "default" && !k.startsWith(prefix)) continue;
      if (dc.discussStreaming && dc.discussStreamingKey === k) continue;
      const nextArr = Array.isArray(list) ? list.slice(-60) : [];
      if (JSON.stringify(store[k] || []) !== JSON.stringify(nextArr)) {
        store[k] = nextArr;
        changed = true;
      }
    }
    if (changed) {
      persistDiscussLocalCache();
    }
    return changed;
  }

  async function syncDiscussFromServer(dramaId, { forcePull = false } = {}) {
    const dId = String(dramaId || bridge()?.state?.currentDramaId || "").trim();
    if (!dId) return;
    const wsId = window.__REVIEW_WS__ || "default";
    const scopeKey = `${wsId}::${dId}`;
    if (!forcePull && dc.discussSyncedScope === scopeKey) return;
    if (dc.discussSyncInFlight && dc.discussSyncInFlight.scopeKey === scopeKey && !forcePull) {
      return dc.discussSyncInFlight.promise;
    }

    const run = (async () => {
      try {
        const store = loadDiscussStore();
        const migrated = loadDiscussMigratedMap();
        const prefix = `${dId}::`;
        const localThreads = {};
        let hasLocalMsgs = false;
        for (const [k, list] of Object.entries(store)) {
          if ((dId === "default" || k.startsWith(prefix)) && Array.isArray(list) && list.length > 0) {
            localThreads[k] = list.slice(-60);
            hasLocalMsgs = true;
          }
        }

        let resp;
        if (!migrated[scopeKey] && hasLocalMsgs) {
          resp = await fetch(withWs("/api/discuss/store"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              dramaId: dId,
              mode: "merge",
              threads: localThreads,
              clientId: DISCUSS_CLIENT_ID,
            }),
          });
        } else {
          resp = await fetch(withWs(`/api/discuss/store?dramaId=${encodeURIComponent(dId)}`));
        }
        if (!resp.ok) return;
        const data = await resp.json().catch(() => null);
        if (!data || !data.ok) return;
        markDiscussMigrated(scopeKey);
        dc.discussSyncedScope = scopeKey;
        const changed = applyRemoteDiscussThreads(dId, data.threads || {});
        if (changed) render();
      } catch {}
    })();

    dc.discussSyncInFlight = { scopeKey, promise: run };
    try {
      await run;
    } finally {
      if (dc.discussSyncInFlight?.promise === run) dc.discussSyncInFlight = null;
    }
  }

  function getDiscussKey(v) {
    const b = bridge();
    const dramaId = b?.state?.currentDramaId || "default";
    const docName = b?.state?.currentDocName || "default";
    const vid = v?.id || b?.state?.currentVideoId || "seg";
    return `${dramaId}::${docName}::${vid}`;
  }

  function getDiscussMessages(v) {
    const store = loadDiscussStore();
    const key = getDiscussKey(v);
    if (!Array.isArray(store[key])) store[key] = [];
    return store[key];
  }

  function getActiveDiscussMessages(v) {
    const list = getDiscussMessages(v);
    let lastDivIdx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.role === "divider") {
        lastDivIdx = i;
        break;
      }
    }
    return list.slice(lastDivIdx + 1).filter((m) => m.role === "user" || m.role === "assistant");
  }

  function appendDiscussDivider(v, text) {
    if (!v) return;
    const list = getDiscussMessages(v);
    const active = getActiveDiscussMessages(v);
    if (!active.length) return;
    list.push({
      id: `div_${Date.now()}`,
      role: "divider",
      content: text || "以上已落盘，开始新一轮讨论",
      createdAt: new Date().toISOString(),
    });
    saveDiscussStore(getDiscussKey(v));
  }

  function syncApprovedDivider(v, allAnns) {
    const approvedIds = new Set(
      (allAnns || []).filter((a) => a?.aiResponse?.status === "approved").map((a) => a.id)
    );
    if (dc.knownApprovedIds === null) {
      dc.knownApprovedIds = approvedIds;
      return;
    }
    let newlyApprovedForCurSeg = false;
    for (const id of approvedIds) {
      if (!dc.knownApprovedIds.has(id)) {
        const ann = (allAnns || []).find((a) => a.id === id);
        if (!v || !ann || ann.videoId === v.id || ann.scopeMode === "episode" || ann.scopeMode === "auto") {
          newlyApprovedForCurSeg = true;
        }
      }
    }
    dc.knownApprovedIds = approvedIds;
    if (newlyApprovedForCurSeg && v) {
      appendDiscussDivider(v, "以上改稿已拍板落盘，开始新一轮讨论");
    }
  }

  function buildDiscussContextPayload(v, shots) {
    const b = bridge();
    const docVids = b?.getDocVideos?.() || [];
    const curPlayShot = shots[b?.state?.reelShotIdx || 0] || shots[0] || null;
    const segSt = v ? b?.getSegState?.(v.id) : null;
    const statusMap = { approved: "本段通过", revising: "修改中", redo: "重做本段" };
    const totalSegDur = Number(
      (shots || []).reduce((acc, s) => acc + Number(s.duration || 0), 0).toFixed(1)
    );
    const segmentShots = (shots || []).map((s) => {
      const dlg = String(s.dialogue || "").trim();
      const charCnt = dlg.replace(/[\s\p{P}]/gu, "").length;
      const dur = Number(s.duration || 0);
      const speechRate = dur > 0 && charCnt > 0 ? Number((charCnt / dur).toFixed(1)) : null;
      return {
        shotNo: Number(s.shotNo),
        duration: dur || 2.5,
        camera: s.camera || "",
        title: s.title || "",
        action: s.action || "",
        dialogue: dlg,
        vfx: s.vfx || "",
        speechRate,
      };
    });
    const allSegmentsBrief = docVids.map((seg) => {
      const sShots = b?.getEffectiveShots?.(seg) || seg.shots || [];
      const dur = Number(sShots.reduce((acc, s) => acc + Number(s.duration || 0), 0).toFixed(0));
      const st = b?.getSegState?.(seg.id)?.status || "";
      return {
        segNum: Number(seg.segNum || 0),
        title: seg.title || "",
        duration: dur,
        shotCount: sShots.length,
        status: statusMap[st] || "",
      };
    });
    const docName = b?.state?.currentDocName || "";
    const epM = docName.match(/第\s*0*(\d+)\s*集/);
    return {
      dramaName: b?.state?.drama?.name || b?.state?.drama?.title || "",
      docName,
      epNum: epM ? Number(epM[1]) : 1,
      segNum: Number(v?.segNum || 1),
      segTitle: v?.title || "当前段",
      segStatus: statusMap[segSt?.status] || "审片中",
      scopeMode: dc.scopeMode,
      scopeLabel: buildTargetDescriptor().label,
      activeShotNo: curPlayShot ? Number(curPlayShot.shotNo) : null,
      totalSegDur,
      segmentShots,
      allSegmentsBrief,
    };
  }

  async function sendDiscussMessage(overrideText = null) {
    const b = bridge();
    const { v, shots } = getActiveVideoAndShots();
    if (!b || !v) return false;
    if (dc.discussStreaming) {
      toast("⏳ 上一条讨论还在回复中，请稍候 1 秒…");
      return false;
    }
    const input = document.getElementById("dcInput");
    const text = String(overrideText ?? input?.value ?? "").trim();
    if (!text) {
      toast("请先口述或输入你想讨论的内容");
      input?.focus();
      return false;
    }

    const list = getDiscussMessages(v);
    const activeHist = getActiveDiscussMessages(v).map((m) => ({
      role: m.role,
      content: m.content,
      shotHint: m.shotHint || "",
    }));
    const curPlayShot = shots[b?.state?.reelShotIdx || 0] || null;
    const shotHint = curPlayShot ? `镜${curPlayShot.shotNo}` : "整段";

    const userItem = {
      id: `du_${Date.now()}`,
      role: "user",
      content: text,
      shotHint,
      createdAt: new Date().toISOString(),
    };
    const assistantItem = {
      id: `da_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      role: "assistant",
      content: "",
      model: "glm-5.3",
      ttftMs: null,
      streaming: true,
      createdAt: new Date().toISOString(),
    };
    const segKey = getDiscussKey(v);
    list.push(userItem, assistantItem);
    if (input) input.value = "";
    dc.discussStreaming = true;
    dc.discussStreamingKey = segKey;
    dc.discussPlan = null;
    saveDiscussStore(segKey);
    render();

    const ctxPayload = buildDiscussContextPayload(v, shots);
    try {
      const resp = await fetch(withWs("/api/discuss/stream"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...ctxPayload,
          history: activeHist,
          userMessage: text,
        }),
      });
      if (!resp.ok || !resp.body) {
        const errTxt = await resp.text().catch(() => `HTTP ${resp.status}`);
        throw new Error(errTxt);
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buf = "";
      const updateStreamingDom = () => {
        const bodyEl = document.querySelector(`[data-discuss-body="${assistantItem.id}"]`);
        if (bodyEl) {
          bodyEl.textContent = assistantItem.content || "…";
          const streamEl = document.getElementById("dcMsgStream");
          if (streamEl) streamEl.scrollTop = streamEl.scrollHeight;
        }
        const metaEl = document.querySelector(`[data-discuss-meta="${assistantItem.id}"]`);
        if (metaEl && assistantItem.ttftMs != null) {
          metaEl.textContent = `${assistantItem.model || "glm-5.3"} · ${(assistantItem.ttftMs / 1000).toFixed(2)}s`;
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim());
            if (ev.type === "meta") {
              if (ev.model) assistantItem.model = ev.model;
              if (ev.ttftMs != null) assistantItem.ttftMs = ev.ttftMs;
              updateStreamingDom();
            } else if (ev.type === "delta" && ev.text) {
              assistantItem.content += ev.text;
              updateStreamingDom();
            } else if (ev.type === "error") {
              throw new Error(ev.error || "讨论请求失败");
            } else if (ev.type === "done") {
              if (ev.model) assistantItem.model = ev.model;
              if (ev.ttftMs != null) assistantItem.ttftMs = ev.ttftMs;
            }
          } catch (innerErr) {
            if (innerErr?.message && !innerErr.message.includes("JSON")) throw innerErr;
          }
        }
      }
      if (!assistantItem.content.trim()) {
        assistantItem.content = "（未收到回复，请重试）";
      }
    } catch (err) {
      assistantItem.content = `⚠️ 讨论请求失败：${err?.message || err}`;
      toast("讨论请求失败：" + (err?.message || err));
    } finally {
      assistantItem.streaming = false;
      dc.discussStreaming = false;
      dc.discussStreamingKey = "";
      saveDiscussStore(segKey);
      render();
    }
    return true;
  }

  async function summarizeDiscussion() {
    const b = bridge();
    const { v, shots } = getActiveVideoAndShots();
    if (!b || !v) return;
    const active = getActiveDiscussMessages(v);
    if (!active.length) {
      toast("当前暂无可整理的讨论记录");
      return;
    }
    if (dc.discussSummarizing) return;
    dc.discussSummarizing = true;
    render();
    try {
      const ctxPayload = buildDiscussContextPayload(v, shots);
      const resp = await fetch(withWs("/api/discuss/summarize"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...ctxPayload,
          history: active,
        }),
      });
      const data = await resp.json();
      if (!data?.ok) throw new Error(data?.error || "整理失败");
      const items = (Array.isArray(data.items) ? data.items : []).map((it, idx) => {
        const parsedShotNos = Array.isArray(it.shotNos) ? it.shotNos.map(Number).filter(Boolean) : [];
        let lane = it.lane === "fast" ? "fast" : "cli";
        let laneReason = String(it.laneReason || "").trim();
        if (dc.editEngine === "cli") {
          lane = "cli";
          laneReason = "当前引擎已锁定 🧠 CLI";
        } else if (dc.editEngine === "zhipu") {
          if (parsedShotNos.length > 0 && parsedShotNos.length <= 2 && it.scopeMode !== "episode") {
            lane = "fast";
            laneReason = "当前引擎已锁定 ⚡ 智谱秒改";
          } else {
            lane = "cli";
            laneReason = "整集/跨段或多镜需走 🧠 CLI";
          }
        }
        return {
          id: `pi_${Date.now()}_${idx}`,
          checked: true,
          scopeMode: it.scopeMode || (parsedShotNos.length ? "shots" : "segment"),
          segNum: Number(it.segNum || v.segNum || 1),
          shotNos: parsedShotNos,
          coordLabel: it.coordLabel || `${v.title || `第${v.segNum || 1}段`}`,
          shotIntent: it.shotIntent || "edit_split",
          episodeAction: it.episodeAction || null,
          lane,
          laneReason,
          instruction: String(it.instruction || "").trim(),
        };
      }).filter((it) => it.instruction);

      if (!items.length) {
        toast("本轮讨论结论为「无需改动」，未生成修改单");
        dc.discussPlan = null;
      } else {
        dc.discussPlan = {
          segKey: getDiscussKey(v),
          summary: data.summary || `共整理出 ${items.length} 条明确修改项`,
          model: data.model || "glm-5.3",
          items,
        };
      }
    } catch (err) {
      toast("整理修改单失败：" + (err?.message || err));
    } finally {
      dc.discussSummarizing = false;
      render();
    }
  }

  async function dispatchDiscussPlan(autoDispatch = true) {
    const b = bridge();
    const { v } = getActiveVideoAndShots();
    if (!b || !v || !dc.discussPlan) return;
    const chosen = (dc.discussPlan.items || []).filter((it) => it.checked && String(it.instruction || "").trim());
    if (!chosen.length) {
      toast("请至少勾选一条要执行的修改项");
      return;
    }

    const docVids = b.getDocVideos?.() || [];
    if (!Array.isArray(b.state.draft.annotations)) b.state.draft.annotations = [];

    const fastJobs = [];
    let cliCount = 0;

    for (const item of chosen) {
      const targetVid = docVids.find((seg) => Number(seg.segNum) === Number(item.segNum)) || v;
      const tShots = b.getEffectiveShots?.(targetVid) || targetVid.shots || [];
      const validShotNos = (item.shotNos || []).filter((n) => tShots.some((s) => Number(s.shotNo) === Number(n)));
      const effShotNo = validShotNos[0] || null;
      const effShot = effShotNo ? tShots.find((s) => Number(s.shotNo) === Number(effShotNo)) : null;
      const effScope = item.scopeMode === "episode"
        ? "episode"
        : validShotNos.length
        ? "shots"
        : item.scopeMode === "auto"
        ? "auto"
        : "segment";
      const useFastLane = autoDispatch && item.lane === "fast" && validShotNos.length > 0;

      const ann = {
        id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        videoId: targetVid.id,
        track: useFastLane ? "⚡秒改快车道" : "讨论整理单",
        scriptScope: "allow_micro_script",
        scopeMode: effScope,
        passiveContext:
          effScope === "auto"
            ? { segNum: targetVid.segNum || null, segTitle: targetVid.title || "", playheadShotNo: effShotNo }
            : null,
        shotIntent: item.shotIntent || "edit_split",
        episodeAction: item.episodeAction || (effScope === "episode" ? "review_all" : null),
        insertAtSegNum: item.episodeAction === "insert_segment" ? Number(item.segNum || 1) : null,
        targetSegNum: Number(targetVid.segNum || 1),
        targetLabel: `${useFastLane ? "⚡" : "📝"} ${item.coordLabel}`,
        shotNo: effShotNo,
        shotNos: validShotNos,
        ioRange: null,
        timeSec: Number((b.state.currentTimeSec || 0).toFixed(2)),
        timeLabel: b.fmtSec(b.state.currentTimeSec || 0),
        p0: false,
        wantTwoVariants: Boolean(dc.wantTwoVariants),
        wantPreviewImage: false,
        saveToTaste: false,
        mode: b.state.stageMode || "reel",
        tags: [useFastLane ? "⚡秒改快车道" : "🧠CLI重改"],
        note: item.instruction.trim(),
        attachedRef: null,
        targetDialogue: effShot?.dialogue || null,
        assetName: null,
        frameUrl: null,
        frameAbsPath: null,
        strokes: [],
        origSnapshot: effShot
          ? {
              duration: effShot.duration,
              camera: effShot.camera,
              action: effShot.action,
              vfx: effShot.vfx || "无特效与碰撞",
              reaction: effShot.reaction || "",
              env: effShot.env || "",
              sfx: effShot.sfx || "",
              dialogue: effShot.dialogue,
            }
          : null,
        aiEngine: useFastLane ? "zhipu" : "cli",
        aiStatus: useFastLane ? "processing" : "pending",
        aiResponse: null,
        createdAt: new Date().toISOString(),
      };
      b.state.draft.annotations.push(ann);
      if (useFastLane) {
        fastJobs.push({ ann, targetVid, tShots, validShotNos, shotIntent: item.shotIntent || "edit_split", instruction: item.instruction.trim() });
      } else {
        cliCount++;
      }
    }

    dc.discussPlan = null;
    appendDiscussDivider(
      v,
      `已派发 ${chosen.length} 条（⚡秒改 ${fastJobs.length} 条${cliCount ? ` / 🧠CLI ${cliCount} 条` : ""}）`
    );
    // 勾了「⚡秒改完自动落盘」且没有慢速 CLI 单时，原地留在「💬 讨论」不跳走，方便继续看片聊下一镜
    if (!(dc.autoApproveFast && cliCount === 0 && fastJobs.length > 0)) {
      dc.viewFilter = "seg";
    }
    b.scheduleSave();
    b.renderTimelineShots?.(v);
    b.renderTimelineMarkers?.(v);
    b.renderSegmentBar?.();
    b.updateGlobalCounts?.();
    render();

    if (fastJobs.length) {
      toast(`⚡ 正在通过 glm-5.4 秒改快车道处理 ${fastJobs.length} 条微调（限流双并发防卡死，预计 3~8 秒）…`);
      // Limit concurrency to 2 + enforce 55s client timeout so 4+ simultaneous fast-edits never hang Zhipu or leave zombie "AI处理中"
      const queue = [...fastJobs];
      const runOneFastJob = async (job) => {
        try {
          const segmentShots = (job.tShots || []).map((s) => ({
            shotNo: Number(s.shotNo),
            duration: Number(s.duration || 2.5),
            camera: s.camera || "",
            title: s.title || "",
            action: s.action || "",
            vfx: s.vfx || "无特效与碰撞",
            reaction: s.reaction || "",
            env: s.env || "",
            sfx: s.sfx || "",
            dialogue: s.dialogue || "无对白",
          }));
          const resp = await fetch(withWs("/api/discuss/fast-edit"), {
            method: "POST",
            signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(55000) : undefined,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              docName: b.state.currentDocName || "",
              segNum: Number(job.targetVid?.segNum || 1),
              targetShotNos: job.validShotNos,
              shotIntent: job.shotIntent || "edit_split",
              instruction: job.instruction,
              segmentShots,
            }),
          });
          const data = await resp.json();
          if (!data?.ok || !data?.aiResponse) throw new Error(data?.error || "秒改返回异常");
          job.ann.aiResponse = data.aiResponse;
          job.ann.aiStatus = "done";
        } catch (err) {
          job.ann.aiStatus = "pending";
          toast(`⚡ 秒改超时/失败（已自动解除卡死并退回待提交）：${err?.message || err}`);
        }
      };
      const workers = Array.from({ length: Math.min(2, queue.length) }, async () => {
        while (queue.length) {
          const job = queue.shift();
          if (job) await runOneFastJob(job);
        }
      });
      await Promise.all(workers);
      b.scheduleSave();
      b.renderTimelineShots?.(v);
      b.renderSegmentBar?.();
      b.updateGlobalCounts?.();
      render();
      const okJobs = fastJobs.filter((j) => j.ann.aiResponse);
      if (okJobs.length) {
        if (dc.autoApproveFast && b.batchApproveAnnotations) {
          await b.batchApproveAnnotations(
            okJobs.map((j) => j.ann.id),
            { sourceLabel: "⚡秒改并自动落盘" }
          );
          // 落盘后原地保留焦点在聊天输入框，直接按空格即可接着播下一镜
          if (dc.viewFilter === "discuss") {
            const inpEl = document.getElementById("dcInput");
            if (inpEl) setTimeout(() => inpEl.focus({ preventScroll: true }), 80);
          }
        } else {
          toast(`✅ ⚡秒改完成（${okJobs.length}条），请对比确认或点「✅ 一键落盘」！`);
          if (okJobs.length === 1 && !cliCount && b.openCompareModal) {
            b.openCompareModal(okJobs[0].ann.id);
          }
        }
      }
    } else {
      toast(`✅ 已按硬坐标写入 ${chosen.length} 条修改指令`);
    }

    if (autoDispatch && cliCount > 0 && b.submitToAiAndExport) {
      await b.submitToAiAndExport({ autoDispatch: true });
    }
  }

  function bridge() {
    return window.__REVIEW_BRIDGE__ || null;
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function withWs(url) {
    if (!url || !url.startsWith("/api/")) return url;
    const ws = window.__REVIEW_WS__ || "default";
    if (!ws || ws === "default") return url;
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}ws=${encodeURIComponent(ws)}`;
  }

  function toast(msg) {
    if (typeof window.showToast === "function") window.showToast(msg);
  }

  function getActiveVideoAndShots() {
    const b = bridge();
    if (!b) return { v: null, shots: [] };
    const v = b.getCurrentVideo?.() || null;
    const shots = v ? b.getEffectiveShots?.(v) || [] : [];
    return { v, shots };
  }

  function extractSubjectCandidates(v, shots) {
    const names = [];
    const push = (n) => {
      const clean = String(n || "").trim();
      if (!clean || clean.length > 14) return;
      if (!names.includes(clean)) names.push(clean);
    };
    (v?.boundAssets || []).forEach((a) => {
      const nm = String(a?.name || "").replace(/^[A-Za-z]+\d+[·\-:]/, "").trim();
      if (nm) push(nm);
    });
    // 从台词发言人提取角色名
    for (const s of shots || []) {
      const sp = String(s?.speaker || "").trim();
      if (sp && sp !== "无" && sp !== "旁白") push(sp);
    }
    if (!names.length) push("主角");
    push("场景环境");
    push("整画面气氛");
    return names.slice(0, 6);
  }

  function getShotTimeRanges(shots) {
    let acc = 0;
    return (shots || []).map((s) => {
      const start = acc;
      const dur = Number(s.duration || 2.5);
      acc += dur;
      return { shotNo: Number(s.shotNo), start, end: acc, title: s.title || "" };
    });
  }

  function getIoCoveredShotNos(shots, inSec, outSec) {
    if (inSec == null || outSec == null) return [];
    const a = Math.min(inSec, outSec);
    const b = Math.max(inSec, outSec);
    return getShotTimeRanges(shots)
      .filter((r) => r.end > a + 0.05 && r.start < b - 0.05)
      .map((r) => r.shotNo);
  }

  function syncFollowPlayhead(forceReset = false) {
    const b = bridge();
    const { v, shots } = getActiveVideoAndShots();
    if (!b || !v) return;
    if (v.id !== dc.lastVideoId || forceReset) {
      dc.lastVideoId = v.id;
      dc.manualShotPick = false;
      dc.selectedShots.clear();
    }
    if (!dc.manualShotPick && dc.scopeMode === "shots" && shots.length) {
      const curShot = shots[b.state.reelShotIdx] || shots[0];
      if (curShot) {
        dc.selectedShots = new Set([Number(curShot.shotNo)]);
      }
    }
  }

  function parseEpisodeActionMeta() {
    const b = bridge();
    const { v } = getActiveVideoAndShots();
    const docVids = b?.getDocVideos?.() || [];
    const totalSegs = docVids.length || 1;
    const curSegNum = Number(v?.segNum || 1);
    const val = dc.episodeAction || "review_all";
    if (val === "insert_before_1") {
      return {
        episodeAction: "insert_segment",
        insertAtSegNum: 1,
        targetSegNum: null,
        label: "🎬 整集 · ➕ 插在第01段前（加楔子/新开头）",
        pillTone: "is-ep-insert",
      };
    }
    const mAfter = val.match(/^insert_after_(\d+)$/);
    if (mAfter) {
      const afterN = Number(mAfter[1]);
      const insAt = afterN + 1;
      return {
        episodeAction: "insert_segment",
        insertAtSegNum: insAt,
        targetSegNum: null,
        label: `🎬 整集 · ➕ 插在第${String(afterN).padStart(2, "0")}段后（新第${String(insAt).padStart(2, "0")}段）`,
        pillTone: "is-ep-insert",
      };
    }
    if (val === "append_end") {
      const insAt = totalSegs + 1;
      return {
        episodeAction: "insert_segment",
        insertAtSegNum: insAt,
        targetSegNum: null,
        label: `🎬 整集 · ➕ 追加到集尾（新第${String(insAt).padStart(2, "0")}段）`,
        pillTone: "is-ep-insert",
      };
    }
    if (val === "delete_current") {
      return {
        episodeAction: "delete_segment",
        insertAtSegNum: null,
        targetSegNum: curSegNum,
        label: `🎬 整集 · 🗑️ 删除第${String(curSegNum).padStart(2, "0")}段`,
        pillTone: "is-delete",
      };
    }
    if (val === "cover") {
      return {
        episodeAction: "cover",
        insertAtSegNum: null,
        targetSegNum: null,
        label: "🖼️ 整集 · 封面 / 新建资产母图",
        pillTone: "",
      };
    }
    return {
      episodeAction: "review_all",
      insertAtSegNum: null,
      targetSegNum: null,
      label: "🎬 整集 · 🌐 全局审校（不插段）",
      pillTone: "",
    };
  }

  function buildTargetDescriptor() {
    const b = bridge();
    const { v, shots } = getActiveVideoAndShots();
    const segTitle = v?.title || "当前段";
    if (dc.scopeMode === "auto") {
      return {
        label: `✨ 自由直说 · 说完由 AI 自主定位与判断（当前浏览：${segTitle}）`,
        pillTone: "is-auto",
        shotNo: null,
        shotNos: [],
        ioRange: null,
        shotIntent: "edit_split",
        episodeAction: null,
        insertAtSegNum: null,
        targetSegNum: null,
      };
    }
    if (dc.scopeMode === "episode") {
      const epMeta = parseEpisodeActionMeta();
      return {
        label: epMeta.label,
        pillTone: epMeta.pillTone,
        shotNo: null,
        shotNos: [],
        ioRange: null,
        shotIntent: "edit_split",
        episodeAction: epMeta.episodeAction,
        insertAtSegNum: epMeta.insertAtSegNum,
        targetSegNum: epMeta.targetSegNum,
      };
    }
    if (dc.scopeMode === "segment") {
      return {
        label: `📦 ${segTitle} · 整段`,
        pillTone: "",
        shotNo: null,
        shotNos: shots.map((s) => Number(s.shotNo)),
        ioRange: null,
        shotIntent: "edit_split",
        episodeAction: null,
        insertAtSegNum: null,
        targetSegNum: null,
      };
    }
    if (dc.scopeMode === "io") {
      const r = b?.state?.tlRange || {};
      if (r.inSec != null && r.outSec != null && Math.abs(r.outSec - r.inSec) >= 0.2) {
        const a = Math.min(r.inSec, r.outSec);
        const c = Math.max(r.inSec, r.outSec);
        const covered = getIoCoveredShotNos(shots, a, c);
        const covTxt = covered.length
          ? covered.length === 1
            ? `镜${covered[0]}`
            : `镜${covered[0]}~镜${covered[covered.length - 1]}`
          : "";
        return {
          label: `✂️ ${segTitle} · ${b.fmtSec(a)}~${b.fmtSec(c)}${covTxt ? ` (${covTxt})` : ""}`,
          pillTone: "",
          shotNo: covered[0] || null,
          shotNos: covered,
          ioRange: { inSec: a, outSec: c },
          shotIntent: "edit_split",
          episodeAction: null,
          insertAtSegNum: null,
          targetSegNum: null,
        };
      }
      return {
        label: `✂️ ${segTitle} · 请按 I 设起点、O/Q 设终点`,
        pillTone: "",
        shotNo: null,
        shotNos: [],
        ioRange: null,
        shotIntent: "edit_split",
        episodeAction: null,
        insertAtSegNum: null,
        targetSegNum: null,
      };
    }
    const arr = [...dc.selectedShots].sort((a, z) => a - z);
    if (!arr.length && shots.length) arr.push(Number(shots[0].shotNo));
    // 多选时自动收起模糊的前插/后插
    const effectiveIntent =
      arr.length > 1 && (dc.shotIntent === "insert_before" || dc.shotIntent === "insert_after")
        ? "edit_split"
        : dc.shotIntent || "edit_split";
    const shotStr = arr.map((n) => `镜${n}`).join("+");
    let intentSuffix = "";
    let pillTone = "";
    if (effectiveIntent === "insert_before") {
      intentSuffix = " · +前插新镜";
      pillTone = "is-insert";
    } else if (effectiveIntent === "insert_after") {
      intentSuffix = " · +后插新镜";
      pillTone = "is-insert";
    } else if (effectiveIntent === "delete_shot") {
      intentSuffix = " · 🗑️删除";
      pillTone = "is-delete";
    }
    return {
      label: `🎯 ${segTitle} · ${shotStr}${intentSuffix}`,
      pillTone,
      shotNo: arr[0] || null,
      shotNos: arr,
      ioRange: null,
      shotIntent: effectiveIntent,
      episodeAction: null,
      insertAtSegNum: null,
      targetSegNum: null,
    };
  }

  function openVideoPreviewModal(videoUrl, title = "参考影片预览") {
    if (!videoUrl) return;
    const prev = document.getElementById("dcVideoPreviewModal");
    if (prev) prev.remove();
    const wrap = document.createElement("div");
    wrap.id = "dcVideoPreviewModal";
    wrap.className = "dc-video-preview-modal";
    wrap.innerHTML = `
      <div class="dc-video-preview-box">
        <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;font-weight:600;color:#e8ebf2;">
          <span>🎬 ${esc(title)}</span>
          <button type="button" class="btn btn-xs btn-ghost" id="dcCloseVidPreviewBtn">✕ 关闭</button>
        </div>
        <video src="${esc(withWs(videoUrl))}" controls autoplay playsinline></video>
      </div>
    `;
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap) wrap.remove();
    });
    wrap.querySelector("#dcCloseVidPreviewBtn")?.addEventListener("click", () => wrap.remove());
    document.body.appendChild(wrap);
  }

  function isVideoFile(file) {
    if (!file) return false;
    return file.type?.startsWith("video/") || /\.(mp4|mov|webm|m4v|mkv)$/i.test(file.name || "");
  }

  function isImageFile(file) {
    if (!file) return false;
    return file.type?.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(file.name || "");
  }

  function createSmartRefState(rawRef) {
    const { v, shots } = getActiveVideoAndShots();
    const subjects = extractSubjectCandidates(v, shots);
    const isVid = rawRef.kind === "video" || /\.(mp4|mov|webm|m4v)$/i.test(rawRef.localVideoAbsPath || rawRef.title || "");
    const isAnimSeq = Boolean(rawRef.isSequence || rawRef.library === "animation" || (rawRef.sequenceThumbs || []).length);
    const isDepth = Boolean(rawRef.localDepthUrl);
    const defaultBorrows = isVid || isAnimSeq
      ? ["⚡ 动作节奏"]
      : isDepth
      ? ["📐 构图机位"]
      : ["📐 构图机位", "💡 光影色板"];
    const defaultSubs = subjects.length >= 2 ? [subjects[0], subjects[subjects.length - 2]] : [subjects[0]];
    const isCoverMode = dc.scopeMode === "episode" && dc.episodeAction === "cover";
    return {
      kind: isVid ? "video" : "image",
      source: rawRef.source || "framethrower",
      id: String(rawRef.id || `ref_${Date.now()}`),
      library: rawRef.library || (isVid ? "local-video" : "film"),
      title: rawRef.title || rawRef.name || (isVid ? "参考影片" : "参考画面"),
      year: rawRef.year || "",
      description: rawRef.description || "",
      palette: Array.isArray(rawRef.palette) ? rawRef.palette : [],
      craftTags: Array.isArray(rawRef.craftTags) ? rawRef.craftTags : [],
      localThumbUrl: rawRef.posterUrl || rawRef.localThumbUrl || (isVid ? "" : rawRef.url || ""),
      localThumbAbsPath: rawRef.localThumbAbsPath || (isVid ? rawRef.posterAbsPath || "" : rawRef.absPath || ""),
      localVideoUrl: rawRef.localVideoUrl || (isVid ? rawRef.url || "" : ""),
      localVideoAbsPath: rawRef.localVideoAbsPath || (isVid ? rawRef.absPath || "" : ""),
      posterUrl: rawRef.posterUrl || "",
      posterAbsPath: rawRef.posterAbsPath || "",
      durationSec: rawRef.durationSec ?? null,
      localDepthUrl: rawRef.localDepthUrl || "",
      localDepthAbsPath: rawRef.localDepthAbsPath || "",
      sequenceThumbs: Array.isArray(rawRef.sequenceThumbs) ? rawRef.sequenceThumbs : [],
      localRunUrl: rawRef.localRunUrl || "",
      subjects: new Set(defaultSubs),
      borrows: new Set(defaultBorrows),
      action: "script", // script | preview
      lockAsset: !isCoverMode,
      lockTrans: dc.scopeMode === "shots" || dc.scopeMode === "io",
      expanded: false,
    };
  }

  function serializeRefForAnnotation(r) {
    if (!r) return null;
    return {
      kind: r.kind || "image",
      source: r.source,
      id: r.id,
      library: r.library,
      title: r.title,
      year: r.year,
      description: r.description,
      palette: r.palette,
      craftTags: r.craftTags,
      localThumbUrl: r.localThumbUrl,
      localThumbAbsPath: r.localThumbAbsPath,
      localVideoUrl: r.localVideoUrl || "",
      localVideoAbsPath: r.localVideoAbsPath || "",
      posterUrl: r.posterUrl || "",
      posterAbsPath: r.posterAbsPath || "",
      durationSec: r.durationSec ?? null,
      localDepthUrl: r.localDepthUrl,
      localDepthAbsPath: r.localDepthAbsPath,
      sequenceThumbs: r.sequenceThumbs,
      localRunUrl: r.localRunUrl,
      subjects: [...r.subjects],
      borrows: [...r.borrows],
      action: r.action,
      actionLabel: r.kind === "video" ? "按参考影片节奏/镜头感调整" : r.action === "preview" ? "带我方资产出预览图" : "改写分镜/视频提示词",
      lockAsset: Boolean(r.lockAsset),
      lockTrans: Boolean(r.lockTrans),
    };
  }

  async function uploadDroppedLocalFile(file) {
    const isVid = isVideoFile(file);
    if (isVid && file.size > 50 * 1024 * 1024) {
      throw new Error("参考影片超过 50MB，建议剪成 60 秒内小片段再拖入（AI 看节奏更快更准）");
    }
    const resp = await fetch(withWs(`/api/upload/reference?filename=${encodeURIComponent(file.name || (isVid ? "ref.mp4" : "ref.png"))}`), {
      method: "POST",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    });
    const data = await resp.json();
    if (!data?.ok || !data?.ref) throw new Error(data?.error || "上传失败");
    if (data.ref.kind === "video" || isVid) {
      return {
        kind: "video",
        source: "local-video",
        id: data.ref.id,
        library: "local-video",
        title: data.ref.name || file.name,
        localVideoUrl: data.ref.url,
        localVideoAbsPath: data.ref.absPath,
        posterUrl: data.ref.posterUrl || "",
        posterAbsPath: data.ref.posterAbsPath || "",
        localThumbUrl: data.ref.posterUrl || "",
        localThumbAbsPath: data.ref.absPath,
        durationSec: data.ref.durationSec ?? null,
        palette: [],
        craftTags: ["本地拖入参考影片"],
      };
    }
    return {
      kind: "image",
      source: "local-upload",
      id: data.ref.id,
      library: "local",
      title: data.ref.name || file.name,
      localThumbUrl: data.ref.url,
      localThumbAbsPath: data.ref.absPath,
      palette: [],
      craftTags: ["本地拖入参考图"],
    };
  }

  function attachReference(rawRef) {
    if (!rawRef) return;
    dc.pendingRef = createSmartRefState(rawRef);
    render();
    if (dc.pendingRef.kind === "video") {
      const dTxt = dc.pendingRef.durationSec ? `（${dc.pendingRef.durationSec}s）` : "";
      toast(`🎬 已挂入参考影片「${dc.pendingRef.title}」${dTxt}，直接按 🎤 口述你想学什么效果即可`);
    } else {
      toast(`📌 已挂入「${dc.pendingRef.title}」（已自动预选防穿帮胶囊，可直接发送或点「微调」）`);
    }
    document.getElementById("dcInput")?.focus();
  }

  function appendReferenceToMessage(annId, rawRef) {
    const b = bridge();
    if (!b || !b.state?.draft) return;
    const ann = (b.state.draft.annotations || []).find((a) => a.id === annId);
    if (!ann) return;
    const smart = createSmartRefState(rawRef);
    ann.attachedRef = serializeRefForAnnotation(smart);
    b.scheduleSave();
    syncRefBindingToBackend(ann);
    b.renderTimelineShots?.(b.getCurrentVideo?.());
    b.renderSegmentBar?.();
    render();
    toast(`✅ 已将「${smart.title}」追加绑定到该条聊天记录`);
  }

  function syncRefBindingToBackend(ann) {
    if (!ann?.attachedRef) return;
    const b = bridge();
    const r = ann.attachedRef;
    fetch(withWs("/api/framethrower/bind"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bindId: `bind_${ann.id}`,
        dramaId: b?.state?.currentDramaId || "",
        docName: b?.state?.currentDocName || "",
        videoId: ann.videoId || "",
        segLabel: ann.targetLabel || "当前段",
        usage: `${(r.borrows || []).join("+")} · 用在:${(r.subjects || []).join("+")} · ${r.actionLabel || ""}`,
        note: `${ann.note || ""} ${r.lockAsset ? "[🛡️锁我方资产防穿帮]" : ""} ${r.lockTrans ? "[🔗顺查前后镜过渡]" : ""}`.trim(),
        frame: r,
      }),
    }).catch(() => {});
  }

  function parseExplicitShotNos(text, shots) {
    const validSet = new Set((shots || []).map((s) => Number(s.shotNo)).filter(Boolean));
    const found = [];
    const re = /镜\s*0*(\d+)/g;
    let m;
    while ((m = re.exec(String(text || ""))) !== null) {
      const n = Number(m[1]);
      if (validSet.has(n) && !found.includes(n)) found.push(n);
    }
    return found;
  }

  function resolveDirectEditRoute(text, target, shots, b, { forceCli = false } = {}) {
    if (forceCli || dc.editEngine !== "zhipu") {
      return { engine: "cli", shotNos: target?.shotNos || [], blockedReason: "" };
    }
    const cleanText = String(text || "").trim();
    if (dc.pendingRef) {
      return { engine: "cli", shotNos: target?.shotNos || [], blockedReason: "含参考图/影片，需走 CLI" };
    }
    if (b?.state?.pendingFrame || b?.state?.drawStrokes?.length) {
      return { engine: "cli", shotNos: target?.shotNos || [], blockedReason: "含画笔涂鸦，需走 CLI" };
    }
    if (dc.wantTwoVariants || /两版|两个版本|2个版本|2版|AB版|A\/B/i.test(cleanText)) {
      return { engine: "cli", shotNos: target?.shotNos || [], blockedReason: "2版PK需走 CLI" };
    }
    if (dc.scopeMode === "episode") {
      return { engine: "cli", shotNos: [], blockedReason: "整集操作需走 CLI" };
    }
    if (dc.scopeMode === "segment") {
      return { engine: "cli", shotNos: target?.shotNos || [], blockedReason: "整段重构需走 CLI" };
    }
    if (dc.scopeMode === "shots" && (target?.shotIntent === "insert_before" || target?.shotIntent === "insert_after")) {
      return { engine: "cli", shotNos: target?.shotNos || [], blockedReason: "前插/后插新镜需走 CLI" };
    }
    if (/(插\s*[一\d]*\s*段|加\s*[一\d]*\s*段|新增\s*[一\d]*\s*段|删\s*[一\d]*\s*段|重排|重构|整集|整段|拆镜|前插|后插|加\s*[一\d]*\s*镜|新增\s*[一\d]*\s*镜|插\s*[一\d]*\s*镜|跨段)/.test(cleanText)) {
      return { engine: "cli", shotNos: target?.shotNos || [], blockedReason: "涉及插删段/拆镜，需走 CLI" };
    }

    const validSet = new Set((shots || []).map((s) => Number(s.shotNo)).filter(Boolean));
    let shotNos = [];
    if (dc.scopeMode === "shots" || dc.scopeMode === "io") {
      shotNos = (target?.shotNos || []).map(Number).filter((n) => validSet.has(n));
    } else if (dc.scopeMode === "auto") {
      const explicit = parseExplicitShotNos(cleanText, shots);
      if (explicit.length) {
        shotNos = explicit;
      } else {
        const curPlayShot = shots?.[b?.state?.reelShotIdx || 0] || shots?.[0] || null;
        if (curPlayShot && validSet.has(Number(curPlayShot.shotNo))) {
          shotNos = [Number(curPlayShot.shotNo)];
        }
      }
    }
    if (!shotNos.length) {
      return { engine: "cli", shotNos: [], blockedReason: "未定位到目标镜头，需走 CLI" };
    }
    if (shotNos.length > 2) {
      return { engine: "cli", shotNos, blockedReason: "超过2镜，需走 CLI" };
    }
    if (target?.shotIntent === "delete_shot" && shotNos.length > 1) {
      return { engine: "cli", shotNos, blockedReason: "多镜删除需走 CLI" };
    }
    return { engine: "zhipu", shotNos, blockedReason: "" };
  }

  async function runDirectZhipuFastEdit(ann, v, shots, targetShotNos, shotIntent, instruction) {
    const b = bridge();
    if (!b || !v || !ann) return;
    const shotStr = targetShotNos.map((n) => `镜${n}`).join("+");
    toast(`⚡ 正在直连智谱（glm-5.4）秒改 ${shotStr}（预计 3~8 秒）…`);
    try {
      const segmentShots = (shots || []).map((s) => ({
        shotNo: Number(s.shotNo),
        duration: Number(s.duration || 2.5),
        camera: s.camera || "",
        title: s.title || "",
        action: s.action || "",
        vfx: s.vfx || "无特效与碰撞",
        reaction: s.reaction || "",
        env: s.env || "",
        sfx: s.sfx || "",
        dialogue: s.dialogue || "无对白",
      }));
      const resp = await fetch(withWs("/api/discuss/fast-edit"), {
        method: "POST",
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(55000) : undefined,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          docName: b.state.currentDocName || "",
          segNum: Number(v.segNum || 1),
          targetShotNos,
          shotIntent: shotIntent || "edit_split",
          instruction,
          segmentShots,
        }),
      });
      const data = await resp.json();
      if (!data?.ok || !data?.aiResponse) throw new Error(data?.error || "智谱秒改返回异常");
      ann.aiResponse = data.aiResponse;
      ann.aiStatus = "done";
      ann.aiEngine = "zhipu";
      b.scheduleSave();
      b.renderTimelineShots?.(v);
      b.renderSegmentBar?.();
      b.updateGlobalCounts?.();
      render();
      toast(`✅ ⚡智谱秒改完成（${shotStr}），可点「🔀 原/新版对比」或「✅ 拍板落盘」`);
    } catch (err) {
      ann.aiStatus = "pending";
      ann.aiEngine = "cli";
      b.scheduleSave();
      b.renderTimelineShots?.(v);
      b.renderSegmentBar?.();
      b.updateGlobalCounts?.();
      render();
      toast(`⚠️ 智谱秒改失败（已安全退回待改流，可点「⚡ 发给CLI」改走 CLI）：${err?.message || err}`);
    }
  }

  function updateEngineBarUi() {
    const b = bridge();
    const { shots } = getActiveVideoAndShots();
    const isDiscuss = dc.viewFilter === "discuss";
    const inp = document.getElementById("dcInput");
    const curText = String(inp?.value || "").trim();

    document.querySelectorAll("#directorChatRoot [data-dc-engine]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.dcEngine === dc.editEngine);
    });

    const hintEl = document.getElementById("dcEngineHint");
    const dcSendMainBtn = document.getElementById("dcSendBtn");
    const dcDirectBtn = document.getElementById("dcDirectEditBtn");
    const target = buildTargetDescriptor();
    const route = resolveDirectEditRoute(curText, target, shots, b);

    if (hintEl) {
      hintEl.classList.remove("is-zhipu", "is-cli");
      if (isDiscuss && !dc.pendingRef) {
        if (dc.editEngine === "zhipu") {
          hintEl.textContent = "讨论用智谱 · 改稿/整理单优先走智谱";
          hintEl.classList.add("is-zhipu");
        } else if (dc.editEngine === "cli") {
          hintEl.textContent = "讨论用智谱 · 改稿/整理单全部走 CLI";
          hintEl.classList.add("is-cli");
        } else {
          hintEl.textContent = "讨论用智谱 · 整理单自动分流";
        }
      } else if (dc.editEngine === "zhipu") {
        if (route.engine === "zhipu") {
          const shotStr = route.shotNos.map((n) => `镜${n}`).join("+");
          hintEl.textContent = `发送即直连智谱改${shotStr}（3~8s）`;
          hintEl.classList.add("is-zhipu");
        } else {
          hintEl.textContent = `${route.blockedReason || "当前需走 CLI"} → 记入待改流`;
          hintEl.classList.add("is-cli");
        }
      } else if (dc.editEngine === "cli") {
        hintEl.textContent = "发进待改流 · 点右上「⚡ 发给CLI」执行";
        hintEl.classList.add("is-cli");
      } else {
        hintEl.textContent = "默认攒单走 CLI · 切「⚡ 智谱」可直连秒改";
      }
    }

    if (dcSendMainBtn) {
      dcSendMainBtn.classList.remove("dc-btn-discuss-primary", "dc-btn-zhipu-primary");
      if (isDiscuss && !dc.pendingRef) {
        dcSendMainBtn.textContent = dc.discussStreaming ? "回复中…" : "💬 讨论 ↵";
        dcSendMainBtn.classList.add("dc-btn-discuss-primary");
        dcSendMainBtn.title = "Enter 发送到轻量讨论区（智谱 glm-5.3 秒回，不改稿不落盘）";
      } else if (route.engine === "zhipu") {
        dcSendMainBtn.textContent = "⚡ 智谱秒改 ↵";
        dcSendMainBtn.classList.add("dc-btn-zhipu-primary");
        const shotStr = route.shotNos.map((n) => `镜${n}`).join("+");
        dcSendMainBtn.title = `Enter 立即直连智谱（glm-5.4）秒改 ${shotStr}，出方案后等你确认落盘`;
      } else {
        dcSendMainBtn.textContent = "🧠 记入CLI ↵";
        dcSendMainBtn.title = route.blockedReason
          ? `${route.blockedReason}，Enter 将记入 CLI 待改流，点右上「⚡ 发给CLI」统一提交`
          : "Enter 记入 CLI 待改流（Shift+Enter 换行），点右上「⚡ 发给CLI」发送给本地 CLI 精改";
      }
    }

    if (dcDirectBtn) {
      dcDirectBtn.classList.toggle("hidden", !isDiscuss);
      if (dc.editEngine === "zhipu") {
        dcDirectBtn.textContent = "⚡智谱改";
        dcDirectBtn.title = "跳过讨论，按当前「⚡ 智谱」模式直接发起秒改（不支持场景自动转 CLI）";
      } else if (dc.editEngine === "cli") {
        dcDirectBtn.textContent = "🧠记CLI";
        dcDirectBtn.title = "跳过讨论，直接把这句话记入 CLI 待改流";
      } else {
        dcDirectBtn.textContent = "⚡改";
        dcDirectBtn.title = "跳过讨论，直接把这句话记入 CLI 待改流";
      }
    }
    if (inp) {
      inp.placeholder = isDiscuss
        ? "💬 直接口述或打字聊怎么改（glm-5.3 秒回 · 秒改用 glm-5.4）…"
        : dc.editEngine === "zhipu"
        ? "⚡ 智谱秒改模式：直接说改哪镜（如「镜9台词改为…」），发送即直连智谱…"
        : "🧠 CLI 改稿模式：直接口述或打字说怎么改（可拖入参考图或参考影片 .mp4/.mov）…";
    }
  }

  async function sendChatMessage(overrideText = null, { autoDispatch = false, forceCli = false } = {}) {
    const b = bridge();
    const { v, shots } = getActiveVideoAndShots();
    if (!b || !v) return false;
    const input = document.getElementById("dcInput");
    const text = String(overrideText ?? input?.value ?? "").trim();

    // 自动捕获画面上的三色画笔涂鸦
    let frame = b.state.pendingFrame || null;
    let savedStrokes = b.state.drawStrokes?.length ? JSON.parse(JSON.stringify(b.state.drawStrokes)) : [];
    if (!frame && b.state.drawStrokes?.length && b.compositeCurrentFrameWithStrokes) {
      frame = await b.compositeCurrentFrameWithStrokes();
      b.clearDrawCanvas?.();
    }

    if (!text && !dc.pendingRef && !frame) {
      if (!autoDispatch) {
        toast("请先口述/输入修改意见，或从左侧拖一张参考图进来");
        input?.focus();
      }
      return false;
    }

    const target = buildTargetDescriptor();
    const curPlayShot = shots[b.state.reelShotIdx] || null;
    const route = resolveDirectEditRoute(text, target, shots, b, { forceCli });
    const useDirectZhipu = !forceCli && route.engine === "zhipu" && !frame && !dc.pendingRef;
    const effShotNo = useDirectZhipu ? route.shotNos[0] : target.shotNo;
    const effShotNos = useDirectZhipu ? route.shotNos : target.shotNos;
    const effShot =
      useDirectZhipu
        ? shots.find((s) => Number(s.shotNo) === Number(effShotNo)) || curPlayShot || null
        : dc.scopeMode === "auto"
        ? null
        : shots.find((s) => Number(s.shotNo) === Number(target.shotNo)) || curPlayShot || null;
    const serializedRef = serializeRefForAnnotation(dc.pendingRef);
    const segTitle = v?.title || "当前段";
    const zhipuLabel = useDirectZhipu ? `⚡ 智谱秒改 · ${segTitle} · ${effShotNos.map((n) => `镜${n}`).join("+")}` : "";

    const ann = {
      id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      videoId: v.id,
      track: useDirectZhipu ? "⚡秒改快车道" : "导演口述",
      aiEngine: useDirectZhipu ? "zhipu" : "cli",
      scriptScope: dc.scopeMode === "episode" || dc.scopeMode === "auto" ? "allow_micro_script" : "allow_micro_script",
      scopeMode: useDirectZhipu ? "shots" : dc.scopeMode,
      passiveContext:
        !useDirectZhipu && dc.scopeMode === "auto"
          ? { segNum: v.segNum || null, segTitle: v.title || "", playheadShotNo: curPlayShot?.shotNo || null }
          : null,
      shotIntent: target.shotIntent || "edit_split",
      episodeAction: useDirectZhipu ? null : target.episodeAction || null,
      insertAtSegNum: useDirectZhipu ? null : target.insertAtSegNum ?? null,
      targetSegNum: useDirectZhipu ? Number(v.segNum || 1) : target.targetSegNum ?? null,
      targetLabel: useDirectZhipu ? zhipuLabel : dc.scopeMode === "auto" ? "✨ 导演直说（AI 自主定位）" : target.label,
      shotNo: effShotNo,
      shotNos: effShotNos,
      ioRange: useDirectZhipu ? null : target.ioRange,
      timeSec: Number((b.state.currentTimeSec || 0).toFixed(2)),
      timeLabel: target.ioRange
        ? `${b.fmtSec(target.ioRange.inSec)}~${b.fmtSec(target.ioRange.outSec)}`
        : b.fmtSec(b.state.currentTimeSec || 0),
      p0: false,
      wantTwoVariants: useDirectZhipu ? false : Boolean(dc.wantTwoVariants || /两版|两个版本|2个版本|2版|AB版|A\/B/i.test(text)),
      wantPreviewImage: Boolean(serializedRef?.action === "preview"),
      saveToTaste: false,
      mode: b.state.stageMode || "reel",
      tags: useDirectZhipu
        ? ["⚡秒改快车道"]
        : serializedRef
        ? [...(serializedRef.borrows || []), ...(serializedRef.subjects || [])]
        : [],
      note: text || (serializedRef ? `请按「${serializedRef.title}」的参考效果调整` : "见画笔涂鸦标注"),
      attachedRef: serializedRef,
      targetDialogue: effShot?.dialogue || null,
      assetName: null,
      frameUrl: frame?.url || null,
      frameAbsPath: frame?.absPath || null,
      strokes: savedStrokes,
      origSnapshot: effShot
        ? {
            duration: effShot.duration,
            camera: effShot.camera,
            action: effShot.action,
            vfx: effShot.vfx || "无特效与碰撞",
            reaction: effShot.reaction || "",
            env: effShot.env || "",
            sfx: effShot.sfx || "",
            dialogue: effShot.dialogue,
          }
        : null,
      aiStatus: useDirectZhipu ? "processing" : "pending",
      aiResponse: null,
      createdAt: new Date().toISOString(),
    };

    if (!Array.isArray(b.state.draft.annotations)) b.state.draft.annotations = [];
    b.state.draft.annotations.push(ann);
    if (input) input.value = "";
    dc.pendingRef = null;
    dc.wantTwoVariants = false;
    // 防呆自动复位：发完即自动回到最安全的默认意图，防止下次口述误删/误插！
    const savedShotIntent = target.shotIntent || "edit_split";
    dc.shotIntent = "edit_split";
    if (dc.scopeMode === "episode" && dc.episodeAction !== "review_all") {
      dc.episodeAction = "review_all";
    }
    const twoChk = document.getElementById("dcWantTwoChk");
    if (twoChk) twoChk.checked = false;
    b.state.pendingFrame = null;

    b.scheduleSave();
    if (serializedRef) syncRefBindingToBackend(ann);
    b.renderTimelineShots?.(v);
    b.renderTimelineMarkers?.(v);
    b.renderSegmentBar?.();
    b.updateGlobalCounts?.();
    render();

    if (useDirectZhipu) {
      await runDirectZhipuFastEdit(ann, v, shots, effShotNos, savedShotIntent, ann.note);
      return true;
    }

    if (!forceCli && dc.editEngine === "zhipu" && route.blockedReason) {
      toast(`ℹ️ ${route.blockedReason}，已安全记入 CLI 待改流（点右上「⚡ 发给CLI」提交）`);
    } else {
      toast(`✅ 已记入 CLI 待改流「${target.label}」（点右上「⚡ 发给CLI」发送）`);
    }

    if (autoDispatch && b.submitToAiAndExport) {
      await b.submitToAiAndExport();
    }
    return true;
  }

  function toggleVoiceDictation() {
    const b = bridge();
    if (dc.recording && dc.recognition) {
      try { dc.recognition.stop(); } catch {}
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      toast("当前浏览器未内置语音听写，可直接按 Mac 键盘两次 Fn 键口述，说完按 Enter 发送");
      document.getElementById("dcInput")?.focus();
      return;
    }

    // 1. 开口即自动暂停正在播放的片子，并自动锁定当前播放镜头！
    try {
      b?.stopReelPlayback?.();
      const vid = document.getElementById("mainVideo");
      if (vid && !vid.paused) vid.pause();
    } catch {}
    syncFollowPlayhead(false);

    const rec = new SR();
    rec.lang = "zh-CN";
    rec.interimResults = true;
    rec.continuous = false;
    dc.recognition = rec;
    dc.recording = true;
    const inp = document.getElementById("dcInput");
    const baseText = inp ? inp.value.trim() : "";
    let finalText = "";

    renderMicState();
    toast(
      dc.scopeMode === "auto"
        ? "🎤 请直接口述你的想法（无需选镜，AI 会自动定位段落并顺手检查前后衔接）…"
        : `🎤 已自动暂停并锁定「${buildTargetDescriptor().label}」，请直接口述…`
    );

    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0]?.transcript || "";
        if (e.results[i].isFinal) finalText += t;
        else interim += t;
      }
      if (inp) {
        inp.value = [baseText, finalText + interim].filter(Boolean).join(" ").trim();
      }
    };
    rec.onerror = (ev) => {
      dc.recording = false;
      dc.recognition = null;
      renderMicState();
      if (ev?.error && ev.error !== "no-speech" && ev.error !== "aborted") {
        toast(`语音识别提示：${ev.error}（也可以用 Mac 系统听写 Fn×2）`);
      }
    };
    rec.onend = () => {
      dc.recording = false;
      dc.recognition = null;
      renderMicState();
      const spoken = (inp?.value || "").trim();
      if (spoken && dc.autoSendVoice) {
        if (dc.viewFilter === "discuss" && !dc.pendingRef && !(b?.state?.drawStrokes?.length)) {
          sendDiscussMessage(spoken);
        } else {
          sendChatMessage(spoken);
        }
      } else if (spoken) {
        inp?.focus();
      }
    };
    try {
      rec.start();
    } catch {
      dc.recording = false;
      dc.recognition = null;
      renderMicState();
    }
  }

  function renderMicState() {
    const btn = document.getElementById("dcMicBtn");
    if (!btn) return;
    btn.classList.toggle("recording", dc.recording);
    btn.textContent = dc.recording ? "⏹ 停止" : "🎤 口述";
  }

  function mountUiShell() {
    const panel = document.getElementById("directorRightPanel");
    if (!panel || document.getElementById("directorChatRoot")) return;

    const statusBar = document.getElementById("segStatusBar");
    const visionBox = document.getElementById("visionBox");
    const issuesBox = panel.querySelector(".right-issues-box");

    // 将旧版总纲+20个按钮表单包进默认折叠容器，100% 保留原有 DOM ID 防报错
    const legacyWrap = document.createElement("div");
    legacyWrap.id = "legacyRightFormWrap";
    legacyWrap.className = "hidden";
    legacyWrap.style.cssText = "overflow-y:auto;max-height:46%;border-top:1px solid var(--border);";
    if (visionBox) legacyWrap.appendChild(visionBox);
    if (issuesBox) legacyWrap.appendChild(issuesBox);

    const chatRoot = document.createElement("div");
    chatRoot.id = "directorChatRoot";
    chatRoot.innerHTML = `
      <div class="dc-scope-bar">
        <div class="dc-scope-row">
          <button class="dc-scope-btn active" data-dcs="auto" title="默认模式：不用选镜也不用管焦点，看完直接口述，AI 自己定位段落/决定增镜或插段并顺手接好前后戏">✨直说</button>
          <button class="dc-scope-btn" data-dcs="episode" title="手动指定整集操作：加楔子/插新段/删段/全局审校/封面">整集</button>
          <button class="dc-scope-btn" data-dcs="segment" title="手动锁定当前整段修改">整段</button>
          <button class="dc-scope-btn" data-dcs="shots" title="手动点选特定镜头，支持精确前插/后插/删">选镜</button>
          <button class="dc-scope-btn" data-dcs="io" title="读取时间线 I 起点 ~ O/Q 终点区间">划段</button>
        </div>
        <div id="dcTargetPill" class="dc-target-pill is-auto">✨ 自由直说 · 说完由 AI 自主定位与判断</div>
        <div id="dcEpisodeBar" class="dc-ep-bar hidden">
          <select id="dcEpisodeSelect" class="dc-ep-select" title="选择整集动作或插入新段位置"></select>
        </div>
        <div id="dcShotPills" class="dc-shot-pills"></div>
        <div id="dcIntentRow" class="dc-intent-row">
          <button class="dc-intent-btn active" data-dc-intent="edit_split" title="修改或拆镜（默认最安全）">✏️ 改/拆</button>
          <button class="dc-intent-btn" data-dc-intent="insert_before" title="在当前选中镜头之前插入新镜头">+前插</button>
          <button class="dc-intent-btn" data-dc-intent="insert_after" title="在当前选中镜头之后插入新镜头">+后插</button>
          <button class="dc-intent-btn" data-dc-intent="delete_shot" title="删除当前选中镜头并衔接前后镜">🗑️ 删</button>
        </div>
        <div id="dcIoBar" class="dc-io-pill-bar hidden">
          <span id="dcIoText">尚未划段：在时间线按 I 设起点，按 O 或 Q 设终点</span>
          <button id="dcJumpIoBtn" class="btn btn-xs btn-ghost" style="padding:1px 6px;">用当前区间</button>
        </div>
      </div>

      <div class="dc-view-strip">
        <div class="dc-view-tabs">
          <button class="dc-vtab dc-vtab-discuss active" data-dcv="discuss" title="轻量讨论区（智谱 glm-5.3 秒回，不改稿不落盘）">💬 讨论</button>
          <button class="dc-vtab" data-dcv="seg">改稿 (<span id="dcSegCnt">0</span>)</button>
          <button class="dc-vtab" data-dcv="all">整集 (<span id="dcAllCnt">0</span>)</button>
        </div>
        <div style="display:flex;gap:4px;align-items:center;">
          <button id="dcBatchApproveBtn" class="btn btn-xs btn-batch-approve hidden" title="自动先存版本快照，再一次性把本集全部 ✨待验 方案拍板落盘（随时可单条撤销或版本回滚）">✅ 一键落盘 (<span id="dcPendingApproveCnt">0</span>)</button>
          <button id="dcCopyOnlyBtn" class="btn btn-xs btn-ghost" style="padding:2px 6px;" title="仅打包并复制指令（手动粘贴到你指定的窗口）">📋</button>
          <button id="dcSendAiNowBtn" class="btn btn-xs btn-primary" title="把待改流里的待提交卡片打包直发本地 CLI（Antigravity 满血专窗，读全书/资产锁，改完自动回写对比）">⚡ 发给CLI (<span id="dcReadyCnt">0</span>)</button>
        </div>
      </div>

      <div id="dcMsgStream" class="dc-stream"></div>

      <div id="dcDiscussActionBar" class="dc-discuss-bar hidden">
        <div style="display:flex;gap:4px;align-items:center;min-width:0;">
          <button id="dcAuditSegBtn" class="btn btn-xs btn-ghost" style="padding:2px 7px;border-color:rgba(56,189,248,0.45);color:#38bdf8;" title="一键检测本段有没有动作卡顿、逻辑断层或转场穿帮（绝不篡改原故事逻辑）">🔍 查卡顿/逻辑</button>
          <span id="dcDiscussBarInfo" class="dc-discuss-bar-info"></span>
        </div>
        <div style="display:flex;gap:4px;align-items:center;flex-shrink:0;">
          <button id="dcClearDiscussBtn" class="btn btn-xs btn-ghost" style="padding:2px 6px;" title="清空当前本轮讨论记录">🗑️</button>
          <button id="dcSummarizeBtn" class="btn btn-xs btn-success" title="剔除闲聊与否决项，生成带硬坐标与快/慢车道的修改单">📝 整理修改单</button>
        </div>
      </div>

      <div class="dc-composer">
        <div id="dcRefCompact" class="dc-ref-compact hidden"></div>
        <input id="dcFileInput" type="file" accept="image/*,video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v" hidden />
        <div id="dcEngineBar" class="dc-engine-bar">
          <span class="dc-engine-lbl">改稿引擎</span>
          <div class="dc-engine-seg" role="group" aria-label="改稿执行引擎">
            <button type="button" class="dc-engine-btn" data-dc-engine="auto" title="自动模式：讨论整理单自动分流快/慢车道；改稿流默认攒单走 CLI，不意外触发直连">✨ 自动</button>
            <button type="button" class="dc-engine-btn" data-dc-engine="zhipu" title="锁定智谱（glm-5.4）：改稿流单镜/双镜发送即直连智谱秒改（3~8s）；讨论整理单优先走智谱">⚡ 智谱</button>
            <button type="button" class="dc-engine-btn" data-dc-engine="cli" title="锁定本地 CLI（Antigravity 满血专窗）：全部改稿走待改流与 CLI 深度精改，绝不走智谱改稿">🧠 CLI</button>
          </div>
          <span id="dcEngineHint" class="dc-engine-hint"></span>
        </div>
        <div class="dc-input-row">
          <textarea id="dcInput" class="dc-textarea" rows="2" placeholder="💬 直接口述或打字聊怎么改（glm-5.3 秒回 · 秒改用 glm-5.4）…"></textarea>
          <div class="dc-input-btns">
            <div class="dc-input-btn-sub">
              <button id="dcAttachBtn" class="btn btn-xs btn-ghost dc-attach-btn" title="点选本地参考影片(.mp4/.mov)或参考图">📎</button>
              <button id="dcMicBtn" class="btn btn-xs btn-ghost dc-mic-btn" title="点击口述（自动暂停播片并锁定当前镜；快捷键 V）">🎤 口述</button>
            </div>
            <div class="dc-input-btn-sub">
              <button id="dcSendBtn" class="btn btn-xs btn-primary dc-btn-discuss-primary" title="Enter 发送讨论（Shift+Enter 换行）">💬 讨论 ↵</button>
              <button id="dcDirectEditBtn" class="btn btn-xs btn-ghost" style="padding:2px 6px;" title="跳过讨论，直接把这句话记进待改流（走 CLI 改稿）">⚡改</button>
            </div>
          </div>
        </div>
        <div class="dc-foot-row">
          <label class="micro-chk" title="开启后语音停顿结束直接发进对话流，像发微信语音一样">
            <input id="dcAutoSendChk" type="checkbox" checked /> ⚡ 语音说完即发
          </label>
          <label class="micro-chk" title="开启后本条修改要求 AI 提供 A/B 两套实质不同的满血方案供 PK 挑选（默认关闭，不稀释常规小修质量）">
            <input id="dcWantTwoChk" type="checkbox" /> 🔀 出2版PK
          </label>
          <button id="dcLegacyToggleBtn" class="dc-legacy-toggle">⚙️ 旧版表单</button>
        </div>
      </div>
    `;

    if (statusBar && statusBar.nextSibling) {
      panel.insertBefore(chatRoot, statusBar.nextSibling);
    } else {
      panel.appendChild(chatRoot);
    }
    panel.appendChild(legacyWrap);

    bindEvents(chatRoot, legacyWrap);
  }

  function bindEvents(chatRoot, legacyWrap) {
    chatRoot.querySelectorAll("[data-dcs]").forEach((btn) => {
      btn.addEventListener("click", () => {
        dc.scopeMode = btn.dataset.dcs;
        if (dc.scopeMode === "shots") syncFollowPlayhead(false);
        if (dc.pendingRef) {
          dc.pendingRef.lockAsset = !(dc.scopeMode === "episode" && dc.episodeAction === "cover");
          dc.pendingRef.lockTrans = dc.scopeMode === "shots" || dc.scopeMode === "io";
        }
        render();
      });
    });

    chatRoot.querySelector("#dcEpisodeSelect")?.addEventListener("change", (e) => {
      dc.episodeAction = e.target.value || "review_all";
      if (dc.pendingRef) {
        dc.pendingRef.lockAsset = dc.episodeAction !== "cover";
      }
      render();
    });

    chatRoot.querySelectorAll("[data-dc-intent]").forEach((btn) => {
      btn.addEventListener("click", () => {
        dc.shotIntent = btn.dataset.dcIntent || "edit_split";
        render();
        document.getElementById("dcInput")?.focus();
      });
    });

    const handleLocalPickedOrDroppedFile = async (file) => {
      if (!file) return;
      if (!isImageFile(file) && !isVideoFile(file)) {
        toast("仅支持图片（png/jpg/webp）或参考影片（mp4/mov/webm）");
        return;
      }
      try {
        toast(isVideoFile(file) ? "⏳ 正在载入参考影片并提取首帧…" : "⏳ 正在上传拖入的参考图…");
        const ref = await uploadDroppedLocalFile(file);
        attachReference(ref);
      } catch (err) {
        toast((isVideoFile(file) ? "影片载入失败：" : "图片上传失败：") + (err?.message || err));
      }
    };

    const fileInputEl = chatRoot.querySelector("#dcFileInput");
    chatRoot.querySelector("#dcAttachBtn")?.addEventListener("click", () => fileInputEl?.click());
    fileInputEl?.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (f) await handleLocalPickedOrDroppedFile(f);
    });

    chatRoot.querySelectorAll("[data-dcv]").forEach((btn) => {
      btn.addEventListener("click", () => {
        dc.viewFilter = btn.dataset.dcv;
        chatRoot.querySelectorAll("[data-dcv]").forEach((x) => x.classList.toggle("active", x === btn));
        render();
      });
    });

    chatRoot.querySelector("#dcJumpIoBtn")?.addEventListener("click", () => {
      dc.scopeMode = "io";
      render();
    });

    const smartSubmitInput = () => {
      const b = bridge();
      if (dc.viewFilter === "discuss" && !dc.pendingRef && !(b?.state?.drawStrokes?.length)) {
        return sendDiscussMessage();
      }
      if (dc.viewFilter === "discuss") {
        dc.viewFilter = "seg";
      }
      return sendChatMessage();
    };

    chatRoot.querySelector("#dcSendBtn")?.addEventListener("click", () => smartSubmitInput());
    chatRoot.querySelector("#dcDirectEditBtn")?.addEventListener("click", () => {
      dc.viewFilter = "seg";
      sendChatMessage();
    });
    chatRoot.querySelector("#dcAuditSegBtn")?.addEventListener("click", () => {
      const { v, shots } = getActiveVideoAndShots();
      if (!v) return;
      const segLbl = v.title || `第${v.segNum || 1}段`;
      const auditPrompt = `【🔍 一键体检：${segLbl}（共${shots.length}镜）】请结合本集大纲与本段完整分镜，检测有没有真正的硬伤：① 剧情逻辑或上下文断层（绝不篡改原故事主线、人设和伏笔）；② 单镜时长内动作塞太满导致的卡顿风险；③ 上下镜转场/视线/姿态衔接生硬或穿帮。只报真问题并给出最轻改法，没问题直接说“全绿无需改动”，绝不强行挑刺。`;
      sendDiscussMessage(auditPrompt);
    });
    chatRoot.querySelector("#dcSummarizeBtn")?.addEventListener("click", () => summarizeDiscussion());
    chatRoot.querySelector("#dcClearDiscussBtn")?.addEventListener("click", () => {
      const { v } = getActiveVideoAndShots();
      if (!v) return;
      const store = loadDiscussStore();
      const segKey = getDiscussKey(v);
      store[segKey] = [];
      dc.discussPlan = null;
      saveDiscussStore(segKey);
      render();
      toast("已清空本段讨论记录");
    });
    chatRoot.querySelectorAll("[data-dc-engine]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.dcEngine;
        if (next !== "auto" && next !== "zhipu" && next !== "cli") return;
        dc.editEngine = next;
        try {
          localStorage.setItem("myw_dc_edit_engine_v1", next);
        } catch {}
        updateEngineBarUi();
      });
    });

    chatRoot.querySelector("#dcMicBtn")?.addEventListener("click", toggleVoiceDictation);
    chatRoot.querySelector("#dcAutoSendChk")?.addEventListener("change", (e) => {
      dc.autoSendVoice = Boolean(e.target.checked);
    });
    chatRoot.querySelector("#dcWantTwoChk")?.addEventListener("change", (e) => {
      dc.wantTwoVariants = Boolean(e.target.checked);
      updateEngineBarUi();
    });

    const inp = chatRoot.querySelector("#dcInput");
    inp?.addEventListener("input", () => updateEngineBarUi());
    inp?.addEventListener("keydown", (e) => {
      e.stopPropagation();
      // 中文/日文输入法组字选词中绝不拦截空格或回车
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        smartSubmitInput();
        return;
      }
      const b = bridge();
      if (!b || b.state?.activePage !== "edit") return;
      const isEmpty = !(inp.value || "").trim();
      // 空框直接按 空格，或随时按 Option+空格 / Shift+空格 → 播放/暂停左屏（光标留在聊天框）
      if (e.code === "Space" && (isEmpty || e.altKey || e.shiftKey)) {
        e.preventDefault();
        b.togglePlay?.();
        return;
      }
      // 空框按 ← / → → 快速切上一镜 / 下一镜
      if (isEmpty && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.code === "ArrowLeft") {
          e.preventDefault();
          b.jumpToShotIndex?.(Math.max(0, (b.state.reelShotIdx || 0) - 1));
        } else if (e.code === "ArrowRight") {
          e.preventDefault();
          b.jumpToShotIndex?.((b.state.reelShotIdx || 0) + 1);
        }
      }
    });

    // 一键「⚡ 直发 AI」与「📋 仅复制」
    const triggerExport = async (autoDispatch) => {
      const b = bridge();
      if (!b) return;
      const draftInput = (inp?.value || "").trim();
      if (draftInput || dc.pendingRef) {
        await sendChatMessage(draftInput, { forceCli: true });
      }
      const legacyVision = (document.getElementById("directorVisionInput")?.value || "").trim();
      const v = b.getCurrentVideo?.();
      if (legacyVision && v) {
        const alreadyIn = (b.state.draft?.annotations || []).some((a) => a.videoId === v.id && (a.note || "").includes(legacyVision.slice(0, 12)));
        if (!alreadyIn) {
          await sendChatMessage(legacyVision, { forceCli: true });
        }
      }
      await b.submitToAiAndExport?.({ autoDispatch });
    };
    chatRoot.querySelector("#dcSendAiNowBtn")?.addEventListener("click", () => triggerExport(true));
    chatRoot.querySelector("#dcCopyOnlyBtn")?.addEventListener("click", () => triggerExport(false));
    chatRoot.querySelector("#dcBatchApproveBtn")?.addEventListener("click", async () => {
      const b = bridge();
      if (!b?.batchApproveAnnotations) return;
      const btn = document.getElementById("dcBatchApproveBtn");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "⏳ 落盘中…";
      }
      try {
        await b.batchApproveAnnotations();
      } finally {
        if (btn) btn.disabled = false;
        render();
      }
    });

    chatRoot.querySelector("#dcLegacyToggleBtn")?.addEventListener("click", () => {
      dc.legacyOpen = !dc.legacyOpen;
      legacyWrap.classList.toggle("hidden", !dc.legacyOpen);
      const btn = chatRoot.querySelector("#dcLegacyToggleBtn");
      if (btn) btn.textContent = dc.legacyOpen ? "⚙️ 收起旧版表单" : "⚙️ 旧版单镜表单";
    });

    // 拖放支持：FrameThrower 参考库卡片 + 电脑桌面本地图片
    chatRoot.addEventListener("dragover", (e) => {
      e.preventDefault();
      chatRoot.classList.add("dc-drop-active");
    });
    chatRoot.addEventListener("dragleave", (e) => {
      if (!chatRoot.contains(e.relatedTarget)) chatRoot.classList.remove("dc-drop-active");
    });
    chatRoot.addEventListener("drop", async (e) => {
      e.preventDefault();
      chatRoot.classList.remove("dc-drop-active");
      const ftRaw = e.dataTransfer?.getData("application/x-framethrower-ref");
      if (ftRaw) {
        try {
          attachReference(JSON.parse(ftRaw));
          return;
        } catch {}
      }
      const file = [...(e.dataTransfer?.files || [])].find((f) => isImageFile(f) || isVideoFile(f));
      if (file) {
        await handleLocalPickedOrDroppedFile(file);
      }
    });

    // 全局快捷键 V（非输入框时）一键启动语音口述
    document.addEventListener("keydown", (e) => {
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || e.target?.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === "v" && bridge()?.state?.activePage === "edit") {
        e.preventDefault();
        toggleVoiceDictation();
      }
    });
  }

  function renderCompactRefCard() {
    const box = document.getElementById("dcRefCompact");
    if (!box) return;
    const r = dc.pendingRef;
    if (!r) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    const { v, shots } = getActiveVideoAndShots();
    const subjectOpts = extractSubjectCandidates(v, shots);
    const isVid = r.kind === "video";
    const thumb = withWs(r.posterUrl || r.localThumbUrl) || "";
    const durTag = r.durationSec ? ` · ${r.durationSec}s` : "";
    const summaryText = isVid
      ? `🎬 ${r.title}${durTag}（点击预览 · 直接口述想学什么）`
      : `📌 ${r.title} · 用在:${[...r.subjects].join("+")} · 借:${[...r.borrows].map((x) => x.replace(/^[^\s]+\s*/, "")).join("+")} · ${r.lockAsset ? "🛡️防穿帮" : "新建模式"}`;

    box.classList.remove("hidden");
    box.innerHTML = `
      <div class="dc-ref-compact-top">
        ${
          thumb
            ? `<img src="${esc(thumb)}" alt="" class="${isVid ? "dc-vid-preview-trigger" : ""}" style="${isVid ? "cursor:pointer;" : ""}" title="${isVid ? "点击预览参考影片" : ""}" />`
            : isVid
            ? `<span class="dc-video-badge dc-vid-preview-trigger" title="点击预览参考影片">🎬</span>`
            : ""
        }
        <div class="dc-ref-summary ${isVid ? "dc-vid-preview-trigger" : ""}" style="${isVid ? "cursor:pointer;" : ""}" title="${esc(summaryText)}">${esc(summaryText)}</div>
        ${isVid ? "" : `<button id="dcTogglePillsBtn" class="btn btn-xs btn-ghost" style="padding:1px 6px;">${r.expanded ? "▴ 收起" : "▾ 微调"}</button>`}
        <button id="dcClearRefBtn" class="btn btn-xs btn-ghost" style="padding:1px 5px;" title="移除参考">✕</button>
      </div>
      <div class="dc-ref-pills-panel ${!isVid && r.expanded ? "" : "hidden"}">
        <div class="dc-pill-row">
          <span class="dc-pill-label">用在谁：</span>
          ${subjectOpts
            .map(
              (s) =>
                `<button class="dc-mini-pill ${r.subjects.has(s) ? "on" : ""}" data-psub="${esc(s)}">${r.subjects.has(s) ? "✓" : ""}${esc(s)}</button>`
            )
            .join("")}
        </div>
        <div class="dc-pill-row">
          <span class="dc-pill-label">借什么：</span>
          ${BORROW_OPTS.map(
            (br) =>
              `<button class="dc-mini-pill ${r.borrows.has(br) ? "on" : ""}" data-pbor="${esc(br)}">${r.borrows.has(br) ? "✓" : ""}${esc(br)}</button>`
          ).join("")}
        </div>
        <div class="dc-pill-row">
          <span class="dc-pill-label">干嘛：</span>
          <button class="dc-mini-pill ${r.action === "script" ? "on" : ""}" data-pact="script">● 改分镜/提示词</button>
          <button class="dc-mini-pill ${r.action === "preview" ? "on" : ""}" data-pact="preview">○ 带我方资产出预览图</button>
        </div>
        <div class="dc-pill-row">
          <span class="dc-pill-label">保护锁：</span>
          <button class="dc-mini-pill ${r.lockAsset ? "safe-on" : ""}" id="dcLockAssetBtn">${r.lockAsset ? "🛡️ 锁我方资产" : "🔓 不锁资产"}</button>
          <button class="dc-mini-pill ${r.lockTrans ? "safe-on" : ""}" id="dcLockTransBtn">${r.lockTrans ? "🔗 查前后镜过渡" : "仅改本镜"}</button>
        </div>
      </div>
    `;

    box.querySelectorAll(".dc-vid-preview-trigger").forEach((el) => {
      el.addEventListener("click", () => {
        if (r.localVideoUrl) openVideoPreviewModal(r.localVideoUrl, r.title);
      });
    });
    box.querySelector("#dcTogglePillsBtn")?.addEventListener("click", () => {
      r.expanded = !r.expanded;
      renderCompactRefCard();
    });
    box.querySelector("#dcClearRefBtn")?.addEventListener("click", () => {
      dc.pendingRef = null;
      renderCompactRefCard();
    });
    box.querySelectorAll("[data-psub]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.psub;
        if (r.subjects.has(val) && r.subjects.size > 1) r.subjects.delete(val);
        else r.subjects.add(val);
        renderCompactRefCard();
      });
    });
    box.querySelectorAll("[data-pbor]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.pbor;
        if (r.borrows.has(val) && r.borrows.size > 1) r.borrows.delete(val);
        else r.borrows.add(val);
        renderCompactRefCard();
      });
    });
    box.querySelectorAll("[data-pact]").forEach((btn) => {
      btn.addEventListener("click", () => {
        r.action = btn.dataset.pact;
        renderCompactRefCard();
      });
    });
    box.querySelector("#dcLockAssetBtn")?.addEventListener("click", () => {
      r.lockAsset = !r.lockAsset;
      renderCompactRefCard();
    });
    box.querySelector("#dcLockTransBtn")?.addEventListener("click", () => {
      r.lockTrans = !r.lockTrans;
      renderCompactRefCard();
    });
  }

  function render() {
    mountUiShell();
    const b = bridge();
    if (!b || !b.state?.draft) return;
    if (b.state.currentDramaId) {
      syncDiscussFromServer(b.state.currentDramaId);
    }
    const { v, shots } = getActiveVideoAndShots();
    syncFollowPlayhead(false);

    // 1. 范围切换按钮
    document.querySelectorAll("#directorChatRoot [data-dcs]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.dcs === dc.scopeMode);
    });

    const target = buildTargetDescriptor();
    const pillEl = document.getElementById("dcTargetPill");
    if (pillEl) {
      pillEl.textContent = target.label;
      pillEl.className = `dc-target-pill${target.pillTone ? ` ${target.pillTone}` : ""}`;
    }

    // 1.5 整集动作下拉条（仅在 🎬 整集 模式显示）
    const epBar = document.getElementById("dcEpisodeBar");
    const epSel = document.getElementById("dcEpisodeSelect");
    const docVids = b.getDocVideos?.() || [];
    if (epBar && epSel) {
      epBar.classList.toggle("hidden", dc.scopeMode !== "episode");
      if (dc.scopeMode === "episode") {
        const pad2 = (n) => String(n).padStart(2, "0");
        const curSegN = Number(v?.segNum || 1);
        const opts = [
          { val: "review_all", label: "🌐 整集审校（不插段，统调节奏/查伏笔）" },
          { val: "insert_before_1", label: "➕ 插在第01段前（加楔子 / 新开头）" },
          ...docVids.slice(0, Math.max(0, docVids.length - 1)).map((seg) => {
            const n = Number(seg.segNum || 1);
            return {
              val: `insert_after_${n}`,
              label: `➕ 插在第${pad2(n)}段后（变成新第${pad2(n + 1)}段）`,
            };
          }),
          { val: "append_end", label: `➕ 追加到本集末尾（新第${pad2((docVids.length || 1) + 1)}段）` },
          { val: "delete_current", label: `🗑️ 删除当前段（第${pad2(curSegN)}段）` },
          { val: "cover", label: "🖼️ 生成本集封面 / 新建资产母图" },
        ];
        if (!opts.some((o) => o.val === dc.episodeAction)) dc.episodeAction = "review_all";
        epSel.innerHTML = opts
          .map((o) => `<option value="${esc(o.val)}"${o.val === dc.episodeAction ? " selected" : ""}>${esc(o.label)}</option>`)
          .join("");
      }
    }

    // 2. 镜头胶囊条（支持多选 + 标出已挂参考图的镜头）+ 单镜迷你意图条
    const shotPillsEl = document.getElementById("dcShotPills");
    const intentRowEl = document.getElementById("dcIntentRow");
    const docVidSet = new Set(docVids.map((x) => x.id));
    const allAnns = (b.state.draft.annotations || []).filter((a) => !docVidSet.size || docVidSet.has(a.videoId));
    const segAnns = v ? allAnns.filter((a) => a.videoId === v.id || a.scopeMode === "episode" || a.scopeMode === "auto") : allAnns;
    const isPending = (a) =>
      b.isAnnotationPendingForAi
        ? b.isAnnotationPendingForAi(a)
        : a.aiResponse
        ? a.aiResponse.status === "rejected"
        : a.aiStatus !== "processing";
    const readyAnns = allAnns.filter(isPending);

    if (shotPillsEl) {
      shotPillsEl.classList.toggle("hidden", dc.scopeMode !== "shots");
      const refShotSet = new Set();
      segAnns.forEach((a) => {
        if (!a.attachedRef) return;
        const nos = Array.isArray(a.shotNos) && a.shotNos.length ? a.shotNos : a.shotNo ? [a.shotNo] : [];
        nos.forEach((n) => refShotSet.add(Number(n)));
      });
      shotPillsEl.innerHTML = shots
        .map((s) => {
          const n = Number(s.shotNo);
          const on = dc.selectedShots.has(n);
          const hasRef = refShotSet.has(n);
          const hasVfx = window.ReviewVfxUtils ? window.ReviewVfxUtils.hasRealVfx(s.vfx) : false;
          const vfxTip = hasVfx ? ` · ✨特效：${s.vfx}` : " · ○无特效";
          return `<button class="dc-shot-pill ${on ? "active" : ""} ${hasRef ? "has-ref" : ""}" data-dc-shot="${n}" title="点击单选/多选镜${n}（${s.duration}s）${esc(vfxTip)}">镜${n}${hasVfx ? "✨" : ""}${hasRef ? "📌" : ""}</button>`;
        })
        .join("");
      shotPillsEl.querySelectorAll("[data-dc-shot]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const n = Number(btn.dataset.dcShot);
          dc.manualShotPick = true;
          if (dc.selectedShots.has(n) && dc.selectedShots.size > 1) dc.selectedShots.delete(n);
          else dc.selectedShots.add(n);
          const idx = shots.findIndex((x) => Number(x.shotNo) === n);
          if (idx >= 0) b.jumpToShotIndex?.(idx);
          render();
        });
      });
    }
    if (intentRowEl) {
      intentRowEl.classList.toggle("hidden", dc.scopeMode !== "shots");
      const multiSelected = dc.selectedShots.size > 1;
      if (multiSelected && (dc.shotIntent === "insert_before" || dc.shotIntent === "insert_after")) {
        dc.shotIntent = "edit_split";
      }
      intentRowEl.querySelectorAll("[data-dc-intent]").forEach((btn) => {
        const k = btn.dataset.dcIntent;
        const hideForMulti = multiSelected && (k === "insert_before" || k === "insert_after");
        btn.classList.toggle("hidden", hideForMulti);
        btn.classList.toggle("active", k === dc.shotIntent);
      });
    }

    // 3. I/O 划段状态条
    const ioBar = document.getElementById("dcIoBar");
    const ioTxt = document.getElementById("dcIoText");
    if (ioBar && ioTxt) {
      ioBar.classList.toggle("hidden", dc.scopeMode !== "io");
      const r = b.state.tlRange || {};
      if (r.inSec != null && r.outSec != null && Math.abs(r.outSec - r.inSec) >= 0.2) {
        ioTxt.textContent = `已划区间：${b.fmtSec(Math.min(r.inSec, r.outSec))} ~ ${b.fmtSec(Math.max(r.inSec, r.outSec))}`;
      } else {
        ioTxt.textContent = "在时间线按 I 设起点、按 O（或 Q）设终点，自动同步到这里";
      }
    }

    // 4. 计数条 + 同步已落盘分割线 + 同步按钮状态
    syncApprovedDivider(v, allAnns);
    document.querySelectorAll("#directorChatRoot [data-dcv]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.dcv === dc.viewFilter);
    });
    const segCntEl = document.getElementById("dcSegCnt");
    const allCntEl = document.getElementById("dcAllCnt");
    const readyCntEl = document.getElementById("dcReadyCnt");
    const sendBtnEl = document.getElementById("dcSendAiNowBtn");
    const batchApproveBtnEl = document.getElementById("dcBatchApproveBtn");
    const pendingApproveCntEl = document.getElementById("dcPendingApproveCnt");
    const pendingApproveAnns = allAnns.filter((a) => a.aiResponse && a.aiResponse.status === "proposed");
    if (segCntEl) segCntEl.textContent = String(segAnns.length);
    if (allCntEl) allCntEl.textContent = String(allAnns.length);
    if (readyCntEl) readyCntEl.textContent = String(readyAnns.length);
    if (batchApproveBtnEl) {
      batchApproveBtnEl.classList.toggle("hidden", pendingApproveAnns.length === 0);
      if (pendingApproveCntEl) pendingApproveCntEl.textContent = String(pendingApproveAnns.length);
      else if (pendingApproveAnns.length > 0 && !batchApproveBtnEl.disabled) {
        batchApproveBtnEl.innerHTML = `✅ 一键落盘 (<span id="dcPendingApproveCnt">${pendingApproveAnns.length}</span>)`;
      }
    }
    if (sendBtnEl) {
      sendBtnEl.classList.toggle("is-zero", readyAnns.length === 0);
      sendBtnEl.title = readyAnns.length
        ? `仅发送这 ${readyAnns.length} 条新指令给 Antigravity 满血专窗（已改/已拍板的不会重复发送）`
        : "当前暂无新指令待发送（之前已改/已拍板的不计入，新口述一条会从 1 开始计）";
    }

    const isDiscuss = dc.viewFilter === "discuss";
    const dcInputEl = document.getElementById("dcInput");
    const discussBar = document.getElementById("dcDiscussActionBar");
    const discussBarInfo = document.getElementById("dcDiscussBarInfo");
    const sumBtn = document.getElementById("dcSummarizeBtn");
    const activeDiscussMsgs = v ? getActiveDiscussMessages(v) : [];

    updateEngineBarUi();
    if (dcInputEl) {
      dcInputEl.placeholder = isDiscuss
        ? "💬 直接口述或打字聊怎么改（glm-5.3 秒回 · 秒改用 glm-5.4）…"
        : dc.editEngine === "zhipu"
        ? "⚡ 智谱秒改模式：直接说改哪镜（如「镜9台词改为…」），发送即直连智谱…"
        : "🧠 CLI 改稿模式：直接口述或打字说怎么改（可拖入参考图或参考影片 .mp4/.mov）…";
    }
    if (discussBar) {
      discussBar.classList.toggle("hidden", !isDiscuss);
      const hasMsgs = activeDiscussMsgs.length > 0;
      const auditBtn = document.getElementById("dcAuditSegBtn");
      const clearBtn = document.getElementById("dcClearDiscussBtn");
      if (auditBtn) auditBtn.disabled = dc.discussStreaming || dc.discussSummarizing;
      if (clearBtn) clearBtn.classList.toggle("hidden", !hasMsgs);
      if (discussBarInfo) {
        const curPlayShot = shots[b.state.reelShotIdx] || null;
        discussBarInfo.textContent = hasMsgs
          ? `${Math.ceil(activeDiscussMsgs.length / 2)}轮 · ${curPlayShot ? `镜${curPlayShot.shotNo}` : "整段"}`
          : "";
      }
      if (sumBtn) {
        sumBtn.classList.toggle("hidden", !hasMsgs);
        sumBtn.disabled = dc.discussSummarizing || dc.discussStreaming;
        sumBtn.textContent = dc.discussSummarizing ? "⏳ 整理中…" : "📝 整理修改单";
      }
    }

    // 5. 渲染消息流（讨论区 vs 改稿流）
    const stream = document.getElementById("dcMsgStream");
    const videoById = new Map((b.state.drama?.videos || []).map((x) => [x.id, x]));
    const visibleList = dc.viewFilter === "all" ? allAnns : segAnns;

    if (stream && isDiscuss) {
      const msgs = v ? getDiscussMessages(v) : [];
      const curKey = v ? getDiscussKey(v) : "";
      const plan = dc.discussPlan && dc.discussPlan.segKey === curKey ? dc.discussPlan : null;

      if (!msgs.length && !plan) {
        const curPlayShot = shots[b.state.reelShotIdx] || null;
        stream.innerHTML = `<div class="dc-empty">
          <strong>💬 轻量讨论区 · glm-5.3 秒回（秒改走 glm-5.4 · 不改稿不落盘）</strong><br/>
          ① 自动同步 <strong>上一集回顾 + 本集梗概 + 本段分镜与时间线秒数</strong>（当前正看：${esc(v?.title || "当前段")}${curPlayShot ? ` · 镜${curPlayShot.shotNo}` : ""}）<br/>
          ② 直接按 <strong>🎤 口述</strong> 或打字聊改法，绝不强行为了改而改<br/>
          ③ 聊定后点下方 <strong>📝 整理修改单</strong>，确认后一键派发给对应位置执行
        </div>`;
      } else {
        const msgHtml = msgs
          .map((m) => {
            if (m.role === "divider") {
              return `<div class="dc-discuss-divider">${esc(m.content || "以上已落盘，开始新一轮讨论")}</div>`;
            }
            if (m.role === "user") {
              return `<div class="dc-discuss-bubble is-user">
                <div class="dc-discuss-hd">
                  <span>导演</span>
                  ${m.shotHint ? `<span class="dc-discuss-tag">正看：${esc(m.shotHint)}</span>` : ""}
                </div>
                <div class="dc-discuss-body">${esc(m.content)}</div>
              </div>`;
            }
            const metaTxt = m.ttftMs != null
              ? `${m.model || "glm-5.3"} · ${(m.ttftMs / 1000).toFixed(2)}s`
              : m.model || "glm-5.3";
            const createdMs = Date.parse(m.createdAt || "") || 0;
            const isLiveStreaming = Boolean(m.streaming) && (!createdMs || Date.now() - createdMs < 90000);
            return `<div class="dc-discuss-bubble is-assistant">
              <div class="dc-discuss-hd">
                <span class="dc-discuss-tag">🤖 讨论助手</span>
                <div style="display:flex;align-items:center;gap:6px;">
                  <span data-discuss-meta="${esc(m.id)}">${esc(metaTxt)}</span>
                  ${!isLiveStreaming ? `<button class="btn btn-xs btn-ghost" style="padding:0 5px;font-size:10px;" data-copy-discuss="${esc(m.id)}" title="一键复制这条建议">📋</button>` : ""}
                </div>
              </div>
              <div class="dc-discuss-body${isLiveStreaming ? " is-streaming" : ""}" data-discuss-body="${esc(m.id)}">${esc(m.content || (isLiveStreaming ? "思考中…" : ""))}</div>
            </div>`;
          })
          .join("");

        const planHtml = plan
          ? `<div class="dc-plan-card" id="dcDiscussPlanCard">
              <div class="dc-plan-hd">
                <span>📝 本轮待办单（${plan.items.length}项 · 不合适直接点 ✕ 叉掉）</span>
                <button class="btn btn-xs btn-ghost" id="dcClosePlanBtn" style="padding:1px 5px;" title="关闭整张待办单">✕</button>
              </div>
              ${plan.summary ? `<div class="dc-plan-summary">${esc(plan.summary)}</div>` : ""}
              ${plan.items
                .map(
                  (it, idx) => `<div class="dc-plan-item">
                    <div class="dc-plan-item-main">
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                        <span class="dc-plan-coord" data-plan-jump="${idx}" style="cursor:pointer;" title="点击跳到对应段落/镜头复核">🎯 ${esc(it.coordLabel)}</span>
                        <div style="display:flex;align-items:center;gap:4px;">
                          <button class="dc-lane-pill ${it.lane === "fast" ? "is-fast" : "is-cli"}" data-plan-lane="${idx}" title="${esc(it.laneReason ? `${it.laneReason}（点击可手动切换快/慢车道）` : "点击可手动切换 ⚡秒改 / 🧠CLI")}">${it.lane === "fast" ? "⚡ 秒改" : "🧠 CLI"}</button>
                          <button class="btn btn-xs btn-ghost" data-plan-del="${idx}" style="padding:0 5px;font-size:11px;line-height:1.2;" title="不要这条，直接叉掉">✕</button>
                        </div>
                      </div>
                      <div class="dc-plan-text" contenteditable="true" data-plan-edit="${idx}" title="点击可直接微调文字">${esc(it.instruction)}</div>
                    </div>
                  </div>`
                )
                .join("")}
              <div class="dc-plan-actions" style="flex-wrap:wrap;gap:6px;align-items:center;">
                <label class="dc-auto-approve-lbl" title="勾选后，⚡秒改（glm-5.4）生成完会自动先打版本快照并直接写入正式分镜，免二次点拍板（仍保留单条撤销与版本回滚）">
                  <input type="checkbox" id="dcAutoApproveFastChk" ${dc.autoApproveFast ? "checked" : ""} />
                  <span>⚡ 秒改完自动落盘</span>
                </label>
                <div style="display:flex;gap:6px;margin-left:auto;">
                  <button class="btn btn-xs btn-ghost" id="dcStagePlanOnlyBtn" title="仅写入待改流，暂不立刻触发 CLI">📋 仅入待改流</button>
                  <button class="btn btn-xs btn-success" id="dcDispatchPlanBtn" title="按硬坐标精准派发执行修改">⚡ 发送到对应位置执行</button>
                </div>
              </div>
            </div>`
          : "";

        stream.innerHTML = msgHtml + planHtml;
        stream.scrollTop = stream.scrollHeight;

        stream.querySelectorAll("[data-copy-discuss]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const targetMsg = msgs.find((x) => x.id === btn.dataset.copyDiscuss);
            if (!targetMsg) return;
            try {
              await navigator.clipboard.writeText(targetMsg.content || "");
              toast("✅ 已复制讨论建议");
            } catch {
              toast("复制失败，请手动选中");
            }
          });
        });

        if (plan) {
          stream.querySelector("#dcAutoApproveFastChk")?.addEventListener("change", (e) => {
            dc.autoApproveFast = Boolean(e.target.checked);
            try {
              localStorage.setItem("myw_dc_auto_approve_fast_v1", dc.autoApproveFast ? "1" : "0");
            } catch {}
          });
          stream.querySelector("#dcClosePlanBtn")?.addEventListener("click", () => {
            dc.discussPlan = null;
            render();
          });
          stream.querySelectorAll("[data-plan-lane]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const it = plan.items[Number(btn.dataset.planLane)];
              if (!it) return;
              it.lane = it.lane === "fast" ? "cli" : "fast";
              it.laneReason = it.lane === "fast" ? "导演手动切为⚡秒改快车道" : "导演手动切为🧠CLI满血通道";
              render();
            });
          });
          stream.querySelectorAll("[data-plan-del]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const i = Number(btn.dataset.planDel);
              plan.items.splice(i, 1);
              if (!plan.items.length) dc.discussPlan = null;
              render();
            });
          });
          stream.querySelectorAll("[data-plan-jump]").forEach((el) => {
            el.addEventListener("click", () => {
              const it = plan.items[Number(el.dataset.planJump)];
              if (!it) return;
              const targetVid = (b.getDocVideos?.() || []).find((seg) => Number(seg.segNum) === Number(it.segNum));
              if (targetVid && targetVid.id !== b.state.currentVideoId) {
                b.selectSegment?.(targetVid.id);
              }
              if (Array.isArray(it.shotNos) && it.shotNos.length) {
                const curV = b.getCurrentVideo?.();
                const idx = (b.getEffectiveShots?.(curV) || []).findIndex((x) => Number(x.shotNo) === Number(it.shotNos[0]));
                if (idx >= 0) b.jumpToShotIndex?.(idx);
              }
            });
          });
          stream.querySelectorAll("[data-plan-edit]").forEach((el) => {
            el.addEventListener("keydown", (e) => e.stopPropagation());
            el.addEventListener("blur", () => {
              const i = Number(el.dataset.planEdit);
              if (plan.items[i]) plan.items[i].instruction = el.textContent.trim();
            });
          });
          stream.querySelector("#dcStagePlanOnlyBtn")?.addEventListener("click", () => dispatchDiscussPlan(false));
          stream.querySelector("#dcDispatchPlanBtn")?.addEventListener("click", () => dispatchDiscussPlan(true));
        }
      }
      renderCompactRefCard();
      renderMicState();
      return;
    }

    if (stream) {
      if (!visibleList.length) {
        stream.innerHTML = `<div class="dc-empty">
          <strong>看完直接口述 · AI 自主定位并先亮判断书</strong><br/>
          ① 默认 <strong>✨直说</strong>：不用选镜、不用管焦点，想到哪说到哪（偶尔想强锁再点右方 整集/整段/选镜/划段）<br/>
          ② 点 <strong>🎤 口述</strong> 或拖入 <strong>参考图 / 参考影片(.mp4/.mov)</strong><br/>
          ③ AI 会先在对比弹窗置顶汇报 <strong>「🤖 我的自动判断」</strong>，你点拍板才真正落盘
        </div>`;
      } else {
        stream.innerHTML = visibleList
          .map((a) => {
            const vidObj = videoById.get(a.videoId);
            const fallbackLabel = `${vidObj ? vidObj.title : "当前段"}${a.shotNo ? ` · 镜${a.shotNo}` : " · 整段"}`;
            const tLabel = a.targetLabel || `🎯 ${fallbackLabel}`;
            const st = b.getAnnDisplayStatus ? b.getAnnDisplayStatus(a) : { cls: "pending", label: "⚪ 待发送" };
            const ref = a.attachedRef || null;
            const thumb = ref?.localThumbUrl ? withWs(ref.localThumbUrl) : "";
            const isEditable = !a.aiResponse && a.aiStatus !== "processing";

            const ai = a.aiResponse || null;
            const variants = Array.isArray(ai?.variants) && ai.variants.length >= 2 ? ai.variants : null;
            const splitInfo = ai?.splitShot?.shots?.length >= 2 ? ai.splitShot : null;
            const shotOpsList = Array.isArray(ai?.shotOps) && ai.shotOps.length ? ai.shotOps : null;
            const insSeg = ai?.insertSegment?.shots?.length ? ai.insertSegment : null;
            const repSegs = Array.isArray(ai?.replaceSegments?.segments) && ai.replaceSegments.segments.length ? ai.replaceSegments : null;
            const delSeg = ai?.deleteSegment?.targetSegNum ? ai.deleteSegment : null;
            const multiNos = variants
              ? variants.map((vr, i) => `${i === 0 ? "🅰️" : "🅱️"}${vr.label || `方案${i + 1}`}`)
              : repSegs
              ? [
                  `🟣 多段重排（原第${String(repSegs.replaceFromSegNum || 1).padStart(2, "0")}~${String(repSegs.replaceToSegNum || repSegs.replaceFromSegNum || 1).padStart(2, "0")}段→${repSegs.segments.length}段）`,
                ]
              : insSeg
              ? [`🟣 插入新第${String(insSeg.insertAtSegNum || 1).padStart(2, "0")}段（${insSeg.shots.length}镜）`]
              : delSeg
              ? [`🔴 删除第${String(delSeg.targetSegNum).padStart(2, "0")}段`]
              : shotOpsList
              ? shotOpsList.map((op) =>
                  op.op === "insert"
                    ? `🟢+${op.position === "before" ? `镜${op.anchorShotNo || 1}前` : `镜${op.anchorShotNo || 1}后`}插镜`
                    : op.op === "delete"
                    ? `🔴删镜${op.shotNo}`
                    : op.op === "split"
                    ? `🟡拆镜${op.shotNo}`
                    : `🔵改镜${op.shotNo}`
                )
              : splitInfo
              ? [`✂️ 原镜${splitInfo.targetShotNo}拆为${splitInfo.shots.length}镜`]
              : Array.isArray(ai?.multiShotChanges)
              ? ai.multiShotChanges.map((m) => `镜${m.shotNo}`).filter(Boolean)
              : [];
            const qaWarns = Array.isArray(ai?.qualityWarnings) ? ai.qualityWarnings : [];
            const cc = ai?.continuityCheck || null;
            const ccTag = cc
              ? cc.status === "conflict"
                ? "🔴 连戏预警"
                : cc.status === "ripple_adapt"
                ? "🟡 已联动邻段"
                : "🟢 连戏通过"
              : "";
            const collectAiVfxNotes = (resp) => {
              if (!resp) return [];
              const hasV = (t) => (window.ReviewVfxUtils ? window.ReviewVfxUtils.hasRealVfx(t) : Boolean(t && !/^无/.test(String(t).trim())));
              const found = [];
              const push = (lbl, v) => { if (hasV(v)) found.push(`${lbl}：${String(v).trim()}`); };
              const src = (Array.isArray(resp.variants) && resp.variants.length)
                ? (resp.variants[Number(resp.selectedVariantIdx ?? resp.recommendedIdx ?? 0)] || resp.variants[0])
                : resp;
              if (src?.proposedChanges?.vfx) push("本镜", src.proposedChanges.vfx);
              if (Array.isArray(src?.multiShotChanges)) {
                src.multiShotChanges.forEach((m) => push(`镜${m.shotNo}`, m.vfx));
              }
              if (Array.isArray(src?.shotOps)) {
                src.shotOps.forEach((op) => {
                  if (op.op === "update" && op.vfx) push(`镜${op.shotNo}`, op.vfx);
                  if (op.op === "insert" && op.shot?.vfx) push("新增镜", op.shot.vfx);
                  if (op.op === "split" && Array.isArray(op.shots)) op.shots.forEach((s, i) => push(`拆镜${i + 1}`, s.vfx));
                });
              }
              if (Array.isArray(src?.splitShot?.shots)) {
                src.splitShot.shots.forEach((s, i) => push(`拆镜${i + 1}`, s.vfx));
              }
              if (Array.isArray(src?.insertSegment?.shots)) {
                src.insertSegment.shots.forEach((s, i) => push(`新段镜${i + 1}`, s.vfx));
              }
              if (Array.isArray(src?.replaceSegments?.segments)) {
                src.replaceSegments.segments.forEach((seg, si) =>
                  (seg.shots || []).forEach((s, i) => push(`新段${si + 1}镜${i + 1}`, s.vfx))
                );
              }
              return found;
            };
            const aiVfxList = collectAiVfxNotes(ai);
            const aiVfxHtml = ai
              ? aiVfxList.length
                ? `<div class="dc-ai-reply-txt" style="color:#e9d5ff;background:rgba(168,85,247,0.16);border:1px solid rgba(192,132,252,0.42);border-radius:5px;padding:4px 6px;"><strong>✨ 含特效设计（${aiVfxList.length}处）：</strong>${esc(aiVfxList.slice(0, 2).join(" ｜ "))}${aiVfxList.length > 2 ? ` 等${aiVfxList.length}处` : ""}</div>`
                : `<div class="dc-ai-reply-txt" style="color:var(--text-muted);font-size:11px;">○ 特效设计：本方案未新增/改动特效</div>`
              : "";

            const settledCls = ai?.status === "approved" || ai?.status === "reverted" ? " dc-settled" : "";
            const isAuditFix = a.auditKind === "fix" || (Array.isArray(a.tags) && a.tags.some((t) => String(t).includes("总检必改")));
            const isAuditUpgrade = a.auditKind === "upgrade" || (Array.isArray(a.tags) && a.tags.some((t) => String(t).includes("总检升级")));
            const auditBadgeHtml = isAuditFix
              ? `<span class="dc-safe-badge" style="background:rgba(239,68,68,0.22);color:#fca5a5;border:1px solid rgba(248,113,113,0.45);">🔴 总检必改</span>`
              : isAuditUpgrade
              ? `<span class="dc-safe-badge" style="background:rgba(168,85,247,0.22);color:#e9d5ff;border:1px solid rgba(192,132,252,0.45);">✨ 可选升级</span>`
              : "";
            const auditBorderStyle = isAuditFix
              ? ' style="border-left:3px solid #ef4444;"'
              : isAuditUpgrade
              ? ' style="border-left:3px solid #a855f7;"'
              : "";
            return `<div class="dc-msg${settledCls}" data-ann-id="${esc(a.id)}"${auditBorderStyle}>
              <div class="dc-msg-hd">
                <span class="dc-msg-target" data-jump-ann="${esc(a.id)}" title="点击跳回对应段落/镜头">${esc(tLabel)}</span>
                <div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">
                  ${auditBadgeHtml}
                  <span class="status-pill ${esc(st.cls)}">${st.spinning ? `<span class="spinner-dot"></span>` : ""}${esc(st.label)}</span>
                </div>
              </div>
              <div class="dc-msg-text" contenteditable="${isEditable ? "true" : "false"}" data-edit-ann="${esc(a.id)}" title="${isEditable ? "点击文字可直接修改错别字" : ""}">${esc(a.note || "（见附图）")}</div>
              ${a.frameUrl ? `<img class="ann-thumb" src="${esc(withWs(a.frameUrl))}" alt="涂鸦帧" style="max-height:110px;object-fit:cover;border-radius:5px;" />` : ""}
              ${
                ref
                  ? ref.kind === "video"
                    ? `<div class="dc-msg-ref dc-msg-vid-ref" data-vid-url="${esc(ref.localVideoUrl || "")}" data-vid-title="${esc(ref.title || "参考影片")}" style="cursor:pointer;" title="点击播放参考影片">
                        ${thumb ? `<img src="${esc(thumb)}" alt="" />` : `<span class="dc-video-badge">🎬</span>`}
                        <div class="dc-msg-ref-info">
                          <div class="dc-msg-ref-title">🎬 ${esc(ref.title)}${ref.durationSec ? ` · ${ref.durationSec}s` : ""}</div>
                          <div class="dc-msg-ref-meta" style="color:var(--accent-text);">▶ 点击预览 · AI 将直接观片吸收运镜与节奏</div>
                        </div>
                      </div>`
                    : `<div class="dc-msg-ref">
                        ${thumb ? `<img src="${esc(thumb)}" alt="" />` : ""}
                        <div class="dc-msg-ref-info">
                          <div class="dc-msg-ref-title">${esc(ref.title)} ${ref.localDepthUrl ? "· ✓Depth" : ""}</div>
                          <div class="dc-msg-ref-meta">用在：${esc((ref.subjects || []).join("+"))} ｜ 借：${esc((ref.borrows || []).map((x) => x.replace(/^[^\s]+\s*/, "")).join("+"))}</div>
                          <div class="dc-msg-ref-meta" style="color:var(--accent-text);">→ ${esc(ref.actionLabel || "改分镜提示词")}</div>
                        </div>
                      </div>`
                  : ""
              }
              ${
                ai
                  ? `<div class="dc-ai-reply">
                      <div class="dc-ai-reply-hd">
                        <span>${st.engine === "zhipu" ? "⚡ 智谱方案" : "🧠 CLI 方案"}${multiNos.length ? `（${esc(multiNos.join(" / "))}）` : ""}</span>
                        ${ccTag ? `<span class="dc-safe-badge">${esc(ccTag)}</span>` : ""}
                        ${qaWarns.length ? `<span class="dc-safe-badge" style="background:rgba(245,158,11,0.22);color:#fcd34d;" title="${esc(qaWarns.join("；"))}">⚠️ 质检${qaWarns.length}项</span>` : ""}
                      </div>
                      ${
                        ai.autoJudgment?.chosenAction
                          ? `<div class="dc-ai-reply-txt" style="color:#fde68a;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.32);border-radius:5px;padding:4px 6px;"><strong>🤖 自动判断：</strong>${esc(ai.autoJudgment.chosenAction)}${ai.autoJudgment.detectedTarget ? `（${esc(ai.autoJudgment.detectedTarget)}）` : ""}${ai.autoJudgment.rippleCheck ? `<br><span style="color:#cbd5e1;">🔗 前后衔接：${esc(ai.autoJudgment.rippleCheck)}</span>` : ""}</div>`
                          : ""
                      }
                      ${ai.understoodIntent ? `<div class="dc-ai-reply-txt"><strong>理解：</strong>${esc(ai.understoodIntent)}</div>` : ""}
                      ${aiVfxHtml}
                      ${
                        variants
                          ? `<div class="dc-ai-reply-txt" style="color:#fde68a;"><strong>🔀 双版差异：</strong>${variants.map((vr, i) => `${i === 0 ? "🅰️" : "🅱️"}${esc(vr.label || `方案${i + 1}`)}（${esc(vr.diffSummary || "独立方案")}）`).join(" ｜ ")}</div>`
                          : ai.howToRealize
                          ? `<div class="dc-ai-reply-txt"><strong>改法：</strong>${esc(ai.howToRealize)}</div>`
                          : ""
                      }
                    </div>`
                  : ""
              }
              <div class="dc-msg-ft">
                ${
                  ref?.lockAsset
                    ? `<span class="dc-safe-badge">🛡️ 防穿帮${ref.lockTrans ? " + 查前后镜" : ""}</span>`
                    : `<span style="color:${ai?.status === "approved" && ai?.autoApplied ? "#38bdf8" : "var(--text-muted)"};">${ai ? (ai.status === "approved" ? (ai.dismissedAsMerged ? "✓ 已合并关闭（不再重复发AI）" : ai.autoApplied ? "⚡ AI已自动落盘（没问题不用管，不满意点右侧回滚）" : "✅ 已拍板落盘（不再重复发AI）") : ai.status === "reverted" ? "不变 · 已保留改前原版（不再算待验）" : "点击右侧对比并拍板落盘") : ref ? "新建/封面模式" : "可拖参考图到此气泡追加"}</span>`
                }
                <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
                  ${!ai && a.wantTwoVariants ? `<span class="dc-safe-badge" style="background:rgba(139,92,246,0.22);color:#ddd6fe;">🔀 2版PK</span>` : ""}
                  ${
                    ai && ai.status !== "approved" && ai.status !== "reverted" && !variants
                      ? `<button class="btn btn-xs btn-success" data-dc-approve="${esc(a.id)}">✅ 拍板落盘</button>
                         <button class="btn btn-xs btn-ghost" data-dc-keep-orig="${esc(a.id)}" title="不采纳 AI 改法，保持原版不变（不再算待验）">不变</button>
                         <button class="btn btn-xs btn-ghost" data-dc-dismiss="${esc(a.id)}" title="若本条改法已被同段另一条拍板方案涵盖，点此直接归并关闭（不覆写磁盘）">✓ 已合并</button>`
                      : ""
                  }
                  ${
                    ai && ai.status === "reverted" && !variants
                      ? `<button class="btn btn-xs btn-ghost" data-dc-approve="${esc(a.id)}" title="重新应用该 AI 方案并拍板落盘">↻ 重新拍板</button>`
                      : ""
                  }
                  ${
                    ai && ai.status === "approved"
                      ? `<button class="btn btn-xs btn-warn-ghost" data-dc-undo-approve="${esc(a.id)}" title="${ai.dismissedAsMerged ? "撤销已合并状态" : "回滚恢复改前原版并同步磁盘"}">${ai.dismissedAsMerged ? "↩ 撤销合并" : ai.autoApplied ? "↩ 回滚原版" : "↩ 改回不变"}</button>`
                      : ""
                  }
                  ${
                    ai
                      ? `<button class="btn btn-xs btn-accent" data-dc-cmp="${esc(a.id)}">${variants && ai.status !== "approved" ? "🔀 选版对比并拍板" : "🔀 原/新版对比"}</button>`
                      : `<button class="btn btn-xs btn-ghost" data-dc-del="${esc(a.id)}">↩ 撤回</button>`
                  }
                </div>
              </div>
            </div>`;
          })
          .join("");
        stream.scrollTop = stream.scrollHeight;

        // 绑定气泡内交互：原地改错字、点击跳镜、撤回、对比、拍板、拖图追加
        stream.querySelectorAll("[data-edit-ann]").forEach((el) => {
          el.addEventListener("keydown", (e) => e.stopPropagation());
          el.addEventListener("blur", () => {
            const ann = (b.state.draft.annotations || []).find((x) => x.id === el.dataset.editAnn);
            if (ann) {
              const next = el.textContent.trim();
              if (next !== ann.note) {
                ann.note = next;
                b.scheduleSave();
              }
            }
          });
        });

        stream.querySelectorAll("[data-jump-ann]").forEach((el) => {
          el.addEventListener("click", () => {
            const ann = (b.state.draft.annotations || []).find((x) => x.id === el.dataset.jumpAnn);
            if (!ann) return;
            if (ann.videoId && ann.videoId !== b.state.currentVideoId) {
              b.selectSegment?.(ann.videoId);
            }
            if (ann.shotNo) {
              const curV = b.getCurrentVideo?.();
              const idx = (b.getEffectiveShots?.(curV) || []).findIndex((x) => Number(x.shotNo) === Number(ann.shotNo));
              if (idx >= 0) b.jumpToShotIndex?.(idx);
            }
          });
        });

        stream.querySelectorAll("[data-dc-del]").forEach((btn) => {
          btn.addEventListener("click", () => {
            b.state.draft.annotations = (b.state.draft.annotations || []).filter((x) => x.id !== btn.dataset.dcDel);
            b.scheduleSave();
            b.renderTimelineShots?.(b.getCurrentVideo?.());
            b.renderTimelineMarkers?.(b.getCurrentVideo?.());
            b.renderSegmentBar?.();
            b.updateGlobalCounts?.();
            render();
            toast("已撤回该条修改");
          });
        });

        stream.querySelectorAll(".dc-msg-vid-ref").forEach((el) => {
          el.addEventListener("click", () => {
            if (el.dataset.vidUrl) openVideoPreviewModal(el.dataset.vidUrl, el.dataset.vidTitle || "参考影片");
          });
        });

        stream.querySelectorAll("[data-dc-cmp]").forEach((btn) => {
          btn.addEventListener("click", () => b.openCompareModal?.(btn.dataset.dcCmp));
        });

        stream.querySelectorAll("[data-dc-approve]").forEach((btn) => {
          btn.addEventListener("click", () => b.approveAnnotationAndSync?.(btn.dataset.dcApprove));
        });

        stream.querySelectorAll("[data-dc-dismiss]").forEach((btn) => {
          btn.addEventListener("click", () => b.dismissAnnotationProposal?.(btn.dataset.dcDismiss));
        });

        stream.querySelectorAll("[data-dc-undo-approve]").forEach((btn) => {
          btn.addEventListener("click", () => b.undoApprovedAnnotation?.(btn.dataset.dcUndoApprove));
        });

        stream.querySelectorAll("[data-dc-keep-orig]").forEach((btn) => {
          btn.addEventListener("click", () => b.keepAnnotationUnchanged?.(btn.dataset.dcKeepOrig));
        });

        // 悬停某条聊天/AI回填气泡时，下方 V1 时间线对应被改到的镜头立刻亮蓝框聚焦对上号！
        stream.querySelectorAll(".dc-msg[data-ann-id]").forEach((card) => {
          const highlightTouchedShots = (on) => {
            const ann = (b.state.draft.annotations || []).find((x) => x.id === card.dataset.annId);
            if (!ann) return;
            const nos = new Set();
            if (Array.isArray(ann.aiResponse?.multiShotChanges) && ann.aiResponse.multiShotChanges.length) {
              ann.aiResponse.multiShotChanges.forEach((m) => { if (m?.shotNo) nos.add(Number(m.shotNo)); });
            } else if (Array.isArray(ann.shotNos) && ann.shotNos.length) {
              ann.shotNos.forEach((n) => nos.add(Number(n)));
            } else if (ann.shotNo) {
              nos.add(Number(ann.shotNo));
            }
            document.querySelectorAll("#shotBlocksLayer .shot-block[data-shotno]").forEach((blk) => {
              if (nos.has(Number(blk.dataset.shotno))) {
                blk.classList.toggle("shot-hover-focus", on);
              } else if (!on) {
                blk.classList.remove("shot-hover-focus");
              }
            });
          };
          card.addEventListener("mouseenter", () => highlightTouchedShots(true));
          card.addEventListener("mouseleave", () => highlightTouchedShots(false));
        });

        // 直接把参考图拖到某条已发出的气泡上追加绑定！
        stream.querySelectorAll(".dc-msg[data-ann-id]").forEach((card) => {
          card.addEventListener("dragover", (e) => {
            e.preventDefault();
            e.stopPropagation();
            card.classList.add("dc-msg-drop");
          });
          card.addEventListener("dragleave", () => card.classList.remove("dc-msg-drop"));
          card.addEventListener("drop", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            card.classList.remove("dc-msg-drop");
            const annId = card.dataset.annId;
            const ftRaw = e.dataTransfer?.getData("application/x-framethrower-ref");
            if (ftRaw) {
              try {
                appendReferenceToMessage(annId, JSON.parse(ftRaw));
                return;
              } catch {}
            }
            const file = [...(e.dataTransfer?.files || [])].find((f) => isImageFile(f) || isVideoFile(f));
            if (file) {
              try {
                const ref = await uploadDroppedLocalFile(file);
                appendReferenceToMessage(annId, ref);
              } catch (err) {
                toast("附件上传失败：" + (err?.message || err));
              }
            }
          });
        });
      }
    }

    renderCompactRefCard();
    renderMicState();
  }

  window.DirectorChat = {
    render,
    attachReference,
    onRemoteDiscussUpdated(info) {
      if (info?.clientId && info.clientId === DISCUSS_CLIENT_ID) return;
      const curDramaId = bridge()?.state?.currentDramaId || "";
      if (!curDramaId) return;
      if (info?.dramaId && info.dramaId !== curDramaId) return;
      syncDiscussFromServer(curDramaId, { forcePull: true });
    },
    syncDiscuss(dramaId, opts) {
      return syncDiscussFromServer(dramaId, opts);
    },
    getEditEngine() {
      return dc.editEngine;
    },
    setEditEngine(mode) {
      if (mode !== "auto" && mode !== "zhipu" && mode !== "cli") return dc.editEngine;
      dc.editEngine = mode;
      try {
        localStorage.setItem("myw_dc_edit_engine_v1", mode);
      } catch {}
      updateEngineBarUi();
      return dc.editEngine;
    },
    async flushPendingDraft() {
      const inp = document.getElementById("dcInput");
      if ((inp?.value || "").trim() || dc.pendingRef) {
        await sendChatMessage(null, { forceCli: true });
      }
    },
    onShotChanged(shotNo) {
      if (dc.scopeMode === "shots" && !dc.manualShotPick && shotNo) {
        dc.selectedShots = new Set([Number(shotNo)]);
      }
      render();
    },
    onIoRangeUpdated() {
      const b = bridge();
      const r = b?.state?.tlRange || {};
      if (r.inSec != null && r.outSec != null && Math.abs(r.outSec - r.inSec) >= 0.2) {
        dc.scopeMode = "io";
      }
      render();
    },
    prefillShotFix(shotNo, fixText, autoDiscuss = false) {
      dc.scopeMode = "shots";
      dc.manualShotPick = true;
      if (shotNo) dc.selectedShots = new Set([Number(shotNo)]);
      dc.viewFilter = autoDiscuss ? "discuss" : "seg";
      render();
      const inp = document.getElementById("dcInput");
      if (inp) {
        inp.value = String(fixText || "").trim();
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
      if (autoDiscuss && fixText) {
        sendDiscussMessage(String(fixText).trim());
      }
    },
  };

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !dc.discussStreaming) {
      const curDramaId = bridge()?.state?.currentDramaId || "";
      if (curDramaId) syncDiscussFromServer(curDramaId, { forcePull: true });
    }
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(render, 60));
  } else {
    setTimeout(render, 60);
  }
})();
