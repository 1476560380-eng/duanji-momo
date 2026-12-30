/**
 * 墨鱼丸 · 资产工作台 & 视频生成页「上下章快捷翻页 + 5×5 宫格选集小窗口」增强组件 (v1.0.0)
 *
 * 1. 在「资产工作台」按章节筛选框左右无侵入补齐 [ ‹ 上章 ] [ 第23章 · 11段 ▾ ] [ 下章 › ]
 *    （不包裹、不移动 React 原生节点，100% 兼容「角色换装」「UI系统面板」「本集已锁」「回收站」）
 * 2. 捕获阶段拦截 mousedown / keydown，屏蔽原本细长条滚轮菜单，弹出导演审片台同款 5 列宫格小窗口：
 *    - 🟢 资产全齐 (13段 · ✓全齐)
 *    - 🟠 常规资产缺图 (12段 · 缺1图)
 *    - 🔵 仅缺 UI 面板图 (11段 · 仅缺4UI)
 *    - 支持顶部一键切回「全部章节」及底部一键「跳到下一待补图章 ›」
 * 3. 同步为「视频生成」页章节框升级 5×5 宫格选集小窗口（显示各章已出片进度），零后台轮询卡顿
 */
(function () {
  if (window.__mywChapterGridPickerMounted) return;
  window.__mywChapterGridPickerMounted = true;

  const API_BASE = "http://127.0.0.1:3890";
  const STYLE_ID = "myw-chgrid-style-v1";
  const POP_ID = "mywChapterGridPopover";

  const state = {
    openAnchor: null, // HTMLSelectElement
    openMode: "asset", // 'asset' | 'video'
    statsByChap: {}, // { [chNum]: { chapter, segments, completedVideos, outdatedVideos, totalLinked, missingAll, missingCore, missingUi } }
    statsDramaKey: "",
    statsFetchedAt: 0,
    fetching: false,
    cachedDramaId: "",
    cachedConfigAt: 0,
    obsTimer: null,
  };

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .myw-chgrid-step-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 2px;
        height: 34px;
        padding: 0 9px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 600;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        border: 1px solid var(--line, #dce1e8);
        background: var(--surface, #ffffff);
        color: var(--text, #1e293b);
        transition: all 0.14s ease;
        user-select: none;
        flex-shrink: 0;
      }
      .myw-chgrid-step-btn:hover:not(:disabled) {
        border-color: #6366f1;
        color: #4f46e5;
        background: rgba(99, 102, 241, 0.06);
      }
      .myw-chgrid-step-btn:disabled {
        opacity: 0.38;
        cursor: not-allowed;
      }
      .myw-chgrid-step-btn.myw-var-hidden-native {
        display: none !important;
      }

      #${POP_ID} {
        position: fixed;
        z-index: 10080;
        width: min(516px, calc(100vw - 24px));
        background: var(--surface, #ffffff);
        color: var(--text, #0f172a);
        border: 1px solid var(--line, #cbd5e1);
        border-radius: 14px;
        box-shadow: 0 18px 44px rgba(15, 23, 42, 0.18), 0 2px 10px rgba(15, 23, 42, 0.07);
        padding: 12px;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
        display: none;
      }
      #${POP_ID}.is-open {
        display: block;
      }
      #${POP_ID}.is-dark {
        background: #181c24;
        color: #f1f5f9;
        border-color: #2d3545;
        box-shadow: 0 20px 48px rgba(0, 0, 0, 0.55);
      }
      .myw-cg-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding-bottom: 9px;
        margin-bottom: 9px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.22);
        flex-wrap: wrap;
      }
      .myw-cg-all-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 5px 11px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        border: 1px solid rgba(148, 163, 184, 0.35);
        background: rgba(148, 163, 184, 0.09);
        color: inherit;
        transition: all 0.14s ease;
      }
      .myw-cg-all-btn:hover {
        border-color: #6366f1;
        background: rgba(99, 102, 241, 0.10);
      }
      .myw-cg-all-btn.is-current {
        background: #4f46e5;
        border-color: #4f46e5;
        color: #ffffff;
      }
      .myw-cg-legend {
        display: flex;
        align-items: center;
        gap: 9px;
        font-size: 11px;
        opacity: 0.82;
      }
      .myw-cg-dot {
        display: inline-block;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        margin-right: 3px;
      }
      .myw-cg-dot.ok { background: #10b981; }
      .myw-cg-dot.warn { background: #f59e0b; }
      .myw-cg-dot.ui { background: #3b82f6; }
      .myw-cg-dot.idle { background: #94a3b8; }

      .myw-cg-grid {
        display: grid;
        grid-template-columns: repeat(5, minmax(0, 1fr));
        gap: 7px;
        max-height: min(390px, 58vh);
        overflow-y: auto;
        padding: 2px;
      }
      .myw-cg-tile {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        justify-content: center;
        gap: 3px;
        padding: 7px 8px;
        border-radius: 9px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(148, 163, 184, 0.05);
        color: inherit;
        cursor: pointer;
        text-align: left;
        transition: all 0.13s ease;
        min-width: 0;
      }
      .myw-cg-tile:hover {
        transform: translateY(-1px);
        border-color: #6366f1;
        box-shadow: 0 3px 10px rgba(99, 102, 241, 0.14);
      }
      .myw-cg-tile.st-ok {
        background: rgba(16, 185, 129, 0.08);
        border-color: rgba(16, 185, 129, 0.32);
      }
      .myw-cg-tile.st-warn {
        background: rgba(245, 158, 11, 0.10);
        border-color: rgba(245, 158, 11, 0.42);
      }
      .myw-cg-tile.st-ui {
        background: rgba(59, 130, 246, 0.08);
        border-color: rgba(59, 130, 246, 0.34);
      }
      .myw-cg-tile.is-current {
        outline: 2px solid #4f46e5;
        outline-offset: 0px;
        border-color: #4f46e5;
        font-weight: 700;
      }
      .myw-cg-tile-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
        font-size: 12.5px;
        font-weight: 700;
        line-height: 1.2;
      }
      .myw-cg-tile-sub {
        font-size: 10.5px;
        line-height: 1.2;
        opacity: 0.85;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        width: 100%;
      }
      .myw-cg-tile.st-ok .myw-cg-tile-sub { color: #059669; font-weight: 600; opacity: 1; }
      #${POP_ID}.is-dark .myw-cg-tile.st-ok .myw-cg-tile-sub { color: #34d399; }
      .myw-cg-tile.st-warn .myw-cg-tile-sub { color: #d97706; font-weight: 600; opacity: 1; }
      #${POP_ID}.is-dark .myw-cg-tile.st-warn .myw-cg-tile-sub { color: #fbbf24; }
      .myw-cg-tile.st-ui .myw-cg-tile-sub { color: #2563eb; font-weight: 600; opacity: 1; }
      #${POP_ID}.is-dark .myw-cg-tile.st-ui .myw-cg-tile-sub { color: #60a5fa; }

      .myw-cg-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 9px;
        padding-top: 8px;
        border-top: 1px solid rgba(148, 163, 184, 0.22);
        font-size: 11.5px;
      }
      .myw-cg-jump-next {
        padding: 4px 10px;
        border-radius: 7px;
        font-size: 11.5px;
        font-weight: 600;
        cursor: pointer;
        border: 1px solid rgba(245, 158, 11, 0.45);
        background: rgba(245, 158, 11, 0.13);
        color: #b45309;
      }
      #${POP_ID}.is-dark .myw-cg-jump-next { color: #fbbf24; }
      .myw-cg-jump-next:hover { background: rgba(245, 158, 11, 0.22); }
    `;
    document.head.appendChild(style);
  }

  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function setNativeSelectValue(selectEl, nextValue) {
    if (!selectEl) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
    if (setter) setter.call(selectEl, nextValue);
    else selectEl.value = nextValue;
    selectEl.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function parseSelectOptions(selectEl) {
    const allOpts = Array.from(selectEl?.options || []).filter((o) => o && !o.disabled);
    let allEntry = null;
    const chapters = [];
    for (const o of allOpts) {
      const text = (o.textContent || "").trim();
      if (o.value === "all" || /^全部章节/.test(text)) {
        allEntry = { value: o.value, label: text };
        continue;
      }
      const chM = /第\s*0*(\d+)\s*[章集]/.exec(text);
      const segM = /(\d+)\s*段/.exec(text);
      chapters.push({
        value: o.value,
        rawText: text,
        chapterNum: chM ? Number(chM[1]) : null,
        shortTitle: chM ? `第${String(Number(chM[1])).padStart(2, "0")}章` : text.split("·")[0].trim(),
        segCount: segM ? Number(segM[1]) : null,
      });
    }
    return { allEntry, chapters, curValue: selectEl?.value || "all" };
  }

  function computeStepTargets(selectEl) {
    const { chapters, curValue } = parseSelectOptions(selectEl);
    if (!chapters.length) return { prev: null, next: null, total: 0 };
    if (curValue === "all") return { prev: null, next: chapters[0], total: chapters.length };
    const idx = chapters.findIndex((c) => c.value === curValue);
    if (idx < 0) return { prev: null, next: chapters[0], total: chapters.length };
    return {
      prev: idx > 0 ? chapters[idx - 1] : null,
      next: idx < chapters.length - 1 ? chapters[idx + 1] : null,
      total: chapters.length,
    };
  }

  function readDomDramaName() {
    const topBarTitle = document.querySelector(".panel-header .muted, .workspace-title, .drama-switcher-name, .sidebar-drama-name");
    if (topBarTitle?.textContent?.trim()) return topBarTitle.textContent.trim();
    const h = document.querySelector("header, .studio-topbar, .topbar");
    if (h) {
      for (const sp of h.querySelectorAll("span, strong, b, h1, h2")) {
        const t = sp.textContent?.trim() || "";
        if (t && !["资产工作台", "视频生成"].includes(t) && t.length >= 2 && t.length <= 36 && !/提示词|字号|文本|图片|视频|简白|保存/.test(t)) {
          return t;
        }
      }
    }
    return "";
  }

  async function refreshChapterStatsIfNeeded() {
    const now = Date.now();
    const dramaName = readDomDramaName();
    if (now - state.cachedConfigAt > 4000 && window.studio && typeof window.studio.mywHotSyncGetConfig === "function") {
      try {
        const cfg = await window.studio.mywHotSyncGetConfig();
        if (cfg?.activeDrama?.id) {
          state.cachedDramaId = cfg.activeDrama.id;
          state.cachedConfigAt = now;
        }
      } catch {}
    }
    const dramaKey = `${state.cachedDramaId}::${dramaName}`;
    if (state.fetching) return;
    if (dramaKey === state.statsDramaKey && now - state.statsFetchedAt < 6000 && Object.keys(state.statsByChap).length > 0) {
      return;
    }
    state.fetching = true;
    try {
      const qs = new URLSearchParams();
      if (state.cachedDramaId) qs.set("dramaId", state.cachedDramaId);
      if (dramaName) qs.set("dramaName", dramaName);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1800);
      const r = await fetch(`${API_BASE}/api/videogen/chapter-grid-stats?${qs.toString()}`, { signal: ctrl.signal });
      clearTimeout(timer);
      const data = await r.json();
      if (data && data.ok && data.chapters) {
        state.statsByChap = data.chapters;
        state.statsDramaKey = dramaKey;
        state.statsFetchedAt = Date.now();
        if (state.openAnchor && document.getElementById(POP_ID)?.classList.contains("is-open")) {
          renderPopoverContent();
          positionPopover(state.openAnchor);
        }
      }
    } catch {
      // 3890 未启动时静默降级为纯章节段数宫格，0 报错
    } finally {
      state.fetching = false;
    }
  }

  function isDarkUi() {
    const dt = document.documentElement.getAttribute("data-theme") || document.body.getAttribute("data-theme") || "";
    if (/dark|night/i.test(dt) || document.body.classList.contains("dark")) return true;
    const bg = getComputedStyle(document.body).backgroundColor || "";
    const m = bg.match(/\d+/g);
    if (m && m.length >= 3) {
      const lum = (Number(m[0]) * 299 + Number(m[1]) * 587 + Number(m[2]) * 114) / 1000;
      return lum < 110;
    }
    return false;
  }

  function ensurePopover() {
    let pop = document.getElementById(POP_ID);
    if (!pop) {
      pop = document.createElement("div");
      pop.id = POP_ID;
      pop.setAttribute("role", "dialog");
      pop.setAttribute("aria-label", "全剧章节宫格速选");
      document.body.appendChild(pop);
    }
    pop.classList.toggle("is-dark", isDarkUi());
    return pop;
  }

  function closePopover() {
    const pop = document.getElementById(POP_ID);
    if (pop) pop.classList.remove("is-open");
    state.openAnchor = null;
  }

  function positionPopover(anchorEl) {
    const pop = document.getElementById(POP_ID);
    if (!pop || !anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    const popW = pop.offsetWidth || 500;
    const popH = pop.offsetHeight || 320;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - popW - 12));
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const top = spaceBelow >= Math.min(popH, 260)
      ? rect.bottom + 6
      : Math.max(12, rect.top - popH - 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function renderPopoverContent() {
    const selectEl = state.openAnchor;
    const pop = ensurePopover();
    if (!selectEl) return;
    const { allEntry, chapters, curValue } = parseSelectOptions(selectEl);
    const isAssetMode = state.openMode === "asset";
    const hasStats = Object.keys(state.statsByChap).length > 0;

    let okChapCnt = 0;
    let pendingChapCnt = 0;
    let nextPendingOpt = null;
    const curIdx = chapters.findIndex((c) => c.value === curValue);

    const tilesHtml = chapters.map((ch, idx) => {
      const st = ch.chapterNum != null ? state.statsByChap[ch.chapterNum] : null;
      const segs = st?.segments ?? ch.segCount ?? 0;
      let tileCls = "";
      let dotCls = "idle";
      let subText = segs ? `${segs} 段` : ch.rawText;

      if (st) {
        if (isAssetMode) {
          if (st.missingAll === 0) {
            tileCls = "st-ok";
            dotCls = "ok";
            subText = `${segs}段 · ✓全齐`;
            okChapCnt++;
          } else if (st.missingCore > 0) {
            tileCls = "st-warn";
            dotCls = "warn";
            subText = `${segs}段 · 缺${st.missingCore}图`;
            pendingChapCnt++;
            if (!nextPendingOpt && idx > curIdx) nextPendingOpt = ch;
          } else {
            tileCls = "st-ui";
            dotCls = "ui";
            subText = `${segs}段 · 仅缺${st.missingUi}UI`;
            pendingChapCnt++;
            if (!nextPendingOpt && idx > curIdx) nextPendingOpt = ch;
          }
        } else {
          // 视频生成页模式
          const done = st.completedVideos || 0;
          if (segs > 0 && done >= segs) {
            tileCls = "st-ok";
            dotCls = "ok";
            subText = `✓ ${done}/${segs}段已齐`;
            okChapCnt++;
          } else if (done > 0) {
            tileCls = "st-ui";
            dotCls = "ui";
            subText = `已出 ${done}/${segs}段`;
            pendingChapCnt++;
            if (!nextPendingOpt && idx > curIdx) nextPendingOpt = ch;
          } else {
            tileCls = "st-warn";
            dotCls = "warn";
            subText = `0/${segs}段 · 待生`;
            pendingChapCnt++;
            if (!nextPendingOpt && idx > curIdx) nextPendingOpt = ch;
          }
        }
      }

      const isCur = ch.value === curValue ? "is-current" : "";
      return `
        <button type="button" class="myw-cg-tile ${tileCls} ${isCur}" data-cg-val="${escHtml(ch.value)}" title="${escHtml(ch.rawText + " (" + subText + ")")}">
          <div class="myw-cg-tile-top">
            <span>${escHtml(ch.shortTitle)}</span>
            <span class="myw-cg-dot ${dotCls}"></span>
          </div>
          <div class="myw-cg-tile-sub">${escHtml(subText)}</div>
        </button>
      `;
    }).join("");

    if (!nextPendingOpt && pendingChapCnt > 0) {
      nextPendingOpt = chapters.find((ch) => {
        const st = ch.chapterNum != null ? state.statsByChap[ch.chapterNum] : null;
        if (!st) return false;
        return isAssetMode ? st.missingAll > 0 : (st.completedVideos || 0) < (st.segments || 1);
      }) || null;
    }

    const legendHtml = isAssetMode
      ? `<span><i class="myw-cg-dot ok"></i>全齐</span><span><i class="myw-cg-dot warn"></i>常规缺图</span><span><i class="myw-cg-dot ui"></i>仅缺UI</span>`
      : `<span><i class="myw-cg-dot ok"></i>整章已完片</span><span><i class="myw-cg-dot ui"></i>制作中</span><span><i class="myw-cg-dot warn"></i>待生成</span>`;

    const footSummary = hasStats
      ? (isAssetMode
          ? `共 ${chapters.length} 章：${okChapCnt} 章资产全齐 · ${pendingChapCnt} 章有待补图`
          : `共 ${chapters.length} 章：${okChapCnt} 章已完片 · ${pendingChapCnt} 章待补生`)
      : `共 ${chapters.length} 章（点击任意窗口秒切章节）`;

    pop.innerHTML = `
      <div class="myw-cg-head">
        ${allEntry
          ? `<button type="button" class="myw-cg-all-btn ${curValue === allEntry.value ? "is-current" : ""}" data-cg-val="${escHtml(allEntry.value)}">📚 ${escHtml(allEntry.label)}</button>`
          : `<strong style="font-size:12.5px;">选择章节 (${chapters.length}章)</strong>`}
        <div class="myw-cg-legend">${legendHtml}</div>
      </div>
      <div class="myw-cg-grid">${tilesHtml}</div>
      <div class="myw-cg-foot">
        <span style="opacity:0.82;">${escHtml(footSummary)}</span>
        ${nextPendingOpt
          ? `<button type="button" class="myw-cg-jump-next" data-cg-val="${escHtml(nextPendingOpt.value)}">${isAssetMode ? "跳到下一待补图章" : "跳到下一待生视频章"} (${escHtml(nextPendingOpt.shortTitle)}) ›</button>`
          : ""}
      </div>
    `;

    pop.querySelectorAll("[data-cg-val]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const val = btn.getAttribute("data-cg-val");
        const targetSel = state.openAnchor;
        closePopover();
        if (targetSel && val != null) {
          setNativeSelectValue(targetSel, val);
          setTimeout(syncEnhancements, 25);
        }
      });
    });
  }

  function toggleGridPopover(selectEl, mode) {
    injectStyles();
    const pop = ensurePopover();
    if (pop.classList.contains("is-open") && state.openAnchor === selectEl) {
      closePopover();
      return;
    }
    state.openAnchor = selectEl;
    state.openMode = mode;
    renderPopoverContent();
    pop.classList.add("is-open");
    positionPopover(selectEl);
    refreshChapterStatsIfNeeded();
  }

  function bindGridInterceptOnSelect(selectEl, mode) {
    if (!selectEl || selectEl.dataset.mywChGridBound === "1") return;
    selectEl.dataset.mywChGridBound = "1";

    selectEl.addEventListener(
      "mousedown",
      (e) => {
        if (e.button !== 0 || selectEl.disabled) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        selectEl.focus();
        toggleGridPopover(selectEl, mode);
      },
      { capture: true }
    );

    selectEl.addEventListener(
      "keydown",
      (e) => {
        if (selectEl.disabled) return;
        if (["Enter", " ", "ArrowDown"].includes(e.key)) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          toggleGridPopover(selectEl, mode);
        } else if (e.key === "Escape") {
          closePopover();
        }
      },
      { capture: true }
    );

    selectEl.addEventListener("change", () => setTimeout(syncEnhancements, 25));
  }

  function mountAssetWorkbenchStepperAndGrid() {
    const assetChapSel = document.querySelector('select[aria-label="按章节筛选资产"]');
    if (!assetChapSel || !assetChapSel.parentElement) return;
    injectStyles();
    bindGridInterceptOnSelect(assetChapSel, "asset");

    const parent = assetChapSel.parentElement;
    let prevBtn = parent.querySelector(".myw-chgrid-asset-prev");
    let nextBtn = parent.querySelector(".myw-chgrid-asset-next");

    const bindStep = (btn, dir) => {
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const liveSel = document.querySelector('select[aria-label="按章节筛选资产"]');
        if (!liveSel || liveSel.disabled) return;
        closePopover();
        const st = computeStepTargets(liveSel);
        const target = dir < 0 ? st.prev : st.next;
        if (!target) return;
        setNativeSelectValue(liveSel, target.value);
        setTimeout(syncEnhancements, 25);
      });
    };

    if (!prevBtn) {
      prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "myw-chgrid-step-btn myw-chgrid-asset-prev";
      prevBtn.textContent = "‹ 上章";
      bindStep(prevBtn, -1);
      assetChapSel.insertAdjacentElement("beforebegin", prevBtn);
    }
    if (!nextBtn) {
      nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "myw-chgrid-step-btn myw-chgrid-asset-next";
      nextBtn.textContent = "下章 ›";
      bindStep(nextBtn, +1);
      assetChapSel.insertAdjacentElement("afterend", nextBtn);
    }

    // 同步「角色换装 / UI面板」切换时的隐藏态，以及「回收站 / 音视频」禁用态
    const isHiddenByTab = assetChapSel.classList.contains("myw-var-hidden-native");
    prevBtn.classList.toggle("myw-var-hidden-native", isHiddenByTab);
    nextBtn.classList.toggle("myw-var-hidden-native", isHiddenByTab);

    const stepSt = computeStepTargets(assetChapSel);
    prevBtn.disabled = Boolean(assetChapSel.disabled || !stepSt.prev);
    prevBtn.title = stepSt.prev ? `切换到上一章：${stepSt.prev.rawText}` : "已是第一章";
    nextBtn.disabled = Boolean(assetChapSel.disabled || !stepSt.next);
    nextBtn.title = stepSt.next ? `切换到下一章：${stepSt.next.rawText}` : "已是最后一章";
  }

  function mountVideoPageGrid() {
    // 视频生成页的左右翻章按钮已由 video-review-assist.js 提供，此处仅为其章节框赋能同款 5x5 宫格小窗口！
    const vidChapSel = document.querySelector('select[aria-label="选择章节"]');
    if (!vidChapSel) return;
    injectStyles();
    bindGridInterceptOnSelect(vidChapSel, "video");
  }

  function syncEnhancements() {
    mountAssetWorkbenchStepperAndGrid();
    mountVideoPageGrid();
    if (state.openAnchor && (!document.body.contains(state.openAnchor) || state.openAnchor.disabled || state.openAnchor.offsetParent === null)) {
      closePopover();
    }
  }

  document.addEventListener(
    "pointerdown",
    (e) => {
      const pop = document.getElementById(POP_ID);
      if (!pop || !pop.classList.contains("is-open")) return;
      if (pop.contains(e.target) || e.target === state.openAnchor) return;
      closePopover();
    },
    true
  );

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePopover();
  });

  window.addEventListener("resize", () => {
    if (state.openAnchor) positionPopover(state.openAnchor);
  });

  const observer = new MutationObserver((mutations) => {
    const pop = document.getElementById(POP_ID);
    if (pop && mutations.every((m) => pop.contains(m.target))) return;
    if (state.obsTimer) return;
    state.obsTimer = setTimeout(() => {
      state.obsTimer = null;
      syncEnhancements();
    }, 80);
  });

  function start() {
    syncEnhancements();
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "class"] });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
