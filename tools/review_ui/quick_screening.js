/**
 * 导演审片台 v2.4.9 · ▶ 审片式快播（Quick Screening）
 * 把「AI 改完的剧本 / 新段 / 多镜改动 / 整集剧本」直接变成可听可看的动态预演：
 *   - 逐拍字幕卡（段落 · 人物 · 动作 · 台词），多角色 edge-tts 配音，按真实语速/时长推进
 *   - 底部节拍时间轴可点跳、⏯ / ⏮ ⏭ / 倍速，A/B 方案一键切换对比
 *   - 看完直接「✅ 用这版」拍板（复用原有拍板流程），或「↩ 退回」
 * 对外：window.QuickScreening.open({ title, variants:[{label, beats}], onApprove(idx), onReject() })
 *       window.QuickScreening.beatsFromScript(markdown) / beatsFromShots(shots, segLabel)
 */
(() => {
  const SPEAKER_COLORS = ["#f59e0b", "#3b82f6", "#10b981", "#ec4899", "#a855f7", "#06b6d4", "#ef4444", "#84cc16"];
  const FWD_RATES = [1, 1.5, 2, 3];
  const REV_RATES = [1, 2, 3];
  const qs = {
    open: false,
    variants: [],
    vIdx: 0,
    scope: "changed", // "changed" | "full"
    idx: 0,
    playing: false,
    dir: 1, // 1 = forward (L), -1 = reverse shuttle (J)
    speed: 1,
    revRate: 1,
    timer: null,
    audio: null,
    ttsCache: new Map(),
    colorMap: new Map(),
    opts: {},
    seq: 0,
  };

  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const cleanMd = (s) =>
    String(s || "")
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .replace(/^\s*[-*>]\s*/, "")
      .trim();

  const isSilent = (d) => !d || /^(无|无对白|（无对白）|\(无对白\))$/.test(String(d).trim());

  function speakerColor(name) {
    const key = String(name || "旁白");
    if (!qs.colorMap.has(key)) qs.colorMap.set(key, SPEAKER_COLORS[qs.colorMap.size % SPEAKER_COLORS.length]);
    return qs.colorMap.get(key);
  }

  const dialogueSec = (text) => {
    const n = String(text || "").replace(/[，。！？、…—“”「」\s,.!?]/g, "").length;
    return Math.max(1.2, n / 4.2 + 0.6);
  };
  const actionSec = (text) => {
    const n = String(text || "").length;
    return Math.min(4.2, Math.max(1.4, n / 14));
  };

  // 角色名（语气）：“台词”  /  **角色**：「台词」 / 系统男音：“……”
  const DLG_RE = /^\s*[-*]?\s*\**([^\s：:（(*【】“”「」]{1,14}?)\**\s*(?:[（(]([^）)]{0,24})[）)])?\s*\**\s*[：:]\s*[“「"『](.+?)[”」"』]\s*(?:[（(][^）)]*[）)])?\s*$/;

  /** 剧本 Markdown → 节拍列表 */
  function beatsFromScript(md) {
    const text = String(md || "");
    const beats = [];
    const body = text.includes("## 四、") ? text.split("## 四、").slice(1).join("## 四、").split(/\n## 五、/)[0] : text;
    const parts = body.split(/\n(?=###?\s+第\s*\d+\s*段)/);
    let anySeg = false;
    for (const part of parts) {
      const hm = part.match(/^###?\s+第\s*0*(\d+)\s*段([^\n]*)/);
      if (!hm) continue;
      anySeg = true;
      const segNum = Number(hm[1]);
      const segTitle = cleanMd(hm[2]).replace(/^[·\s\-—：:]+/, "");
      const targetM = hm[2].match(/(\d+(?:\.\d+)?)\s*秒/);
      const segLabel = `第${String(segNum).padStart(2, "0")}段${segTitle ? ` · ${segTitle.replace(/[（(]\d+(?:\.\d+)?\s*秒[）)]/, "").trim()}` : ""}`;
      const lines = part.split(/\r?\n/).slice(1);
      let firstInSeg = true;
      for (let raw of lines) {
        const line = raw.trim();
        if (!line || /^---+$/.test(line) || /^>\s*\*\*/.test(line) || /^【(出场)?人物[：:]/.test(line) || /^```/.test(line)) continue;
        if (/^#{1,6}\s/.test(line)) continue;
        // 【信息音频：观众层；发声主体：…】元数据行跳过（真正的播报台词在紧随其后的台词行）
        if (/^【信息音频/.test(line) && !/[“「]/.test(line)) continue;
        const m = line.replace(/^【信息音频】\s*[：:]?\s*/, "").match(DLG_RE);
        if (m && !/^(场景|人物|道具|画面|动作|音效|时间)$/.test(m[1])) {
          beats.push({
            segNum,
            segLabel,
            segTarget: targetM ? Number(targetM[1]) : null,
            segStart: firstInSeg,
            kind: "dialogue",
            speaker: m[1].replace(/\*/g, ""),
            tone: m[2] || "",
            dialogue: m[3],
            action: "",
            duration: dialogueSec(m[3]),
          });
        } else {
          const act = cleanMd(line).replace(/^【[^】]{1,8}】\s*[：:]?\s*/, "");
          if (!act) continue;
          beats.push({
            segNum,
            segLabel,
            segTarget: targetM ? Number(targetM[1]) : null,
            segStart: firstInSeg,
            kind: "action",
            speaker: "",
            dialogue: "",
            action: act,
            duration: actionSec(act),
          });
        }
        firstInSeg = false;
      }
    }
    if (!anySeg && text.trim()) {
      // 无段标题的片段：整体当作一段
      return beatsFromScript(`### 第01段 · 改后片段\n${text}`);
    }
    // 按剧本标注的段时长收紧动作拍（成片里动作与台词并行，台词保持自然语速不动）
    const bySeg = new Map();
    for (const b of beats) {
      if (!bySeg.has(b.segLabel)) bySeg.set(b.segLabel, []);
      bySeg.get(b.segLabel).push(b);
    }
    for (const list of bySeg.values()) {
      const target = list[0].segTarget;
      if (!target) continue;
      const dlgSum = list.filter((b) => b.kind === "dialogue").reduce((a, b) => a + b.duration, 0);
      const acts = list.filter((b) => b.kind === "action");
      const actSum = acts.reduce((a, b) => a + b.duration, 0);
      if (!acts.length || dlgSum + actSum <= target) continue;
      const budget = Math.max(acts.length * 0.9, target - dlgSum);
      const k = budget / actSum;
      for (const b of acts) b.duration = Math.min(3.2, Math.max(0.9, b.duration * k));
    }
    return beats;
  }

  /** 分镜镜头数组 → 节拍列表 */
  function beatsFromShots(shots, segLabel = "改后片段", segNum = 1) {
    const beats = [];
    (shots || []).forEach((s, i) => {
      const dlgRaw = String(s.dialogue || s.台词 || "").trim();
      const m = dlgRaw.match(/^\s*([^：:（(“「]{1,14})\s*(?:[（(]([^）)]*)[）)])?\s*[：:]\s*[“「"]?(.+?)[”」"]?\s*(?:[（(][^）)]*[）)])*\s*$/);
      const action = cleanMd(s.action || s.title || "").slice(0, 160);
      beats.push({
        segNum,
        segLabel,
        segStart: i === 0,
        isShotBeat: true,
        kind: isSilent(dlgRaw) ? "action" : "dialogue",
        shotNo: s.shotNo || i + 1,
        speaker: !isSilent(dlgRaw) && m ? m[1] : "",
        tone: m?.[2] || "",
        dialogue: isSilent(dlgRaw) ? "" : m ? m[3] : dlgRaw,
        action,
        vfx: String(s.vfx || "").trim(),
        reaction: String(s.reaction || "").trim(),
        camera: s.camera || "",
        duration: Number(s.duration) || (isSilent(dlgRaw) ? actionSec(action) : dialogueSec(dlgRaw)),
        fixedDuration: Boolean(Number(s.duration)),
      });
    });
    return beats;
  }

  /** 从审片台 AI 回写方案（单个 variant 视图）构建节拍（默认只审改动段，保留全集切换） */
  function beatsFromProposal(view, ctx = {}) {
    if (!view) return { beats: [], fullBeats: [], changedSegNums: [] };
    const sr = view.scriptRewrite;
    if (sr?.fullScriptMarkdown) {
      const fullBeats = beatsFromScript(sr.fullScriptMarkdown);
      let changedNums = Array.isArray(sr.affectedSegNums)
        ? sr.affectedSegNums.map(Number).filter((n) => Number.isFinite(n) && n > 0)
        : [];
      if (!changedNums.length && view.autoJudgment?.targetSegNum) {
        changedNums = [Number(view.autoJudgment.targetSegNum)];
      }
      const changedSet = new Set(changedNums);
      const changedBeats = changedSet.size ? fullBeats.filter((b) => changedSet.has(Number(b.segNum))) : fullBeats;
      return {
        beats: changedBeats.length ? changedBeats : fullBeats,
        fullBeats,
        changedSegNums: changedBeats.length && changedBeats.length < fullBeats.length ? changedNums : [],
      };
    }
    if (Array.isArray(sr?.scriptSections) && sr.scriptSections.length) {
      const md = sr.scriptSections
        .map((sec) => `${sec.heading || `### 第${String(sec.segNum || 1).padStart(2, "0")}段 · ${sec.title || ""}`}\n${sec.body || sec.scriptText || sec.text || ""}`)
        .join("\n\n");
      const b = beatsFromScript(md);
      const nums = sr.scriptSections.map((s) => Number(s.segNum)).filter(Boolean);
      return { beats: b, fullBeats: b, changedSegNums: nums };
    }
    if (Array.isArray(view.replaceSegments?.segments) && view.replaceSegments.segments.length) {
      const rs = view.replaceSegments;
      const startNo = Number(rs.replaceFromSegNum || 1);
      const beats = [];
      const nums = [];
      rs.segments.forEach((seg, idx) => {
        const sNum = startNo + idx;
        nums.push(sNum);
        const label = `新第${String(sNum).padStart(2, "0")}段 · ${seg.title || `重排段${idx + 1}`}`;
        beats.push(...beatsFromShots(seg.shots || [], label, sNum));
      });
      return { beats, fullBeats: beats, changedSegNums: nums };
    }
    if (view.insertSegment?.shots?.length) {
      const ins = view.insertSegment;
      const b = beatsFromShots(ins.shots, `新段 · ${ins.title || "插入段"}`, ins.insertAtSegNum || 1);
      return { beats: b, fullBeats: b, changedSegNums: [Number(ins.insertAtSegNum || 1)] };
    }
    if (view.splitShot?.shots?.length) {
      const b = beatsFromShots(view.splitShot.shots, `拆镜 · 镜${view.splitShot.targetShotNo || ""}`);
      return { beats: b, fullBeats: b, changedSegNums: [] };
    }
    if (Array.isArray(view.shotOps) && view.shotOps.length && Array.isArray(ctx.baseShots)) {
      let shots = ctx.baseShots.map((s) => ({ ...s }));
      const touched = new Set();
      for (const op of view.shotOps) {
        const at = shots.findIndex((s) => Number(s.shotNo) === Number(op.anchorShotNo ?? op.shotNo));
        if (op.op === "delete" && at >= 0) {
          shots.splice(at, 1);
          touched.add(Math.max(0, at - 1));
        } else if (op.op === "update" && at >= 0) {
          shots[at] = { ...shots[at], ...op, ...(op.shot || {}) };
          touched.add(at);
        } else if (op.op === "insert" && op.shot) {
          const idx = at < 0 ? shots.length : op.position === "before" ? at : at + 1;
          shots.splice(idx, 0, { ...op.shot });
          touched.add(idx);
        } else if (op.op === "split" && at >= 0 && Array.isArray(op.shots)) {
          shots.splice(at, 1, ...op.shots);
          op.shots.forEach((_, k) => touched.add(at + k));
        }
      }
      const fullBeats = beatsFromShots(shots, ctx.segLabel || "改后整段");
      if (touched.size && touched.size < shots.length) {
        const minI = Math.max(0, Math.min(...touched) - 1);
        const maxI = Math.min(shots.length - 1, Math.max(...touched) + 1);
        return { beats: fullBeats.slice(minI, maxI + 1), fullBeats, changedSegNums: [] };
      }
      return { beats: fullBeats, fullBeats, changedSegNums: [] };
    }
    if (Array.isArray(view.multiShotChanges) && view.multiShotChanges.length && Array.isArray(ctx.baseShots)) {
      const byNo = new Map(view.multiShotChanges.map((c) => [Number(c.shotNo), c]));
      const shots = ctx.baseShots.map((s) => {
        const c = byNo.get(Number(s.shotNo));
        if (!c) return s;
        const pc = c.proposedChanges || c;
        return { ...s, ...pc, dialogue: pc.dialogue && !String(pc.dialogue).includes("未动") ? pc.dialogue : s.dialogue };
      });
      const fullBeats = beatsFromShots(shots, ctx.segLabel || "改后整段");
      const idxs = shots.map((s, i) => (byNo.has(Number(s.shotNo)) ? i : -1)).filter((i) => i >= 0);
      if (idxs.length && idxs.length < shots.length) {
        const minI = Math.max(0, Math.min(...idxs) - 1);
        const maxI = Math.min(shots.length - 1, Math.max(...idxs) + 1);
        return { beats: fullBeats.slice(minI, maxI + 1), fullBeats, changedSegNums: [] };
      }
      return { beats: fullBeats, fullBeats, changedSegNums: [] };
    }
    // 单镜微调：前镜 → 改后 → 后镜
    if (Array.isArray(ctx.baseShots) && ctx.targetShotNo) {
      const i = ctx.baseShots.findIndex((s) => Number(s.shotNo) === Number(ctx.targetShotNo));
      const cur = ctx.baseShots[i] || {};
      const dur = parseFloat(view.beforeAfter?.duration?.[1] || "") || Number(view.proposedChanges?.duration) || cur.duration;
      const dlg = view.beforeAfter?.dialogue?.[1] || view.proposedChanges?.dialogue;
      const after = {
        ...cur,
        duration: dur,
        action: view.beforeAfter?.action?.[1] || view.proposedChanges?.action || cur.action,
        vfx: view.beforeAfter?.vfx?.[1] || view.proposedChanges?.vfx || cur.vfx,
        reaction: view.beforeAfter?.reaction?.[1] || view.proposedChanges?.reaction || cur.reaction,
        dialogue: dlg && !String(dlg).includes("未动") ? dlg : cur.dialogue,
      };
      const list = [ctx.baseShots[i - 1], after, ctx.baseShots[i + 1]].filter(Boolean);
      const b = beatsFromShots(list, ctx.segLabel || "改后镜头");
      return { beats: b, fullBeats: b, changedSegNums: [] };
    }
    return { beats: [], fullBeats: [], changedSegNums: [] };
  }

  // =========================== 播放器 UI ===========================
  function ensureDom() {
    if (document.getElementById("qsOverlay")) return;
    const el = document.createElement("div");
    el.id = "qsOverlay";
    el.className = "qs-overlay hidden";
    el.innerHTML = `
      <div class="qs-card">
        <div class="qs-hd">
          <div class="qs-title" id="qsTitle">▶ 审片式快播</div>
          <div class="qs-vtabs" id="qsVTabs"></div>
          <div class="qs-scope-tabs" id="qsScopeTabs"></div>
          <div class="qs-meta" id="qsMeta"></div>
          <button type="button" class="btn btn-xs btn-ghost" id="qsCloseBtn">✕ 关闭</button>
        </div>
        <div class="qs-stage" id="qsStage">
          <div class="qs-seg" id="qsSeg"></div>
          <div class="qs-vfx hidden" id="qsVfx"></div>
          <div class="qs-action" id="qsAction"></div>
          <div class="qs-line" id="qsLine">
            <div class="qs-avatar" id="qsAvatar"></div>
            <div class="qs-dlg-wrap">
              <div class="qs-speaker" id="qsSpeaker"></div>
              <div class="qs-dlg" id="qsDlg"></div>
            </div>
          </div>
          <div class="qs-progress"><div class="qs-progress-bar" id="qsBar"></div></div>
        </div>
        <div class="qs-timeline" id="qsTimeline"></div>
        <div class="qs-ft">
          <div class="qs-ctrl">
            <button type="button" class="btn btn-sm btn-ghost" id="qsPrevBtn" title="上一拍（←）">⏮</button>
            <div class="qs-jkl" title="达芬奇/PR 经典 JKL 穿梭：J 倒退(连按加速) · K 暂停 · L 正播(连按 1×→1.5×→2×→3×)">
              <button type="button" class="qs-jkl-btn" id="qsJBtn">⏪ J 倒退</button>
              <button type="button" class="qs-jkl-btn" id="qsKBtn">⏸ K 停</button>
              <button type="button" class="qs-jkl-btn" id="qsLBtn">▶ L 1×</button>
            </div>
            <button type="button" class="btn btn-sm btn-ghost" id="qsNextBtn" title="下一拍（→）">⏭</button>
            <select id="qsSpeed" class="btn btn-sm btn-ghost" title="倍速">
              <option value="0.75">0.75×</option><option value="1" selected>1×</option><option value="1.5">1.5×</option><option value="2">2×</option><option value="3">3×</option>
            </select>
            <span class="muted-xs" id="qsPos"></span>
          </div>
          <div class="qs-decide" id="qsDecide">
            <button type="button" class="btn btn-sm btn-warn-ghost" id="qsRejectBtn">↩ 没对·退回</button>
            <button type="button" class="btn btn-sm btn-success" id="qsApproveBtn">✅ 用这版</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(el);
    document.getElementById("qsCloseBtn").onclick = close;
    document.getElementById("qsJBtn").onclick = () => pressJ(false);
    document.getElementById("qsKBtn").onclick = () => pressK();
    document.getElementById("qsLBtn").onclick = () => pressL(false);
    document.getElementById("qsPrevBtn").onclick = () => jump(qs.idx - 1);
    document.getElementById("qsNextBtn").onclick = () => jump(qs.idx + 1);
    document.getElementById("qsSpeed").onchange = (e) => {
      setForwardSpeed(Number(e.target.value) || 1);
    };
    document.getElementById("qsApproveBtn").onclick = () => {
      const i = qs.vIdx;
      const cb = qs.opts.onApprove;
      close();
      cb && cb(i);
    };
    document.getElementById("qsRejectBtn").onclick = () => {
      const cb = qs.opts.onReject;
      close();
      cb && cb();
    };
    document.addEventListener(
      "keydown",
      (e) => {
        if (!qs.open) return;
        const tag = document.activeElement?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        const k = e.key.toLowerCase();
        if (e.code === "Space") {
          e.preventDefault();
          e.stopImmediatePropagation();
          qs.playing ? pause() : play();
        } else if (k === "j") {
          e.preventDefault();
          e.stopImmediatePropagation();
          pressJ(e.shiftKey);
        } else if (k === "k") {
          e.preventDefault();
          e.stopImmediatePropagation();
          pressK();
        } else if (k === "l") {
          e.preventDefault();
          e.stopImmediatePropagation();
          pressL(e.shiftKey);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          e.stopImmediatePropagation();
          jump(qs.idx + 1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopImmediatePropagation();
          jump(qs.idx - 1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopImmediatePropagation();
          close();
        }
      },
      true
    );
  }

  function updateJklUi() {
    const jBtn = document.getElementById("qsJBtn");
    const kBtn = document.getElementById("qsKBtn");
    const lBtn = document.getElementById("qsLBtn");
    const sel = document.getElementById("qsSpeed");
    if (!jBtn || !kBtn || !lBtn) return;
    const isRev = qs.playing && qs.dir === -1;
    const isFwd = qs.playing && qs.dir === 1;
    jBtn.classList.toggle("active", isRev);
    kBtn.classList.toggle("active", !qs.playing);
    lBtn.classList.toggle("active", isFwd);
    jBtn.textContent = isRev ? `⏪ J -${qs.revRate}×` : "⏪ J 倒退";
    lBtn.textContent = isFwd ? `▶ L ${qs.speed}×` : `▶ L ${qs.speed}×`;
    if (sel && sel.value !== String(qs.speed)) sel.value = String(qs.speed);
  }

  function setForwardSpeed(rate) {
    qs.speed = rate;
    if (qs.audio) qs.audio.playbackRate = Math.min(2.5, Math.max(0.5, rate));
    updateJklUi();
  }

  function pressK() {
    pause();
    updateJklUi();
  }

  function pressL(slow = false) {
    if (slow) {
      setForwardSpeed(0.75);
      if (!qs.playing || qs.dir !== 1) play();
      return;
    }
    if (!qs.playing || qs.dir !== 1) {
      qs.dir = 1;
      qs.speed = 1;
      play();
    } else {
      const next = FWD_RATES[(FWD_RATES.indexOf(qs.speed) + 1) % FWD_RATES.length];
      setForwardSpeed(next);
      if (typeof window.showToast === "function") window.showToast(`▶ L 正向 ${next}× 加速`);
    }
  }

  function pressJ(stepOnly = false) {
    if (stepOnly) {
      pause();
      jump(qs.idx - 1);
      return;
    }
    if (!qs.playing || qs.dir !== -1) {
      stopMedia();
      try { window.speechSynthesis?.cancel(); } catch {}
      qs.playing = true;
      qs.dir = -1;
      qs.revRate = 1;
      qs.idx = Math.max(0, qs.idx - 1);
      updateJklUi();
      runReverseShuttle();
    } else {
      qs.revRate = REV_RATES[(REV_RATES.indexOf(qs.revRate) + 1) % REV_RATES.length];
      updateJklUi();
      if (typeof window.showToast === "function") window.showToast(`⏪ J 倒退 -${qs.revRate}×`);
    }
  }

  function runReverseShuttle() {
    const mySeq = ++qs.seq;
    const stepBack = () => {
      if (mySeq !== qs.seq || !qs.playing || qs.dir !== -1) return;
      renderBeat();
      if (qs.idx <= 0) {
        pause();
        if (typeof window.showToast === "function") window.showToast("⏪ 已倒回开头");
        return;
      }
      const intervalMs = Math.max(180, Math.round(950 / qs.revRate));
      qs.timer = setTimeout(() => {
        if (mySeq !== qs.seq || !qs.playing || qs.dir !== -1) return;
        qs.idx = Math.max(0, qs.idx - 1);
        stepBack();
      }, intervalMs);
    };
    stepBack();
  }

  const activeVariant = () => qs.variants[qs.vIdx] || { beats: [], fullBeats: [], changedSegNums: [] };
  const beats = () => {
    const v = activeVariant();
    if (qs.scope === "full" && Array.isArray(v.fullBeats) && v.fullBeats.length) return v.fullBeats;
    return v.beats || [];
  };

  function renderScopeTabs() {
    const wrap = document.getElementById("qsScopeTabs");
    if (!wrap) return;
    const v = activeVariant();
    const hasSplit = Array.isArray(v.fullBeats) && v.fullBeats.length > (v.beats || []).length;
    if (!hasSplit) {
      wrap.innerHTML = "";
      return;
    }
    const segHint = v.changedSegNums?.length ? `第${v.changedSegNums.join("、")}段` : `${(v.beats || []).length}拍`;
    wrap.innerHTML = `
      <button type="button" class="qs-scope-btn ${qs.scope === "changed" ? "active" : ""}" data-qs-scope="changed">🎯 只看改动(${segHint})</button>
      <button type="button" class="qs-scope-btn ${qs.scope === "full" ? "active" : ""}" data-qs-scope="full">🎬 看全集</button>`;
    wrap.querySelectorAll("[data-qs-scope]").forEach((b) => {
      b.onclick = () => {
        if (qs.scope === b.dataset.qsScope) return;
        pause();
        qs.scope = b.dataset.qsScope;
        qs.idx = 0;
        renderAll();
        play();
      };
    });
  }

  function renderTabs() {
    const wrap = document.getElementById("qsVTabs");
    if (qs.variants.length < 2) {
      wrap.innerHTML = "";
      return;
    }
    wrap.innerHTML = qs.variants
      .map((v, i) => `<button type="button" class="qs-vtab ${i === qs.vIdx ? "active" : ""}" data-qs-v="${i}">${esc(v.label || `方案${String.fromCharCode(65 + i)}`)}</button>`)
      .join("");
    wrap.querySelectorAll("[data-qs-v]").forEach((b) => {
      b.onclick = () => {
        pause();
        qs.vIdx = Number(b.dataset.qsV);
        qs.idx = 0;
        renderAll();
        play();
      };
    });
  }

  function renderTimeline() {
    const list = beats();
    const total = list.reduce((a, b) => a + b.duration, 0) || 1;
    const tl = document.getElementById("qsTimeline");
    tl.innerHTML = list
      .map((b, i) => {
        const w = Math.max(0.6, (b.duration / total) * 100);
        const color = b.kind === "dialogue" ? speakerColor(b.speaker) : "rgba(148,163,184,0.45)";
        const hasVfx = window.ReviewVfxUtils ? window.ReviewVfxUtils.hasRealVfx(b.vfx) : false;
        return `<div class="qs-tick ${i === qs.idx ? "active" : ""} ${b.segStart ? "seg-start" : ""} ${hasVfx ? "has-vfx" : ""}" data-qs-i="${i}" style="width:${w}%;background:${color};" title="${esc(b.segLabel)} · ${esc(b.speaker || "动作")} · ${b.duration.toFixed(1)}s${hasVfx ? ` · ✨特效：${esc(b.vfx)}` : b.isShotBeat ? " · ○无特效" : ""}"></div>`;
      })
      .join("");
    tl.querySelectorAll("[data-qs-i]").forEach((t) => (t.onclick = () => jump(Number(t.dataset.qsI))));
  }

  function renderBeat() {
    const list = beats();
    const b = list[qs.idx];
    const segEl = document.getElementById("qsSeg");
    const vfxEl = document.getElementById("qsVfx");
    const actEl = document.getElementById("qsAction");
    const lineEl = document.getElementById("qsLine");
    if (!b) {
      segEl.textContent = "（这个方案没有可播放的剧本/镜头内容）";
      if (vfxEl) vfxEl.classList.add("hidden");
      actEl.textContent = "";
      lineEl.classList.add("hidden");
      return;
    }
    const segBeats = list.filter((x) => x.segLabel === b.segLabel);
    const segSum = segBeats.reduce((a, x) => a + x.duration, 0);
    segEl.innerHTML = `${esc(b.segLabel)}${b.shotNo ? ` · 镜${b.shotNo}` : ""}<span class="qs-seg-time">本段约 ${Math.round(segSum)}s${b.segTarget ? ` / 标 ${b.segTarget}s` : ""}</span>`;
    if (vfxEl) {
      if (b.isShotBeat) {
        const vi = window.ReviewVfxUtils
          ? window.ReviewVfxUtils.classifyVfx(b.vfx)
          : { has: Boolean(b.vfx && !/^无/.test(b.vfx)), icon: "✨", typeLabel: "特效", brief: b.vfx || "", plainBody: b.vfx || "", cls: "vfx-fx" };
        vfxEl.className = `qs-vfx ${vi.has ? `has-vfx ${vi.cls}` : "is-none"}`;
        vfxEl.title = vi.has ? vi.fullText || vi.plainBody : "本镜无特效";
        vfxEl.innerHTML = vi.has
          ? `<span class="qs-vfx-tag">${vi.icon} ${vi.typeLabel}</span>${vi.brief ? `<span>${esc(vi.brief)}</span>` : ""}`
          : `<span class="qs-vfx-tag">○ 无特效</span>`;
      } else {
        vfxEl.classList.add("hidden");
      }
    }
    actEl.textContent = b.kind === "action" ? b.action : b.action || "";
    actEl.classList.toggle("is-main", b.kind === "action");
    if (b.kind === "dialogue") {
      lineEl.classList.remove("hidden");
      const c = speakerColor(b.speaker);
      const av = document.getElementById("qsAvatar");
      av.textContent = String(b.speaker || "?").slice(0, 1);
      av.style.background = c;
      document.getElementById("qsSpeaker").innerHTML = `<span style="color:${c}">${esc(b.speaker)}</span>${b.tone ? `<span class="qs-tone">（${esc(b.tone)}）</span>` : ""}`;
      document.getElementById("qsDlg").textContent = `“${b.dialogue}”`;
    } else {
      lineEl.classList.add("hidden");
    }
    const elapsed = list.slice(0, qs.idx).reduce((a, x) => a + x.duration, 0);
    const total = list.reduce((a, x) => a + x.duration, 0);
    document.getElementById("qsPos").textContent = `第 ${qs.idx + 1}/${list.length} 拍 · ${Math.round(elapsed)}s / 约 ${Math.round(total)}s`;
    document.querySelectorAll("#qsTimeline .qs-tick").forEach((t, i) => t.classList.toggle("active", i === qs.idx));
    const bar = document.getElementById("qsBar");
    bar.style.transition = "none";
    bar.style.width = "0%";
  }

  function renderAll() {
    const v = qs.variants[qs.vIdx] || {};
    document.getElementById("qsTitle").textContent = `▶ 审片式快播 · ${qs.opts.title || ""}`;
    const total = beats().reduce((a, b) => a + b.duration, 0);
    const segs = new Set(beats().map((b) => b.segLabel)).size;
    document.getElementById("qsMeta").textContent = `${v.label ? `${v.label} · ` : ""}${segs} 段 · ${beats().length} 拍 · 约 ${Math.round(total)} 秒`;
    document.getElementById("qsDecide").classList.toggle("hidden", !qs.opts.onApprove && !qs.opts.onReject);
    renderTabs();
    renderScopeTabs();
    renderTimeline();
    renderBeat();
    updateJklUi();
  }

  async function ttsUrl(b) {
    if (!b || b.kind !== "dialogue" || !b.dialogue) return null;
    const key = `${b.speaker}|${b.tone}|${b.dialogue}`;
    if (qs.ttsCache.has(key)) return qs.ttsCache.get(key);
    let cast = {};
    try {
      cast = (typeof window.getVoiceCastMap === "function" ? window.getVoiceCastMap() : {})[b.speaker] || {};
    } catch {}
    const p = fetch("/api/tts/synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: b.dialogue,
        speaker: b.speaker,
        tone: b.tone,
        voiceOverride: cast.voice || "",
        rateOverride: cast.rate || "",
        pitchOverride: cast.pitch || "",
      }),
    })
      .then((r) => r.json())
      .then((d) => (d?.ok && d.url ? d.url : null))
      .catch(() => null);
    qs.ttsCache.set(key, p);
    return p;
  }

  function prefetch(from) {
    const list = beats();
    for (let i = from; i < Math.min(list.length, from + 4); i++) ttsUrl(list[i]);
  }

  function stopMedia() {
    clearTimeout(qs.timer);
    qs.seq++;
    if (qs.audio) {
      try {
        qs.audio.pause();
      } catch {}
      qs.audio.onended = null;
    }
  }

  function animateBar(sec) {
    const bar = document.getElementById("qsBar");
    requestAnimationFrame(() => {
      bar.style.transition = `width ${Math.max(0.2, sec)}s linear`;
      bar.style.width = "100%";
    });
  }

  async function playBeat() {
    const list = beats();
    if (qs.idx >= list.length) {
      pause();
      qs.idx = Math.max(0, list.length - 1);
      renderBeat();
      if (typeof window.showToast === "function") window.showToast("🎬 快播结束：满意点「✅ 用这版」，不满意点「↩ 退回」写半句意见");
      return;
    }
    renderBeat();
    prefetch(qs.idx + 1);
    const b = list[qs.idx];
    const mySeq = ++qs.seq;
    const advance = () => {
      if (mySeq !== qs.seq || !qs.playing) return;
      qs.idx += 1;
      playBeat();
    };
    if (b.kind === "dialogue") {
      const url = await ttsUrl(b);
      if (mySeq !== qs.seq || !qs.playing) return;
      if (url) {
        if (!qs.audio) qs.audio = new Audio();
        qs.audio.src = url;
        qs.audio.playbackRate = Math.min(2.5, Math.max(0.5, qs.speed));
        qs.audio.onloadedmetadata = () => animateBar((qs.audio.duration || b.duration) / qs.speed);
        qs.audio.onended = () => (qs.timer = setTimeout(advance, 220 / qs.speed));
        qs.audio.play().catch(() => {
          animateBar(b.duration / qs.speed);
          qs.timer = setTimeout(advance, (b.duration * 1000) / qs.speed);
        });
        return;
      }
      if (window.speechSynthesis) {
        const u = new SpeechSynthesisUtterance(b.dialogue);
        u.lang = "zh-CN";
        u.rate = Math.min(2.5, 1.05 * qs.speed);
        u.onend = () => (qs.timer = setTimeout(advance, 200));
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(u);
        animateBar(b.duration / qs.speed);
        return;
      }
    }
    animateBar(b.duration / qs.speed);
    qs.timer = setTimeout(advance, (b.duration * 1000) / qs.speed);
  }

  function play() {
    if (!beats().length) return;
    qs.playing = true;
    qs.dir = 1;
    updateJklUi();
    playBeat();
  }

  function pause() {
    qs.playing = false;
    stopMedia();
    try {
      window.speechSynthesis?.cancel();
    } catch {}
    updateJklUi();
  }

  function jump(i) {
    const list = beats();
    if (!list.length) return;
    const was = qs.playing;
    pause();
    qs.idx = Math.max(0, Math.min(list.length - 1, i));
    renderBeat();
    if (was) play();
  }

  function open({ title = "", variants = [], startIdx = 0, onApprove = null, onReject = null, autoplay = true } = {}) {
    ensureDom();
    qs.variants = variants
      .filter((v) => v && Array.isArray(v.beats))
      .map((v) => ({
        label: v.label || "",
        beats: v.beats,
        fullBeats: Array.isArray(v.fullBeats) ? v.fullBeats : v.beats,
        changedSegNums: Array.isArray(v.changedSegNums) ? v.changedSegNums : [],
      }));
    if (!qs.variants.length || !qs.variants.some((v) => v.beats.length)) {
      if (typeof window.showToast === "function") window.showToast("这个方案里没有可快播的剧本或镜头内容");
      return false;
    }
    qs.vIdx = Math.max(0, Math.min(qs.variants.length - 1, startIdx));
    qs.scope = "changed";
    qs.idx = 0;
    qs.dir = 1;
    qs.speed = 1;
    qs.revRate = 1;
    qs.opts = { title, onApprove, onReject };
    qs.open = true;
    qs.colorMap = new Map();
    document.getElementById("qsOverlay").classList.remove("hidden");
    renderAll();
    prefetch(0);
    if (autoplay) play();
    return true;
  }

  function close() {
    pause();
    qs.open = false;
    document.getElementById("qsOverlay")?.classList.add("hidden");
  }

  window.QuickScreening = { open, close, beatsFromScript, beatsFromShots, beatsFromProposal };
})();
