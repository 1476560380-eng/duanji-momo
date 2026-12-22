/* ==========================================================================
   ✨ 创作台控制器 v1.8.0（左右直通一体版）
   - 左屏：纯看片 + 达芬奇粗剪（J/K/L 变速 · 波形进度窗 · 悬停快扫 · I→P 切段 · 横向缩略图粗剪轨）
   - 右屏：左边切出的每一段自动直接落成右屏一张完整改编卡（上：你的导演要求/改法 · 下：改编后剧本）
   - 左右同源：左屏删段 / 拖排序 / 拉边微调 / ⌘Z 撤回，右屏卡片全部实时一一同步
   - 协同：实时写入 05_审片复盘/active_marks.json，直接切回 Antigravity 窗口聊走向、定剧本、出分镜
   ========================================================================== */
(() => {
  const $ = (id) => document.getElementById(id);

  const FWD_SPEEDS = [1, 2, 4, 8];
  const REV_SPEEDS = [-1, -2, -4];

  const cState = {
    initialized: false,
    active: false,
    projects: [],
    project: null,
    sourceScripts: [],
    creativeModes: [],
    lastKnownUpdatedAt: "",
    autoPollTimer: null,
    activeClipId: "",
    sourceTapeMode: false,
    loopIn: 0,
    loopOut: 15,
    loopEnabled: false,
    pendingInSec: null,
    selectedMarkId: "",
    sourceOpen: true,
    adaptNotesOpen: true,
    showCutStrip: false,
    showScriptDiff: false,
    showLockedRef: false,
    showAssetsDrawer: false,
    saveTimer: null,
    // DaVinci J/K/L shuttle & waveform & hover-scrub
    shuttleSpeed: 0,
    revRafId: null,
    revLastTs: 0,
    hudTimer: null,
    hoverScrubEnabled: true,
    isDraggingOverview: false,
    lastHoverSeekAt: 0,
    waveforms: {},
    // Rough-cut assembly playback
    assemblyPlaying: false,
    assemblyIdx: 0,
    muteRefAudio: false,
    assemblyBgmAudio: new Audio(),
    // Drag-reorder & unified multi-step Undo/Redo (syncs BOTH left track & right cards)
    dragMarkId: "",
    undoStack: [],
    redoStack: [],
    // Audition (试听剧本)
    auditioning: false,
    auditionSeq: 0,
    auditionAudio: new Audio(),
    bgmAudio: new Audio(),
    bgmUrl: "",
    bgmName: "",
  };

  function toast(msg) {
    if (typeof window.showToast === "function") window.showToast(msg);
    else console.log("[Creation]", msg);
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtSec(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = (s % 60).toFixed(1).padStart(4, "0");
    return `${String(m).padStart(2, "0")}:${r}`;
  }

  async function apiJson(url, opts = {}) {
    const resp = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${resp.status})`);
    }
    return data;
  }

  function getActiveClip() {
    const clips = cState.project?.clips || [];
    return clips.find((c) => c.id === cState.activeClipId) || clips[0] || null;
  }

  function getActiveScript() {
    const list = cState.project?.scriptVersions || [];
    return list.find((v) => v.version === cState.project.activeScriptVersion) || list[list.length - 1] || null;
  }

  function getPrevScript() {
    const list = cState.project?.scriptVersions || [];
    const cur = getActiveScript();
    if (!cur || list.length < 2) return null;
    const idx = list.findIndex((v) => v.version === cur.version);
    return idx > 0 ? list[idx - 1] : null;
  }

  function getActiveStoryboard() {
    const list = cState.project?.storyboardVersions || [];
    return list.find((v) => v.version === cState.project.activeStoryboardVersion) || list[list.length - 1] || null;
  }

  function parseSourceSegments(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return [];
    const headingRe = /^##\s+(第\s*\d+\s*段[^\n]*)/gm;
    const matches = [...text.matchAll(headingRe)];
    if (matches.length >= 1) {
      return matches.map((m, idx) => ({
        index: idx + 1,
        label: m[1].trim().replace(/\s+/g, " "),
      }));
    }
    const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    return paras.slice(0, 40).map((_, idx) => ({
      index: idx + 1,
      label: `原文第${String(idx + 1).padStart(2, "0")}段`,
    }));
  }

  function estimateSegmentSpeechSec(text) {
    const raw = String(text || "");
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let dialogueChars = 0;
    let actionLines = 0;
    for (const line of lines) {
      const qMatches = [...line.matchAll(/[“"「]([^”"」]+)[”"」]/g)];
      if (qMatches.length) {
        for (const m of qMatches) dialogueChars += m[1].replace(/[，。！？、；：…—\s]/g, "").length;
      } else if (/^[\u4e00-\u9fa5A-Za-z0-9·]{1,10}(?:（[^）]*）|\([^)]*\))?[：:]\s*(.+)$/.test(line)) {
        const m = line.match(/[：:]\s*(.+)$/);
        if (m) dialogueChars += m[1].replace(/[，。！？、；：…—\s]/g, "").length;
      } else {
        actionLines++;
      }
    }
    const speechSec = dialogueChars / 4.2;
    const actionSec = Math.min(8, actionLines * 1.4);
    return { dialogueChars, total: Number((speechSec + actionSec).toFixed(1)) };
  }

  // ========================================================================
  // 1-to-1 Unified Sync: Left Rough-Cut Marks  <==>  Right Adaptation Cards
  // ========================================================================
  function syncMarksToScriptSegments() {
    const p = cState.project;
    if (!p) return;
    if (!Array.isArray(p.scriptVersions) || !p.scriptVersions.length) {
      p.scriptVersions = [{ version: 1, createdAt: new Date().toISOString(), source: "user", summary: "初稿", segments: [] }];
      p.activeScriptVersion = 1;
    }
    const cur = getActiveScript();
    if (!cur) return;
    if (!Array.isArray(cur.segments)) cur.segments = [];

    const marks = p.marks || [];
    const byMarkId = new Map();
    const manualSegs = [];

    for (const seg of cur.segments) {
      if (seg.markId) {
        byMarkId.set(seg.markId, seg);
      } else {
        // Drop the untouched empty default dummy card once user starts cutting real segments
        const isEmptyDummy = seg.id === "seg_1" && !String(seg.content || "").trim() && !String(seg.discussionNote || "").trim();
        if (!isEmptyDummy || marks.length === 0) {
          manualSegs.push(seg);
        }
      }
    }

    const synced = [];
    marks.forEach((mk, idx) => {
      const existing = byMarkId.get(mk.id);
      const dur = Math.max(1, Math.round(Number(mk.duration) || Math.max(1, (Number(mk.end) || 0) - (Number(mk.start) || 0))));
      if (existing) {
        existing.segNo = idx + 1;
        existing.refClipId = mk.clipId;
        existing.refClipLabel = mk.clipLabel || "片A";
        existing.refStart = Number(mk.start) || 0;
        existing.refEnd = Number(mk.end) || 0;
        existing.targetDuration = dur;
        if (!existing.title || /^第\d+段$/.test(existing.title.trim())) {
          existing.title = `第${String(idx + 1).padStart(2, "0")}段`;
        }
        synced.push(existing);
      } else {
        synced.push({
          id: `seg_${mk.id}`,
          markId: mk.id,
          segNo: idx + 1,
          title: `第${String(idx + 1).padStart(2, "0")}段`,
          refClipId: mk.clipId,
          refClipLabel: mk.clipLabel || "片A",
          refStart: Number(mk.start) || 0,
          refEnd: Number(mk.end) || 0,
          targetDuration: dur,
          content: "",
        });
      }
    });

    // Keep manual non-linked segments (only if user wrote something or added them manually)
    for (const ms of manualSegs) {
      if (marks.length > 0 && ms.id === "seg_1" && !String(ms.content || "").trim()) continue;
      ms.segNo = synced.length + 1;
      synced.push(ms);
    }

    cur.segments = synced;
  }

  // ========================================================================
  // Unified Multi-Step Undo / Redo Stack (Restores BOTH Left Track & Right Cards)
  // ========================================================================
  function cloneUnifiedSnapshot(label = "粗剪操作") {
    const cur = getActiveScript();
    return {
      label,
      selectedMarkId: cState.selectedMarkId || "",
      marks: JSON.parse(JSON.stringify(cState.project?.marks || [])),
      segments: JSON.parse(JSON.stringify(cur?.segments || [])),
    };
  }

  function updateUndoRedoButtons() {
    const uBtn = $("crUndoBtn");
    const rBtn = $("crRedoBtn");
    if (uBtn) {
      uBtn.disabled = cState.undoStack.length === 0;
      const top = cState.undoStack[cState.undoStack.length - 1];
      uBtn.title = top ? `撤回：${top.label} (⌘Z，左右同步撤回)` : "暂无可撤回操作 (⌘Z)";
    }
    if (rBtn) {
      rBtn.disabled = cState.redoStack.length === 0;
      const top = cState.redoStack[cState.redoStack.length - 1];
      rBtn.title = top ? `重做：${top.label} (⌘⇧Z)` : "暂无可重做操作 (⌘⇧Z)";
    }
  }

  function pushUnifiedHistory(label = "粗剪操作") {
    if (!cState.project) return;
    cState.undoStack.push(cloneUnifiedSnapshot(label));
    if (cState.undoStack.length > 40) cState.undoStack.shift();
    cState.redoStack = [];
    updateUndoRedoButtons();
  }

  function undoUnified() {
    if (!cState.project || !cState.undoStack.length) {
      toast("没有更早的操作可撤回");
      return;
    }
    stopAssemblyPlayback();
    const prev = cState.undoStack.pop();
    cState.redoStack.push(cloneUnifiedSnapshot(prev.label));
    cState.project.marks = prev.marks;
    const cur = getActiveScript();
    if (cur) cur.segments = prev.segments;
    cState.selectedMarkId = prev.selectedMarkId || prev.marks[0]?.id || "";
    updateUndoRedoButtons();
    scheduleSave(true);
    renderOverviewMarksOverlay();
    renderAssemblyTrack();
    renderScriptStage();
    showShuttleHud(`↩ 左右已撤回：${prev.label}`, false, false);
  }

  function redoUnified() {
    if (!cState.project || !cState.redoStack.length) {
      toast("没有可重做的操作");
      return;
    }
    stopAssemblyPlayback();
    const next = cState.redoStack.pop();
    cState.undoStack.push(cloneUnifiedSnapshot(next.label));
    cState.project.marks = next.marks;
    const cur = getActiveScript();
    if (cur) cur.segments = next.segments;
    cState.selectedMarkId = next.selectedMarkId || next.marks[0]?.id || "";
    updateUndoRedoButtons();
    scheduleSave(true);
    renderOverviewMarksOverlay();
    renderAssemblyTrack();
    renderScriptStage();
    showShuttleHud(`↪ 已重做：${next.label}`, false, false);
  }

  function deleteMarkById(markId) {
    const marks = cState.project?.marks || [];
    const idx = marks.findIndex((x) => x.id === markId);
    if (idx < 0) return;
    stopAssemblyPlayback();
    pushUnifiedHistory(`删除第${idx + 1}段`);
    marks.splice(idx, 1);
    const nextSel = marks[idx] || marks[idx - 1] || null;
    cState.selectedMarkId = nextSel ? nextSel.id : "";
    syncMarksToScriptSegments();
    scheduleSave(true);
    renderOverviewMarksOverlay();
    renderAssemblyTrack();
    renderScriptStage();
    toast(`🗑️ 已同步删除左右第 ${idx + 1} 段（按 ⌘Z 可撤回）`);
  }

  function deleteSelectedMark() {
    const marks = cState.project?.marks || [];
    if (!marks.length) return;
    const target = marks.find((x) => x.id === cState.selectedMarkId) || marks[marks.length - 1];
    if (target) deleteMarkById(target.id);
  }

  function moveSelectedMark(delta) {
    const marks = cState.project?.marks || [];
    if (marks.length < 2) return;
    const idx = marks.findIndex((x) => x.id === cState.selectedMarkId);
    if (idx < 0) return;
    const target = idx + delta;
    if (target < 0 || target >= marks.length) return;
    pushUnifiedHistory(`移动第${idx + 1}段→第${target + 1}段`);
    const [moved] = marks.splice(idx, 1);
    marks.splice(target, 0, moved);
    syncMarksToScriptSegments();
    scheduleSave(true);
    renderOverviewMarksOverlay();
    renderAssemblyTrack();
    renderScriptStage();
    showShuttleHud(`段${idx + 1} → 段${target + 1}（右屏已同步）`, false, false);
  }

  function selectMarkAndScrollRight(markId, seekVideo = false) {
    cState.selectedMarkId = markId;
    renderAssemblyTrack();
    document.querySelectorAll(".cr-unified-card").forEach((c) => {
      c.classList.toggle("selected", c.dataset.mid === markId);
    });
    const card = document.querySelector(`.cr-unified-card[data-mid="${markId}"]`);
    card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    if (seekVideo) {
      const mk = (cState.project?.marks || []).find((x) => x.id === markId);
      const vid = $("crRefVideo");
      if (mk && vid && vid.src && mk.clipId === cState.activeClipId) {
        stopAssemblyPlayback();
        shuttleStop(false);
        vid.currentTime = Number(mk.start) || 0;
        updateOverviewProgress();
      }
    }
  }

  function selectAdjacentMark(delta) {
    const marks = cState.project?.marks || [];
    if (!marks.length) return;
    let idx = marks.findIndex((x) => x.id === cState.selectedMarkId);
    if (idx < 0) idx = 0;
    else idx = Math.max(0, Math.min(marks.length - 1, idx + delta));
    const mk = marks[idx];
    selectMarkAndScrollRight(mk.id, true);
    showShuttleHud(`选中 第${idx + 1}段`, false, false);
  }

  async function trimSelectedMarkToPlayhead(edge) {
    const marks = cState.project?.marks || [];
    const vid = $("crRefVideo");
    if (!marks.length || !vid || !vid.src) return;
    const idx = marks.findIndex((x) => x.id === cState.selectedMarkId);
    const mk = idx >= 0 ? marks[idx] : marks[marks.length - 1];
    if (!mk) return;
    const t = Number((vid.currentTime || 0).toFixed(1));
    if (edge === "start") {
      if (t >= Number(mk.end) - 0.4) {
        toast(`播放头 ${fmtSec(t)} 不能晚于该段终点 ${fmtSec(mk.end)}`);
        return;
      }
      pushUnifiedHistory(`Q 起点修至 ${fmtSec(t)}`);
      mk.start = t;
    } else {
      if (t <= Number(mk.start) + 0.4) {
        toast(`播放头 ${fmtSec(t)} 不能早于该段起点 ${fmtSec(mk.start)}`);
        return;
      }
      pushUnifiedHistory(`W 终点修至 ${fmtSec(t)}`);
      mk.end = t;
    }
    mk.duration = Number((mk.end - mk.start).toFixed(1));
    syncMarksToScriptSegments();
    await scheduleSave(true);
    renderOverviewMarksOverlay();
    renderAssemblyTrack();
    renderScriptStage();
    showShuttleHud(`${edge === "start" ? "Q 起点" : "W 终点"} → ${fmtSec(t)}`, false, false);
    triggerTrimMark(mk.id);
  }

  function toggleMuteRef() {
    cState.muteRefAudio = !cState.muteRefAudio;
    if ($("crMuteRefChk")) $("crMuteRefChk").checked = cState.muteRefAudio;
    const vid = $("crRefVideo");
    if (vid) vid.muted = cState.muteRefAudio;
    if (cState.assemblyPlaying) {
      cState.assemblyBgmAudio.volume = cState.muteRefAudio ? 0.65 : 0.3;
    }
    showShuttleHud(cState.muteRefAudio ? "🔇 原片静音" : "🔊 恢复原声", false, false);
  }

  // ========================================================================
  // Persistence & Sync to 05_审片复盘/active_marks.json
  // ========================================================================
  function scheduleSave(immediate = false) {
    if (!cState.project) return;
    clearTimeout(cState.saveTimer);
    const run = async () => {
      try {
        const res = await apiJson(`/api/create/project/${encodeURIComponent(cState.project.id)}`, {
          method: "POST",
          body: JSON.stringify(cState.project),
        });
        if (res.project?.updatedAt) {
          cState.project.updatedAt = res.project.updatedAt;
          cState.lastKnownUpdatedAt = res.project.updatedAt;
        }
      } catch (err) {
        console.warn("Save creation project failed:", err);
      }
    };
    if (immediate) return run();
    cState.saveTimer = setTimeout(run, 420);
  }

  function startAutoWritebackPoll() {
    stopAutoWritebackPoll();
    cState.autoPollTimer = setInterval(async () => {
      if (!cState.active || !cState.project?.id) return;
      const tag = (document.activeElement?.tagName || "").toLowerCase();
      if (tag === "textarea" || tag === "input") return; // Never disturb active typing
      try {
        const meta = await apiJson(`/api/create/project-meta/${encodeURIComponent(cState.project.id)}`);
        if (meta.exists && meta.updatedAt && meta.updatedAt !== cState.lastKnownUpdatedAt) {
          cState.lastKnownUpdatedAt = meta.updatedAt;
          const prevContents = new Map((getActiveScript()?.segments || []).map((s) => [s.id, s.content || ""]));
          const prevSbSig = JSON.stringify((getActiveStoryboard()?.segments || []).map((s) => `${s.segNo}:${(s.shots || []).length}:${s.title || ""}`));
          const prevAssetLen = (cState.project?.assets || []).length;
          const wasWaitingBoard = cState.project?.pendingStoryboardRequest?.state === "requested";
          const detail = await apiJson(`/api/create/project/${encodeURIComponent(cState.project.id)}`);
          if (detail.project) {
            cState.project = detail.project;
            ensureLocalDefaults(cState.project);
            syncMarksToScriptSegments();
            cState.lastKnownUpdatedAt = cState.project.updatedAt || meta.updatedAt;
            // Detect newly written segments from Antigravity
            let newlyFilledCount = 0;
            for (const s of getActiveScript()?.segments || []) {
              const oldTxt = prevContents.get(s.id) || "";
              if ((s.content || "").trim() && (s.content || "") !== oldTxt) {
                s.dispatchState = "ai_filled";
                newlyFilledCount++;
              }
            }
            // Detect newly written storyboard / assets from Antigravity
            const curSb = getActiveStoryboard();
            const newSbSig = JSON.stringify((curSb?.segments || []).map((s) => `${s.segNo}:${(s.shots || []).length}:${s.title || ""}`));
            const newAssetLen = (cState.project.assets || []).length;
            const sbUpdated = Boolean(curSb && (curSb.segments || []).length && newSbSig !== prevSbSig);
            if (sbUpdated && wasWaitingBoard) {
              cState.project.stage = "storyboard";
            }
            renderAll();
            if (sbUpdated) {
              const totalBoxes = (curSb.segments || []).length;
              const totalShots = (curSb.segments || []).reduce((a, s) => a + (s.shots || []).length, 0);
              toast(`🎬 Antigravity 已自动回填分镜成品（${totalBoxes} 盒 · ${totalShots} 镜${newAssetLen ? ` · 资产 ${newAssetLen} 项` : ""}）！核对后点右上角「➡️ 导入下游」即可送去墨鱼丸！`);
            } else if (newlyFilledCount > 0) {
              toast(`✨ 检测到 Antigravity 已回填 ${newlyFilledCount} 段剧本，请审阅后点「✅ 确认定稿」！`);
            } else if (newAssetLen > prevAssetLen) {
              toast(`🎨 检测到 Antigravity 已回填 ${newAssetLen} 项资产卡，点「🎨 新增资产」即可查看！`);
            }
          }
        }
      } catch {}
    }, 2200);
  }

  function stopAutoWritebackPoll() {
    if (cState.autoPollTimer) {
      clearInterval(cState.autoPollTimer);
      cState.autoPollTimer = null;
    }
  }

  function markDownstreamStale(changedIdx) {
    const cur = getActiveScript();
    if (!cur?.segments) return;
    for (let i = changedIdx + 1; i < cur.segments.length; i++) {
      const s = cur.segments[i];
      if (String(s.content || "").trim() || s.confirmed) {
        s.staleWarning = true;
      }
    }
  }

  async function dispatchSingleSegment(idx) {
    const p = cState.project;
    const cur = getActiveScript();
    const seg = cur?.segments?.[idx];
    if (!p || !seg) return;
    const mk = seg.markId ? (p.marks || []).find((m) => m.id === seg.markId) : null;
    const noteText = String(mk ? mk.note : seg.discussionNote || "").trim();

    p.activeFocusSegNo = idx + 1;
    seg.dispatchState = "sent";
    seg.staleWarning = false;
    await scheduleSave(true);
    renderScriptStage();

    const priorConfirmed = (cur.segments || []).filter((s, i) => i < idx && (s.confirmed || String(s.content || "").trim())).length;
    const styleObj = (cState.creativeModes || []).find((m) => m.id === (p.methodology?.creativeMode || "kdrama_cinematic"));
    const styleLabel = styleObj ? styleObj.label : "当前画风";
    const priorHint = priorConfirmed > 0 ? `（请严格承接前 ${priorConfirmed} 段已定稿剧情）` : "";
    const outHint = p.outputTarget === "storyboard" ? "并直接拆出分镜回填" : "先聊定走向再写剧本回填";
    const segLabel = seg.title || `第${String(idx + 1).padStart(2, "0")}段`;
    const wsInfo = window.__WS_INFO__;
    const wsPrefix = wsInfo?.name ? `项目「${wsInfo.name}」` : "";
    const marksPathTxt = wsInfo?.activeMarksFile || "05_审片复盘/active_marks.json";
    const shortPrompt = `处理我刚递送的${wsPrefix}【${segLabel}】${priorHint}｜风格：${styleLabel}｜已同步至 ${marksPathTxt}${noteText ? `｜要求：${noteText.slice(0, 60)}` : ""}。请看切片并${outHint}！`;

    try {
      await navigator.clipboard.writeText(shortPrompt);
      toast(`📤 已递送「${segLabel}」并复制一句话口令！切回 Antigravity 粘贴回车，改完 2 秒自动回填`);
    } catch {
      toast(`📤 已递送「${segLabel}」！直接回 Antigravity 说“处理我刚递送的第 ${idx + 1} 段”即可`);
    }
  }

  async function toggleConfirmSegment(idx) {
    const cur = getActiveScript();
    const seg = cur?.segments?.[idx];
    if (!seg) return;
    if (seg.confirmed) {
      seg.confirmed = false;
      seg.dispatchState = "ai_filled";
      await scheduleSave(true);
      renderScriptStage();
      toast(`已解锁「${seg.title || `第${idx + 1}段`}」，现在可以修改（若改了核心剧情，后续段会自动提醒核对衔接）`);
    } else {
      if (!String(seg.content || "").trim()) {
        toast("这一段还没有剧本内容，请先点「📤 递送」生成或手动填写后再定稿");
        return;
      }
      seg.confirmed = true;
      seg.staleWarning = false;
      seg.dispatchState = "confirmed";
      await scheduleSave(true);
      renderScriptStage();
      toast(`🔒 「${seg.title || `第${idx + 1}段`}」已确认定稿！递送下一段时会自动把本段作为【前情铁律】带给 AI`);
    }
  }

  function ensureLocalDefaults(p) {
    if (!p) return;
    if (p.mode !== "adapt" && p.mode !== "scratch") p.mode = "adapt";
    if (p.outputTarget !== "script" && p.outputTarget !== "storyboard") p.outputTarget = "script";
    if (!p.methodology || typeof p.methodology !== "object") {
      p.methodology = { creativeMode: "kdrama_cinematic" };
    }
    if (!p.methodology.creativeMode) p.methodology.creativeMode = "kdrama_cinematic";
    if (!p.sourceMaterial || typeof p.sourceMaterial !== "object") {
      p.sourceMaterial = { title: "", sourcePath: "", text: "" };
    }
    if (!p.scratchBrief || typeof p.scratchBrief !== "object") {
      p.scratchBrief = { cast: "", premise: "" };
    }
    if (!Array.isArray(p.marks)) p.marks = [];
    if (!Array.isArray(p.adaptationNotes)) p.adaptationNotes = [];
    if (!Array.isArray(p.clips)) p.clips = [];
  }

  async function loadProjectListAndOpen(preferId = "") {
    const [listRes, scriptsRes, methRes] = await Promise.all([
      apiJson("/api/create/projects"),
      apiJson("/api/create/source-scripts").catch(() => ({ files: [] })),
      apiJson("/api/methodology/list").catch(() => ({ modes: [] })),
    ]);
    cState.projects = listRes.projects || [];
    cState.sourceScripts = scriptsRes.files || [];
    cState.creativeModes = methRes.modes || [];

    let targetId = preferId || cState.project?.id || cState.projects[0]?.id;
    if (!targetId) {
      const created = await apiJson("/api/create/projects", {
        method: "POST",
        body: JSON.stringify({ title: "我的对标改编项目", episodeNo: 1 }),
      });
      cState.project = created.project;
      cState.projects = created.projects || [created.project];
    } else {
      const detail = await apiJson(`/api/create/project/${encodeURIComponent(targetId)}`);
      cState.project = detail.project;
    }

    ensureLocalDefaults(cState.project);
    syncMarksToScriptSegments();
    cState.lastKnownUpdatedAt = cState.project.updatedAt || "";
    cState.undoStack = [];
    cState.redoStack = [];
    cState.activeClipId = cState.project.clips?.[0]?.id || "";
    cState.selectedMarkId = cState.project.marks?.[0]?.id || "";
    cState.showCutStrip = false;
    await scheduleSave(true);
    renderAll();
    fetchWaveformForActiveClip();
    startAutoWritebackPoll();
  }

  async function reloadCurrentProject(showMsg = true) {
    if (!cState.project?.id) return;
    try {
      const detail = await apiJson(`/api/create/project/${encodeURIComponent(cState.project.id)}`);
      cState.project = detail.project;
      ensureLocalDefaults(cState.project);
      syncMarksToScriptSegments();
      cState.lastKnownUpdatedAt = cState.project.updatedAt || "";
      if (!cState.project.clips.some((c) => c.id === cState.activeClipId)) {
        cState.activeClipId = cState.project.clips[0]?.id || "";
      }
      renderAll();
      fetchWaveformForActiveClip();
      if (showMsg) toast("✅ 已刷新读取最新项目数据与回写结果");
    } catch (err) {
      toast(`刷新失败：${err.message}`);
    }
  }

  async function createNewProject() {
    const title = await window.uiPrompt("新对标项目名称（例如：第01集开场改编）：", `对标改编_${new Date().toISOString().slice(5, 10).replace("-", "")}`);
    if (title === null) return;
    const res = await apiJson("/api/create/projects", {
      method: "POST",
      body: JSON.stringify({ title: title.trim() || "未命名对标项目", episodeNo: 1 }),
    });
    cState.projects = res.projects || [];
    cState.project = res.project;
    ensureLocalDefaults(cState.project);
    syncMarksToScriptSegments();
    cState.undoStack = [];
    cState.redoStack = [];
    cState.activeClipId = "";
    cState.pendingInSec = null;
    cState.selectedMarkId = "";
    renderAll();
    toast(`已新建项目：${cState.project.title}`);
  }

  // ========================================================================
  // DaVinci J / K / L Multi-Speed Shuttle Engine
  // ========================================================================
  function showShuttleHud(text, isRev = false, sticky = false) {
    const hud = $("crShuttleHud");
    const pill = $("crShuttlePill");
    if (hud) {
      hud.textContent = text;
      hud.classList.toggle("rev", isRev);
      hud.classList.remove("hidden");
      clearTimeout(cState.hudTimer);
      if (!sticky) {
        cState.hudTimer = setTimeout(() => hud.classList.add("hidden"), 1100);
      }
    }
    if (pill) {
      if (cState.shuttleSpeed === 0) {
        pill.classList.add("hidden");
      } else {
        pill.classList.remove("hidden");
        pill.classList.toggle("rev", isRev);
        pill.textContent = text;
      }
    }
  }

  function stopReverseLoop() {
    if (cState.revRafId) {
      cancelAnimationFrame(cState.revRafId);
      cState.revRafId = null;
    }
  }

  function shuttleStop(showFeedback = false) {
    stopReverseLoop();
    cState.shuttleSpeed = 0;
    const vid = $("crRefVideo");
    if (vid) {
      vid.playbackRate = 1;
      if (!vid.paused) vid.pause();
    }
    if (showFeedback) showShuttleHud("⏸ 暂停", false, false);
    else $("crShuttlePill")?.classList.add("hidden");
  }

  function shuttleForward() {
    stopAssemblyPlayback();
    stopReverseLoop();
    const vid = $("crRefVideo");
    if (!vid || !vid.src) return;
    let next = 1;
    if (cState.shuttleSpeed > 0) {
      const idx = FWD_SPEEDS.indexOf(cState.shuttleSpeed);
      next = FWD_SPEEDS[Math.min(FWD_SPEEDS.length - 1, idx + 1)];
    }
    cState.shuttleSpeed = next;
    vid.playbackRate = next;
    vid.play().catch(() => {});
    showShuttleHud(`▶▶ ${next}x`, false, next > 1);
  }

  function shuttleReverse() {
    stopAssemblyPlayback();
    const vid = $("crRefVideo");
    if (!vid || !vid.src) return;
    if (!vid.paused) vid.pause();
    let next = -1;
    if (cState.shuttleSpeed < 0) {
      const idx = REV_SPEEDS.indexOf(cState.shuttleSpeed);
      next = REV_SPEEDS[Math.min(REV_SPEEDS.length - 1, idx + 1)];
    }
    cState.shuttleSpeed = next;
    showShuttleHud(`◀◀ ${next}x`, true, true);

    stopReverseLoop();
    cState.revLastTs = performance.now();
    const tick = (now) => {
      if (cState.shuttleSpeed >= 0) return;
      const dt = Math.min(0.12, (now - cState.revLastTs) / 1000);
      cState.revLastTs = now;
      const v = $("crRefVideo");
      if (!v || !v.src) {
        shuttleStop(false);
        return;
      }
      const nextT = v.currentTime - dt * Math.abs(cState.shuttleSpeed);
      if (nextT <= 0.02) {
        if (cState.sourceTapeMode && (cState.project?.clips || []).length > 1) {
          const clips = cState.project.clips;
          const idx = clips.findIndex((c) => c.id === cState.activeClipId);
          if (idx > 0) {
            const prevClip = clips[idx - 1];
            cState.activeClipId = prevClip.id;
            renderLeftPane();
            const v2 = $("crRefVideo");
            if (v2) {
              v2.onloadedmetadata = () => {
                v2.currentTime = Math.max(0, (v2.duration || 10) - 0.1);
                v2.onloadedmetadata = null;
              };
            }
            cState.revRafId = requestAnimationFrame(tick);
            return;
          }
        }
        v.currentTime = 0;
        shuttleStop(true);
        return;
      }
      v.currentTime = nextT;
      updateOverviewProgress();
      cState.revRafId = requestAnimationFrame(tick);
    };
    cState.revRafId = requestAnimationFrame(tick);
  }

  // ========================================================================
  // Overview Timeline + Audio Waveform + Source Tape + Hover Scrubbing
  // ========================================================================
  function getTimelineMetrics() {
    const clips = cState.project?.clips || [];
    const active = getActiveClip();
    const vid = $("crRefVideo");
    const liveDur = vid && Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;

    if (cState.sourceTapeMode && clips.length > 1) {
      let cursor = 0;
      const segments = clips.map((c) => {
        const d = (c.id === active?.id && liveDur) ? liveDur : (Number(c.duration) || 30);
        const item = { clip: c, offset: cursor, duration: d };
        cursor += d;
        return item;
      });
      const activeSeg = segments.find((s) => s.clip.id === active?.id) || segments[0];
      const curLocal = vid ? (vid.currentTime || 0) : 0;
      return {
        isTape: true,
        totalDuration: Math.max(0.1, cursor),
        currentGlobal: (activeSeg?.offset || 0) + curLocal,
        activeOffset: activeSeg?.offset || 0,
        activeDuration: activeSeg?.duration || 1,
        segments,
      };
    }

    const dur = liveDur || Number(active?.duration) || 0;
    return {
      isTape: false,
      totalDuration: Math.max(0.1, dur),
      rawDuration: dur,
      currentGlobal: vid ? (vid.currentTime || 0) : 0,
      activeOffset: 0,
      activeDuration: Math.max(0.1, dur),
      segments: active ? [{ clip: active, offset: 0, duration: Math.max(0.1, dur) }] : [],
    };
  }

  async function fetchWaveformForActiveClip() {
    const clip = getActiveClip();
    if (!clip || !cState.project) return;
    if (cState.waveforms[clip.id]) {
      drawOverviewWaveform();
      return;
    }
    try {
      const res = await apiJson(
        `/api/create/clip-waveform?projectId=${encodeURIComponent(cState.project.id)}&clipId=${encodeURIComponent(clip.id)}`
      );
      cState.waveforms[clip.id] = {
        peaks: res.peaks || [],
        duration: res.duration || clip.duration || 0,
        hasAudio: Boolean(res.hasAudio),
      };
      if (res.duration && !clip.duration) clip.duration = res.duration;
      drawOverviewWaveform();
      updateOverviewProgress();
    } catch {}
  }

  function drawOverviewWaveform() {
    const canvas = $("crWaveCanvas");
    const bar = $("crOverviewBar");
    if (!canvas || !bar) return;
    const rect = bar.getBoundingClientRect();
    const w = Math.max(100, Math.floor(rect.width || 400));
    const h = Math.max(28, Math.floor(rect.height || 44));
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const clip = getActiveClip();
    const wf = clip ? cState.waveforms[clip.id] : null;
    const peaks = wf?.peaks || [];
    if (!peaks.length) return;

    const barW = w / peaks.length;
    const midY = h * 0.56;
    ctx.fillStyle = "rgba(148, 163, 184, 0.36)";
    for (let i = 0; i < peaks.length; i++) {
      const amp = Math.max(0.04, peaks[i]);
      const bh = amp * (h * 0.72);
      ctx.fillRect(i * barW, midY - bh / 2, Math.max(1, barW - 0.6), bh);
    }
  }

  function renderOverviewMarksOverlay() {
    const container = $("crOverviewMarks");
    if (!container || !cState.project) return;
    const m = getTimelineMetrics();
    const total = m.totalDuration;
    const active = getActiveClip();
    if (!active || total <= 0.1) {
      container.innerHTML = "";
      return;
    }

    const parts = [];
    if (m.isTape) {
      for (let i = 1; i < m.segments.length; i++) {
        const leftPct = ((m.segments[i].offset / total) * 100).toFixed(2);
        parts.push(`<div class="cr-ov-tape-div" style="left:${leftPct}%;"></div>`);
      }
    }

    (cState.project.marks || []).forEach((mk, idx) => {
      const seg = m.segments.find((s) => s.clip.id === mk.clipId);
      if (!seg) return;
      const gStart = seg.offset + (Number(mk.start) || 0);
      const gEnd = seg.offset + (Number(mk.end) || 0);
      const leftPct = Math.max(0, Math.min(100, (gStart / total) * 100));
      const widthPct = Math.max(0.6, Math.min(100 - leftPct, ((gEnd - gStart) / total) * 100));
      parts.push(
        `<div class="cr-ov-span color-blue" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;">
           <span class="cr-ov-span-lbl">${idx + 1}</span>
         </div>`
      );
    });

    if (cState.pendingInSec != null) {
      const vid = $("crRefVideo");
      const curT = vid ? (vid.currentTime || 0) : cState.pendingInSec;
      const s = m.activeOffset + Math.min(cState.pendingInSec, curT);
      const e = m.activeOffset + Math.max(cState.pendingInSec, curT);
      const leftPct = Math.max(0, Math.min(100, (s / total) * 100));
      const widthPct = Math.max(0.5, Math.min(100 - leftPct, ((e - s) / total) * 100));
      parts.push(`<div class="cr-ov-span pending-in" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;"></div>`);
    }

    container.innerHTML = parts.join("");
  }

  function updateOverviewProgress() {
    const m = getTimelineMetrics();
    const pct = m.totalDuration > 0.1 ? Math.max(0, Math.min(100, (m.currentGlobal / m.totalDuration) * 100)) : 0;
    const head = $("crOverviewPlayhead");
    if (head) head.style.left = `${pct.toFixed(2)}%`;

    const badge = $("crProgressPct");
    if (badge) {
      const dispTotal = m.isTape ? m.totalDuration : (m.rawDuration || 0);
      badge.textContent = `${fmtSec(m.currentGlobal)} / ${fmtSec(dispTotal)} · ${Math.round(pct)}%`;
    }
    if ($("crRefCurrent")) $("crRefCurrent").textContent = fmtSec(m.currentGlobal);
    if (cState.pendingInSec != null) renderOverviewMarksOverlay();
  }

  function seekToGlobalRatio(ratio, autoPlay = false) {
    const m = getTimelineMetrics();
    if (!m.segments.length || m.totalDuration <= 0.1) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    const targetGlobal = clamped * m.totalDuration;

    if (m.isTape) {
      const targetSeg = m.segments.find((s) => targetGlobal >= s.offset && targetGlobal <= s.offset + s.duration) || m.segments[m.segments.length - 1];
      const localT = Math.max(0, Math.min(targetSeg.duration, targetGlobal - targetSeg.offset));
      if (targetSeg.clip.id !== cState.activeClipId) {
        cState.activeClipId = targetSeg.clip.id;
        renderLeftPane();
        const vid = $("crRefVideo");
        if (vid) {
          vid.onloadedmetadata = () => {
            vid.currentTime = localT;
            if (autoPlay) vid.play().catch(() => {});
            vid.onloadedmetadata = null;
          };
        }
        return;
      }
      const vid = $("crRefVideo");
      if (vid && vid.src) {
        vid.currentTime = localT;
        if (autoPlay) vid.play().catch(() => {});
      }
    } else {
      const vid = $("crRefVideo");
      if (vid && vid.src) {
        vid.currentTime = targetGlobal;
        if (autoPlay) vid.play().catch(() => {});
      }
    }
    updateOverviewProgress();
  }

  // ========================================================================
  // Reference Clips & I/P Cutting -> Instantly Creates Right-Side Card!
  // ========================================================================
  async function uploadClipFile(file) {
    if (!file || !cState.project) return;
    const fd = new FormData();
    fd.append("file", file, file.name);
    toast(`正在上传参考片：${file.name}…`);
    const resp = await fetch("/api/upload/reference", { method: "POST", body: fd });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || "上传失败");
    const ref = data.ref;
    attachClipToProject({
      name: ref.name || file.name,
      url: ref.url,
      relPath: `05_审片复盘/refs/${ref.id}`,
    });
  }

  function attachClipToProject({ name, url, relPath }) {
    const p = cState.project;
    const idx = (p.clips || []).length;
    const letter = String.fromCharCode(65 + (idx % 26));
    const clip = {
      id: `clip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      label: `片${letter}`,
      name: name || `参考片${letter}`,
      url,
      relPath,
      duration: 0,
      cuts: [],
    };
    p.clips.push(clip);
    cState.activeClipId = clip.id;
    cState.pendingInSec = null;
    scheduleSave(true);
    renderLeftPane();
    fetchWaveformForActiveClip();
    toast(`已载入 ${clip.label}：按 L 变速扫片，I 定起点 → P 切出并直接落到右屏`);
  }

  async function addMarkedSegment(startSec, endSec) {
    const clip = getActiveClip();
    if (!clip) {
      toast("请先放入一条参考片，再用 I / P 划段");
      return;
    }
    const vid = $("crRefVideo");
    const maxDur = vid && Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : (clip.duration || 9999);
    let s = Math.max(0, Number(startSec) || 0);
    let e = Number(endSec);
    if (!Number.isFinite(e) || e <= s + 0.3) {
      e = Math.min(maxDur, s + 8);
    }
    if (e - s < 0.4) {
      toast("终点时间需要大于起点时间（至少 0.5 秒）");
      return;
    }
    s = Number(s.toFixed(1));
    e = Number(e.toFixed(1));
    const dur = Number((e - s).toFixed(1));

    const mark = {
      id: `mark_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      clipId: clip.id,
      clipLabel: clip.label || "片A",
      clipName: clip.name || "",
      start: s,
      end: e,
      duration: dur,
      targetSourceSeg: "",
      note: "",
      sliceStatus: "pending",
      sliceUrl: "",
      sliceRelPath: "",
      sliceAbsPath: "",
      thumbs: [],
    };

    pushUnifiedHistory(`切出第${cState.project.marks.length + 1}段`);
    cState.project.marks.push(mark);
    cState.selectedMarkId = mark.id;
    cState.project.stage = "script";
    syncMarksToScriptSegments();

    cState.loopIn = s;
    cState.loopOut = e;
    cState.pendingInSec = null;
    if ($("crLoopIn")) $("crLoopIn").value = s.toFixed(1);
    if ($("crLoopOut")) $("crLoopOut").value = e.toFixed(1);
    updatePendingInBadge();
    renderOverviewMarksOverlay();
    renderAssemblyTrack();
    renderRightPane();

    // Smoothly scroll the newly created right-side card into view
    setTimeout(() => {
      const card = document.querySelector(`.cr-unified-card[data-mid="${mark.id}"]`);
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 30);

    toast(`✂️ 已切出第 ${cState.project.marks.length} 段（${fmtSec(s)}–${fmtSec(e)}）并同步到右屏！`);

    await scheduleSave(true);
    triggerTrimMark(mark.id);
  }

  async function triggerTrimMark(markId) {
    if (!cState.project) return;
    const mark = (cState.project.marks || []).find((m) => m.id === markId);
    if (!mark) return;
    mark.sliceStatus = "pending";
    renderAssemblyTrack();
    renderScriptStage();
    try {
      const res = await apiJson("/api/create/trim-mark", {
        method: "POST",
        body: JSON.stringify({ projectId: cState.project.id, markId }),
      });
      if (res.mark) {
        const idx = cState.project.marks.findIndex((m) => m.id === markId);
        if (idx >= 0) cState.project.marks[idx] = res.mark;
      }
      syncMarksToScriptSegments();
      renderAssemblyTrack();
      renderScriptStage();
      if (res.mark?.sliceStatus === "ready") {
        toast(`🎬 第 ${(cState.project.marks.findIndex((m) => m.id === markId) + 1)} 段切片已就绪（${fmtSec(res.mark.start)}–${fmtSec(res.mark.end)}）`);
      }
    } catch (err) {
      mark.sliceStatus = "error";
      renderAssemblyTrack();
      renderScriptStage();
      toast(`切片失败：${err.message}`);
    }
  }

  function updatePendingInBadge() {
    const badge = $("crInPendingBadge");
    if (!badge) return;
    if (cState.pendingInSec == null) {
      badge.classList.add("hidden");
      return;
    }
    badge.classList.remove("hidden");
    badge.textContent = `I 起点 ${fmtSec(cState.pendingInSec)} → 按 P 切到右边`;
  }

  function handleMarkIn() {
    const vid = $("crRefVideo");
    if (!vid || !vid.src) {
      toast("请先载入参考片");
      return;
    }
    const t = Number((vid.currentTime || 0).toFixed(1));
    cState.loopIn = t;
    cState.pendingInSec = t;
    if ($("crLoopIn")) $("crLoopIn").value = t.toFixed(1);
    updatePendingInBadge();
    renderOverviewMarksOverlay();
    showShuttleHud(`I 起点 ${fmtSec(t)}`, false, false);
  }

  function handleMarkOutAndSlice() {
    const vid = $("crRefVideo");
    if (!vid || !vid.src) {
      toast("请先载入参考片");
      return;
    }
    const outT = Number((vid.currentTime || 0).toFixed(1));
    const inT = cState.pendingInSec != null ? cState.pendingInSec : Number($("crLoopIn")?.value || cState.loopIn || 0);
    if (outT <= inT + 0.3) {
      toast(`终点 ${fmtSec(outT)} 需大于起点 ${fmtSec(inT)}（按 L 往后播一点再按 P）`);
      return;
    }
    shuttleStop(false);
    addMarkedSegment(inT, outT);
  }

  // ========================================================================
  // Rough-Cut Assembly Continuous Playback (+ Optional BGM + Mute Ref)
  // ========================================================================
  function stopAssemblyPlayback() {
    if (!cState.assemblyPlaying) return;
    cState.assemblyPlaying = false;
    try { cState.assemblyBgmAudio.pause(); } catch {}
    const vid = $("crRefVideo");
    if (vid) {
      vid.muted = false;
      if (!vid.paused) vid.pause();
    }
    if ($("crPlayAssemblyBtn")) $("crPlayAssemblyBtn").textContent = "▶ 连播粗剪";
    renderAssemblyTrack();
  }

  function playAssemblyAtIndex(idx) {
    const marks = cState.project?.marks || [];
    if (!cState.assemblyPlaying || idx >= marks.length) {
      stopAssemblyPlayback();
      toast("粗剪拼接轨连播完毕");
      return;
    }
    cState.assemblyIdx = idx;
    const mk = marks[idx];
    selectMarkAndScrollRight(mk.id, false);

    const vid = $("crRefVideo");
    if (!vid) return;
    vid.muted = Boolean(cState.muteRefAudio);
    vid.playbackRate = 1;

    const startPlayback = () => {
      vid.currentTime = Number(mk.start) || 0;
      vid.play().catch(() => {});
    };

    if (mk.clipId && mk.clipId !== cState.activeClipId) {
      cState.activeClipId = mk.clipId;
      renderLeftPane();
      const v2 = $("crRefVideo");
      if (v2) {
        v2.muted = Boolean(cState.muteRefAudio);
        v2.onloadedmetadata = () => {
          v2.onloadedmetadata = null;
          startPlayback();
        };
      }
    } else {
      startPlayback();
    }
  }

  function toggleAssemblyPlayback() {
    if (cState.assemblyPlaying) {
      stopAssemblyPlayback();
      return;
    }
    const marks = cState.project?.marks || [];
    if (!marks.length) {
      toast("粗剪轨还是空的：先看片按 I / P 切出几个参考段吧");
      return;
    }
    shuttleStop(false);
    cState.assemblyPlaying = true;
    if ($("crPlayAssemblyBtn")) $("crPlayAssemblyBtn").textContent = "⏹ 停止连播";

    const bgmUrl = cState.project?.bgm?.url || cState.bgmUrl;
    if (bgmUrl) {
      cState.assemblyBgmAudio.src = bgmUrl;
      cState.assemblyBgmAudio.currentTime = 0;
      cState.assemblyBgmAudio.loop = true;
      cState.assemblyBgmAudio.volume = cState.muteRefAudio ? 0.65 : 0.3;
      cState.assemblyBgmAudio.play().catch(() => {});
    }
    playAssemblyAtIndex(0);
  }

  async function analyzeCurrentClipCuts() {
    const clip = getActiveClip();
    if (!clip) {
      toast("请先放入一条参考视频");
      return;
    }
    const btn = $("crAnalyzeCutsBtn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "拆镜中…";
    }
    try {
      await scheduleSave(true);
      const srcKind = cState.project?.remixConfig?.sourceKind || "live";
      const res = await apiJson("/api/create/analyze-cuts", {
        method: "POST",
        body: JSON.stringify({
          projectId: cState.project.id,
          clipId: clip.id,
          sourceKind: srcKind,
          threshold: srcKind === "comic" ? 0.17 : 0.28,
        }),
      });
      clip.cuts = res.cuts || [];
      clip.duration = res.duration || clip.duration;
      clip.cutMode = res.cutMode || "scene";
      cState.showCutStrip = true;
      renderLeftPane();
      window.RemixV22?.onRenderAll?.();
      const modeLabel = clip.cutMode === "uniform" ? "均匀抽帧兜底" : "画面切镜识别";
      toast(`已通过${modeLabel}拆出 ${clip.cuts.length} 个镜头（总长 ${clip.duration}s）`);
    } catch (err) {
      toast(`拆镜失败：${err.message}`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "拆切镜带";
      }
    }
  }

  // ========================================================================
  // Recent Files Modal & Voice Dictation
  // ========================================================================
  async function openRecentPickerModal(mode = "reference") {
    const modal = $("crRecentModal");
    const list = $("crRecentList");
    const title = $("crRecentModalTitle");
    if (!modal || !list) return;
    title.textContent = mode === "audio" ? "从最近文件一键导入 BGM 音乐" : "从最近文件一键导入参考片（免翻文件夹）";
    list.innerHTML = `<div class="muted-note">正在扫描 ~/Downloads 与 ~/Desktop…</div>`;
    modal.classList.remove("hidden");
    try {
      const res = await apiJson("/api/recent-files");
      const items = (res.files || []).filter((f) => (mode === "audio" ? f.kind === "audio" : f.kind === "video"));
      if (!items.length) {
        list.innerHTML = `<div class="muted-note">最近下载/桌面暂无${mode === "audio" ? "音频" : "视频"}文件，可直接点上传或拖进左侧播放器。</div>`;
        return;
      }
      list.innerHTML = items
        .map(
          (f) => `
          <div class="cr-recent-item">
            <div style="min-width:0;flex:1;">
              <div class="cr-recent-name" title="${esc(f.name)}">${esc(f.name)}</div>
              <div class="cr-recent-sub">${esc(f.dirLabel || "")} · ${(f.bytes / 1048576).toFixed(1)} MB</div>
            </div>
            <button class="btn btn-xs btn-accent cr-pick-recent-btn" data-token="${esc(f.token)}" data-mode="${mode}">导入</button>
          </div>`
        )
        .join("");
      list.querySelectorAll(".cr-pick-recent-btn").forEach((b) => {
        b.addEventListener("click", async () => {
          b.disabled = true;
          b.textContent = "导入中…";
          try {
            const imp = await apiJson("/api/import-recent", {
              method: "POST",
              body: JSON.stringify({ token: b.dataset.token, target: mode }),
            });
            if (mode === "audio" && imp.audio) {
              cState.bgmUrl = imp.audio.url;
              cState.bgmName = imp.audio.name;
              cState.project.bgm = { url: imp.audio.url, name: imp.audio.name };
              scheduleSave(true);
              renderAll();
              toast(`已挂载 BGM：${imp.audio.name}`);
            } else if (imp.ref) {
              attachClipToProject({
                name: imp.ref.name,
                url: imp.ref.url,
                relPath: `05_审片复盘/refs/${imp.ref.id}`,
              });
            }
            modal.classList.add("hidden");
          } catch (err) {
            toast(`导入失败：${err.message}`);
            b.disabled = false;
            b.textContent = "导入";
          }
        });
      });
    } catch (err) {
      list.innerHTML = `<div class="muted-note">读取失败：${esc(err.message)}</div>`;
    }
  }

  function startVoiceDictation(onResult, btnEl) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      toast("当前浏览器不支持语音识别，请直接打字或在 Chrome 打开");
      return;
    }
    const rec = new SR();
    rec.lang = "zh-CN";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    if (btnEl) btnEl.classList.add("active");
    toast("🎙️ 正在聆听，请直接说出这段想怎么改…");
    rec.onresult = (e) => {
      const txt = e.results?.[0]?.[0]?.transcript || "";
      if (txt) onResult(txt);
    };
    rec.onerror = (e) => toast(`语音识别提示：${e.error}`);
    rec.onend = () => btnEl?.classList.remove("active");
    rec.start();
  }

  // ========================================================================
  // Script Audition & Export Downstream & Copy Handoff
  // ========================================================================
  function parseAuditionLines(scriptObj) {
    const items = [];
    for (const seg of scriptObj?.segments || []) {
      const lines = String(seg.content || "").split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        const m = line.match(/^([\u4e00-\u9fa5A-Za-z0-9·]{1,10})(?:（([^）]*)）|\(([^)]*)\))?[：:]\s*[“"「]?([^”"」]+)[”"」]?/);
        if (m) {
          items.push({ segId: seg.id, segTitle: seg.title, speaker: m[1], mood: m[2] || m[3] || "", text: m[4].trim() });
        } else if (/[“"「]([^”"」]+)[”"」]/.test(line)) {
          const q = line.match(/[“"「]([^”"」]+)[”"」]/);
          if (q && q[1].trim()) items.push({ segId: seg.id, segTitle: seg.title, speaker: "旁白", mood: "", text: q[1].trim() });
        }
      }
    }
    return items;
  }

  function stopAudition() {
    cState.auditioning = false;
    cState.auditionSeq++;
    try { cState.auditionAudio.pause(); } catch {}
    try { cState.bgmAudio.pause(); } catch {}
    if (window.speechSynthesis) {
      try { window.speechSynthesis.cancel(); } catch {}
    }
    $("crAuditionBar")?.classList.add("hidden");
    if ($("crAuditionBtn")) $("crAuditionBtn").textContent = "▶ 试听剧本";
  }

  async function toggleScriptAudition() {
    if (cState.auditioning) {
      stopAudition();
      return;
    }
    const lines = parseAuditionLines(getActiveScript());
    if (!lines.length) {
      toast("当前剧本里还没有可朗读的台词（格式如：角色：“台词内容”）");
      return;
    }
    cState.auditioning = true;
    const seq = ++cState.auditionSeq;
    $("crAuditionBar")?.classList.remove("hidden");
    if ($("crAuditionBtn")) $("crAuditionBtn").textContent = "⏹ 停止试听";

    const bgmUrl = cState.project?.bgm?.url || cState.bgmUrl;
    if (bgmUrl) {
      cState.bgmAudio.src = bgmUrl;
      cState.bgmAudio.loop = true;
      cState.bgmAudio.volume = 0.28;
      cState.bgmAudio.play().catch(() => {});
    }

    for (let i = 0; i < lines.length; i++) {
      if (!cState.auditioning || seq !== cState.auditionSeq) break;
      const ln = lines[i];
      if ($("crAuditionText")) $("crAuditionText").textContent = `[${i + 1}/${lines.length}] ${ln.segTitle} · ${ln.speaker}：“${ln.text}”`;
      document.querySelectorAll(".cr-unified-card").forEach((el) => {
        el.classList.toggle("selected", el.dataset.segId === ln.segId);
      });
      try {
        const tts = await apiJson("/api/tts/synthesize", {
          method: "POST",
          body: JSON.stringify({ speaker: ln.speaker, text: ln.text, mood: ln.mood }),
        });
        if (!cState.auditioning || seq !== cState.auditionSeq) break;
        if (tts.url) {
          await new Promise((resolve) => {
            cState.auditionAudio.src = tts.url;
            cState.auditionAudio.onended = resolve;
            cState.auditionAudio.onerror = resolve;
            cState.auditionAudio.play().catch(resolve);
          });
          continue;
        }
      } catch {}
      if (window.speechSynthesis && cState.auditioning && seq === cState.auditionSeq) {
        await new Promise((resolve) => {
          const u = new SpeechSynthesisUtterance(ln.text);
          u.lang = "zh-CN";
          u.onend = resolve;
          u.onerror = resolve;
          window.speechSynthesis.speak(u);
        });
      }
    }
    if (seq === cState.auditionSeq) {
      stopAudition();
      toast("本集剧本试听完毕");
    }
  }

  function openExportModal() {
    if (!cState.project) return;
    const modal = $("crExportModal");
    if (!modal) return;
    $("crExpEpNo").value = cState.project.episodeNo || 1;
    $("crExpSlug").value = cState.project.title || "对标改编";
    const sel = $("crExpDramaSelect");
    const dramaSelectGlobal = $("dramaSelect");
    if (sel && dramaSelectGlobal) {
      sel.innerHTML = `<option value="">不挂载（仅导出 Markdown 文件）</option>` + dramaSelectGlobal.innerHTML;
      sel.value = dramaSelectGlobal.value || "";
    }
    const sb = getActiveStoryboard();
    const sc = getActiveScript();
    $("crExpSummary").innerHTML = [
      `<div>• 剧本：${sc ? `v${sc.version}（${(sc.segments || []).length} 段）→ <code>02_拆段大纲/</code>` : "暂无"}</div>`,
      `<div>• 分镜：${sb ? `v${sb.version}（${(sb.segments || []).length} 段，${(sb.segments || []).reduce((a, s) => a + (s.shots || []).length, 0)} 镜）→ <code>03_分镜成品/</code>` : "尚未生成分镜（仅先导出剧本）"}</div>`,
      `<div>• 粗剪参考段：${(cState.project.marks || []).length} 段</div>`,
    ].join("");
    $("crExpFormWrap")?.classList.remove("hidden");
    $("crExpFooter")?.classList.remove("hidden");
    $("crExpDoneBox")?.classList.add("hidden");
    modal.classList.remove("hidden");
  }

  async function confirmExportDownstream() {
    if (!cState.project) return;
    await scheduleSave(true);
    const btn = $("crConfirmExportBtn");
    btn.disabled = true;
    btn.textContent = "导入中…";
    try {
      const res = await apiJson("/api/create/export-downstream", {
        method: "POST",
        body: JSON.stringify({
          projectId: cState.project.id,
          epNo: Number($("crExpEpNo").value) || 1,
          slug: $("crExpSlug").value.trim() || cState.project.title,
          attachDramaId: $("crExpDramaSelect").value || "",
        }),
      });
      cState.project = res.project || cState.project;
      cState.lastExportOutputs = res.outputs || {};
      const files = [res.outputs?.scriptFile, res.outputs?.storyboardFile, res.outputs?.assetFile].filter(Boolean);
      const extraNotes = [];

      // Unified One-Click Export: optionally push to Moyuwan Staging + update Episode Watermark Map
      if ($("crExpPushMoyuwanChk")?.checked) {
        try {
          const pushRes = await apiJson("/api/moyuwan/push-staging", {
            method: "POST",
            body: JSON.stringify({
              dramaId: $("crExpDramaSelect")?.value || "",
              note: `一键导出：第${Number($("crExpEpNo").value) || 1}集 ${$("crExpSlug").value.trim() || cState.project.title}`,
            }),
          });
          if (pushRes?.ok) {
            extraNotes.push(pushRes.offline ? "已写入离线候选包(打开墨鱼丸自动接管)" : "已静默推入墨鱼丸候选轨");
          }
        } catch (pushErr) {
          extraNotes.push(`推入候选轨跳过(${pushErr.message})`);
        }
      }
      if ($("crExpUpdateEpMapChk")?.checked) {
        try {
          const epNo = Number($("crExpEpNo").value) || cState.project.episodeNo || 1;
          const sc = getActiveScript();
          const newDur = (sc?.segments || []).reduce((a, s) => a + (Number(s.targetDuration) || 15), 0);
          const origDur = (cState.project.clips || [])[0]?.duration || 0;
          await apiJson("/api/adaptation/episode-map/upsert", {
            method: "POST",
            body: JSON.stringify({
              newEp: epNo,
              origEp: epNo,
              title: $("crExpSlug").value.trim() || cState.project.title,
              status: "exported",
              origDurationSec: Math.round(origDur),
              newDurationSec: Math.round(newDur),
            }),
          });
          // Silently save lightweight 3-line continuity handoff note for next episode
          const lastSeg = (sc?.segments || []).slice(-1)[0];
          await apiJson("/api/adaptation/handoff/save", {
            method: "POST",
            body: JSON.stringify({
              fromEp: epNo,
              endingState: lastSeg ? `${lastSeg.title || ""}：${String(lastSeg.content || "").slice(-120)}` : "",
              openForeshadow: cState.project.remixConfig?.directorDictation || "",
            }),
          }).catch(() => {});
          extraNotes.push("已记入全剧对账表");
          window.RemixV22?.refreshMeta?.();
        } catch {}
      }

      const summaryTail = extraNotes.length ? ` ｜ ${extraNotes.join(" · ")}` : "";
      toast(`✅ 已导出：${files.join(" / ")}${summaryTail}`);
      if (typeof window.refreshMainStudioData === "function") {
        await window.refreshMainStudioData(res.outputs?.storyboardFile || "", "__workspace__");
      }
      renderAll();
      $("crExpFormWrap")?.classList.add("hidden");
      $("crExpFooter")?.classList.add("hidden");
      const doneBox = $("crExpDoneBox");
      if (doneBox) {
        doneBox.classList.remove("hidden");
        if ($("crExpDoneText")) {
          $("crExpDoneText").textContent = `✅ 已成功导出：${files.join(" / ")}${summaryTail}`;
        }
      }
    } catch (err) {
      toast(`导出失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = "确认导入下游";
    }
  }

  async function copyHandoffPrompt() {
    if (!cState.project) return;
    await scheduleSave(true);
    const p = cState.project;
    const marks = p.marks || [];
    const totalSec = marks.reduce((a, m) => a + (Number(m.duration) || 0), 0).toFixed(1);
    const modeTxt =
      p.mode === "remix"
        ? "路线3（已有漫剧/短剧+原著底层精改）"
        : p.mode === "scratch"
        ? "路线2（无原稿新写）"
        : "路线1（有原小说/剧本对标改编）";
    const outTxt = p.outputTarget === "storyboard" ? "一步直接出分镜" : "先定剧本再出分镜";
    const markSummary = marks.length
      ? marks
          .map((m, i) => `第${i + 1}段(${fmtSec(m.start)}-${fmtSec(m.end)}${m.note ? `：${m.note.slice(0, 40)}` : ""})`)
          .join("；")
      : "尚未划段";
    const wsInfo = window.__WS_INFO__;
    const wsPrefix = wsInfo?.name ? `项目「${wsInfo.name}」` : "";
    const marksPathTxt = wsInfo?.activeMarksFile || "05_审片复盘/active_marks.json";
    const promptText = `看我刚在审片台切好的${wsPrefix}参考段（共 ${marks.length} 段 / ${totalSec}s，已同步到 ${marksPathTxt}）：【${modeTxt}｜${outTxt}】${markSummary}。请先看切片和我的要求，帮我设计剧情发展走向！`;
    try {
      await navigator.clipboard.writeText(promptText);
      toast("📋 已复制一句话口令！切回 Antigravity 粘贴发送即可");
    } catch {
      await window.uiPrompt("复制下面这句话发给当前 Antigravity 对话即可：", promptText, { readOnly: true });
    }
  }

  // ========================================================================
  // Rendering
  // ========================================================================
  function renderAll() {
    if (!cState.project) return;
    renderTopbar();
    renderLeftPane();
    renderRightPane();
    updateUndoRedoButtons();
  }

  function renderTopbar() {
    const p = cState.project;
    const sel = $("crProjectSelect");
    if (sel) {
      sel.innerHTML = (cState.projects || [])
        .map((it) => `<option value="${esc(it.id)}" ${it.id === p.id ? "selected" : ""}>${esc(it.title)}（第${it.episodeNo || 1}集）</option>`)
        .join("");
    }
    if ($("crTitleInput")) $("crTitleInput").value = p.title || "";
    if ($("crEpInput")) $("crEpInput").value = p.episodeNo || 1;

    $("crModeAdaptBtn")?.classList.toggle("active", p.mode !== "scratch" && p.mode !== "remix");
    $("crModeScratchBtn")?.classList.toggle("active", p.mode === "scratch");
    $("crModeRemixBtn")?.classList.toggle("active", p.mode === "remix");
    $("crOutScriptBtn")?.classList.toggle("active", p.outputTarget !== "storyboard");
    $("crOutBoardBtn")?.classList.toggle("active", p.outputTarget === "storyboard");

    const modeSel = $("crCreativeModeSelect");
    if (modeSel && cState.creativeModes.length) {
      const curMode = p.methodology?.creativeMode || "kdrama_cinematic";
      modeSel.innerHTML = cState.creativeModes
        .map((m) => `<option value="${esc(m.id)}" ${m.id === curMode ? "selected" : ""} title="${esc(m.shortDesc || "")}">${esc(m.label)}</option>`)
        .join("");
      modeSel.value = curMode;
    }
  }

  function renderLeftPane() {
    const p = cState.project;
    const clips = p.clips || [];
    const activeClip = getActiveClip();

    const tapeBtn = $("crSourceTapeBtn");
    if (tapeBtn) {
      tapeBtn.classList.toggle("hidden", clips.length < 2);
      tapeBtn.classList.toggle("btn-accent", cState.sourceTapeMode);
      tapeBtn.classList.toggle("btn-ghost", !cState.sourceTapeMode);
      tapeBtn.textContent = cState.sourceTapeMode ? "🎞️ 源磁带:开" : "🎞️ 源磁带";
    }

    const tabsEl = $("crClipTabs");
    if (tabsEl) {
      if (!clips.length) {
        tabsEl.innerHTML = `<span class="muted-xs">暂无参考片</span>`;
      } else {
        tabsEl.innerHTML = clips
          .map(
            (c) => `
            <div class="cr-clip-tab ${activeClip && c.id === activeClip.id ? "active" : ""}" data-clip-id="${esc(c.id)}">
              <span>${esc(c.label)} · ${esc(c.name.slice(0, 16))}</span>
              <span class="cr-clip-del" data-del-clip="${esc(c.id)}" title="移除">✕</span>
            </div>`
          )
          .join("");
        tabsEl.querySelectorAll(".cr-clip-tab").forEach((el) => {
          el.addEventListener("click", (e) => {
            if (e.target.dataset.delClip) {
              const delId = e.target.dataset.delClip;
              p.clips = p.clips.filter((c) => c.id !== delId);
              cState.activeClipId = p.clips[0]?.id || "";
              if (p.clips.length < 2) cState.sourceTapeMode = false;
              scheduleSave(true);
              renderLeftPane();
              fetchWaveformForActiveClip();
              return;
            }
            cState.activeClipId = el.dataset.clipId;
            cState.pendingInSec = null;
            updatePendingInBadge();
            renderLeftPane();
            fetchWaveformForActiveClip();
          });
        });
      }
    }

    const vid = $("crRefVideo");
    const empty = $("crViewerEmpty");
    if (activeClip && activeClip.url) {
      if (vid.dataset.loadedUrl !== activeClip.url) {
        vid.src = activeClip.url;
        vid.dataset.loadedUrl = activeClip.url;
      }
      vid.classList.remove("hidden");
      empty.classList.add("hidden");
    } else {
      vid.removeAttribute("src");
      vid.dataset.loadedUrl = "";
      vid.classList.add("hidden");
      empty.classList.remove("hidden");
    }

    const stripWrap = $("crCutStripWrap");
    const stripEl = $("crCutStrip");
    if (cState.showCutStrip && activeClip && activeClip.cuts && activeClip.cuts.length) {
      stripWrap.classList.remove("hidden");
      const cutModeTag = activeClip.cutMode === "uniform" ? "均匀抽帧兜底" : "画面突变切镜";
      $("crCutCountLabel").textContent = `${activeClip.label} 切镜带（${cutModeTag} · 共 ${activeClip.cuts.length} 镜 · 点帧跳转）`;
      stripEl.innerHTML = activeClip.cuts
        .map(
          (cut) => `
          <div class="cr-cut-item" data-start="${cut.start}" data-end="${cut.end}" title="镜${cut.index}：${cut.start}s–${cut.end}s (${cut.duration}s)">
            <img src="${esc(cut.thumbUrl)}" loading="lazy" />
            <div class="cr-cut-meta"><span>镜${cut.index}</span><span>${cut.duration}s</span></div>
          </div>`
        )
        .join("");
      stripEl.querySelectorAll(".cr-cut-item").forEach((item) => {
        item.addEventListener("click", () => {
          const s = Number(item.dataset.start) || 0;
          const e = Number(item.dataset.end) || s + 2;
          jumpLeftVideo(activeClip.id, s, e, false);
        });
      });
    } else {
      stripWrap.classList.add("hidden");
    }

    const bgmLbl = $("crAssemblyBgmLabel");
    if (bgmLbl) {
      const bn = p.bgm?.name || cState.bgmName;
      bgmLbl.textContent = bn ? `🎵 ${bn.slice(0, 10)}` : "🎵 垫BGM";
    }

    updatePendingInBadge();
    drawOverviewWaveform();
    renderOverviewMarksOverlay();
    updateOverviewProgress();
    renderAssemblyTrack();
  }

  function renderAssemblyTrack() {
    const p = cState.project;
    const marks = p?.marks || [];
    const track = $("crAssemblyTrack");
    if (!track) return;

    const totalSec = marks.reduce((acc, m) => acc + (Number(m.duration) || 0), 0);
    if ($("crMarksCount")) $("crMarksCount").textContent = String(marks.length);
    if ($("crAssemblyTotalBadge")) $("crAssemblyTotalBadge").textContent = `总长 ${totalSec.toFixed(1)}s`;

    if (!marks.length) {
      track.innerHTML = `<div class="cr-assembly-empty">暂无片段 · 按 <strong>L</strong> 加速扫片 → <strong>I</strong> 定起点 → <strong>P</strong> 切段，切完会直接出现在右边让你写改编要求</div>`;
      return;
    }

    track.innerHTML = marks
      .map((m, idx) => {
        const widthPx = Math.max(112, Math.min(240, Math.round((Number(m.duration) || 5) * 8.5)));
        const isSel = m.id === cState.selectedMarkId;
        const isPlay = cState.assemblyPlaying && idx === cState.assemblyIdx;
        const thumbs = Array.isArray(m.thumbs) && m.thumbs.length ? m.thumbs : [];
        const thumbHtml = thumbs.length
          ? `<div class="cr-asm-thumbs">${thumbs.map((u) => `<img src="${esc(u)}" loading="lazy" />`).join("")}</div>`
          : "";
        return `
        <div class="cr-asm-block ${isSel ? "selected" : ""} ${isPlay ? "playing-now" : ""}"
             data-mid="${esc(m.id)}" data-idx="${idx}" draggable="true" style="width:${widthPx}px;"
             title="单击定位右屏对应卡片｜拖拽换序(右屏同步)｜拉左右边缘微调秒数｜双击循环播放">
          ${thumbHtml}
          <div class="cr-asm-scrim"></div>
          <div class="cr-trim-handle left" data-mid="${esc(m.id)}" data-edge="start" title="拖动微调起点秒数"></div>
          <div class="cr-trim-handle right" data-mid="${esc(m.id)}" data-edge="end" title="拖动微调终点秒数"></div>
          <div class="cr-asm-top">
            <span>第${idx + 1}段 · ${esc(m.clipLabel || "片A")}</span>
            <span style="font-family:var(--mono);font-weight:700;">${Number(m.duration || 0).toFixed(1)}s</span>
          </div>
          <div class="cr-asm-bot">${esc(m.note || `${fmtSec(m.start)}–${fmtSec(m.end)}`)}</div>
        </div>`;
      })
      .join("");

    track.querySelectorAll(".cr-asm-block").forEach((block) => {
      const mid = block.dataset.mid;
      block.addEventListener("click", (e) => {
        if (e.target.classList.contains("cr-trim-handle")) return;
        selectMarkAndScrollRight(mid, false);
      });
      block.addEventListener("dblclick", () => {
        const mk = marks.find((x) => x.id === mid);
        if (mk) jumpLeftVideo(mk.clipId || getActiveClip()?.id, mk.start, mk.end, true);
      });

      block.addEventListener("dragstart", (e) => {
        if (e.target.classList.contains("cr-trim-handle")) {
          e.preventDefault();
          return;
        }
        cState.dragMarkId = mid;
        e.dataTransfer.effectAllowed = "move";
      });
      block.addEventListener("dragover", (e) => {
        if (!cState.dragMarkId || cState.dragMarkId === mid) return;
        e.preventDefault();
        block.classList.add("drag-over");
      });
      block.addEventListener("dragleave", () => block.classList.remove("drag-over"));
      block.addEventListener("drop", (e) => {
        e.preventDefault();
        block.classList.remove("drag-over");
        if (!cState.dragMarkId || cState.dragMarkId === mid) return;
        const fromIdx = p.marks.findIndex((x) => x.id === cState.dragMarkId);
        const toIdx = p.marks.findIndex((x) => x.id === mid);
        if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
          pushUnifiedHistory(`拖拽第${fromIdx + 1}段→第${toIdx + 1}段`);
          const [moved] = p.marks.splice(fromIdx, 1);
          p.marks.splice(toIdx, 0, moved);
          cState.dragMarkId = "";
          syncMarksToScriptSegments();
          scheduleSave(true);
          renderOverviewMarksOverlay();
          renderAssemblyTrack();
          renderScriptStage();
          toast(`已将段落调整到第 ${toIdx + 1} 位（右屏卡片已同步换序）`);
        }
      });
      block.addEventListener("dragend", () => {
        cState.dragMarkId = "";
        track.querySelectorAll(".cr-asm-block.drag-over").forEach((el) => el.classList.remove("drag-over"));
      });
    });

    // Edge Trim handles
    track.querySelectorAll(".cr-trim-handle").forEach((handle) => {
      handle.addEventListener("mousedown", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const mid = handle.dataset.mid;
        const edge = handle.dataset.edge;
        const mk = p.marks.find((x) => x.id === mid);
        if (!mk) return;

        handle.classList.add("dragging");
        const startX = e.clientX;
        const origStart = Number(mk.start) || 0;
        const origEnd = Number(mk.end) || origStart + 5;
        const clip = (p.clips || []).find((c) => c.id === mk.clipId) || getActiveClip();
        const maxDur = Number(clip?.duration) || ($("crRefVideo")?.duration || 9999);
        const preTrimSnap = cloneUnifiedSnapshot("拉边微调");
        let changed = false;

        const onMove = (ev) => {
          const dx = ev.clientX - startX;
          const deltaSec = Math.round((dx / 12) * 5) / 5;
          if (edge === "start") {
            const ns = Math.max(0, Math.min(origEnd - 0.5, Number((origStart + deltaSec).toFixed(1))));
            if (ns !== mk.start) {
              mk.start = ns;
              mk.duration = Number((mk.end - mk.start).toFixed(1));
              changed = true;
            }
          } else {
            const ne = Math.min(maxDur, Math.max(origStart + 0.5, Number((origEnd + deltaSec).toFixed(1))));
            if (ne !== mk.end) {
              mk.end = ne;
              mk.duration = Number((mk.end - mk.start).toFixed(1));
              changed = true;
            }
          }
          if (changed) {
            renderOverviewMarksOverlay();
            const vid = $("crRefVideo");
            if (vid && vid.src && mk.clipId === cState.activeClipId) {
              vid.currentTime = edge === "start" ? mk.start : mk.end;
            }
            const lbl = handle.parentElement?.querySelector(".cr-asm-top span:last-child");
            if (lbl) lbl.textContent = `${mk.duration.toFixed(1)}s`;
          }
        };

        const onUp = async () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          handle.classList.remove("dragging");
          if (changed) {
            cState.undoStack.push(preTrimSnap);
            if (cState.undoStack.length > 40) cState.undoStack.shift();
            cState.redoStack = [];
            updateUndoRedoButtons();
            syncMarksToScriptSegments();
            await scheduleSave(true);
            renderAssemblyTrack();
            renderScriptStage();
            triggerTrimMark(mk.id);
          }
        };

        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
    });
  }

  function jumpLeftVideo(clipId, startSec, endSec, enableLoop = true) {
    stopAssemblyPlayback();
    shuttleStop(false);
    if (clipId && clipId !== cState.activeClipId) {
      cState.activeClipId = clipId;
      renderLeftPane();
      fetchWaveformForActiveClip();
    }
    const vid = $("crRefVideo");
    if (!vid || !vid.src) return;
    cState.loopIn = Number(startSec) || 0;
    cState.loopOut = Number(endSec) > cState.loopIn ? Number(endSec) : cState.loopIn + 8;
    cState.loopEnabled = Boolean(enableLoop);
    if ($("crLoopIn")) $("crLoopIn").value = cState.loopIn.toFixed(1);
    if ($("crLoopOut")) $("crLoopOut").value = cState.loopOut.toFixed(1);
    if ($("crLoopChk")) $("crLoopChk").checked = cState.loopEnabled;
    vid.currentTime = cState.loopIn;
    vid.playbackRate = 1;
    vid.play().catch(() => {});
  }

  function renderRightPane() {
    const p = cState.project;
    const isScratch = p.mode === "scratch";
    const isRemix = p.mode === "remix";

    $("crSourceBox")?.classList.toggle("hidden", isScratch || isRemix);
    $("crScratchBox")?.classList.toggle("hidden", !isScratch);
    $("crRemixPanel")?.classList.toggle("hidden", !isRemix);
    $("rmxCutModeSwitch")?.classList.toggle("hidden", !isRemix);
    $("rmxCutHint")?.classList.toggle("hidden", !isRemix);

    if (isRemix) {
      window.RemixV22?.onRenderAll?.();
    } else if (!isScratch) {
      renderSourceBox();
    } else {
      renderScratchBox();
    }

    renderAdaptNotes();

    const isScript = p.stage !== "storyboard";
    $("crStepScriptBtn")?.classList.toggle("active", isScript);
    $("crStepBoardBtn")?.classList.toggle("active", !isScript);
    const lockBtn = $("crLockScriptBtn");
    if (lockBtn) {
      lockBtn.classList.toggle("locked-gate", Boolean(p.scriptLocked));
      lockBtn.textContent = p.scriptLocked ? `🔒 已锁 v${p.scriptLockedVersion || p.activeScriptVersion}` : "🔓 未锁";
    }
    $("crResultToolsScript")?.classList.toggle("hidden", !isScript);
    $("crResultToolsBoard")?.classList.toggle("hidden", isScript);
    $("crStageScript")?.classList.toggle("hidden", !isScript);
    $("crStageStoryboard")?.classList.toggle("hidden", isScript);

    if (isScript) renderScriptStage();
    else renderStoryboardStage();
  }

  function renderSourceBox() {
    const p = cState.project;
    const src = p.sourceMaterial || { title: "", sourcePath: "", text: "" };
    $("crSourceBody")?.classList.toggle("hidden", !cState.sourceOpen);
    if ($("crSourceToggleIcon")) $("crSourceToggleIcon").textContent = cState.sourceOpen ? "▾ 收起" : "▸ 展开";

    const sel = $("crImportScriptSelect");
    if (sel) {
      sel.innerHTML = [
        `<option value="">📥 导入已有剧本…</option>`,
        ...(cState.sourceScripts || []).map(
          (f) => `<option value="${esc(f.relPath)}" ${src.sourcePath === f.relPath ? "selected" : ""}>[${esc(f.kind)}] ${esc(f.name)}</option>`
        ),
      ].join("");
    }

    const ta = $("crSourceText");
    if (ta && document.activeElement !== ta) ta.value = src.text || "";

    const segs = parseSourceSegments(src.text || "");
    const chars = (src.text || "").length;
    if ($("crSourceSummary")) {
      $("crSourceSummary").textContent = chars
        ? `${src.title ? `${src.title} · ` : ""}${chars} 字 / 识别 ${segs.length} 段`
        : "粘贴原小说章节，或点右侧导入已有剧本";
    }
    if ($("crSourceMetaInfo")) {
      $("crSourceMetaInfo").textContent = chars
        ? `已载入 ${chars} 字 · 自动识别 ${segs.length} 个段落`
        : "尚未载入原稿（粘贴或导入后自动同步给当前对话）";
    }
  }

  function renderScratchBox() {
    const sb = cState.project.scratchBrief || {};
    if ($("crScratchCast") && document.activeElement !== $("crScratchCast")) $("crScratchCast").value = sb.cast || "";
    if ($("crScratchPremise") && document.activeElement !== $("crScratchPremise")) $("crScratchPremise").value = sb.premise || "";
  }

  function renderAdaptNotes() {
    const panel = $("crAdaptNotesPanel");
    if (!panel) return;
    const notes = cState.project?.adaptationNotes || [];
    if (!notes.length) {
      panel.classList.add("hidden");
      return;
    }
    panel.classList.remove("hidden");
    panel.innerHTML = `
      <div class="cr-ideas-hd">
        <span>💡 本轮剧情走向 / 改编对账（${notes.length} 条）</span>
        <div class="cr-ideas-hd-actions">
          <button type="button" id="crToggleAdaptNotesBtn" class="btn btn-xs btn-ghost">${cState.adaptNotesOpen ? "▾ 收起" : "▸ 展开"}</button>
          <button type="button" id="crCloseAdaptNotesBtn" class="btn btn-xs btn-ghost">✕ 清除</button>
        </div>
      </div>
      ${
        cState.adaptNotesOpen
          ? notes
              .map(
                (n) => `
              <div class="cr-adapt-note-card">
                ${n.markLabel ? `<div><strong>${esc(n.markLabel)}</strong></div>` : ""}
                ${n.origSummary ? `<div>• <strong>原剧情：</strong>${esc(n.origSummary)}</div>` : ""}
                ${n.refHighlight ? `<div>• <strong>参考效果：</strong>${esc(n.refHighlight)}</div>` : ""}
                ${n.adaptLogic ? `<div>• <strong>合理化改法：</strong>${esc(n.adaptLogic)}</div>` : ""}
              </div>`
              )
              .join("")
          : ""
      }
    `;
    $("crToggleAdaptNotesBtn")?.addEventListener("click", () => {
      cState.adaptNotesOpen = !cState.adaptNotesOpen;
      renderAdaptNotes();
    });
    $("crCloseAdaptNotesBtn")?.addEventListener("click", () => {
      cState.project.adaptationNotes = [];
      scheduleSave(true);
      renderAdaptNotes();
    });
  }

  function renderScriptStage() {
    const p = cState.project;
    syncMarksToScriptSegments();
    const versions = p.scriptVersions || [];
    const cur = getActiveScript();
    const prev = getPrevScript();

    const pillsEl = $("crScriptVerPills");
    if (pillsEl) {
      pillsEl.innerHTML = versions
        .map(
          (v) => `<button class="cr-ver-pill ${cur && v.version === cur.version ? "active" : ""}" data-ver="${v.version}" title="${esc(v.summary || "")}">v${v.version}${v.source === "ai" ? "✨" : ""}</button>`
        )
        .join("");
      pillsEl.querySelectorAll(".cr-ver-pill").forEach((b) => {
        b.addEventListener("click", () => {
          p.activeScriptVersion = Number(b.dataset.ver);
          scheduleSave();
          renderScriptStage();
        });
      });
    }

    const diffBtn = $("crToggleDiffBtn");
    if (diffBtn) {
      diffBtn.disabled = !prev;
      diffBtn.classList.toggle("active", Boolean(cState.showScriptDiff && prev));
    }

    const bgmLabel = $("crBgmLabel");
    if (bgmLabel) {
      const bn = p.bgm?.name || cState.bgmName;
      bgmLabel.textContent = bn ? `🎵 ${bn.slice(0, 12)}` : "＋ 试听BGM";
    }

    const listEl = $("crScriptList");
    const segs = cur?.segments || [];
    if (!segs.length) {
      listEl.innerHTML = `<div class="muted-note">在左侧播参考片按 <strong>I → P</strong> 切出片段后，这里会立刻出现对应的改编卡，让你直接写“这段想实现什么效果 / 怎么改”，也可点右上「＋ 加一段」手动新增。</div>`;
      return;
    }

    const sourceSegs = parseSourceSegments(p.sourceMaterial?.text || "");
    const markMap = new Map((p.marks || []).map((m) => [m.id, m]));

    listEl.innerHTML = segs
      .map((seg, idx) => {
        const mk = seg.markId ? markMap.get(seg.markId) : null;
        const est = estimateSegmentSpeechSec(seg.content);
        const hasContent = Boolean(String(seg.content || "").trim());
        const estText = hasContent ? `⏱ 自然演完约 ${est.total}s` : `⏱ 待生成`;
        const prevSeg = prev?.segments?.find((x) => (seg.markId && x.markId === seg.markId) || x.segNo === seg.segNo) || null;
        const showDiff = Boolean(cState.showScriptDiff && prevSeg);
        const isSel = mk && mk.id === cState.selectedMarkId;
        const isConfirmed = Boolean(seg.confirmed);
        const isSent = !isConfirmed && seg.dispatchState === "sent";
        const isAiFilled = !isConfirmed && hasContent && seg.dispatchState === "ai_filled";
        const priorConfirmedCount = segs.filter((s, i) => i < idx && (s.confirmed || String(s.content || "").trim())).length;

        const thumbUrl = mk?.thumbs?.[0] || "";
        const sliceCls = mk?.sliceStatus === "ready" ? "ready" : mk?.sliceStatus === "error" ? "error" : "pending";
        const sliceTxt = mk?.sliceStatus === "ready" ? "🎬 切片已就绪" : mk?.sliceStatus === "error" ? "⚠️ 点重切" : "⏳ 切片中…";
        const segOpts =
          p.mode !== "scratch" && sourceSegs.length
            ? `<select class="select select-xs cr-card-target" data-mid="${esc(mk?.id || "")}" style="max-width:140px;" title="可选：指定对应原稿哪一段">
                 <option value="">对应原稿：对话里聊</option>
                 ${sourceSegs.map((s) => `<option value="${esc(s.label)}" ${mk?.targetSourceSeg === s.label ? "selected" : ""}>→ ${esc(s.label)}</option>`).join("")}
               </select>`
            : "";

        // Red-box progression action button (replaces old forced Target-Seconds box!)
        const segNoLabel = `第${String(idx + 1).padStart(2, "0")}段`;
        const sendLabel = priorConfirmedCount > 0 ? `📤 递送${segNoLabel}（承接前${priorConfirmedCount}段）` : `📤 递送${segNoLabel}`;
        let actionControlsHtml = "";
        if (isConfirmed) {
          actionControlsHtml = `<button type="button" class="cr-seg-state-pill confirmed cr-confirm-seg" data-idx="${idx}" title="点击可解锁微调本段">🔒 已定稿 · 下段自动承接</button>`;
        } else if (hasContent) {
          actionControlsHtml = `
            <button type="button" class="btn btn-xs btn-ghost cr-send-seg" data-idx="${idx}" title="按修改意见重新递送本段给 AI">🔄 重递修改</button>
            <button type="button" class="btn btn-xs btn-success cr-confirm-seg" data-idx="${idx}" title="满意本段后点此定稿，递送下一段时会自动带入本段作为前情铁律">✅ 确认定稿</button>`;
        } else {
          actionControlsHtml = `<button type="button" class="btn btn-xs btn-primary cr-send-seg" data-idx="${idx}" title="把本段切片、导演要求与前情铁律打包递送给 Antigravity，写完 2 秒内自动回填到下框">${sendLabel}</button>`;
        }

        const statusBadgeHtml = [
          isSent ? `<span class="cr-seg-state-pill sent">🟡 已递送 · 等候对话回填</span>` : "",
          isAiFilled ? `<span class="cr-seg-state-pill ai-filled">✨ AI 已自动回填 · 请审阅</span>` : "",
          seg.staleWarning ? `<span class="cr-stale-pill" title="前面的段落刚被改动过，建议核对本段衔接或点重递修改">⚠️ 前段已改，请核对衔接</span>` : "",
        ].filter(Boolean).join("");

        return `
        <div class="cr-unified-card ${isSel ? "selected" : ""} ${isConfirmed ? "confirmed" : ""} ${isSent ? "sent-pending" : ""}" data-seg-id="${esc(seg.id)}" data-mid="${esc(mk?.id || "")}">
          <div class="cr-card-ref-strip">
            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;">
              ${thumbUrl ? `<img class="cr-card-thumb-mini cr-seg-jump" data-idx="${idx}" src="${esc(thumbUrl)}" title="点击在左屏循环播放这段参考视频" />` : ""}
              <input class="cr-inline-input cr-seg-title" data-idx="${idx}" value="${esc(seg.title || segNoLabel)}" style="width:118px;font-weight:700;" />
              ${
                mk
                  ? `<button class="cr-beat-time-btn cr-seg-jump" data-idx="${idx}" title="在左屏循环播放这段参考视频">▶ ${esc(mk.clipLabel || "片A")} ${fmtSec(mk.start)}–${fmtSec(mk.end)} (${Number(mk.duration || 0).toFixed(1)}s)</button>
                     <span class="cr-mark-status ${sliceCls} cr-retry-slice" data-mid="${esc(mk.id)}" style="cursor:pointer;" title="点击重新切片">${sliceTxt}</span>`
                  : `<span class="muted-xs">手动独立段</span>`
              }
            </div>
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
              ${segOpts}
              ${actionControlsHtml}
              <button class="btn btn-xs btn-ghost cr-del-seg" data-idx="${idx}" data-mid="${esc(mk?.id || "")}" title="删除此段（左侧粗剪轨同步删除，可用 ⌘Z 撤回）">✕</button>
            </div>
          </div>

          <!-- 上格：导演改编指示（直接告诉 AI 这段怎么改 / 想实现什么效果） -->
          <div class="cr-dir-box">
            <div class="cr-dir-box-hd">
              <span>💬 这段想怎么改 / 要实现什么效果（写完点右上角「📤 递送本段」）</span>
              <button type="button" class="btn btn-xs btn-ghost cr-dir-voice" data-idx="${idx}" data-mid="${esc(mk?.id || "")}" title="点击语音口述这段想怎么改">🎙️ 语音输入</button>
            </div>
            <textarea class="cr-dir-textarea cr-dir-note" data-idx="${idx}" data-mid="${esc(mk?.id || "")}" placeholder="直接说人话：这段参考视频你想借什么效果？咱们剧情和角色在这里怎么发展？（写戏不受参考片秒数限制，演透为止）">${esc(mk ? mk.note || "" : seg.discussionNote || "")}</textarea>
          </div>

          <!-- 下格：AI 自动回填的剧本结果区（也可直接手改微调） -->
          <div class="cr-script-box-hd">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <span>✍️ 本段剧本（AI 改完自动回填到这里 · 支持手改）</span>
              ${statusBadgeHtml}
            </div>
            <div style="display:flex;align-items:center;gap:6px;">
              <span class="cr-est-dur-pill" id="crPace_${idx}" title="仅供体感参考，写戏不设死秒数红线；定稿拆墨鱼丸分镜时若偏长会自动按自然切点分盒">${estText}</span>
              ${showDiff ? `<button class="btn btn-xs btn-ghost cr-revert-seg" data-idx="${idx}">↩ 退回上版</button>` : ""}
            </div>
          </div>
          ${
            showDiff
              ? `<div class="cr-diff-grid">
                   <div>
                     <div class="muted-xs" style="margin-bottom:3px;">上一版 v${prev.version}：</div>
                     <div class="cr-diff-prev">${esc(prevSeg.content || "（空白）")}</div>
                   </div>
                   <div>
                     <div class="muted-xs" style="margin-bottom:3px;">当前版 v${cur.version}（可直接改）：</div>
                     <textarea class="cr-seg-textarea cr-seg-content ${hasContent ? "" : "is-empty-slot"}" data-idx="${idx}" placeholder="⏳ 等待点右上角「📤 递送本段」，AI 改好后 2 秒内自动回填到这里…">${esc(seg.content || "")}</textarea>
                   </div>
                 </div>`
              : `<textarea class="cr-seg-textarea cr-seg-content ${hasContent ? "" : "is-empty-slot"}" data-idx="${idx}" placeholder="⏳ 点击右上角「📤 递送本段」发给 Antigravity，改完后 2 秒内自动回填到这里（也可以直接在这里手动修改）…">${esc(seg.content || "")}</textarea>`
          }
        </div>`;
      })
      .join("");

    // Bind events on unified cards
    listEl.querySelectorAll(".cr-unified-card").forEach((card) => {
      card.addEventListener("click", () => {
        const mid = card.dataset.mid;
        if (mid && cState.selectedMarkId !== mid) {
          cState.selectedMarkId = mid;
          renderAssemblyTrack();
          listEl.querySelectorAll(".cr-unified-card").forEach((c) => c.classList.toggle("selected", c.dataset.mid === mid));
        }
      });
    });
    listEl.querySelectorAll(".cr-send-seg").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        dispatchSingleSegment(Number(btn.dataset.idx));
      });
    });
    listEl.querySelectorAll(".cr-confirm-seg").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleConfirmSegment(Number(btn.dataset.idx));
      });
    });
    listEl.querySelectorAll(".cr-seg-title").forEach((el) => {
      el.addEventListener("input", () => {
        cur.segments[Number(el.dataset.idx)].title = el.value;
        scheduleSave();
      });
    });
    listEl.querySelectorAll(".cr-dir-note").forEach((el) => {
      el.addEventListener("input", () => {
        const idx = Number(el.dataset.idx);
        const mid = el.dataset.mid;
        if (mid) {
          const mk = (p.marks || []).find((m) => m.id === mid);
          if (mk) {
            mk.note = el.value;
            const bot = document.querySelector(`.cr-asm-block[data-mid="${mid}"] .cr-asm-bot`);
            if (bot) bot.textContent = mk.note || `${fmtSec(mk.start)}–${fmtSec(mk.end)}`;
          }
        } else if (cur.segments[idx]) {
          cur.segments[idx].discussionNote = el.value;
        }
        scheduleSave();
      });
    });
    listEl.querySelectorAll(".cr-dir-voice").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.idx);
        const mid = btn.dataset.mid;
        startVoiceDictation((txt) => {
          if (mid) {
            const mk = (p.marks || []).find((m) => m.id === mid);
            if (mk) mk.note = (mk.note ? `${mk.note} ` : "") + txt;
          } else if (cur.segments[idx]) {
            cur.segments[idx].discussionNote = (cur.segments[idx].discussionNote ? `${cur.segments[idx].discussionNote} ` : "") + txt;
          }
          scheduleSave(true);
          renderAssemblyTrack();
          renderScriptStage();
        }, btn);
      });
    });
    listEl.querySelectorAll(".cr-card-target").forEach((sel) => {
      sel.addEventListener("change", () => {
        const mid = sel.dataset.mid;
        const mk = (p.marks || []).find((m) => m.id === mid);
        if (mk) {
          mk.targetSourceSeg = sel.value;
          scheduleSave(true);
        }
      });
    });
    listEl.querySelectorAll(".cr-retry-slice").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        triggerTrimMark(el.dataset.mid);
      });
    });
    listEl.querySelectorAll(".cr-seg-content").forEach((el) => {
      el.addEventListener("input", () => {
        const idx = Number(el.dataset.idx);
        cur.segments[idx].content = el.value;
        cur.segments[idx].staleWarning = false;
        el.classList.toggle("is-empty-slot", !String(el.value || "").trim());
        markDownstreamStale(idx);
        scheduleSave();
        updateSegmentPacePill(idx, cur.segments[idx]);
      });
    });
    listEl.querySelectorAll(".cr-seg-jump").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const seg = cur.segments[Number(btn.dataset.idx)];
        if (seg) {
          if (seg.markId) cState.selectedMarkId = seg.markId;
          jumpLeftVideo(seg.refClipId || getActiveClip()?.id, seg.refStart, seg.refEnd, true);
          renderAssemblyTrack();
        }
      });
    });
    listEl.querySelectorAll(".cr-revert-seg").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.idx);
        const seg = cur.segments[idx];
        const prevSeg = prev?.segments?.find((x) => (seg.markId && x.markId === seg.markId) || x.segNo === seg.segNo);
        if (!prevSeg) return;
        pushUnifiedHistory("退回单段剧本");
        cur.segments[idx].content = prevSeg.content;
        markDownstreamStale(idx);
        scheduleSave(true);
        renderScriptStage();
        toast(`已将「${seg.title}」单独退回 v${prev.version}`);
      });
    });
    listEl.querySelectorAll(".cr-del-seg").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const mid = btn.dataset.mid;
        if (mid) {
          deleteMarkById(mid);
          return;
        }
        const idx = Number(btn.dataset.idx);
        pushUnifiedHistory(`删除第${idx + 1}段`);
        cur.segments.splice(idx, 1);
        cur.segments.forEach((s, i) => (s.segNo = i + 1));
        scheduleSave(true);
        renderScriptStage();
      });
    });
  }

  function updateSegmentPacePill(idx, seg) {
    const el = $(`crPace_${idx}`);
    if (!el) return;
    const hasContent = Boolean(String(seg.content || "").trim());
    if (!hasContent) {
      el.textContent = "⏱ 待生成";
      return;
    }
    const est = estimateSegmentSpeechSec(seg.content);
    el.textContent = `⏱ 自然演完约 ${est.total}s`;
  }

  function buildStoryboardHandoffPrompt() {
    const p = cState.project;
    const sc = getActiveScript();
    const filledSegs = (sc?.segments || []).filter((s) => String(s.content || "").trim());
    return `请读取 05_审片复盘/active_marks.json，把当前项目《${p?.title || "未命名"}》剧本 v${sc?.version || 1}（共 ${filledSegs.length} 段）按约 15 秒一盒拆成正式「② 分镜成品」（含景别运镜、画面表演、光影锚点、台词音色与音效），并单独生成一版测试版人物/场景/道具资产卡，写回 storyboardVersions 与 assets，同时清除 pendingStoryboardRequest。`;
  }

  async function dispatchStoryboardConversion() {
    const p = cState.project;
    if (!p) return;
    const sc = getActiveScript();
    const filledSegs = (sc?.segments || []).filter((s) => String(s.content || "").trim());
    if (!filledSegs.length) {
      toast("请先在「① 改编剧本」里写好至少 1 段剧本，再一键转分镜！");
      return;
    }
    p.pendingStoryboardRequest = {
      state: "requested",
      requestedAt: new Date().toISOString(),
      scriptVersion: sc?.version || 1,
      segmentCount: filledSegs.length,
      includeAssets: true,
    };
    p.stage = "storyboard";
    renderRightPane();
    await scheduleSave(true);
    startAutoWritebackPoll();
    const fallbackPrompt = buildStoryboardHandoffPrompt();
    try {
      await navigator.clipboard.writeText(fallbackPrompt);
    } catch {}
    toast(`🎬 已通知 Antigravity 将当前 ${filledSegs.length} 段剧本转为正式分镜 + 测试版资产卡！若自动门铃已开启则无需粘贴，写完会自动回填。`);
  }

  function renderStoryboardStage() {
    const p = cState.project;
    const versions = p.storyboardVersions || [];
    const cur = getActiveStoryboard();
    const isWaitingBoard = p.pendingStoryboardRequest?.state === "requested";

    const banner = $("crLockedBanner");
    if (banner) {
      if (isWaitingBoard) {
        const reqSegs = p.pendingStoryboardRequest?.segmentCount || (getActiveScript()?.segments || []).length;
        banner.innerHTML = `<span style="color:#fbbf24;font-weight:600;">⏳ 已递送转分镜请求（剧本 v${p.pendingStoryboardRequest?.scriptVersion || p.activeScriptVersion} · 共 ${reqSegs} 段）—— Antigravity 正在拆分镜与资产卡，完成后 2 秒内自动回填…</span>
          <button class="btn btn-xs btn-ghost" id="crCopySbPromptBtn" title="如果自动门铃未开启，可点此复制口令发给 Antigravity">📋 复制备用口令</button>`;
        $("crCopySbPromptBtn")?.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(buildStoryboardHandoffPrompt());
            toast("已复制转分镜口令，直接粘贴给 Antigravity 即可");
          } catch {
            toast("请直接在 Antigravity 对话窗口说「把当前剧本转成分镜」");
          }
        });
      } else if (cur && (cur.segments || []).length) {
        const boxCnt = (cur.segments || []).length;
        const shotCnt = (cur.segments || []).reduce((a, s) => a + (s.shots || []).length, 0);
        const assetCnt = (p.assets || []).length;
        banner.innerHTML = `<span style="color:#34d399;">✅ 分镜已就绪：<strong>v${cur.version}</strong>（${boxCnt} 盒 · ${shotCnt} 镜 · 测试资产 ${assetCnt} 项）→ 核对无误后点右上角绿色 <strong>「➡️ 导入下游」</strong> 即可导出给墨鱼丸出视频！</span>
          <button class="btn btn-xs btn-ghost" id="crToggleLockedRefBtn">${cState.showLockedRef ? "收起剧本对照" : "📜 对照原剧本"}</button>`;
        $("crToggleLockedRefBtn")?.addEventListener("click", () => {
          cState.showLockedRef = !cState.showLockedRef;
          renderStoryboardStage();
        });
      } else if (p.scriptLocked) {
        banner.innerHTML = `<span>🔒 已锁定定稿剧本 <strong>v${p.scriptLockedVersion || p.activeScriptVersion}</strong>，点上方或下方 <strong>「🎬 一键转分镜」</strong> 即可自动生成分镜成品与资产卡。</span>
          <button class="btn btn-xs btn-ghost" id="crToggleLockedRefBtn">${cState.showLockedRef ? "收起定稿对照" : "📜 展开定稿剧本"}</button>`;
        $("crToggleLockedRefBtn")?.addEventListener("click", () => {
          cState.showLockedRef = !cState.showLockedRef;
          renderStoryboardStage();
        });
      } else {
        banner.innerHTML = `<span>💡 剧本写好后，点上方 <strong>「🎬 一键转分镜」</strong>，Antigravity 会自动按 ~15 秒一盒拆出分镜与资产卡并回填到这里。</span>`;
      }
    }

    const refDrawer = $("crLockedRefDrawer");
    if (refDrawer) {
      refDrawer.classList.toggle("hidden", !cState.showLockedRef);
      if (cState.showLockedRef) {
        const sc = (p.scriptVersions || []).find((v) => v.version === (p.scriptLockedVersion || p.activeScriptVersion)) || getActiveScript();
        refDrawer.innerHTML = (sc?.segments || [])
          .map((s) => `<div style="margin-bottom:6px;"><strong>${esc(s.title)}（${s.targetDuration}s）</strong><div class="muted-xs" style="white-space:pre-wrap;margin-top:2px;">${esc(s.content)}</div></div>`)
          .join("");
      }
    }

    const pillsEl = $("crBoardVerPills");
    if (pillsEl) {
      pillsEl.innerHTML = versions.length
        ? versions
            .map((v) => `<button class="cr-ver-pill ${cur && v.version === cur.version ? "active" : ""}" data-ver="${v.version}">分镜 v${v.version}</button>`)
            .join("")
        : `<span class="muted-xs">暂无分镜</span>`;
      pillsEl.querySelectorAll(".cr-ver-pill").forEach((b) => {
        b.addEventListener("click", () => {
          p.activeStoryboardVersion = Number(b.dataset.ver);
          scheduleSave();
          renderStoryboardStage();
        });
      });
    }

    const assets = p.assets || [];
    if ($("crToggleAssetsBtn")) $("crToggleAssetsBtn").textContent = `🎨 新增资产 (${assets.length})`;
    const assetsPanel = $("crAssetsPanel");
    if (assetsPanel) {
      assetsPanel.classList.toggle("hidden", !cState.showAssetsDrawer);
      if (cState.showAssetsDrawer) {
        assetsPanel.innerHTML = assets.length
          ? assets
              .map(
                (a, idx) => `
                <div class="cr-asset-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;">
                    <strong>${esc(a.code)} · ${esc(a.name)}</strong>
                    <span class="muted-xs">${esc(a.type || "资产")}</span>
                  </div>
                  <textarea class="cr-asset-prompt" data-idx="${idx}">${esc(a.prompt || "")}</textarea>
                </div>`
              )
              .join("")
          : `<div class="muted-xs">暂无新增资产卡草稿</div>`;
        assetsPanel.querySelectorAll(".cr-asset-prompt").forEach((ta) => {
          ta.addEventListener("input", () => { p.assets[Number(ta.dataset.idx)].prompt = ta.value; scheduleSave(); });
        });
      }
    }

    const listEl = $("crStoryboardList");
    if (!cur || !(cur.segments || []).length) {
      const filledSegs = (getActiveScript()?.segments || []).filter((s) => String(s.content || "").trim());
      listEl.innerHTML = isWaitingBoard
        ? `<div class="muted-note" style="text-align:center;padding:32px 16px;">
            <div style="font-size:15px;font-weight:600;color:#fbbf24;margin-bottom:8px;">⏳ 正在等待 Antigravity 生成分镜成品与测试版资产卡…</div>
            <div style="font-size:12px;opacity:.85;">生成完成后会自动刷新展示到这里，不需要手动刷新页面。</div>
          </div>`
        : `<div class="muted-note" style="text-align:center;padding:28px 16px;">
            <div style="font-size:14px;font-weight:600;margin-bottom:8px;">当前还没有生成「② 分镜成品」</div>
            <div style="font-size:12px;opacity:.85;margin-bottom:14px;">你已经写好了 <strong>${filledSegs.length}</strong> 段剧本。点下面按钮，直接交给 Antigravity 按 ~15 秒一盒拆出可进墨鱼丸的正式分镜 + 资产卡：</div>
            <button type="button" class="btn btn-sm btn-success" id="crEmptyConvertBoardBtn">🎬 一键把当前 ${filledSegs.length} 段剧本转成分镜 + 资产卡</button>
          </div>`;
      $("crEmptyConvertBoardBtn")?.addEventListener("click", dispatchStoryboardConversion);
      return;
    }

    const renumberSegShots = (seg) => {
      let sum = 0;
      (seg.shots || []).forEach((sh, i) => {
        sh.shotNo = i + 1;
        sum += Number(sh.duration) || 2.5;
      });
      seg.duration = Math.round(sum);
    };

    const dispatchShotEdits = async (sIdx, shotIndices) => {
      const seg = cur.segments[sIdx];
      if (!seg) return;
      const items = shotIndices
        .map((shIdx) => {
          const sh = (seg.shots || [])[shIdx];
          if (!sh || !String(sh.directorNote || "").trim()) return null;
          sh.editState = "sent";
          return {
            segIdx: sIdx,
            segNo: seg.segNo || sIdx + 1,
            shotIdx: shIdx,
            shotNo: sh.shotNo || shIdx + 1,
            title: sh.title || "",
            note: String(sh.directorNote || "").trim(),
          };
        })
        .filter(Boolean);
      if (!items.length) {
        toast("请先在镜头卡片下方写一句修改意见，再点发送！");
        return;
      }
      p.pendingShotEdits = {
        state: "requested",
        requestedAt: new Date().toISOString(),
        projectId: p.id,
        items,
      };
      renderStoryboardStage();
      await scheduleSave(true);
      startAutoWritebackPoll();
      toast(`📤 已递送 ${items.length} 个镜头的修改意见给 Antigravity，改完 2 秒自动回填！`);
    };

    const requestSingleShotImage = async (sIdx, shIdx) => {
      const seg = cur.segments[sIdx];
      const sh = (seg?.shots || [])[shIdx];
      if (!seg || !sh) return;
      try {
        const res = await apiJson("/api/request-visual-frames", {
          method: "POST",
          body: JSON.stringify({
            dramaId: "__workspace__",
            docName: `第${String(p.episodeNo || 1).padStart(2, "0")}集_${p.title || "拉片原创"}_拉片分镜.md`,
            videoId: `ws:第${String(p.episodeNo || 1).padStart(2, "0")}集_${p.title || "拉片原创"}_拉片分镜.md:${String(seg.segNo || sIdx + 1).padStart(2, "0")}`,
            projectId: p.id,
            segIdx: sIdx,
            segTitle: seg.title || `第0${seg.segNo || sIdx + 1}段`,
            mode: "single_shot",
            targetShotNo: Number(sh.shotNo || shIdx + 1),
            shots: [{
              shotNo: sh.shotNo || shIdx + 1,
              duration: sh.duration || 3,
              title: sh.title || "",
              camera: sh.camera || "",
              action: sh.visual || `${sh.who || ""} ${sh.what || ""} ${sh.mood || ""}`.trim(),
              dialogue: sh.dialogue || sh.audio || "无对白",
            }],
          }),
        });
        if (res?.ok) {
          sh.imgState = "generating";
          renderStoryboardStage();
          toast(`🎨 已通知 Antigravity 单独精画 镜${sh.shotNo || shIdx + 1} 高清图（约 20 秒）！`);
        }
      } catch (err) {
        toast(`请求画图失败：${err.message}`);
      }
    };

    listEl.innerHTML = cur.segments
      .map((seg, sIdx) => {
        const shots = seg.shots || [];
        const notedCount = shots.filter((x) => String(x.directorNote || "").trim()).length;
        return `
        <div class="cr-seg-card">
          <div class="cr-seg-hd">
            <div class="cr-seg-hd-left">
              <strong>${esc(seg.title || `第0${seg.segNo || sIdx + 1}段`)}</strong>
              <span class="cr-pacing-pill">${seg.duration || 15}s · ${shots.length} 镜</span>
              ${seg.refEnd > seg.refStart ? `<button class="cr-beat-time-btn cr-sb-jump" data-sidx="${sIdx}">▶ 对照参考段 ${fmtSec(seg.refStart)}–${fmtSec(seg.refEnd)}</button>` : ""}
            </div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${notedCount > 0 ? `<button type="button" class="btn btn-xs btn-success cr-sh-batch-send" data-sidx="${sIdx}">📤 打包改已写意见的 (${notedCount}镜)</button>` : ""}
              <span class="muted-xs">资产：${esc((seg.assets || []).join(" / ") || "待绑定")}</span>
            </div>
          </div>
          ${shots
            .map((sh, shIdx) => {
              const isSending = sh.editState === "sent";
              const isUpdated = sh.editState === "updated";
              const canUndo = Boolean(sh.prevSnapshot);
              return `
              <div class="cr-shot-card ${isUpdated ? "cr-shot-updated" : ""}">
                <div class="cr-shot-hd">
                  <span class="cr-shot-badge">镜${sh.shotNo || shIdx + 1}</span>
                  <input type="number" step="0.5" min="0.5" class="cr-inline-input cr-sh-dur" data-sidx="${sIdx}" data-shidx="${shIdx}" value="${Number(sh.duration || 2.5)}" title="本镜时长(秒)" style="width:52px;text-align:center;" />
                  <span class="muted-xs">s</span>
                  <input class="cr-inline-input cr-sh-title" data-sidx="${sIdx}" data-shidx="${shIdx}" value="${esc(sh.title || "")}" placeholder="镜头标题" style="width:170px;font-weight:600;" />
                  <input class="cr-inline-input cr-sh-camera" data-sidx="${sIdx}" data-shidx="${shIdx}" value="${esc(sh.camera || "")}" placeholder="🎥 景别与运镜" style="flex:1;min-width:130px;" />
                  <div class="cr-sh-ops">
                    ${isUpdated ? `<span class="cr-sh-pill-ok">✨ 已按意见更新</span>` : ""}
                    ${canUndo ? `<button type="button" class="btn btn-xs btn-ghost cr-sh-undo" data-sidx="${sIdx}" data-shidx="${shIdx}" title="退回改前旧版">↩ 撤销</button>` : ""}
                    ${seg.refEnd > seg.refStart ? `<button type="button" class="btn btn-xs btn-ghost cr-sh-jump-ref" data-sidx="${sIdx}" data-shidx="${shIdx}" title="左侧跳到原片对应这几秒对照看">▶ 原片</button>` : ""}
                    <button type="button" class="btn btn-xs btn-ghost cr-sh-up" data-sidx="${sIdx}" data-shidx="${shIdx}" title="上移">↑</button>
                    <button type="button" class="btn btn-xs btn-ghost cr-sh-down" data-sidx="${sIdx}" data-shidx="${shIdx}" title="下移">↓</button>
                    <button type="button" class="btn btn-xs btn-ghost cr-sh-insert" data-sidx="${sIdx}" data-shidx="${shIdx}" title="在下方插入一镜">＋插镜</button>
                    <button type="button" class="btn btn-xs btn-ghost cr-sh-del" data-sidx="${sIdx}" data-shidx="${shIdx}" title="删除这一镜">✕</button>
                  </div>
                </div>
                <div class="cr-shot-body">
                  <div class="cr-shot-thumb-box">
                    ${sh.imageUrl
                      ? `<img class="cr-shot-thumb-img" src="${esc(sh.imageUrl)}" data-full="${esc(sh.imageUrl)}" title="点击放大预览" alt="镜${sh.shotNo || shIdx + 1}" />`
                      : `<div class="cr-shot-thumb-empty">
                           <div class="muted-xs">${sh.imgState === "generating" ? "⏳ 正在画图…" : "暂无单镜图"}</div>
                           <button type="button" class="btn btn-xs btn-accent cr-sh-gen-img" data-sidx="${sIdx}" data-shidx="${shIdx}">🎨 画这镜</button>
                         </div>`}
                  </div>
                  <div class="cr-shot-fields">
                    <div class="cr-sh-row"><span class="cr-sh-lbl">👤 人物</span><input class="cr-inline-input cr-sh-who" data-sidx="${sIdx}" data-shidx="${shIdx}" value="${esc(sh.who || "")}" placeholder="谁出镜（例：沈青 32岁 / 陆屿）" /></div>
                    <div class="cr-sh-row"><span class="cr-sh-lbl">🎬 动作</span><input class="cr-inline-input cr-sh-what" data-sidx="${sIdx}" data-shidx="${shIdx}" value="${esc(sh.what || "")}" placeholder="人物具体干了什么动作" /></div>
                    <div class="cr-sh-row"><span class="cr-sh-lbl">😐 神态</span><input class="cr-inline-input cr-sh-mood" data-sidx="${sIdx}" data-shidx="${shIdx}" value="${esc(sh.mood || "")}" placeholder="表情/眼神/情绪反应" /></div>
                    <div class="cr-sh-row"><span class="cr-sh-lbl">💬 声画</span><input class="cr-inline-input cr-sh-audio" data-sidx="${sIdx}" data-shidx="${shIdx}" value="${esc(sh.audio || "")}" placeholder="台词与关键音效" /></div>
                  </div>
                </div>
                <details class="cr-sh-prompt-fold">
                  <summary>▸ 展开/微调生视频完整提示词（导出给墨鱼丸用）</summary>
                  <textarea class="cr-sh-visual" data-sidx="${sIdx}" data-shidx="${shIdx}" placeholder="完整电影画面与光影提示词">${esc(sh.visual || "")}</textarea>
                </details>
                <div class="cr-sh-feedback-bar">
                  <input class="cr-inline-input cr-sh-note" data-sidx="${sIdx}" data-shidx="${shIdx}" value="${esc(sh.directorNote || "")}" placeholder="💬 对镜${sh.shotNo || shIdx + 1}提意见（例：别拍背影，改女主正脸冷笑半秒）…" />
                  <button type="button" class="btn btn-xs ${isSending ? "btn-ghost" : "btn-primary"} cr-sh-send-one" data-sidx="${sIdx}" data-shidx="${shIdx}" ${isSending ? "disabled" : ""}>${isSending ? "⏳ AI改稿中…" : "📤 只改这镜"}</button>
                </div>
              </div>`;
            })
            .join("")}
        </div>`;
      })
      .join("");

    listEl.querySelectorAll(".cr-sb-jump").forEach((btn) => {
      btn.addEventListener("click", () => {
        const seg = cur.segments[Number(btn.dataset.sidx)];
        if (seg) jumpLeftVideo(seg.refClipId || getActiveClip()?.id, seg.refStart, seg.refEnd, true);
      });
    });
    listEl.querySelectorAll(".cr-sh-jump-ref").forEach((btn) => {
      btn.addEventListener("click", () => {
        const seg = cur.segments[Number(btn.dataset.sidx)];
        const shIdx = Number(btn.dataset.shidx);
        if (!seg || !(seg.refEnd > seg.refStart)) return;
        const shots = seg.shots || [];
        const totalDur = shots.reduce((a, x) => a + (Number(x.duration) || 2.5), 0) || 1;
        const beforeDur = shots.slice(0, shIdx).reduce((a, x) => a + (Number(x.duration) || 2.5), 0);
        const curDur = Number(shots[shIdx]?.duration) || 2.5;
        const refSpan = seg.refEnd - seg.refStart;
        const t0 = seg.refStart + (beforeDur / totalDur) * refSpan;
        const t1 = Math.min(seg.refEnd, t0 + (curDur / totalDur) * refSpan);
        jumpLeftVideo(seg.refClipId || getActiveClip()?.id, t0, Math.max(t0 + 1, t1), true);
      });
    });
    listEl.querySelectorAll(".cr-shot-thumb-img").forEach((img) => {
      img.addEventListener("click", () => {
        const overlay = document.createElement("div");
        overlay.className = "cr-img-zoom-overlay";
        overlay.innerHTML = `<img src="${esc(img.dataset.full)}" alt="放大预览" />`;
        overlay.addEventListener("click", () => overlay.remove());
        document.body.appendChild(overlay);
      });
    });
    listEl.querySelectorAll(".cr-sh-gen-img").forEach((btn) => {
      btn.addEventListener("click", () => requestSingleShotImage(Number(btn.dataset.sidx), Number(btn.dataset.shidx)));
    });
    listEl.querySelectorAll(".cr-sh-dur").forEach((el) => {
      el.addEventListener("change", () => {
        const seg = cur.segments[Number(el.dataset.sidx)];
        seg.shots[Number(el.dataset.shidx)].duration = Math.max(0.5, Number(el.value) || 2);
        renumberSegShots(seg);
        scheduleSave();
        renderStoryboardStage();
      });
    });
    listEl.querySelectorAll(".cr-sh-title").forEach((el) => {
      el.addEventListener("input", () => { cur.segments[Number(el.dataset.sidx)].shots[Number(el.dataset.shidx)].title = el.value; scheduleSave(); });
    });
    listEl.querySelectorAll(".cr-sh-camera").forEach((el) => {
      el.addEventListener("input", () => { cur.segments[Number(el.dataset.sidx)].shots[Number(el.dataset.shidx)].camera = el.value; scheduleSave(); });
    });
    listEl.querySelectorAll(".cr-sh-who").forEach((el) => {
      el.addEventListener("input", () => { cur.segments[Number(el.dataset.sidx)].shots[Number(el.dataset.shidx)].who = el.value; scheduleSave(); });
    });
    listEl.querySelectorAll(".cr-sh-what").forEach((el) => {
      el.addEventListener("input", () => { cur.segments[Number(el.dataset.sidx)].shots[Number(el.dataset.shidx)].what = el.value; scheduleSave(); });
    });
    listEl.querySelectorAll(".cr-sh-mood").forEach((el) => {
      el.addEventListener("input", () => { cur.segments[Number(el.dataset.sidx)].shots[Number(el.dataset.shidx)].mood = el.value; scheduleSave(); });
    });
    listEl.querySelectorAll(".cr-sh-audio").forEach((el) => {
      el.addEventListener("input", () => { cur.segments[Number(el.dataset.sidx)].shots[Number(el.dataset.shidx)].audio = el.value; scheduleSave(); });
    });
    listEl.querySelectorAll(".cr-sh-visual").forEach((el) => {
      el.addEventListener("input", () => { cur.segments[Number(el.dataset.sidx)].shots[Number(el.dataset.shidx)].visual = el.value; scheduleSave(); });
    });
    listEl.querySelectorAll(".cr-sh-note").forEach((el) => {
      el.addEventListener("input", () => {
        cur.segments[Number(el.dataset.sidx)].shots[Number(el.dataset.shidx)].directorNote = el.value;
        scheduleSave();
      });
    });
    listEl.querySelectorAll(".cr-sh-send-one").forEach((btn) => {
      btn.addEventListener("click", () => dispatchShotEdits(Number(btn.dataset.sidx), [Number(btn.dataset.shidx)]));
    });
    listEl.querySelectorAll(".cr-sh-batch-send").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sIdx = Number(btn.dataset.sidx);
        const seg = cur.segments[sIdx];
        const idxs = (seg?.shots || []).map((x, i) => (String(x.directorNote || "").trim() ? i : -1)).filter((i) => i >= 0);
        dispatchShotEdits(sIdx, idxs);
      });
    });
    listEl.querySelectorAll(".cr-sh-undo").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sh = cur.segments[Number(btn.dataset.sidx)].shots[Number(btn.dataset.shidx)];
        if (!sh?.prevSnapshot) return;
        Object.assign(sh, sh.prevSnapshot);
        delete sh.prevSnapshot;
        sh.editState = "";
        scheduleSave();
        renderStoryboardStage();
        toast(`↩ 已退回 镜${sh.shotNo} 改前旧版`);
      });
    });
    listEl.querySelectorAll(".cr-sh-up").forEach((btn) => {
      btn.addEventListener("click", () => {
        const seg = cur.segments[Number(btn.dataset.sidx)];
        const i = Number(btn.dataset.shidx);
        if (i <= 0) return;
        [seg.shots[i - 1], seg.shots[i]] = [seg.shots[i], seg.shots[i - 1]];
        renumberSegShots(seg);
        scheduleSave();
        renderStoryboardStage();
      });
    });
    listEl.querySelectorAll(".cr-sh-down").forEach((btn) => {
      btn.addEventListener("click", () => {
        const seg = cur.segments[Number(btn.dataset.sidx)];
        const i = Number(btn.dataset.shidx);
        if (i >= seg.shots.length - 1) return;
        [seg.shots[i + 1], seg.shots[i]] = [seg.shots[i], seg.shots[i + 1]];
        renumberSegShots(seg);
        scheduleSave();
        renderStoryboardStage();
      });
    });
    listEl.querySelectorAll(".cr-sh-insert").forEach((btn) => {
      btn.addEventListener("click", () => {
        const seg = cur.segments[Number(btn.dataset.sidx)];
        const i = Number(btn.dataset.shidx);
        seg.shots.splice(i + 1, 0, {
          shotNo: i + 2,
          duration: 2.5,
          title: "新增镜头（待写）",
          camera: "85mm近景",
          who: "",
          what: "",
          mood: "",
          audio: "无对白",
          visual: "",
          directorNote: "",
        });
        renumberSegShots(seg);
        scheduleSave();
        renderStoryboardStage();
        toast("＋ 已在下方插入新镜头并自动重排镜号");
      });
    });
    listEl.querySelectorAll(".cr-sh-del").forEach((btn) => {
      btn.addEventListener("click", () => {
        const seg = cur.segments[Number(btn.dataset.sidx)];
        const i = Number(btn.dataset.shidx);
        if (seg.shots.length <= 1) return toast("至少保留 1 个镜头");
        seg.shots.splice(i, 1);
        renumberSegShots(seg);
        scheduleSave();
        renderStoryboardStage();
        toast("已删除该镜头并自动重排镜号");
      });
    });
  }

  // ========================================================================
  // Event Binding & Full DaVinci Keyboard Shortcuts
  // ========================================================================
  function bindEventsOnce() {
    if (cState.initialized) return;
    cState.initialized = true;

    $("crProjectSelect")?.addEventListener("change", (e) => { if (e.target.value) loadProjectListAndOpen(e.target.value); });
    $("crNewProjBtn")?.addEventListener("click", createNewProject);
    $("crTitleInput")?.addEventListener("input", (e) => { if (cState.project) { cState.project.title = e.target.value; scheduleSave(); } });
    $("crEpInput")?.addEventListener("input", (e) => { if (cState.project) { cState.project.episodeNo = Number(e.target.value) || 1; scheduleSave(); } });

    $("crModeAdaptBtn")?.addEventListener("click", () => { if (cState.project) { cState.project.mode = "adapt"; scheduleSave(true); renderAll(); } });
    $("crModeScratchBtn")?.addEventListener("click", () => { if (cState.project) { cState.project.mode = "scratch"; scheduleSave(true); renderAll(); } });
    $("crModeRemixBtn")?.addEventListener("click", () => { if (cState.project) { cState.project.mode = "remix"; scheduleSave(true); renderAll(); window.RemixV22?.refreshMeta?.(); } });
    $("crOutScriptBtn")?.addEventListener("click", () => { if (cState.project) { cState.project.outputTarget = "script"; scheduleSave(true); renderTopbar(); } });
    $("crOutBoardBtn")?.addEventListener("click", () => { if (cState.project) { cState.project.outputTarget = "storyboard"; scheduleSave(true); renderTopbar(); } });

    $("crReloadProjectBtn")?.addEventListener("click", () => reloadCurrentProject(true));
    $("crCreativeModeSelect")?.addEventListener("change", async (e) => {
      if (!cState.project) return;
      const modeId = e.target.value;
      cState.project.methodology = { ...(cState.project.methodology || {}), creativeMode: modeId };
      const obj = (cState.creativeModes || []).find((m) => m.id === modeId);
      if (obj?.selectedDocs) cState.project.methodology.selectedDocs = [...obj.selectedDocs];
      await scheduleSave(true);
      toast(`已切换创作风格：${obj ? `${obj.label}（${obj.shortDesc}）` : modeId}`);
    });
    $("crSyncPullBtn")?.addEventListener("click", () => reloadCurrentProject(true));
    $("crCopyHandoffBtn")?.addEventListener("click", copyHandoffPrompt);
    $("crExportDownstreamBtn")?.addEventListener("click", openExportModal);

    $("crSourceTapeBtn")?.addEventListener("click", () => {
      cState.sourceTapeMode = !cState.sourceTapeMode;
      renderLeftPane();
      toast(cState.sourceTapeMode ? "🎞️ 已开启源磁带模式：所有参考片连成一条连续扫片" : "已切回单条参考片模式");
    });

    $("crStepScriptBtn")?.addEventListener("click", () => { if (cState.project) { cState.project.stage = "script"; scheduleSave(true); renderRightPane(); } });
    $("crStepBoardBtn")?.addEventListener("click", () => { if (cState.project) { cState.project.stage = "storyboard"; scheduleSave(true); renderRightPane(); } });
    $("crConvertToBoardBtn")?.addEventListener("click", dispatchStoryboardConversion);
    $("crReconvertBoardBtn")?.addEventListener("click", dispatchStoryboardConversion);
    $("crLockScriptBtn")?.addEventListener("click", () => {
      if (!cState.project) return;
      cState.project.scriptLocked = !cState.project.scriptLocked;
      cState.project.scriptLockedVersion = cState.project.scriptLocked ? cState.project.activeScriptVersion : null;
      scheduleSave(true);
      renderRightPane();
      toast(cState.project.scriptLocked ? `🔒 已锁定剧本 v${cState.project.scriptLockedVersion}` : "已解锁剧本");
    });

    $("crUploadClipInput")?.addEventListener("change", async (e) => {
      for (const f of Array.from(e.target.files || [])) {
        try { await uploadClipFile(f); } catch (err) { toast(err.message); }
      }
      e.target.value = "";
    });
    $("crRecentClipBtn")?.addEventListener("click", () => openRecentPickerModal("reference"));

    const wrap = $("crViewerWrap");
    if (wrap) {
      wrap.addEventListener("dragover", (e) => { e.preventDefault(); wrap.classList.add("drag-over"); });
      wrap.addEventListener("dragleave", () => wrap.classList.remove("drag-over"));
      wrap.addEventListener("drop", async (e) => {
        e.preventDefault();
        wrap.classList.remove("drag-over");
        for (const f of Array.from(e.dataTransfer?.files || [])) {
          if (f.type.startsWith("video/")) {
            try { await uploadClipFile(f); } catch (err) { toast(err.message); }
          }
        }
      });
    }

    // Overview bar
    const ovBar = $("crOverviewBar");
    const hoverLine = $("crOverviewHoverLine");
    const hoverTip = $("crOverviewHoverTip");
    $("crHoverScrubChk")?.addEventListener("change", (e) => { cState.hoverScrubEnabled = e.target.checked; });

    if (ovBar) {
      const calcRatio = (clientX) => {
        const rect = ovBar.getBoundingClientRect();
        return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      };

      ovBar.addEventListener("mousedown", (e) => {
        stopAssemblyPlayback();
        shuttleStop(false);
        cState.isDraggingOverview = true;
        seekToGlobalRatio(calcRatio(e.clientX), false);
      });
      window.addEventListener("mousemove", (e) => {
        if (cState.isDraggingOverview) seekToGlobalRatio(calcRatio(e.clientX), false);
      });
      window.addEventListener("mouseup", () => { cState.isDraggingOverview = false; });

      ovBar.addEventListener("mousemove", (e) => {
        const ratio = calcRatio(e.clientX);
        const m = getTimelineMetrics();
        const t = ratio * m.totalDuration;
        if (hoverLine) {
          hoverLine.classList.remove("hidden");
          hoverLine.style.left = `${(ratio * 100).toFixed(2)}%`;
        }
        if (hoverTip) {
          hoverTip.classList.remove("hidden");
          hoverTip.style.left = `${Math.max(8, Math.min(92, ratio * 100)).toFixed(2)}%`;
          hoverTip.textContent = fmtSec(t);
        }
        if (cState.hoverScrubEnabled && !cState.isDraggingOverview && !cState.assemblyPlaying && cState.shuttleSpeed === 0) {
          const now = performance.now();
          if (now - cState.lastHoverSeekAt > 55) {
            cState.lastHoverSeekAt = now;
            const vid = $("crRefVideo");
            if (vid && vid.src && vid.paused) seekToGlobalRatio(ratio, false);
          }
        }
      });
      ovBar.addEventListener("mouseleave", () => {
        hoverLine?.classList.add("hidden");
        hoverTip?.classList.add("hidden");
      });
    }

    // Video events
    const vid = $("crRefVideo");
    if (vid) {
      vid.addEventListener("loadedmetadata", () => {
        if ($("crRefDuration")) $("crRefDuration").textContent = fmtSec(vid.duration);
        const clip = getActiveClip();
        if (clip && !clip.duration && Number.isFinite(vid.duration)) {
          clip.duration = Number(vid.duration.toFixed(2));
          scheduleSave();
        }
        renderOverviewMarksOverlay();
        updateOverviewProgress();
      });
      vid.addEventListener("timeupdate", () => {
        updateOverviewProgress();
        if (cState.assemblyPlaying) {
          const marks = cState.project?.marks || [];
          const curMk = marks[cState.assemblyIdx];
          if (curMk && vid.currentTime >= (Number(curMk.end) || 0) - 0.06) {
            playAssemblyAtIndex(cState.assemblyIdx + 1);
          }
          return;
        }
        if (cState.loopEnabled && cState.loopOut > cState.loopIn && vid.currentTime >= cState.loopOut) {
          vid.currentTime = cState.loopIn;
        }
      });
      vid.addEventListener("ended", () => {
        if (cState.assemblyPlaying) {
          playAssemblyAtIndex(cState.assemblyIdx + 1);
          return;
        }
        if (cState.sourceTapeMode && (cState.project?.clips || []).length > 1) {
          const clips = cState.project.clips;
          const idx = clips.findIndex((c) => c.id === cState.activeClipId);
          if (idx >= 0 && idx + 1 < clips.length) {
            const nextClip = clips[idx + 1];
            const spd = cState.shuttleSpeed > 0 ? cState.shuttleSpeed : 1;
            cState.activeClipId = nextClip.id;
            renderLeftPane();
            fetchWaveformForActiveClip();
            vid.onloadedmetadata = () => {
              vid.onloadedmetadata = null;
              vid.currentTime = 0;
              vid.playbackRate = spd;
              vid.play().catch(() => {});
            };
            return;
          }
        }
        shuttleStop(false);
      });
      vid.addEventListener("play", () => { if ($("crPlayBtn")) $("crPlayBtn").textContent = "⏸"; });
      vid.addEventListener("pause", () => { if ($("crPlayBtn")) $("crPlayBtn").textContent = "▶"; });
    }

    // Transport buttons
    $("crShuttleRevBtn")?.addEventListener("click", shuttleReverse);
    $("crShuttleFwdBtn")?.addEventListener("click", shuttleForward);
    $("crPlayBtn")?.addEventListener("click", () => {
      stopAssemblyPlayback();
      if (!vid || !vid.src) return;
      if (cState.shuttleSpeed < 0 || !vid.paused) shuttleStop(false);
      else {
        cState.shuttleSpeed = 1;
        vid.playbackRate = 1;
        vid.play().catch(() => {});
      }
    });
    $("crStepBackBtn")?.addEventListener("click", () => {
      stopAssemblyPlayback();
      shuttleStop(false);
      if (vid && vid.src) {
        vid.currentTime = Math.max(0, vid.currentTime - 1 / 24);
        updateOverviewProgress();
      }
    });
    $("crStepFwdBtn")?.addEventListener("click", () => {
      stopAssemblyPlayback();
      shuttleStop(false);
      if (vid && vid.src) {
        vid.currentTime = Math.min(vid.duration || 9999, vid.currentTime + 1 / 24);
        updateOverviewProgress();
      }
    });
    $("crSetInBtn")?.addEventListener("click", handleMarkIn);
    $("crSetOutBtn")?.addEventListener("click", handleMarkOutAndSlice);
    $("crLoopIn")?.addEventListener("change", (e) => { cState.loopIn = Number(e.target.value) || 0; });
    $("crLoopOut")?.addEventListener("change", (e) => { cState.loopOut = Number(e.target.value) || 15; });
    $("crLoopChk")?.addEventListener("change", (e) => { cState.loopEnabled = e.target.checked; });
    $("crAddMarkBtn")?.addEventListener("click", () => {
      const inT = Number($("crLoopIn")?.value || cState.loopIn || 0);
      const outT = Number($("crLoopOut")?.value || cState.loopOut || inT + 8);
      addMarkedSegment(inT, outT);
    });
    $("crAnalyzeCutsBtn")?.addEventListener("click", analyzeCurrentClipCuts);
    $("crHideCutStripBtn")?.addEventListener("click", () => { cState.showCutStrip = false; renderLeftPane(); });

    // Rough-Cut Assembly buttons
    $("crUndoBtn")?.addEventListener("click", undoUnified);
    $("crRedoBtn")?.addEventListener("click", redoUnified);
    $("crShortcutHelpBtn")?.addEventListener("click", () => $("crShortcutModal")?.classList.toggle("hidden"));
    $("crPlayAssemblyBtn")?.addEventListener("click", toggleAssemblyPlayback);
    $("crAssemblyBgmBtn")?.addEventListener("click", () => openRecentPickerModal("audio"));
    $("crMuteRefChk")?.addEventListener("change", (e) => {
      cState.muteRefAudio = e.target.checked;
      if (vid) vid.muted = cState.muteRefAudio;
      if (cState.assemblyPlaying) {
        cState.assemblyBgmAudio.volume = cState.muteRefAudio ? 0.65 : 0.3;
      }
    });
    $("crClearMarksBtn")?.addEventListener("click", () => {
      if (!cState.project?.marks?.length) return;
      if (!window.confirm("确定清空当前所有粗剪段（右屏对应卡片也会同步清空，可用 ⌘Z 撤回）？")) return;
      stopAssemblyPlayback();
      pushUnifiedHistory("清空全部段");
      cState.project.marks = [];
      cState.selectedMarkId = "";
      syncMarksToScriptSegments();
      scheduleSave(true);
      renderOverviewMarksOverlay();
      renderAssemblyTrack();
      renderScriptStage();
      toast("已同步清空左右段落（按 ⌘Z 可一键恢复）");
    });

    // Right source box
    $("crSourceHd")?.addEventListener("click", () => { cState.sourceOpen = !cState.sourceOpen; renderSourceBox(); });
    $("crImportScriptSelect")?.addEventListener("change", async (e) => {
      const rel = e.target.value;
      if (!rel || !cState.project) return;
      try {
        const res = await apiJson(`/api/create/source-script?rel=${encodeURIComponent(rel)}`);
        cState.project.sourceMaterial = { title: res.name, sourcePath: res.relPath, text: res.text };
        cState.sourceOpen = true;
        scheduleSave(true);
        renderSourceBox();
        renderScriptStage();
        toast(`📖 已载入原稿：${res.name}（识别 ${res.segments.length} 段）`);
      } catch (err) {
        toast(`导入失败：${err.message}`);
      }
    });
    $("crUploadSourceInput")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file || !cState.project) return;
      try {
        const text = await file.text();
        cState.project.sourceMaterial = { title: file.name, sourcePath: file.name, text };
        cState.sourceOpen = true;
        scheduleSave(true);
        renderSourceBox();
        renderScriptStage();
        toast(`📄 已导入原稿：${file.name}`);
      } catch (err) {
        toast(`读取失败：${err.message}`);
      }
      e.target.value = "";
    });
    $("crSourceText")?.addEventListener("input", (e) => {
      if (!cState.project) return;
      cState.project.sourceMaterial.text = e.target.value;
      scheduleSave();
      const segs = parseSourceSegments(e.target.value);
      if ($("crSourceMetaInfo")) {
        $("crSourceMetaInfo").textContent = e.target.value.length
          ? `已载入 ${e.target.value.length} 字 · 自动识别 ${segs.length} 个段落`
          : "尚未载入原稿";
      }
    });
    $("crSourceText")?.addEventListener("blur", () => { scheduleSave(true); renderScriptStage(); });
    $("crClearSourceBtn")?.addEventListener("click", () => {
      if (!cState.project) return;
      cState.project.sourceMaterial = { title: "", sourcePath: "", text: "" };
      scheduleSave(true);
      renderSourceBox();
      renderScriptStage();
    });

    $("crScratchCast")?.addEventListener("input", (e) => { if (cState.project) { cState.project.scratchBrief.cast = e.target.value; scheduleSave(); } });
    $("crScratchPremise")?.addEventListener("input", (e) => { if (cState.project) { cState.project.scratchBrief.premise = e.target.value; scheduleSave(); } });

    // Script & storyboard tools
    $("crToggleDiffBtn")?.addEventListener("click", () => { cState.showScriptDiff = !cState.showScriptDiff; renderScriptStage(); });
    $("crPickBgmBtn")?.addEventListener("click", () => openRecentPickerModal("audio"));
    $("crAuditionBtn")?.addEventListener("click", toggleScriptAudition);
    $("crStopAuditionBtn")?.addEventListener("click", stopAudition);
    $("crAddSegBtn")?.addEventListener("click", () => {
      const cur = getActiveScript();
      if (!cur) return;
      pushUnifiedHistory("手动加一段");
      const n = (cur.segments || []).length + 1;
      cur.segments.push({
        id: `seg_${Date.now().toString(36)}`,
        segNo: n,
        title: `第${String(n).padStart(2, "0")}段`,
        refClipId: "",
        refClipLabel: "",
        refStart: 0,
        refEnd: 0,
        targetDuration: 15,
        discussionNote: "",
        content: "",
      });
      scheduleSave(true);
      renderScriptStage();
    });
    $("crToggleAssetsBtn")?.addEventListener("click", () => { cState.showAssetsDrawer = !cState.showAssetsDrawer; renderStoryboardStage(); });

    // Modals
    $("crConfirmExportBtn")?.addEventListener("click", confirmExportDownstream);
    $("crJumpEditBtn")?.addEventListener("click", () => {
      $("crExportModal")?.classList.add("hidden");
      window.switchPageTo?.("edit");
    });
    $("crJumpScriptBoardBtn")?.addEventListener("click", () => {
      $("crExportModal")?.classList.add("hidden");
      window.switchPageTo?.("scriptboard");
    });
    $("crJumpCompareBtn")?.addEventListener("click", () => {
      $("crExportModal")?.classList.add("hidden");
      window.switchPageTo?.("edit");
      setTimeout(() => window.DualDeckV22?.setPass2Mode?.(true), 80);
    });
    $("crOpenExportFinderBtn")?.addEventListener("click", async () => {
      const out = cState.lastExportOutputs || cState.project?.lastExport || {};
      const rel = out.storyboardRelPath || out.assetRelPath || out.scriptRelPath || "";
      if (!rel) return toast("暂无可打开的导出文件");
      try {
        const r = await apiJson("/api/open-in-finder", { method: "POST", body: JSON.stringify({ relPath: rel }) });
        if (r.ok) toast("📂 已在访达中定位导出文件，可直接拖进墨鱼丸！");
      } catch (err) {
        toast(`打开访达失败：${err.message}`);
      }
    });

    window.addEventListener("resize", () => {
      if (cState.active) drawOverviewWaveform();
    });

    // Full DaVinci Cut-Page Keyboard Shortcuts
    document.addEventListener("keydown", (e) => {
      if (!cState.active) return;
      const pageEl = $("pageCreate");
      if (!pageEl || pageEl.classList.contains("hidden")) return;

      const tag = (e.target?.tagName || "").toLowerCase();
      const inInput = tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable;

      if (e.key === "Escape") {
        if (inInput) {
          e.preventDefault();
          e.target.blur();
          showShuttleHud("⌨️ 已回到剪辑模式", false, false);
          return;
        }
        const scModal = $("crShortcutModal");
        if (scModal && !scModal.classList.contains("hidden")) {
          e.preventDefault();
          scModal.classList.add("hidden");
          return;
        }
        if (cState.pendingInSec != null) {
          e.preventDefault();
          cState.pendingInSec = null;
          updatePendingInBadge();
          renderOverviewMarksOverlay();
          showShuttleHud("已取消起点 I", false, false);
        }
        return;
      }

      if (inInput) return;

      const key = e.key.toLowerCase();

      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        if (key === "z" && !e.shiftKey) {
          e.preventDefault();
          undoUnified();
          return;
        }
        if ((key === "z" && e.shiftKey) || (key === "y" && !e.shiftKey)) {
          e.preventDefault();
          redoUnified();
          return;
        }
        return;
      }
      if (e.altKey) return;

      if (e.key === " " && e.shiftKey) {
        e.preventDefault();
        toggleAssemblyPlayback();
        return;
      }

      if (e.key === "?" || (e.key === "/" && e.shiftKey)) {
        e.preventDefault();
        $("crShortcutModal")?.classList.toggle("hidden");
        return;
      }

      if (key === "l") {
        e.preventDefault();
        shuttleForward();
      } else if (key === "j") {
        e.preventDefault();
        shuttleReverse();
      } else if (key === "k") {
        e.preventDefault();
        stopAssemblyPlayback();
        shuttleStop(true);
      } else if (key === "i") {
        e.preventDefault();
        handleMarkIn();
      } else if (key === "p" || key === "o") {
        e.preventDefault();
        handleMarkOutAndSlice();
      } else if (key === "x") {
        if (cState.pendingInSec != null) {
          e.preventDefault();
          cState.pendingInSec = null;
          updatePendingInBadge();
          renderOverviewMarksOverlay();
          showShuttleHud("已取消起点 I", false, false);
        }
      } else if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        deleteSelectedMark();
      } else if (key === "q") {
        e.preventDefault();
        trimSelectedMarkToPlayhead("start");
      } else if (key === "w") {
        e.preventDefault();
        trimSelectedMarkToPlayhead("end");
      } else if (e.key === "[") {
        e.preventDefault();
        moveSelectedMark(-1);
      } else if (e.key === "]") {
        e.preventDefault();
        moveSelectedMark(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        selectAdjacentMark(-1);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        selectAdjacentMark(1);
      } else if (key === "m") {
        e.preventDefault();
        toggleMuteRef();
      } else if (key === " ") {
        const v = $("crRefVideo");
        if (v && v.src) {
          e.preventDefault();
          stopAssemblyPlayback();
          if (cState.shuttleSpeed < 0 || !v.paused) shuttleStop(false);
          else {
            cState.shuttleSpeed = 1;
            v.playbackRate = 1;
            v.play().catch(() => {});
          }
        }
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const v = $("crRefVideo");
        if (v && v.src) {
          e.preventDefault();
          stopAssemblyPlayback();
          shuttleStop(false);
          const step = e.shiftKey ? 1.0 : 1 / 24;
          v.currentTime = Math.max(0, Math.min(v.duration || 9999, v.currentTime + (e.key === "ArrowRight" ? step : -step)));
          updateOverviewProgress();
        }
      }
    });
  }

  window.__CR_BRIDGE = {
    getProject: () => cState.project,
    getActiveClip,
    scheduleSave,
    renderAll,
    renderLeftPane,
    apiJson,
    toast,
    jumpLeftVideo,
  };

  window.CreationStudio = {
    async activate() {
      cState.active = true;
      bindEventsOnce();
      if (!cState.project) {
        await loadProjectListAndOpen();
      } else {
        await reloadCurrentProject(false);
        startAutoWritebackPoll();
      }
    },
    deactivate() {
      cState.active = false;
      stopAutoWritebackPoll();
      stopAudition();
      stopAssemblyPlayback();
      shuttleStop(false);
    },
  };
})();
