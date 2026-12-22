/**
 * 导演审片台 v2.2 · 精审页「单屏精审 ⇄ 二审：双台对照」核心模块
 * - 自动收起左动作栏给双台腾空间，退出二审自动恢复
 * - 左台自动继承路线 3 绑定的「原短剧 A ⇄ 技法/打斗参考片 B」，也支持直接选本地 .mp4
 * - 快捷键 S：A/B 独奏切声（默认听右台咱们新版，按 S 秒切听左台原片，绝不声音打架）
 * - 同步联播（兼容墨鱼丸成片视频与 0 积分分镜图文/配音预演）
 * - 戏眼锚点齐跳（解决原片与新版总时长不一致的对齐问题）
 * - 1 行客观节奏体检对比条（无强拦截弹窗）
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const state = {
    active: false,
    leftDrawerWasHidden: false,
    deckSlot: "A", // "A" (原短剧) | "B" (技法/打斗参考)
    audioSolo: "right", // "right" | "left"
    syncPlaying: false,
    ctx: null,
    localObjectUrls: [],
    localClipsA: [],
    localClipsB: [],
    bound: false,
  };

  function getWsHeaders() {
    const wsId = window.__WS_INFO__?.id || new URLSearchParams(location.search).get("ws") || "";
    return wsId ? { "X-Workspace": wsId } : {};
  }

  function fmtTc(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = (s % 60).toFixed(1).padStart(4, "0");
    return `${String(m).padStart(2, "0")}:${r}`;
  }

  function applyAudioSolo() {
    const leftVid = $("pass2LeftVideo");
    const rightVid = $("mainVideo");
    const lbl = $("pass2SoloLabel");
    if (leftVid) leftVid.muted = state.audioSolo !== "left";
    if (rightVid) rightVid.muted = state.audioSolo !== "right";
    if (lbl) {
      lbl.textContent =
        state.audioSolo === "right"
          ? "听右台（咱们新版）· S切左"
          : "听左台（原片）· S切右";
    }
  }

  async function fetchContext() {
    try {
      const res = await fetch("/api/adaptation/dual-deck-context", { headers: getWsHeaders() });
      const data = await res.json();
      if (data?.ok) state.ctx = data.context || null;
    } catch (err) {
      console.warn("[DualDeckV22] context load warn:", err);
    }
    populateLeftClipSelect();
    updatePaceCompareBar();
  }

  function getClipCandidates() {
    const ctx = state.ctx || {};
    if (state.deckSlot === "B") {
      const techClips = (ctx.techniqueOverrides || [])
        .filter((t) => t.clipUrl)
        .map((t) => ({
          id: t.id,
          label: `★ ${t.name || "技法参考 B"}`,
          url: t.clipUrl,
          duration: Math.max(0, (Number(t.outSec) || 10) - (Number(t.inSec) || 0)),
          cutCount: 0,
        }));
      const extraClips = (ctx.clips || []).slice(1).map((c) => ({
        id: c.id,
        label: `★ ${c.label || "参考片"} · ${c.name}`,
        url: c.url,
        duration: c.duration || 0,
        cutCount: c.cutCount || 0,
      }));
      return [...state.localClipsB, ...techClips, ...extraClips];
    }
    // Slot A: Original drama clips + sliced marks
    const mainClips = (ctx.clips || []).map((c) => ({
      id: c.id,
      label: `${c.label || "原短剧 A"} · ${c.name}`,
      url: c.url,
      duration: c.duration || 0,
      cutCount: c.cutCount || 0,
    }));
    const markClips = (ctx.marks || [])
      .filter((m) => m.sliceUrl)
      .map((m) => ({
        id: m.id,
        label: `切片 第${m.index}段 (${m.duration}s)`,
        url: m.sliceUrl,
        duration: m.duration || 0,
        cutCount: 0,
      }));
    return [...state.localClipsA, ...mainClips, ...markClips];
  }

  function populateLeftClipSelect() {
    const sel = $("pass2LeftClipSelect");
    const vid = $("pass2LeftVideo");
    const empty = $("pass2LeftEmpty");
    if (!sel || !vid) return;

    const list = getClipCandidates();
    if (!list.length) {
      sel.innerHTML = `<option value="">${state.deckSlot === "B" ? "暂无技法片 B（点右上选片）" : "暂无原短剧（点右上选片）"}</option>`;
      vid.removeAttribute("src");
      vid.load();
      empty?.classList.remove("hidden");
      return;
    }

    const prevUrl = sel.value;
    sel.innerHTML = list
      .map((c) => `<option value="${esc(c.url)}">${esc(c.label)}</option>`)
      .join("");
    const targetUrl = list.some((c) => c.url === prevUrl) ? prevUrl : list[0].url;
    sel.value = targetUrl;
    loadLeftVideo(targetUrl);
  }

  function loadLeftVideo(url) {
    const vid = $("pass2LeftVideo");
    const empty = $("pass2LeftEmpty");
    if (!vid) return;
    if (!url) {
      empty?.classList.remove("hidden");
      return;
    }
    if (vid.getAttribute("data-loaded-url") !== url) {
      vid.setAttribute("data-loaded-url", url);
      vid.src = url;
      vid.load();
    }
    empty?.classList.add("hidden");
    applyAudioSolo();
    updatePaceCompareBar();
  }

  function updateLeftSubtitleAndTc() {
    const vid = $("pass2LeftVideo");
    const tcEl = $("pass2LeftTc");
    const subEl = $("pass2LeftSub");
    if (!vid) return;
    const t = vid.currentTime || 0;
    if (tcEl) tcEl.textContent = fmtTc(t);

    if (subEl) {
      const lines = state.ctx?.primaryTranscript?.lines || [];
      const cur = lines.find((l) => t >= (Number(l.start) || 0) && t <= (Number(l.end) || 0) + 0.25);
      if (cur && state.deckSlot === "A") {
        subEl.textContent = `${cur.speaker ? `${cur.speaker}：` : ""}${cur.text || ""}`;
        subEl.classList.remove("hidden");
      } else {
        subEl.classList.add("hidden");
      }
    }
  }

  function updatePaceCompareBar() {
    const bar = $("pass2PaceCompare");
    if (!bar) return;
    const leftVid = $("pass2LeftVideo");
    const rightVid = $("mainVideo");

    const leftDur = Number(leftVid?.duration) || (state.ctx?.clips?.[0]?.duration || 0);
    const leftCuts = state.ctx?.clips?.[0]?.cutCount || 0;
    const leftAvg = leftDur && leftCuts ? ` (均${(leftDur / leftCuts).toFixed(1)}s)` : "";

    // Read right-side shot count / duration from HUD badge if available
    const hudBadge = $("hudShotBadge")?.textContent || "";
    const m = hudBadge.match(/\/\s*(\d+)/);
    const rightShots = m ? Number(m[1]) : 0;
    const rightDur = Number(rightVid?.duration) || 0;
    const rightAvg = rightDur && rightShots ? ` (均${(rightDur / rightShots).toFixed(1)}s)` : "";

    const leftPart = leftDur ? `原片 ${leftDur.toFixed(1)}s${leftCuts ? ` · ${leftCuts}镜${leftAvg}` : ""}` : "原片 待载入";
    const rightPart = rightDur
      ? `咱们 ${rightDur.toFixed(1)}s${rightShots ? ` · ${rightShots}镜${rightAvg}` : ""}`
      : rightShots
      ? `咱们 0积分分镜预演 · ${rightShots}镜`
      : "咱们 就绪";

    bar.textContent = `${leftPart}  VS  ${rightPart}`;
  }

  function setPass2Mode(on) {
    state.active = Boolean(on);
    $("pass2ModeSingleBtn")?.classList.toggle("active", !state.active);
    $("pass2ModeDualBtn")?.classList.toggle("active", state.active);
    $("pass2ControlBar")?.classList.toggle("hidden", !state.active);
    $("pass2LeftDeck")?.classList.toggle("hidden", !state.active);
    $("viewersRow")?.classList.toggle("pass2-dual-active", state.active);

    const leftDrawer = $("editLeftDrawer");
    const splitter = $("splitLeftCenter");
    const legacyDual = $("dualRefPane");

    if (state.active) {
      // Close legacy right-side dualRefPane so we never squeeze 3 monitors
      if (legacyDual && !legacyDual.classList.contains("hidden")) {
        legacyDual.classList.add("hidden");
      }
      // Auto-collapse left action drawer to give both decks full width
      if (leftDrawer) {
        state.leftDrawerWasHidden = leftDrawer.classList.contains("hidden");
        leftDrawer.classList.add("hidden");
      }
      if (splitter) splitter.classList.add("hidden");
      $("toggleLeftBtn")?.classList.remove("active");
      applyAudioSolo();
      fetchContext();
    } else {
      // Pause left video and restore drawer state
      const leftVid = $("pass2LeftVideo");
      if (leftVid && !leftVid.paused) leftVid.pause();
      const rightVid = $("mainVideo");
      if (rightVid) rightVid.muted = false;
      state.syncPlaying = false;
      updateSyncPlayButton();
      if (leftDrawer && !state.leftDrawerWasHidden) {
        leftDrawer.classList.remove("hidden");
        if (splitter) splitter.classList.remove("hidden");
        $("toggleLeftBtn")?.classList.add("active");
      }
    }
  }

  function updateSyncPlayButton() {
    const btn = $("pass2SyncPlayBtn");
    if (!btn) return;
    btn.textContent = state.syncPlaying ? "⏸ 暂停联播" : "▶ 同步联播";
  }

  function toggleSyncPlay() {
    const leftVid = $("pass2LeftVideo");
    const rightVid = $("mainVideo");
    const playBtn = $("playBtn"); // main review play/pause button
    state.syncPlaying = !state.syncPlaying;
    updateSyncPlayButton();
    applyAudioSolo();

    if (state.syncPlaying) {
      if (leftVid && leftVid.src) leftVid.play().catch(() => {});
      if (rightVid && !rightVid.classList.contains("hidden") && rightVid.src) {
        if (rightVid.paused) rightVid.play().catch(() => {});
      } else if (playBtn) {
        // Trigger 0-credit storyboard reel playback
        playBtn.click();
      }
    } else {
      if (leftVid && !leftVid.paused) leftVid.pause();
      if (rightVid && !rightVid.paused) rightVid.pause();
      else if (playBtn && state.syncPlaying === false) {
        // Stop reel if it is playing
        const iconUse = playBtn.querySelector("use")?.getAttribute("href") || "";
        if (iconUse.includes("pause")) playBtn.click();
      }
    }
  }

  function jumpBothToPercent(pct) {
    const p = Math.max(0, Math.min(0.98, Number(pct) || 0));
    const leftVid = $("pass2LeftVideo");
    const rightVid = $("mainVideo");
    if (leftVid && Number.isFinite(leftVid.duration) && leftVid.duration > 0) {
      leftVid.currentTime = p * leftVid.duration;
      updateLeftSubtitleAndTc();
    }
    if (rightVid && Number.isFinite(rightVid.duration) && rightVid.duration > 0) {
      rightVid.currentTime = p * rightVid.duration;
    }
  }

  function bindEvents() {
    if (state.bound) return;
    state.bound = true;

    $("pass2ModeSingleBtn")?.addEventListener("click", () => setPass2Mode(false));
    $("pass2ModeDualBtn")?.addEventListener("click", () => setPass2Mode(true));

    $("pass2DeckABtn")?.addEventListener("click", () => {
      state.deckSlot = "A";
      $("pass2DeckABtn")?.classList.add("active");
      $("pass2DeckBBtn")?.classList.remove("active");
      populateLeftClipSelect();
    });
    $("pass2DeckBBtn")?.addEventListener("click", () => {
      state.deckSlot = "B";
      $("pass2DeckBBtn")?.classList.add("active");
      $("pass2DeckABtn")?.classList.remove("active");
      populateLeftClipSelect();
    });

    $("pass2LeftClipSelect")?.addEventListener("change", (e) => {
      loadLeftVideo(e.target.value);
    });

    $("pass2LocalFileInput")?.addEventListener("change", (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f) return;
      const objUrl = URL.createObjectURL(f);
      state.localObjectUrls.push(objUrl);
      const item = { id: `local_${Date.now()}`, label: `本地 · ${f.name}`, url: objUrl, duration: 0, cutCount: 0 };
      if (state.deckSlot === "B") state.localClipsB.unshift(item);
      else state.localClipsA.unshift(item);
      populateLeftClipSelect();
    });

    $("pass2SoloBtn")?.addEventListener("click", () => {
      state.audioSolo = state.audioSolo === "right" ? "left" : "right";
      applyAudioSolo();
    });

    $("pass2SyncPlayBtn")?.addEventListener("click", toggleSyncPlay);

    document.querySelectorAll(".pass2-anchor-btn").forEach((btn) => {
      btn.addEventListener("click", () => jumpBothToPercent(btn.dataset.pct));
    });

    const leftVid = $("pass2LeftVideo");
    if (leftVid) {
      leftVid.addEventListener("timeupdate", updateLeftSubtitleAndTc);
      leftVid.addEventListener("loadedmetadata", updatePaceCompareBar);
      leftVid.addEventListener("ended", () => {
        state.syncPlaying = false;
        updateSyncPlayButton();
      });
    }

    const rightVid = $("mainVideo");
    if (rightVid) {
      rightVid.addEventListener("loadedmetadata", () => {
        if (state.active) updatePaceCompareBar();
      });
    }

    // Keyboard shortcut S: instant A/B audio solo when in Pass 2 Dual-Deck
    document.addEventListener("keydown", (e) => {
      if (!state.active) return;
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || e.target?.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "s" || e.key === "S") {
        e.preventDefault();
        state.audioSolo = state.audioSolo === "right" ? "left" : "right";
        applyAudioSolo();
      }
    });

    // Clean up stale fake "已打包提交" pill on initial idle state
    setTimeout(() => {
      const pill = $("aiLivePill");
      const txt = $("aiLiveText")?.textContent || "";
      if (pill && txt.includes("已打包提交") && !pill.classList.contains("is-running")) {
        pill.classList.add("hidden");
      }
    }, 1200);
  }

  window.DualDeckV22 = {
    setPass2Mode,
    refreshContext: fetchContext,
  };

  document.addEventListener("DOMContentLoaded", bindEvents);
})();
