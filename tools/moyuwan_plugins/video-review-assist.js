/**
 * 墨鱼丸 · 视频生成页合并增强扩展 (v1.0.0)
 * 1. 「穿帮复查 · 一键直达定位 + ◀/▶ 巡检连刷 + 实时状态灯」
 * 2. 「🩹 本章补拍抽屉 + 卡片联动徽章 + 去审片台局部补拍 + 防双扣积分拦截」
 *
 * 性能与安全设计：
 * - 单一防抖 MutationObserver；不在「视频生成」页时零运行、零请求、零定时器
 * - 绝不修改墨鱼丸核心 bundle 或主章节 01..N 列表，绝不污染「加入未生成视频」「下载全部视频」
 * - 纯本地定位跳转，0 积分，绝不误触重试生成
 */
(function () {
  if (window.__mywVideoReviewAssistMounted) return;
  window.__mywVideoReviewAssistMounted = true;

  const REVIEW_API_BASE = "http://127.0.0.1:3890";
  const STYLE_ID = "myw-vra-style-v1";
  const JUMP_BAR_CLASS = "myw-vra-jump-wrap";
  const RETAKE_BTN_CLASS = "myw-vra-chapter-retake-btn";
  const CARD_BADGE_CLASS = "myw-vra-card-assist";
  const DRAWER_ID = "mywVraRetakeDrawerBackdrop";

  const st = {
    dramaId: "",
    dramaName: "",
    view: null, // { dramaId, dramaName, markedItems, retakesByChapter, retakesByParent, workingVideoIds, segmentVersions }
    lastFetchAt: 0,
    lastToolbarSig: "",
    fetching: false,
    activeJumpToken: 0,
    tourVideoId: "",
    overflowOpen: false,
    openDrawerChapter: null,
    observerTimer: null,
    cachedConfigDramaId: "",
    cachedConfigAt: 0,
  };

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      /* 穿帮复查栏内嵌一键直达定位条 */
      .video-review-toolbar {
        flex-wrap: wrap;
        row-gap: 8px;
      }
      .${JUMP_BAR_CLASS} {
        display: inline-flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin: 0 8px;
        flex: 1 1 260px;
        min-width: 0;
        position: relative;
      }
      .myw-vra-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 27px;
        padding: 0 10px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 500;
        line-height: 1;
        cursor: pointer;
        border: 1px solid var(--line, #e2e8f0);
        background: var(--surface, #ffffff);
        color: var(--text, #1f2937);
        transition: all 0.14s ease;
        white-space: nowrap;
        max-width: 190px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .myw-vra-pill:hover {
        border-color: #f59e0b;
        background: rgba(245, 158, 11, 0.09);
        transform: translateY(-0.5px);
      }
      .myw-vra-pill.is-active {
        border-color: #f59e0b;
        box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.18);
      }
      .myw-vra-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .myw-vra-dot.ready { background: #f59e0b; }
      .myw-vra-dot.running {
        background: #3b82f6;
        box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.25);
      }
      .myw-vra-dot.failed { background: #ef4444; }
      .myw-vra-dot.empty { background: #94a3b8; }
      .myw-vra-pill-tag {
        font-size: 10px;
        font-weight: 700;
        padding: 1px 5px;
        border-radius: 999px;
        background: rgba(245, 158, 11, 0.14);
        color: #b45309;
      }
      [data-theme="night"] .myw-vra-pill-tag {
        color: #fbbf24;
      }
      .myw-vra-tour-group {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        margin-left: 2px;
      }
      .myw-vra-mini-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 27px;
        padding: 0 8px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        border: 1px solid var(--line, #e2e8f0);
        background: var(--surface, #ffffff);
        color: var(--text, #374151);
        transition: all 0.14s ease;
        white-space: nowrap;
      }
      .myw-vra-mini-btn:hover {
        border-color: #f59e0b;
        color: #b45309;
      }
      .myw-vra-overflow-menu {
        position: absolute;
        top: calc(100% + 6px);
        left: 0;
        z-index: 9990;
        min-width: 240px;
        max-width: 340px;
        max-height: 300px;
        overflow-y: auto;
        padding: 6px;
        border-radius: 12px;
        background: var(--surface, #ffffff);
        border: 1px solid var(--line, #e2e8f0);
        box-shadow: 0 14px 36px rgba(15, 23, 42, 0.16);
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .myw-vra-overflow-menu.hidden { display: none !important; }
      .myw-vra-overflow-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 10px;
        border-radius: 8px;
        border: none;
        background: transparent;
        color: var(--text, #1f2937);
        cursor: pointer;
        font-size: 12px;
        text-align: left;
        width: 100%;
      }
      .myw-vra-overflow-item:hover {
        background: rgba(245, 158, 11, 0.1);
      }

      /* 跳转命中卡片 2.2s 高亮呼吸闪框 */
      @keyframes mywVraCardFlash {
        0%   { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.0), 0 0 0 2px #f59e0b; }
        25%  { box-shadow: 0 0 0 6px rgba(245, 158, 11, 0.34), 0 0 0 2px #f59e0b; }
        55%  { box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.15), 0 0 0 2px #f59e0b; }
        80%  { box-shadow: 0 0 0 6px rgba(245, 158, 11, 0.28), 0 0 0 2px #f59e0b; }
        100% { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.0); }
      }
      article.video-studio-row.myw-vra-flash-hit {
        animation: mywVraCardFlash 2.2s ease-out;
        border-color: #f59e0b !important;
      }

      /* 章头「🩹 本章补拍」原生风按钮 */
      .${RETAKE_BTN_CLASS} {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 30px;
        padding: 0 11px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        border: 1px solid var(--line, #e2e8f0);
        background: var(--surface, #ffffff);
        color: var(--text, #374151);
        margin-left: 6px;
        transition: all 0.14s ease;
      }
      .${RETAKE_BTN_CLASS}:hover {
        border-color: #f59e0b;
        background: rgba(245, 158, 11, 0.08);
      }
      .${RETAKE_BTN_CLASS}.has-retakes {
        border-color: rgba(245, 158, 11, 0.55);
        background: rgba(245, 158, 11, 0.1);
        color: #b45309;
        font-weight: 600;
      }
      [data-theme="night"] .${RETAKE_BTN_CLASS}.has-retakes {
        color: #fbbf24;
      }
      .${RETAKE_BTN_CLASS} .cnt {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 17px;
        height: 17px;
        padding: 0 5px;
        border-radius: 999px;
        background: #f59e0b;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
      }

      /* 卡片联动小胶囊 */
      .${CARD_BADGE_CLASS} {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        margin-left: 4px;
      }
      .myw-vra-card-btn {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        height: 24px;
        padding: 0 8px;
        border-radius: 7px;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        border: 1px solid var(--line, #e2e8f0);
        background: var(--surface, #ffffff);
        color: var(--muted, #4b5563);
      }
      .myw-vra-card-btn:hover {
        border-color: #f59e0b;
        color: #b45309;
      }
      .myw-vra-card-btn.has-retakes {
        border-color: rgba(245, 158, 11, 0.5);
        background: rgba(245, 158, 11, 0.1);
        color: #b45309;
        font-weight: 600;
      }

      /* 本章补拍侧边抽屉 */
      #${DRAWER_ID} {
        position: fixed;
        inset: 0;
        z-index: 10020;
        background: rgba(15, 23, 42, 0.28);
        backdrop-filter: blur(3px);
        display: flex;
        justify-content: flex-end;
      }
      #${DRAWER_ID}.hidden { display: none !important; }
      .myw-vra-drawer {
        width: min(460px, 94vw);
        height: 100vh;
        background: var(--surface, #ffffff);
        color: var(--text, #111827);
        border-left: 1px solid var(--line, #e5e7eb);
        box-shadow: -14px 0 40px rgba(15, 23, 42, 0.18);
        display: flex;
        flex-direction: column;
      }
      .myw-vra-drawer-hd {
        flex-shrink: 0;
        padding: 16px 20px;
        border-bottom: 1px solid var(--line, #eef0f4);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .myw-vra-drawer-hd h3 { margin: 0; font-size: 15px; font-weight: 600; }
      .myw-vra-drawer-sub { font-size: 12px; color: var(--muted, #6b7280); margin-top: 2px; }
      .myw-vra-drawer-body {
        flex: 1;
        overflow-y: auto;
        padding: 16px 20px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .myw-vra-retake-card {
        border: 1px solid var(--line, #e5e7eb);
        border-radius: 12px;
        padding: 12px 14px;
        background: var(--bg, #f9fafb);
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .myw-vra-retake-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .myw-vra-retake-meta {
        font-size: 12px;
        color: var(--muted, #6b7280);
        line-height: 1.5;
      }
      .myw-vra-retake-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 2px;
      }
      .myw-vra-toast {
        position: fixed;
        bottom: 24px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 10050;
        padding: 9px 16px;
        border-radius: 10px;
        background: rgba(17, 24, 39, 0.92);
        color: #ffffff;
        font-size: 12px;
        font-weight: 500;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.25);
        pointer-events: none;
      }

      /* 选择章节左右快捷翻章按钮：[ ◀ 上一章 ] [ 第11章 ∨ ] [ 下一章 ▶ ] */
      .myw-vra-ch-step-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 3px;
        height: 32px;
        padding: 0 9px;
        border-radius: 7px;
        font-size: 12px;
        font-weight: 500;
        line-height: 1;
        white-space: nowrap;
        cursor: pointer;
        border: 1px solid var(--line, #e2e8f0);
        background: var(--surface, #ffffff);
        color: var(--text, #374151);
        transition: border-color 0.14s ease, background 0.14s ease, color 0.14s ease;
        flex-shrink: 0;
      }
      .myw-vra-ch-step-btn:hover:not(:disabled) {
        border-color: var(--accent, #4f46e5);
        background: rgba(79, 70, 229, 0.06);
        color: var(--accent, #4f46e5);
      }
      .myw-vra-ch-step-btn:disabled {
        opacity: 0.42;
        cursor: not-allowed;
      }
    `;
    document.head.appendChild(style);
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg, ms = 2600) {
    document.querySelectorAll(".myw-vra-toast").forEach((el) => el.remove());
    const el = document.createElement("div");
    el.className = "myw-vra-toast";
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), ms);
  }

  function readDomDramaName() {
    // 顶部「视频生成 | 剧名」或左侧剧库选中项
    const topBarTitle = document.querySelector(".panel-header .muted, .workspace-title, .drama-switcher-name, .sidebar-drama-name");
    if (topBarTitle?.textContent?.trim()) return topBarTitle.textContent.trim();
    // 兜底从顶栏文字提取
    const h = document.querySelector("header, .studio-topbar, .topbar");
    if (h) {
      const spans = Array.from(h.querySelectorAll("span, strong, b, h1, h2"));
      for (const sp of spans) {
        const t = sp.textContent?.trim() || "";
        if (t && t !== "视频生成" && t.length >= 2 && t.length <= 36 && !/提示词|字号|文本|图片|视频|简白|保存/.test(t)) {
          return t;
        }
      }
    }
    return "";
  }

  async function detectActiveDrama() {
    const now = Date.now();
    const domName = readDomDramaName();
    if (now - st.cachedConfigAt > 4000 && window.studio && typeof window.studio.mywHotSyncGetConfig === "function") {
      try {
        const cfg = await window.studio.mywHotSyncGetConfig();
        if (cfg?.activeDrama?.id) {
          st.cachedConfigDramaId = cfg.activeDrama.id;
          st.cachedConfigAt = now;
        }
      } catch {}
    }
    return { dramaId: st.cachedConfigDramaId || "", dramaName: domName };
  }

  /**
   * 合并当前屏 DOM 实时标记状态，消除 React 更新 UI 后磁盘 500ms 落盘延迟带来的短暂闪烁
   */
  function reconcileWithVisibleDom(backendItems) {
    const map = new Map((backendItems || []).map((it) => [it.videoId, { ...it }]));
    const curSel = document.querySelector('select[aria-label="选择章节"]');
    const curOptText = curSel?.selectedOptions?.[0]?.textContent?.trim() || "";
    const chMatch = curOptText.match(/^第\s*0*(\d+)\s*章/);
    const curChapterNum = chMatch ? Number(chMatch[1]) : (/未归章|未分章/.test(curOptText) ? null : undefined);

    const cards = Array.from(document.querySelectorAll("article.video-studio-row[data-video-id]"));
    cards.forEach((card, idx) => {
      const vid = card.getAttribute("data-video-id");
      if (!vid) return;
      const marked = card.classList.contains("has-continuity-issue");
      if (marked && !map.has(vid) && curChapterNum !== undefined) {
        const h3 = card.querySelector("h3")?.textContent?.trim() || `第${idx + 1}段`;
        const chLabel = curChapterNum == null ? "未归章" : `第${curChapterNum}章`;
        map.set(vid, {
          videoId: vid,
          chapterNumber: curChapterNum,
          chapterKey: curChapterNum == null ? "unknown" : String(curChapterNum),
          chapterLabel: chLabel,
          segmentLabel: h3,
          displayLabel: `${chLabel} · ${h3}`,
          indexInChapter: idx,
          isWorking: false,
          status: "ready",
          retakeCount: 0,
          pillSuffix: "",
        });
      } else if (!marked && map.has(vid)) {
        map.delete(vid);
      }
    });

    return [...map.values()].sort((a, b) => {
      const ca = a.chapterNumber == null ? 999999 : a.chapterNumber;
      const cb = b.chapterNumber == null ? 999999 : b.chapterNumber;
      return ca !== cb ? ca - cb : (a.indexInChapter || 0) - (b.indexInChapter || 0);
    });
  }

  async function fetchAssistData(force = false) {
    const toolbar = document.querySelector(".video-review-toolbar");
    if (!toolbar) return null;
    const now = Date.now();
    if (!force && st.fetching) return st.view;
    if (!force && now - st.lastFetchAt < 650) return st.view;

    st.fetching = true;
    try {
      const { dramaId, dramaName } = await detectActiveDrama();
      const qs = new URLSearchParams();
      if (dramaId) qs.set("dramaId", dramaId);
      if (dramaName) qs.set("dramaName", dramaName);
      const resp = await fetch(`${REVIEW_API_BASE}/api/moyuwan/marked-videos?${qs.toString()}`, { cache: "no-store" });
      if (!resp.ok) return st.view;
      const data = await resp.json();
      if (!data?.ok) return st.view;

      // 切剧检测：一旦 dramaId 切换，立刻清理旧状态、关旧抽屉、作废挂起跳转
      if (st.dramaId && data.dramaId && st.dramaId !== data.dramaId) {
        st.activeJumpToken++;
        st.overflowOpen = false;
        closeRetakeDrawer();
      }
      st.dramaId = data.dramaId || "";
      st.dramaName = data.dramaName || "";
      st.view = data;
      st.lastFetchAt = Date.now();
      return data;
    } catch {
      return st.view;
    } finally {
      st.fetching = false;
    }
  }

  // ============================================================
  // 精准跨章 + 跨页 + 高亮闪框跳转引擎（React 受控组件兼容）
  // ============================================================
  function setNativeSelectValue(sel, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
    if (setter) setter.call(sel, value);
    else sel.value = value;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setNativeInputValue(inp, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(inp, String(value));
    else inp.value = String(value);
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    inp.blur();
  }

  function matchChapterOption(selectEl, chapterNumber) {
    const opts = Array.from(selectEl.options || []);
    if (chapterNumber == null) {
      return opts.find((o) => o.value === "unknown" || /未归章|未分章|其他/.test(o.textContent || "")) || null;
    }
    const ch = Number(chapterNumber);
    const pad = String(ch).padStart(2, "0");
    // 1) 精确文本匹配
    const exact = opts.find((o) => {
      const t = (o.textContent || "").trim();
      return t === `第${ch}章` || t === `第${pad}章`;
    });
    if (exact) return exact;
    // 2) 边界正则匹配（防止 第3章 误撞 第30章）
    const re = new RegExp(`^第0?${ch}章(?:\\b|\\s|·|：|:|$)`);
    const byRe = opts.find((o) => re.test((o.textContent || "").trim()));
    if (byRe) return byRe;
    // 3) value 匹配
    return opts.find((o) => o.value === String(ch) || o.value === `chapter-${ch}` || o.value === `chapter:${ch}`) || null;
  }

  function waitForCondition(checkFn, timeoutMs = 1800) {
    return new Promise((resolve) => {
      const hit = checkFn();
      if (hit) return resolve(hit);
      const deadline = Date.now() + timeoutMs;
      const tick = () => {
        const res = checkFn();
        if (res) return resolve(res);
        if (Date.now() >= deadline) return resolve(null);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  function flashAndScrollCard(cardEl, label) {
    cardEl.classList.remove("myw-vra-flash-hit");
    void cardEl.offsetWidth;
    cardEl.classList.add("myw-vra-flash-hit");
    cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
    // 配合 content-visibility:auto，140ms 后做一次微校准，确保跨越未绘制卡片时 0px 落位误差
    setTimeout(() => {
      if (document.body.contains(cardEl)) {
        cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }, 140);
    setTimeout(() => cardEl.classList.remove("myw-vra-flash-hit"), 2400);
    if (label) showToast(`已定位到 ${label}`, 1800);
  }

  async function jumpToVideo(item) {
    if (!item?.videoId) return;
    const token = ++st.activeJumpToken;
    st.tourVideoId = item.videoId;
    st.overflowOpen = false;
    document.querySelector(".myw-vra-overflow-menu")?.classList.add("hidden");

    // 跨章跳转自动关闭旧章补拍抽屉，防止遮挡
    if (st.openDrawerChapter != null && Number(st.openDrawerChapter) !== Number(item.chapterNumber)) {
      closeRetakeDrawer();
    }

    const findCard = () => document.querySelector(`article.video-studio-row[data-video-id="${CSS.escape(item.videoId)}"]`);

    // 1) 若当前已在视口对应章/页，直接滚动高亮
    const directCard = findCard();
    if (directCard) {
      flashAndScrollCard(directCard, item.displayLabel);
      renderJumpBar();
      return;
    }

    // 2) 切换「选择章节」下拉框到精准单章
    const chSel = document.querySelector('select[aria-label="选择章节"]');
    if (chSel) {
      const opt = matchChapterOption(chSel, item.chapterNumber);
      if (opt && chSel.value !== opt.value) {
        setNativeSelectValue(chSel, opt.value);
      }
    }

    // 等待切章渲染（先看第1页是否已出现）
    await new Promise((r) => setTimeout(r, 90));
    if (token !== st.activeJumpToken) return;

    let card = await waitForCondition(findCard, 650);
    if (token !== st.activeJumpToken) return;

    // 3) 若该章超过单页条数（如 10 条/页），自动计算页码直跳目标页
    if (!card && typeof item.indexInChapter === "number") {
      const sizeSel = document.querySelector('select[aria-label="视频每页条数"]');
      const pageSize = Math.max(1, Number(sizeSel?.value || 20));
      const targetPage = Math.floor(item.indexInChapter / pageSize) + 1;
      const pageInp = document.querySelector('input[aria-label="视频跳转页码"]');
      if (pageInp && targetPage > 1) {
        setNativeInputValue(pageInp, targetPage);
        card = await waitForCondition(findCard, 1200);
        if (token !== st.activeJumpToken) return;
      }
    }

    if (card) {
      flashAndScrollCard(card, item.displayLabel);
    } else {
      showToast(`已切至 ${item.chapterLabel || "目标章节"}，如未定位请检查分页`, 2400);
    }
    renderJumpBar();
  }

  function tourStep(dir) {
    const items = reconcileWithVisibleDom(st.view?.markedItems || []);
    if (!items.length) return;
    const curIdx = items.findIndex((x) => x.videoId === st.tourVideoId);
    const nextIdx = curIdx < 0 ? (dir >= 0 ? 0 : items.length - 1) : (curIdx + dir + items.length) % items.length;
    jumpToVideo(items[nextIdx]);
  }

  // ============================================================
  // 挂载点 1：穿帮复查横栏直达胶囊 + 上/下一条巡检
  // ============================================================
  function renderJumpBar() {
    const toolbar = document.querySelector(".video-review-toolbar");
    if (!toolbar) return;

    const items = reconcileWithVisibleDom(st.view?.markedItems || []);
    let wrap = toolbar.querySelector(`.${JUMP_BAR_CLASS}`);

    if (!items.length) {
      if (wrap) wrap.remove();
      return;
    }

    if (!wrap) {
      wrap = document.createElement("div");
      wrap.className = JUMP_BAR_CLASS;
      const actions = toolbar.querySelector(".video-review-actions");
      if (actions) toolbar.insertBefore(wrap, actions);
      else toolbar.appendChild(wrap);
    }

    const vw = window.innerWidth || 1440;
    const maxInline = vw < 1200 ? 2 : vw < 1460 ? 3 : 5;
    // 严格签名防重绘：内容未变化时绝不碰 DOM，彻底杜绝触发其他 MutationObserver！
    const barSig = `${maxInline}|${st.tourVideoId}|${st.overflowOpen ? 1 : 0}|` +
      items.map((it) => `${it.videoId}:${it.displayLabel}:${it.isWorking ? 1 : 0}:${it.status}:${it.pillSuffix || ""}`).join(",");
    if (wrap.dataset.renderSig === barSig) return;
    wrap.dataset.renderSig = barSig;

    const inlineItems = items.slice(0, maxInline);
    const overflowItems = items.slice(maxInline);

    const statusTitle = (it) => {
      if (it.isWorking) return `${it.displayLabel} · 正在队列生成中（点击仅定位查看，不会重复生成）`;
      if (it.status === "failed") return `${it.displayLabel} · 上次生成失败（点击直达）`;
      return `${it.displayLabel} · 点击直达定位（0 积分）`;
    };

    const dotClass = (it) => (it.isWorking ? "running" : it.status === "failed" ? "failed" : it.status === "ready" ? "ready" : "empty");

    const pillsHtml = inlineItems.map((it) => `
      <button type="button" class="myw-vra-pill ${st.tourVideoId === it.videoId ? "is-active" : ""}" data-jump-vid="${esc(it.videoId)}" title="${esc(statusTitle(it))}">
        <i class="myw-vra-dot ${dotClass(it)}"></i>
        <span>${esc(it.displayLabel)}</span>
        ${it.isWorking ? `<span class="myw-vra-pill-tag">生成中</span>` : ""}
        ${it.pillSuffix ? `<span class="myw-vra-pill-tag">${esc(it.pillSuffix)}</span>` : ""}
      </button>
    `).join("");

    const overflowHtml = overflowItems.length ? `
      <button type="button" class="myw-vra-mini-btn" id="mywVraOverflowBtn">+${overflowItems.length} 全部 ▾</button>
      <div class="myw-vra-overflow-menu ${st.overflowOpen ? "" : "hidden"}" id="mywVraOverflowMenu">
        ${items.map((it) => `
          <button type="button" class="myw-vra-overflow-item" data-jump-vid="${esc(it.videoId)}">
            <span style="display:inline-flex;align-items:center;gap:6px;">
              <i class="myw-vra-dot ${dotClass(it)}"></i>
              <span>${esc(it.displayLabel)}</span>
            </span>
            <span style="font-size:11px;color:var(--muted,#6b7280);">${it.isWorking ? "生成中" : (it.pillSuffix || "直达")}</span>
          </button>
        `).join("")}
      </div>
    ` : "";

    const tourHtml = items.length >= 2 ? `
      <span class="myw-vra-tour-group">
        <button type="button" class="myw-vra-mini-btn" id="mywVraPrevBtn" title="跳到上一条穿帮视频">◀</button>
        <button type="button" class="myw-vra-mini-btn" id="mywVraNextBtn" title="跳到下一条穿帮视频">▶</button>
      </span>
    ` : "";

    wrap.innerHTML = `${pillsHtml}${overflowHtml}${tourHtml}`;

    wrap.querySelectorAll("[data-jump-vid]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const vid = btn.getAttribute("data-jump-vid");
        const hit = items.find((x) => x.videoId === vid);
        if (hit) jumpToVideo(hit);
      });
    });
    wrap.querySelector("#mywVraPrevBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      tourStep(-1);
    });
    wrap.querySelector("#mywVraNextBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      tourStep(+1);
    });
    wrap.querySelector("#mywVraOverflowBtn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      st.overflowOpen = !st.overflowOpen;
      wrap.querySelector("#mywVraOverflowMenu")?.classList.toggle("hidden", !st.overflowOpen);
    });
  }

  // ============================================================
  // 挂载点 2：章头「🩹 本章补拍 (N)」按钮（紧贴 🗑️ 回收站右侧）
  // ============================================================
  function renderChapterRetakeButtons() {
    const chHeaders = Array.from(document.querySelectorAll(".video-chapter-pagination")).map((el) => el.parentElement).filter(Boolean);
    const byChapter = st.view?.retakesByChapter || {};

    for (const hdr of chHeaders) {
      const text = hdr.textContent || "";
      const m = text.match(/第\s*0*(\d+)\s*章/);
      if (!m) continue;
      const chNum = Number(m[1]);
      const retakes = byChapter[String(chNum)] || [];
      let btn = hdr.querySelector(`.${RETAKE_BTN_CLASS}`);
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = RETAKE_BTN_CLASS;
        // 紧贴「回收站」按钮右侧插入
        const trashBtn = Array.from(hdr.querySelectorAll("button")).find((b) => /回收站/.test(b.textContent || ""));
        if (trashBtn && trashBtn.parentElement) {
          trashBtn.insertAdjacentElement("afterend", btn);
        } else {
          const pag = hdr.querySelector(".video-chapter-pagination");
          if (pag) hdr.insertBefore(btn, pag);
          else hdr.appendChild(btn);
        }
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          openRetakeDrawer(Number(btn.dataset.chapterNumber));
        });
      }
      const btnSig = `${chNum}|${retakes.length}`;
      if (btn.dataset.renderSig === btnSig) continue;
      btn.dataset.renderSig = btnSig;
      btn.dataset.chapterNumber = String(chNum);
      btn.classList.toggle("has-retakes", retakes.length > 0);
      btn.title = retakes.length
        ? `查看第${chNum}章的 ${retakes.length} 条局部补拍记录（不影响主段编号与批量生成）`
        : `第${chNum}章暂无补拍单；在审片台按 I/Q 局部补拍后会自动出现在这里`;
      btn.innerHTML = retakes.length
        ? `<span>🩹 本章补拍</span><span class="cnt">${retakes.length}</span>`
        : `<span>🩹 本章补拍</span>`;
    }
  }

  // ============================================================
  // 挂载点 3：视频卡片「🩹 N条补拍 / 局部补拍」微入口 + 防双扣积分拦截
  // ============================================================
  function openSegmentInReviewBench(chapterNumber, videoId, segLabel) {
    // 防双扣积分拦截
    if (st.view?.workingVideoIds?.includes(videoId)) {
      showToast(`⛔ 第${chapterNumber}章 · ${segLabel} 正在整段生成队列中，请等出片后再决定是否局部补拍！`, 3800);
      return;
    }
    const url = `${REVIEW_API_BASE}/?dramaId=${encodeURIComponent(st.dramaId || "")}&ep=${encodeURIComponent(chapterNumber || 1)}&videoId=${encodeURIComponent(videoId)}&retake=1`;
    // 优先使用左侧「导演审片台」嵌入页签，或打开独立审片窗口
    window.open(url, "_blank");
    showToast(`已在导演审片台打开 第${chapterNumber}章 · ${segLabel} 局部补拍助手`, 2400);
  }

  function renderCardBadges() {
    const byParent = st.view?.retakesByParent || {};
    const workingSet = new Set(st.view?.workingVideoIds || []);
    const curSel = document.querySelector('select[aria-label="选择章节"]');
    const curOptText = curSel?.selectedOptions?.[0]?.textContent?.trim() || "";
    const curChMatch = curOptText.match(/^第\s*0*(\d+)\s*章/);
    const fallbackCh = curChMatch ? Number(curChMatch[1]) : 1;

    const cards = document.querySelectorAll("article.video-studio-row[data-video-id]");
    cards.forEach((card) => {
      const vid = card.getAttribute("data-video-id");
      if (!vid) return;
      const issueBtn = card.querySelector(".video-issue-toggle");
      if (!issueBtn || !issueBtn.parentElement) return;

      const retakes = byParent[vid] || [];
      const isMarked = card.classList.contains("has-continuity-issue");
      const hasVideo = Boolean(card.querySelector("video"));

      let wrap = card.querySelector(`.${CARD_BADGE_CLASS}`);
      if (!retakes.length && !isMarked && !hasVideo) {
        if (wrap) wrap.remove();
        return;
      }

      if (!wrap) {
        wrap = document.createElement("span");
        wrap.className = CARD_BADGE_CLASS;
        issueBtn.insertAdjacentElement("afterend", wrap);
      }

      const chNum = retakes[0]?.chapterNumber || fallbackCh;
      const segLabel = card.querySelector("h3")?.textContent?.trim() || "本段";
      const pendingCnt = retakes.filter((r) => r.status !== "spliced").length;
      const splicedCnt = retakes.filter((r) => r.status === "spliced").length;

      const labelText = pendingCnt > 0
        ? `🩹 ${pendingCnt}条补拍`
        : splicedCnt > 0
          ? `✅ 已拼回v${splicedCnt + 1}`
          : "🩹 局部补拍";

      const isWorking = workingSet.has(vid);
      const sig = `${labelText}|${isWorking ? 1 : 0}`;
      if (wrap.dataset.sig === sig) return;
      wrap.dataset.sig = sig;

      wrap.innerHTML = `<button type="button" class="myw-vra-card-btn ${retakes.length ? "has-retakes" : ""}" title="${isWorking ? "正在整段生成中，暂不建议局部补拍" : "局部补拍（省积分，只重抽穿帮 4~8 秒，0 积分拼回）"}">${esc(labelText)}</button>`;
      wrap.querySelector("button").addEventListener("click", (e) => {
        e.stopPropagation();
        if (retakes.length) {
          openRetakeDrawer(chNum);
        } else {
          openSegmentInReviewBench(chNum, vid, segLabel);
        }
      });
    });
  }

  // ============================================================
  // 侧边抽屉：🩹 本章补拍抽屉
  // ============================================================
  function ensureDrawerDom() {
    let bd = document.getElementById(DRAWER_ID);
    if (bd) return bd;
    bd = document.createElement("div");
    bd.id = DRAWER_ID;
    bd.className = "hidden";
    bd.innerHTML = `
      <div class="myw-vra-drawer" role="dialog" aria-label="本章补拍抽屉">
        <div class="myw-vra-drawer-hd">
          <div>
            <h3 id="mywVraDrawerTitle">🩹 本章补拍</h3>
            <div class="myw-vra-drawer-sub" id="mywVraDrawerSub">独立管理局部补拍单，绝不污染本章主分镜编号与批量队列</div>
          </div>
          <button type="button" class="myw-vra-mini-btn" id="mywVraDrawerClose">关闭</button>
        </div>
        <div class="myw-vra-drawer-body" id="mywVraDrawerBody"></div>
      </div>
    `;
    document.body.appendChild(bd);
    bd.addEventListener("click", (e) => {
      if (e.target === bd) closeRetakeDrawer();
    });
    document.getElementById("mywVraDrawerClose").addEventListener("click", closeRetakeDrawer);
    return bd;
  }

  function closeRetakeDrawer() {
    st.openDrawerChapter = null;
    document.getElementById(DRAWER_ID)?.classList.add("hidden");
  }

  async function openRetakeDrawer(chapterNumber) {
    ensureDrawerDom();
    st.openDrawerChapter = Number(chapterNumber);
    const bd = document.getElementById(DRAWER_ID);
    bd.classList.remove("hidden");
    await fetchAssistData(true);
    renderRetakeDrawerBody();
  }

  function renderRetakeDrawerBody() {
    const ch = st.openDrawerChapter;
    if (ch == null) return;
    const title = document.getElementById("mywVraDrawerTitle");
    const body = document.getElementById("mywVraDrawerBody");
    if (!body) return;
    const list = st.view?.retakesByChapter?.[String(ch)] || [];
    if (title) title.textContent = `🩹 第${ch}章 · 本章补拍（${list.length}）`;

    if (!list.length) {
      body.innerHTML = `
        <div class="myw-vra-retake-card">
          <strong>第${ch}章目前还没有局部补拍单</strong>
          <div class="myw-vra-retake-meta">
            用法：当某段 20~28 秒成片只有中间 4~6 秒穿帮时，点击该视频卡片右上角的 <b>「🩹 局部补拍」</b>（或在导演审片台按 <b>I / Q</b> 框区间），系统会自动贴合真实切镜点、裁剪未入镜人物与道具，只补抽局部并 0 积分无缝拼回 v2。
          </div>
        </div>
      `;
      return;
    }

    body.innerHTML = list.map((r) => {
      const chars = (r.assets?.characters || []).map((c) => c.name || c).join("、") || "沿用原段";
      const statusBadge = r.status === "spliced" ? "✅ 已0积分拼回 v2" : "🩹 待局部生成/拼回";
      return `
        <div class="myw-vra-retake-card" data-rtk-id="${esc(r.id)}">
          <div class="myw-vra-retake-top">
            <strong>${esc(r.label)}</strong>
            <span class="myw-vra-pill-tag">${statusBadge}</span>
          </div>
          <div class="myw-vra-retake-meta">
            区间：<b>${r.inSec}s ~ ${r.outSec}s</b>（${r.spanSec}s${r.savePct ? ` · 约省 ${r.savePct}% 积分` : ""}）<br/>
            精准继承人物：${esc(chars)}<br/>
            处方：${esc(r.note || r.fixPreset || "局部重抽修复")}
          </div>
          <div class="myw-vra-retake-actions">
            <button type="button" class="myw-vra-mini-btn myw-vra-locate-parent" data-vid="${esc(r.parentVideoId)}" data-ch="${ch}" data-label="${esc(`第${ch}章 · ${r.parentTitle}`)}">定位原片</button>
            <button type="button" class="myw-vra-mini-btn myw-vra-open-review" data-vid="${esc(r.parentVideoId)}" data-ch="${ch}" data-label="${esc(r.parentTitle)}">去审片台拼回/调参</button>
            <button type="button" class="myw-vra-mini-btn myw-vra-archive-rtk" data-id="${esc(r.id)}">归档</button>
          </div>
        </div>
      `;
    }).join("");

    body.querySelectorAll(".myw-vra-locate-parent").forEach((btn) => {
      btn.addEventListener("click", () => {
        const vid = btn.getAttribute("data-vid");
        const label = btn.getAttribute("data-label");
        const hit = (st.view?.markedItems || []).find((x) => x.videoId === vid) || {
          videoId: vid,
          chapterNumber: Number(btn.getAttribute("data-ch")),
          displayLabel: label,
          indexInChapter: 0,
        };
        jumpToVideo(hit);
      });
    });
    body.querySelectorAll(".myw-vra-open-review").forEach((btn) => {
      btn.addEventListener("click", () => {
        openSegmentInReviewBench(Number(btn.getAttribute("data-ch")), btn.getAttribute("data-vid"), btn.getAttribute("data-label"));
      });
    });
    body.querySelectorAll(".myw-vra-archive-rtk").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const jobId = btn.getAttribute("data-id");
        await fetch(`${REVIEW_API_BASE}/api/retakes/update`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dramaId: st.dramaId, jobId, status: "archived" }),
        }).catch(() => {});
        await fetchAssistData(true);
        renderAll();
        renderRetakeDrawerBody();
        showToast("已归档该补拍单");
      });
    });
  }

  // ============================================================
  // 挂载点 4：「选择章节」左右快捷翻章按钮 [ ◀ 上一章 ] [ 第11章 ∨ ] [ 下一章 ▶ ]
  // ============================================================
  function computeChapterStepState(selectEl) {
    const opts = Array.from(selectEl?.options || [])
      .filter((o) => o && o.value !== "all" && !o.disabled)
      .map((o) => ({ value: o.value, text: (o.textContent || "").trim() }));
    const curVal = selectEl?.value || "all";
    if (!opts.length) return { prevOpt: null, nextOpt: null, total: 0 };
    if (curVal === "all") {
      return { prevOpt: null, nextOpt: opts[0], total: opts.length };
    }
    const idx = opts.findIndex((o) => o.value === curVal);
    if (idx < 0) return { prevOpt: null, nextOpt: opts[0], total: opts.length };
    return {
      prevOpt: idx > 0 ? opts[idx - 1] : null,
      nextOpt: idx < opts.length - 1 ? opts[idx + 1] : null,
      total: opts.length,
    };
  }

  function renderChapterStepper() {
    const chSel = document.querySelector('select[aria-label="选择章节"]');
    if (!chSel) return;
    const selectWrap = chSel.closest(".video-chapter-select");
    const filterLabel = chSel.closest(".video-chapter-filter");
    if (!selectWrap || !filterLabel) return;

    let prevBtn = filterLabel.querySelector(".myw-vra-ch-prev");
    let nextBtn = filterLabel.querySelector(".myw-vra-ch-next");

    const bindStepButton = (btn, dir) => {
      // 同时拦截 mousedown + click，彻底防止处于 <label> 内时误触弹出 26 章下拉框！
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const liveSel = document.querySelector('select[aria-label="选择章节"]');
        if (!liveSel) return;
        const stepSt = computeChapterStepState(liveSel);
        const target = dir < 0 ? stepSt.prevOpt : stepSt.nextOpt;
        if (!target) return;
        setNativeSelectValue(liveSel, target.value);
        setTimeout(renderChapterStepper, 30);
      });
    };

    if (!prevBtn) {
      prevBtn = document.createElement("button");
      prevBtn.type = "button";
      prevBtn.className = "myw-vra-ch-step-btn myw-vra-ch-prev";
      prevBtn.textContent = "◀ 上一章";
      bindStepButton(prevBtn, -1);
      selectWrap.insertAdjacentElement("beforebegin", prevBtn);
    }
    if (!nextBtn) {
      nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "myw-vra-ch-step-btn myw-vra-ch-next";
      nextBtn.textContent = "下一章 ▶";
      bindStepButton(nextBtn, +1);
      selectWrap.insertAdjacentElement("afterend", nextBtn);
    }

    if (!chSel.dataset.mywStepperBound) {
      chSel.dataset.mywStepperBound = "1";
      chSel.addEventListener("change", () => setTimeout(renderChapterStepper, 30));
    }

    const stepSt = computeChapterStepState(chSel);
    const sig = `${chSel.value}|${stepSt.prevOpt?.value || ""}|${stepSt.nextOpt?.value || ""}|${stepSt.total}`;
    if (filterLabel.dataset.mywStepSig === sig) return;
    filterLabel.dataset.mywStepSig = sig;

    prevBtn.disabled = !stepSt.prevOpt;
    prevBtn.title = stepSt.prevOpt ? `上一章：${stepSt.prevOpt.text}` : (stepSt.total <= 1 ? "当前仅 1 章" : "已是第一章");
    nextBtn.disabled = !stepSt.nextOpt;
    nextBtn.title = stepSt.nextOpt ? `下一章：${stepSt.nextOpt.text}` : (stepSt.total <= 1 ? "当前仅 1 章" : "已是最后一章");
  }

  // ============================================================
  // 统一协调调度（单 MutationObserver + 防抖，离开视频页零开销）
  // ============================================================
  let isSelfMutating = false;
  function renderAll() {
    isSelfMutating = true;
    try {
      renderChapterStepper();
      renderJumpBar();
      renderChapterRetakeButtons();
      renderCardBadges();
    } finally {
      setTimeout(() => { isSelfMutating = false; }, 0);
    }
  }

  async function syncAndRender(forceFetch = false) {
    const toolbar = document.querySelector(".video-review-toolbar");
    if (!toolbar) return; // 不在「视频生成」页，直接退出（零开销）
    if (!forceFetch && window.__mywPerfBus?.deferIfScrolling?.(() => syncAndRender(false))) return;

    const summaryText = toolbar.querySelector(".video-review-summary")?.textContent?.trim() || "";
    const dramaName = readDomDramaName();
    const sig = `${dramaName}|${summaryText}`;
    const sigChanged = sig !== st.lastToolbarSig;
    st.lastToolbarSig = sig;

    if (forceFetch || sigChanged || !st.view) {
      renderAll(); // 先按当前 DOM 乐观渲染，保证零闪烁
      await fetchAssistData(true);
    }
    renderAll();
    if (st.openDrawerChapter != null) renderRetakeDrawerBody();
  }

  function scheduleSync(forceFetch = false) {
    if (st.observerTimer) clearTimeout(st.observerTimer);
    st.observerTimer = setTimeout(() => {
      st.observerTimer = null;
      syncAndRender(forceFetch);
    }, 450);
  }

  function isOwnNode(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || !el.closest) return false;
    return Boolean(el.closest(`.${JUMP_BAR_CLASS}, .${RETAKE_BTN_CLASS}, .${CARD_BADGE_CLASS}, .myw-vra-ch-step-btn, #${DRAWER_ID}, .myw-vra-toast`));
  }

  function boot() {
    injectStyles();

    // 事件委托：监听用户点击「标记穿帮 / 一键取消标记 / 切剧」，即时同步并在磁盘落盘后复核一次
    document.addEventListener("click", (e) => {
      const t = e.target;
      if (st.overflowOpen && !t.closest?.(`.${JUMP_BAR_CLASS}`)) {
        st.overflowOpen = false;
        document.querySelector(".myw-vra-overflow-menu")?.classList.add("hidden");
      }
      if (t.closest?.(".video-issue-toggle, .video-review-clear")) {
        setTimeout(() => renderAll(), 40); // DOM 立即乐观更新
        setTimeout(() => syncAndRender(true), 600);
        setTimeout(() => syncAndRender(true), 1500);
      }
    }, true);

    window.addEventListener("focus", () => {
      if (document.querySelector(".video-review-toolbar")) {
        syncAndRender(true);
      }
    });

    window.addEventListener("resize", () => {
      if (document.querySelector(".video-review-toolbar")) {
        renderJumpBar();
      }
    });

    const obs = new MutationObserver((records) => {
      if (isSelfMutating) return;
      if (!document.querySelector(".video-review-toolbar")) return;
      // 忽略我们自己扩展节点内的任何变动，绝不自触发
      const hasExternal = records.some((r) => !isOwnNode(r.target));
      if (hasExternal) scheduleSync(false);
    });
    obs.observe(document.body, { childList: true, subtree: true });

    if (document.querySelector(".video-review-toolbar")) {
      syncAndRender(true);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(boot, 550));
  } else {
    setTimeout(boot, 550);
  }
})();
