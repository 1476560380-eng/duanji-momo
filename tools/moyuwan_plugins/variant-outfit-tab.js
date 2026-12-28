/**
 * 墨鱼丸资产工作台 · 「角色换装」双层一键垫图与批量生图专区 (v1.0)
 *
 * 功能：
 * 1. 自动识别全剧所有 `角色名·形态名` 变体卡并与本名基础卡建立父子映射（所有剧目通用）；
 * 2. 上半区展示本名母卡就绪状态，下半区展示换装变体子卡并支持按「套装」「角色」「状态」筛选；
 * 3. 一键「✦ 一键垫入全部已出本名图到换装子卡」：仅垫原角色锁脸参考图到 referenceImages，
 *    严禁复制重复 voice，且顺手自动清除任何与本名卡重复的变体音色；
 * 4. 一键「✦ 批量生成当前待生换装卡」：按当前筛选结果直调墨鱼丸原生「批量生图」批量入队。
 */
(function () {
  if (window.__mywVariantOutfitTabMounted) return;
  window.__mywVariantOutfitTabMounted = true;

  const API_BASE = "http://127.0.0.1:3890";
  const STYLE_ID = "myw-var-tab-style-v1";
  const TAB_ID = "mywVariantOutfitTabBtn";
  const PANEL_ID = "mywVariantOutfitPanel";
  const UI_TAB_ID = "mywUiSystemTabBtn";

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${TAB_ID} {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 8px 10px 10px;
        margin-left: 4px;
        border: none;
        border-bottom: 2px solid transparent;
        background: transparent;
        color: #4b5563;
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.16s ease;
        white-space: nowrap;
      }
      #${TAB_ID}:hover { color: #059669; }
      #${TAB_ID}.is-active {
        color: #059669;
        font-weight: 700;
        border-bottom-color: #059669;
      }
      #${TAB_ID} .myw-var-tab-count {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 999px;
        background: #ecfdf5;
        color: #059669;
        font-size: 11px;
        font-weight: 700;
      }
      #${TAB_ID}.is-active .myw-var-tab-count {
        background: #059669;
        color: #ffffff;
      }

      #${PANEL_ID} {
        margin-top: 12px;
        padding: 16px;
        border-radius: 14px;
        background: #f8fafc;
        border: 1px solid #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
      }
      .myw-var-topbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding-bottom: 12px;
        border-bottom: 1px solid #e2e8f0;
        margin-bottom: 14px;
      }
      .myw-var-title-wrap {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .myw-var-title {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        font-size: 15px;
        font-weight: 700;
        color: #0f172a;
      }
      .myw-var-sub {
        font-size: 12px;
        color: #64748b;
      }
      .myw-var-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
      }
      .myw-var-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        padding: 7px 12px;
        border-radius: 9px;
        border: 1px solid #cbd5e1;
        background: #ffffff;
        color: #1e293b;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.14s ease;
        white-space: nowrap;
      }
      .myw-var-btn:hover:not(:disabled) {
        background: #f1f5f9;
        border-color: #94a3b8;
      }
      .myw-var-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .myw-var-btn.sm {
        padding: 4px 8px;
        font-size: 11px;
        border-radius: 7px;
      }
      .myw-var-btn.cyan {
        background: linear-gradient(135deg, #0891b2, #0284c7);
        border-color: transparent;
        color: #ffffff;
      }
      .myw-var-btn.cyan:hover:not(:disabled) { filter: brightness(1.06); }
      .myw-var-btn.emerald {
        background: linear-gradient(135deg, #059669, #10b981);
        border-color: transparent;
        color: #ffffff;
      }
      .myw-var-btn.emerald:hover:not(:disabled) { filter: brightness(1.06); }
      .myw-var-btn.amber {
        background: linear-gradient(135deg, #d97706, #f59e0b);
        border-color: transparent;
        color: #ffffff;
      }
      .myw-var-btn.amber:hover:not(:disabled) { filter: brightness(1.06); }

      .myw-var-section-hd {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin: 14px 0 10px;
      }
      .myw-var-section-title {
        font-size: 13px;
        font-weight: 700;
        color: #1e293b;
      }
      .myw-var-filters {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
      }
      .myw-var-chip {
        padding: 4px 10px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
        border: 1px solid #cbd5e1;
        background: #ffffff;
        color: #475569;
        cursor: pointer;
      }
      .myw-var-chip.active {
        background: #059669;
        border-color: #059669;
        color: #ffffff;
      }

      .myw-var-base-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(185px, 1fr));
        gap: 10px;
        margin-bottom: 14px;
      }
      .myw-var-base-card {
        background: #ffffff;
        border: 1px solid #e2e8f0;
        border-radius: 12px;
        padding: 9px;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .myw-var-base-thumb {
        height: 92px;
        border-radius: 8px;
        background: #f1f5f9;
        overflow: hidden;
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #94a3b8;
        font-size: 11px;
      }
      .myw-var-base-thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      .myw-var-base-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 4px;
      }
      .myw-var-base-name {
        font-size: 13px;
        font-weight: 700;
        color: #0f172a;
      }
      .myw-var-badge {
        display: inline-flex;
        align-items: center;
        padding: 2px 7px;
        border-radius: 999px;
        font-size: 10px;
        font-weight: 700;
      }
      .myw-var-badge.ok { background: #dcfce7; color: #166534; }
      .myw-var-badge.ready { background: #e0f2fe; color: #075985; }
      .myw-var-badge.need { background: #ffedd5; color: #9a3412; }
      .myw-var-badge.gen { background: #f3e8ff; color: #6b21a8; }
      .myw-var-badge.warn { background: #fef3c7; color: #92400e; }

      .myw-var-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
        gap: 12px;
      }
      .myw-var-card {
        background: #ffffff;
        border: 1px solid #e2e8f0;
        border-radius: 12px;
        padding: 11px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .myw-var-card.stage-need_base { border-left: 3.5px solid #f97316; }
      .myw-var-card.stage-ready { border-left: 3.5px solid #06b6d4; }
      .myw-var-card.stage-done { border-left: 3.5px solid #10b981; }
      .myw-var-card-hd {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 6px;
      }
      .myw-var-card-name {
        font-size: 13px;
        font-weight: 700;
        color: #0f172a;
      }
      .myw-var-card-code {
        font-size: 10.5px;
        color: #64748b;
        margin-top: 2px;
      }
      .myw-var-previews {
        display: grid;
        grid-template-columns: 88px 1fr;
        gap: 8px;
        align-items: stretch;
      }
      .myw-var-mini-box {
        height: 88px;
        border-radius: 8px;
        background: #f1f5f9;
        border: 1px solid #e2e8f0;
        overflow: hidden;
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #94a3b8;
        font-size: 10.5px;
        text-align: center;
        padding: 4px;
      }
      .myw-var-mini-box img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      .myw-var-mini-tag {
        position: absolute;
        bottom: 3px;
        left: 3px;
        padding: 1px 5px;
        border-radius: 4px;
        background: rgba(15, 23, 42, 0.78);
        color: #e2e8f0;
        font-size: 9px;
      }
      .myw-var-desc {
        font-size: 11px;
        line-height: 1.45;
        color: #475569;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .myw-var-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .myw-var-toast {
        position: fixed;
        top: 16px;
        left: 16px;
        z-index: 99999;
        padding: 10px 16px;
        border-radius: 10px;
        background: #0f172a;
        color: #f8fafc;
        font-size: 12px;
        font-weight: 600;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
        max-width: 440px;
        pointer-events: none;
      }
      .myw-var-hidden-native { display: none !important; }
      .reference-library-card.myw-wearable-muted {
        opacity: 0.46 !important;
        filter: grayscale(0.55);
        border-color: #e2e8f0 !important;
        background: #f8fafc !important;
        cursor: not-allowed !important;
      }
      .reference-library-card.myw-wearable-muted input[type="checkbox"] {
        pointer-events: none;
        opacity: 0.35;
      }
      .video-reference-thumb.myw-wearable-muted-thumb {
        opacity: 0.42 !important;
        filter: grayscale(0.6);
      }
      .video-reference-thumb.myw-wearable-muted-thumb .video-reference-chip {
        cursor: not-allowed !important;
      }
      .myw-wearable-pill {
        display: inline-flex;
        align-items: center;
        padding: 0 5px;
        margin-left: 4px;
        border-radius: 4px;
        background: #e2e8f0;
        color: #475569;
        font-size: 9.5px;
        font-weight: 700;
        line-height: 1.45;
        vertical-align: middle;
        white-space: nowrap;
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

  let toastTimer = null;
  function showToast(msg, ms = 3800) {
    let el = document.getElementById("mywVarToast");
    if (!el) {
      el = document.createElement("div");
      el.id = "mywVarToast";
      el.className = "myw-var-toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (el) el.style.display = "none";
    }, ms);
  }

  const state = {
    active: false,
    busy: false,
    applyingApi: false,
    summary: null,
    filterOutfit: "ALL",
    filterBase: "ALL",
    filterStage: "ALL",
    hiddenNodes: [],
    generatingNames: new Set(),
    pollTimer: null,
  };

  function findTabBarAnchor() {
    const candidates = Array.from(document.querySelectorAll("button, [role='tab'], a"));
    const uiBtn = document.getElementById(UI_TAB_ID);
    const avBtn = candidates.find((el) => /^\s*音视频资产/.test(el.textContent || ""));
    const anchorBtn = uiBtn || avBtn;
    if (!anchorBtn || !anchorBtn.parentElement) return null;
    return { anchorBtn, bar: anchorBtn.parentElement };
  }

  function findAssetsSectionContainer(bar) {
    let cur = bar;
    for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
      if (cur.querySelector("input[placeholder*='搜索资产']")) return cur;
      cur = cur.parentElement;
    }
    return bar ? bar.parentElement : null;
  }

  function setNativeContentVisible(container, visible) {
    if (!container) return;
    const panel = document.getElementById(PANEL_ID);
    if (!visible) {
      state.hiddenNodes = [];
      const tabBarWrapper = findTabBarAnchor()?.bar;
      let pastBar = false;
      for (const child of Array.from(container.children)) {
        if (child === panel) continue;
        if (tabBarWrapper && (child === tabBarWrapper || child.contains(tabBarWrapper))) {
          pastBar = true;
          continue;
        }
        if (pastBar) {
          child.classList.add("myw-var-hidden-native");
          state.hiddenNodes.push(child);
        }
      }
    } else {
      for (const node of state.hiddenNodes) {
        if (node && node.classList) node.classList.remove("myw-var-hidden-native");
      }
      state.hiddenNodes = [];
      container.querySelectorAll(".myw-var-hidden-native").forEach((n) => n.classList.remove("myw-var-hidden-native"));
    }
  }

  function setSearchBoxValue(val) {
    const inputs = Array.from(document.querySelectorAll("input[placeholder*='搜索资产']")).filter(
      (el) => !el.closest(".studio-dialog, .asset-reference-picker-tools, .video-reference-modal, #" + PANEL_ID)
    );
    const input = inputs[0] || null;
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, val);
    else input.value = val;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function clickNativeTabByPrefix(prefix) {
    const anchor = findTabBarAnchor();
    if (!anchor) return false;
    const re = new RegExp("^\\s*" + prefix);
    const btn =
      Array.from(anchor.bar.children).find((b) => b.id !== TAB_ID && b.id !== UI_TAB_ID && re.test(b.textContent || "")) ||
      Array.from(anchor.bar.querySelectorAll("button, [role='tab'], div, span")).find(
        (b) => b.id !== TAB_ID && b.id !== UI_TAB_ID && re.test(b.textContent || "")
      );
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  }

  function findBatchToolbarControls() {
    const allButtons = Array.from(document.querySelectorAll("button")).filter(
      (b) => !b.closest("#" + PANEL_ID)
    );
    const batchGenBtn = allButtons.find((b) => (b.textContent || "").trim() === "批量生图");
    let toolbarRow = batchGenBtn ? batchGenBtn.parentElement : null;
    for (let i = 0; i < 4 && toolbarRow && toolbarRow !== document.body; i++) {
      if (toolbarRow.querySelector("input[type='checkbox']")) break;
      toolbarRow = toolbarRow.parentElement;
    }
    const selectAllCb = toolbarRow ? toolbarRow.querySelector("input[type='checkbox']") : null;
    const rowText = toolbarRow ? (toolbarRow.textContent || "") : "";
    const countM = rowText.match(/共\s*(\d+)\s*项资产/);
    const selM = rowText.match(/已选\s*(\d+)\s*项/);
    return {
      batchGenBtn,
      selectAllCb,
      visibleCount: countM ? parseInt(countM[1], 10) : null,
      selectedCount: selM ? parseInt(selM[1], 10) : 0,
    };
  }

  function findExactNativeCardByName(assetName) {
    const root = document.getElementById("root") || document.body;
    const panel = document.getElementById(PANEL_ID);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const val = (node.nodeValue || "").trim();
      if (val !== assetName) continue;
      const el = node.parentElement;
      if (!el || (panel && panel.contains(el)) || el.closest("input, textarea, script, style, .studio-dialog")) continue;
      let cur = el;
      for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
        const r = cur.getBoundingClientRect ? cur.getBoundingClientRect() : null;
        if (r && r.width >= 160 && r.width <= 700 && r.height >= 100 && r.height <= 680) return cur;
        cur = cur.parentElement;
      }
      return el;
    }
    return null;
  }

  async function clearBatchSelection() {
    let tb = findBatchToolbarControls();
    if (!tb.selectAllCb) return;
    if (tb.selectedCount > 0) {
      if (!tb.selectAllCb.checked) {
        tb.selectAllCb.click();
        await sleep(120);
        tb = findBatchToolbarControls();
      }
      if (tb.selectAllCb && tb.selectAllCb.checked) {
        tb.selectAllCb.click();
        await sleep(120);
      }
    }
  }

  async function submitViaNativeBatchGen(searchKeyword, preferUnbound) {
    await clearBatchSelection();
    const order = preferUnbound
      ? [() => clickNativeTabByPrefix("无绑定分镜"), () => clickNativeTabByPrefix("人物"), () => clickNativeTabByPrefix("全部资产")]
      : [() => clickNativeTabByPrefix("人物"), () => clickNativeTabByPrefix("全部资产"), () => clickNativeTabByPrefix("无绑定分镜")];
    let matched = false;
    let exactCard = null;
    for (const switchTab of order) {
      switchTab();
      await sleep(170);
      setSearchBoxValue(searchKeyword);
      await sleep(280);
      const tb = findBatchToolbarControls();
      exactCard = findExactNativeCardByName(searchKeyword);
      if (exactCard || tb.visibleCount === 1) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { ok: false, reason: `未在人物列表中精确找到「${searchKeyword}」` };
    }

    let tb = findBatchToolbarControls();
    if (!tb.selectAllCb || !tb.batchGenBtn) {
      return { ok: false, reason: "未找到原生「全选 / 批量生图」工具条" };
    }

    if (tb.visibleCount === 1) {
      if (!tb.selectAllCb.checked) {
        tb.selectAllCb.click();
        await sleep(170);
      }
    } else {
      // Multi-match guard: NEVER click selectAllCb when >1 card matches! Select ONLY the exact card checkbox.
      const cardCb = exactCard ? exactCard.querySelector("input[type='checkbox']") : null;
      if (!cardCb) {
        return { ok: false, reason: `搜索「${searchKeyword}」命中多项且未能定位精确单卡复选框，已防误生拦截` };
      }
      if (!cardCb.checked) {
        cardCb.click();
        await sleep(170);
      }
    }

    tb = findBatchToolbarControls();
    if (!tb.batchGenBtn || tb.batchGenBtn.disabled || tb.selectedCount === 0) {
      return { ok: false, reason: "原生「批量生图」按钮不可点击（请检查模型配置或选中项）" };
    }
    const submitCount = tb.selectedCount || 1;
    tb.batchGenBtn.click();
    await sleep(300);

    await clearBatchSelection();
    return { ok: true, count: submitCount };
  }

  async function directGenerateVariants(items) {
    if (!items || !items.length) return;
    if (state.busy) {
      showToast("正在提交生图队列，请稍候…");
      return;
    }
    state.busy = true;
    const anchor = findTabBarAnchor();
    const container = anchor ? findAssetsSectionContainer(anchor.bar) : null;
    const panel = document.getElementById(PANEL_ID);
    let submitted = 0;
    let lastReason = "";

    try {
      if (panel) panel.style.display = "none";
      setNativeContentVisible(container, true);
      await sleep(140);

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        showToast(`(${i + 1}/${items.length}) 正在提交「${item.name}」生图…`, 4000);
        const res = await submitViaNativeBatchGen(item.name, !item.refsCount);
        if (res.ok) {
          submitted += 1;
          state.generatingNames.add(item.name);
          await sleep(220);
        } else {
          lastReason = res.reason || "";
        }
      }

      if (submitted > 0) {
        setSearchBoxValue("");
        await sleep(100);
      }
    } finally {
      state.busy = false;
      if (submitted > 0) {
        if (panel) panel.style.display = "";
        setNativeContentVisible(container, false);
        await fetchSummary();
        renderPanel();
        startAutoPoll();
        showToast(`✅ 已通过墨鱼丸原生队列批量提交 ${submitted} 张换装卡生图！完成后缩略图自动刷新`, 5200);
      } else {
        deactivateVariantTab();
        showToast(`⚠️ 未能自动提交（${lastReason || "请确认当前在资产列表页"}），已切回人物列表`, 5200);
      }
    }
  }

  function startAutoPoll() {
    if (state.pollTimer) return;
    let ticks = 0;
    state.pollTimer = setInterval(async () => {
      ticks += 1;
      if (!state.active || ticks > 24 || state.generatingNames.size === 0) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        if (ticks > 24) state.generatingNames.clear();
        return;
      }
      if (document.hidden || state.busy) return;
      const res = await fetchSummary();
      if (!res || !state.active) return;
      for (const v of res.variants || []) {
        if (v.hasImage) state.generatingNames.delete(v.name);
      }
      renderPanel();
    }, 3500);
  }

  async function fetchSummary() {
    try {
      const resp = await fetch(`${API_BASE}/api/moyuwan/variants-summary`, { cache: "no-store" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (data?.ok) {
        state.summary = data;
        updateTabBadgeCount();
        return data;
      }
    } catch (err) {
      console.warn("[variant-outfit-tab] fetchSummary failed:", err);
    }
    return null;
  }

  async function applyRefsApi(payload) {
    const resp = await fetch(`${API_BASE}/api/moyuwan/variants-apply-refs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    return await resp.json();
  }

  function updateTabBadgeCount() {
    const btn = document.getElementById(TAB_ID);
    if (!btn) return;
    const badge = btn.querySelector(".myw-var-tab-count");
    if (badge) badge.textContent = String(state.summary?.stats?.variantsTotal ?? 0);
  }

  async function locateAssetInNative(name, refsCount) {
    deactivateVariantTab();
    await sleep(120);
    clickNativeTabByPrefix(refsCount ? "人物" : "无绑定分镜");
    await sleep(160);
    setSearchBoxValue(name);
    showToast(`已定位「${name}」，可点击卡片查看或换图`, 3200);
  }

  function renderPanel() {
    const anchor = findTabBarAnchor();
    if (!anchor) return;
    const container = findAssetsSectionContainer(anchor.bar);
    if (!container) return;

    let panel = document.getElementById(PANEL_ID);
    if (!panel) {
      panel = document.createElement("div");
      panel.id = PANEL_ID;
      const barWrapper = Array.from(container.children).find(
        (c) => c === anchor.bar || c.contains(anchor.bar)
      );
      if (barWrapper) barWrapper.insertAdjacentElement("afterend", panel);
      else container.appendChild(panel);
    }

    const s = state.summary;
    if (!s) {
      panel.innerHTML = `<div style="padding:24px;text-align:center;color:#64748b;font-size:13px;">正在读取当前剧目换装变体资产…（若长时间无响应，请确认本地审片台 3890 端口已启动）</div>`;
      return;
    }

    const bases = s.bases || [];
    const variants = s.variants || [];
    const outfits = s.outfits || [];
    const stats = s.stats || {};

    const filtered = variants.filter((v) => {
      if (state.filterOutfit !== "ALL" && v.outfit !== state.filterOutfit) return false;
      if (state.filterBase !== "ALL" && v.baseId !== state.filterBase) return false;
      if (state.filterStage !== "ALL" && v.stage !== state.filterStage) return false;
      return true;
    });

    const batchTargets = filtered.filter((v) => v.stage === "ready" && !v.isGenerating && !state.generatingNames.has(v.name));
    const batchCount = Math.min(6, batchTargets.length);

    const basesHtml = bases.length
      ? bases
          .map((b) => {
            const stCls = b.hasImage ? "ok" : "need";
            const stTxt = b.hasImage ? `已出图 · ${b.variantsDone}/${b.variantCount}换装` : "待出本名图";
            return `
              <div class="myw-var-base-card">
                <div class="myw-var-base-thumb">
                  ${b.imageUrl ? `<img src="${esc(b.imageUrl)}" alt="${esc(b.name)}" />` : `<span>本名卡尚未出图</span>`}
                </div>
                <div class="myw-var-base-meta">
                  <span class="myw-var-base-name">${esc(b.name)}</span>
                  <span class="myw-var-badge ${stCls}">${esc(stTxt)}</span>
                </div>
                <div style="display:flex;gap:6px;">
                  <button type="button" class="myw-var-btn sm cyan" style="flex:1;" data-var-apply-base="${esc(b.id)}" ${b.hasImage ? "" : "disabled"}>✦ 垫入旗下子卡</button>
                  <button type="button" class="myw-var-btn sm" data-var-locate="${esc(b.name)}" data-var-refs="1">定位</button>
                </div>
              </div>
            `;
          })
          .join("")
      : `<div style="padding:14px;color:#64748b;font-size:12px;">当前剧目暂无「角色名·形态名」换装变体卡。</div>`;

    const outfitChips = [
      `<button type="button" class="myw-var-chip ${state.filterOutfit === "ALL" ? "active" : ""}" data-var-foutfit="ALL">全部套装 (${variants.length})</button>`,
      ...outfits.map(
        (o) =>
          `<button type="button" class="myw-var-chip ${state.filterOutfit === o.name ? "active" : ""}" data-var-foutfit="${esc(o.name)}">${esc(o.name)} (${o.count})</button>`
      ),
    ].join("");

    const baseChips = [
      `<button type="button" class="myw-var-chip ${state.filterBase === "ALL" ? "active" : ""}" data-var-fbase="ALL">全部角色</button>`,
      ...bases.map(
        (b) =>
          `<button type="button" class="myw-var-chip ${state.filterBase === b.id ? "active" : ""}" data-var-fbase="${esc(b.id)}">${esc(b.name)}</button>`
      ),
    ].join("");

    const stageChips = [
      ["ALL", "全部状态"],
      ["need_base", `待垫本名图 (${stats.needBase || 0})`],
      ["ready", `就绪待生图 (${stats.ready || 0})`],
      ["done", `已出图 (${stats.done || 0})`],
    ]
      .map(
        ([k, label]) =>
          `<button type="button" class="myw-var-chip ${state.filterStage === k ? "active" : ""}" data-var-fstage="${k}">${label}</button>`
      )
      .join("");

    const cardsHtml = filtered.length
      ? filtered
          .map((v) => {
            const gen = v.isGenerating || state.generatingNames.has(v.name);
            const stBadge = gen
              ? `<span class="myw-var-badge gen">生图中…</span>`
              : v.stage === "done"
              ? `<span class="myw-var-badge ok">已出图</span>`
              : v.stage === "ready"
              ? `<span class="myw-var-badge ready">已垫本名图·待生</span>`
              : `<span class="myw-var-badge need">待垫本名图</span>`;
            const dupBadge = v.hasDuplicateVoice ? `<span class="myw-var-badge warn">重复音色</span>` : "";
            return `
              <div class="myw-var-card stage-${esc(v.stage)}">
                <div class="myw-var-card-hd">
                  <div>
                    <div class="myw-var-card-name">${esc(v.name)}</div>
                    <div class="myw-var-card-code">${esc(v.code || "")} · 关联 ${v.refsCount} 段 · 母卡 ${esc(v.baseName)}</div>
                  </div>
                  <div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;">
                    ${dupBadge}${stBadge}
                  </div>
                </div>
                <div class="myw-var-previews">
                  <div class="myw-var-mini-box">
                    ${v.refImageUrl ? `<img src="${esc(v.refImageUrl)}" alt="参考图" />` : `<span>无锁脸图</span>`}
                    <span class="myw-var-mini-tag">${v.hasRefImage ? "已垫锁脸" : "未垫图"}</span>
                  </div>
                  <div class="myw-var-mini-box">
                    ${v.imageUrl ? `<img src="${esc(v.imageUrl)}" alt="${esc(v.name)}" />` : `<span>${gen ? "正在生成…" : "尚未出图"}</span>`}
                    <span class="myw-var-mini-tag">换装成品</span>
                  </div>
                </div>
                <div class="myw-var-desc">${esc(v.description)}</div>
                <div class="myw-var-foot">
                  <button type="button" class="myw-var-btn sm emerald" style="flex:1;" data-var-gen-one="${esc(v.id)}" ${gen ? "disabled" : ""}>${v.hasImage ? "✦ 重新生成" : "✦ 直接生成"}</button>
                  <button type="button" class="myw-var-btn sm" data-var-locate="${esc(v.name)}" data-var-refs="${v.refsCount}">定位详情</button>
                </div>
              </div>
            `;
          })
          .join("")
      : `<div style="padding:20px;color:#64748b;font-size:12px;">当前筛选下暂无换装子卡。</div>`;

    panel.innerHTML = `
      <div class="myw-var-topbar">
        <div class="myw-var-title-wrap">
          <div class="myw-var-title">
            <span>角色换装双层工作台</span>
            <span style="font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:#dcfce7;color:#166534;">
              母卡 ${stats.basesReady || 0}/${stats.basesTotal || 0} 就绪 · 换装 ${stats.done || 0}/${stats.variantsTotal || 0} 已出图
            </span>
            ${
              stats.dupVoiceCount
                ? `<span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:#fef3c7;color:#92400e;">检测到 ${stats.dupVoiceCount} 张重复音色</span>`
                : `<span style="font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:#f1f5f9;color:#475569;">音色单绑·零重复</span>`
            }
          </div>
          <div class="myw-var-sub">规则：画面跟换装卡、音色只绑本名卡。① 先出本名母卡 → ② 一键垫入锁脸图（不复制音色）→ ③ 按套装一键批量生图。</div>
        </div>
        <div class="myw-var-actions">
          <button type="button" class="myw-var-btn" id="mywVarRefreshBtn">刷新状态</button>
          ${
            stats.dupVoiceCount
              ? `<button type="button" class="myw-var-btn amber" id="mywVarStripVoiceBtn">一键清理重复音色 (${stats.dupVoiceCount})</button>`
              : ""
          }
          <button type="button" class="myw-var-btn cyan" id="mywVarApplyAllBtn" ${stats.basesReady ? "" : "disabled"}>✦ 一键垫入全部已出本名图到换装子卡</button>
          <button type="button" class="myw-var-btn emerald" id="mywVarBatchGenBtn" ${batchTargets.length ? "" : "disabled"}>✦ 批量生成待生换装卡 (${batchCount}/${batchTargets.length})</button>
        </div>
      </div>

      <div class="myw-var-section-hd">
        <div class="myw-var-section-title">① 本名基础卡（母卡 · 提供锁脸参考图与唯一音色）</div>
      </div>
      <div class="myw-var-base-grid">${basesHtml}</div>

      <div class="myw-var-section-hd">
        <div class="myw-var-section-title">② 换装变体子卡（${filtered.length} / ${variants.length}）</div>
        <div class="myw-var-filters">${stageChips}</div>
      </div>
      <div class="myw-var-filters" style="margin-bottom:8px;">${outfitChips}</div>
      <div class="myw-var-filters" style="margin-bottom:12px;">${baseChips}</div>
      <div class="myw-var-grid">${cardsHtml}</div>
    `;

    panel.querySelector("#mywVarRefreshBtn")?.addEventListener("click", async () => {
      showToast("正在刷新换装变体状态…", 1800);
      await fetchSummary();
      renderPanel();
    });

    panel.querySelector("#mywVarStripVoiceBtn")?.addEventListener("click", async (ev) => {
      if (state.applyingApi) return;
      state.applyingApi = true;
      const btnEl = ev.currentTarget;
      if (btnEl) btnEl.disabled = true;
      try {
        showToast("正在清理换装卡重复音色…");
        const res = await applyRefsApi({ dramaId: s.dramaId, onlyStripVoices: true, stripDuplicateVoices: true });
        if (res?.ok && (res.strippedVoices?.length || 0) > 0) {
          try {
            sessionStorage.setItem("myw_variant_reopen_tab", "1");
            sessionStorage.setItem("myw_variant_post_toast", `✅ 已清理 ${res.strippedVoices.length} 张换装卡的重复音色（仅保留本名卡唯一音色）`);
          } catch {}
          showToast(`已清理 ${res.strippedVoices.length} 张重复音色，正在刷新载入…`, 1800);
          setTimeout(() => window.location.reload(), 320);
        } else {
          showToast(res?.error || "当前已无重复音色");
        }
      } catch (err) {
        showToast("清理失败：" + (err?.message || "网络异常"), 4200);
      } finally {
        state.applyingApi = false;
        if (btnEl) btnEl.disabled = false;
      }
    });

    panel.querySelector("#mywVarApplyAllBtn")?.addEventListener("click", async (ev) => {
      if (state.applyingApi) return;
      state.applyingApi = true;
      const btnEl = ev.currentTarget;
      if (btnEl) btnEl.disabled = true;
      try {
        showToast("正在将全部已出本名角色图一键垫入旗下换装子卡（仅垫图、绝不复制音色）…");
        const res = await applyRefsApi({
          dramaId: s.dramaId,
          outfit: state.filterOutfit,
          overwriteExisting: true,
          stripDuplicateVoices: true,
        });
        if (!res?.ok) {
          showToast("垫图失败：" + (res?.error || "未知错误"), 4500);
          return;
        }
        const n = (res.applied?.length || 0) + (res.strippedVoices?.length || 0);
        if (n > 0) {
          try {
            sessionStorage.setItem("myw_variant_reopen_tab", "1");
            sessionStorage.setItem(
              "myw_variant_post_toast",
              `✅ 已垫入 ${res.applied?.length || 0} 张换装锁脸图${res.strippedVoices?.length ? `，并顺手清理 ${res.strippedVoices.length} 张重复音色` : ""}！现在可直接点「批量生成」`
            );
          } catch {}
          showToast("写入完成，正在刷新载入参考图…", 1600);
          setTimeout(() => window.location.reload(), 320);
        } else {
          const miss = res.skippedNoImage?.length ? `（尚未出本名图：${res.skippedNoImage.join("、")}）` : "";
          showToast(`所有已出本名角色的换装子卡均已垫好最新锁脸图${miss}`, 4200);
          await fetchSummary();
          if (state.active) renderPanel();
        }
      } catch (err) {
        showToast("垫图失败：" + (err?.message || "审片台 3890 未连接"), 4500);
      } finally {
        state.applyingApi = false;
        if (btnEl) btnEl.disabled = false;
      }
    });

    panel.querySelector("#mywVarBatchGenBtn")?.addEventListener("click", async () => {
      if (!batchTargets.length) return;
      await directGenerateVariants(batchTargets.slice(0, 6));
    });

    panel.querySelectorAll("[data-var-apply-base]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (state.applyingApi) return;
        state.applyingApi = true;
        btn.disabled = true;
        try {
          const baseId = btn.getAttribute("data-var-apply-base");
          const res = await applyRefsApi({ dramaId: s.dramaId, baseId, overwriteExisting: true, stripDuplicateVoices: true });
          if (!res?.ok) {
            showToast("垫图失败：" + (res?.error || "未知错误"), 4200);
            return;
          }
          if ((res.applied?.length || 0) + (res.strippedVoices?.length || 0) > 0) {
            try {
              sessionStorage.setItem("myw_variant_reopen_tab", "1");
              sessionStorage.setItem("myw_variant_post_toast", `✅ 已为该角色旗下 ${res.applied?.length || 0} 张换装子卡垫入锁脸图！`);
            } catch {}
            setTimeout(() => window.location.reload(), 300);
          } else {
            showToast("该角色旗下换装子卡均已垫入最新锁脸图", 3200);
          }
        } catch (err) {
          showToast("垫图失败：" + (err?.message || "审片台 3890 未连接"), 4200);
        } finally {
          state.applyingApi = false;
          btn.disabled = false;
        }
      });
    });

    panel.querySelectorAll("[data-var-gen-one]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-var-gen-one");
        const v = variants.find((x) => x.id === id);
        if (!v) return;
        if (v.stage === "need_base") {
          showToast("提示：该卡尚未垫入本名锁脸图，建议先出本名图再点一键垫图；本次先按提示词提交生图…", 4200);
        }
        await directGenerateVariants([v]);
      });
    });

    panel.querySelectorAll("[data-var-locate]").forEach((btn) => {
      btn.addEventListener("click", () => {
        locateAssetInNative(btn.getAttribute("data-var-locate") || "", Number(btn.getAttribute("data-var-refs") || 0));
      });
    });

    panel.querySelectorAll("[data-var-foutfit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filterOutfit = btn.getAttribute("data-var-foutfit") || "ALL";
        renderPanel();
      });
    });

    panel.querySelectorAll("[data-var-fbase]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filterBase = btn.getAttribute("data-var-fbase") || "ALL";
        renderPanel();
      });
    });

    panel.querySelectorAll("[data-var-fstage]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filterStage = btn.getAttribute("data-var-fstage") || "ALL";
        renderPanel();
      });
    });
  }

  async function activateVariantTab() {
    const anchor = findTabBarAnchor();
    if (!anchor) return;
    const container = findAssetsSectionContainer(anchor.bar);
    state.active = true;
    const btn = document.getElementById(TAB_ID);
    if (btn) btn.classList.add("is-active");
    setNativeContentVisible(container, false);
    renderPanel();
    await fetchSummary();
    if (!state.active) return; // User already switched away while fetchSummary was in flight!
    renderPanel();
  }

  function deactivateVariantTab() {
    state.active = false;
    const btn = document.getElementById(TAB_ID);
    if (btn) btn.classList.remove("is-active");
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.remove();
    const anchor = findTabBarAnchor();
    if (anchor) {
      const container = findAssetsSectionContainer(anchor.bar);
      setNativeContentVisible(container, true);
    }
  }

  function ensureTabMounted() {
    if (document.getElementById(TAB_ID)) return;
    const anchor = findTabBarAnchor();
    if (!anchor) return;
    const { anchorBtn, bar } = anchor;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = TAB_ID;
    btn.innerHTML = `<span>角色换装</span><span class="myw-var-tab-count">${state.summary?.stats?.variantsTotal ?? 0}</span>`;
    btn.title = "角色常驻换装双层工作台（一键垫本名锁脸图 + 按套装批量生图，不重复绑音色）";
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (state.active) return;
      activateVariantTab();
    });
    anchorBtn.insertAdjacentElement("afterend", btn);

    if (!bar.dataset.mywVarListenerBound) {
      bar.dataset.mywVarListenerBound = "1";
      bar.addEventListener(
        "click",
        (ev) => {
          const targetBtn = ev.target && ev.target.closest ? ev.target.closest("button, [role='tab']") : null;
          if (targetBtn && targetBtn.id !== TAB_ID) {
            if (state.active) deactivateVariantTab();
          }
        },
        true
      );
    }

    fetchSummary().then((res) => {
      if (!res) {
        // Boot-race auto-reconnect: if 3890 was still starting when Moyuwan opened, retry at 2.5s and 7s
        setTimeout(() => { if (!state.summary) fetchSummary(); }, 2500);
        setTimeout(() => { if (!state.summary) fetchSummary(); }, 7000);
      }
    });

    try {
      if (sessionStorage.getItem("myw_variant_reopen_tab") === "1") {
        sessionStorage.removeItem("myw_variant_reopen_tab");
        const msg = sessionStorage.getItem("myw_variant_post_toast") || "";
        sessionStorage.removeItem("myw_variant_post_toast");
        setTimeout(() => {
          activateVariantTab();
          if (msg) showToast(msg, 4800);
        }, 160);
      }
    } catch {}
  }

  injectStyles();
  let scanTimer = null;
  function scheduleTick() {
    if (state.active && (!document.getElementById(TAB_ID) || !document.getElementById(PANEL_ID))) {
      state.active = false;
      state.hiddenNodes = [];
    }
    if (state.active || state.busy) return;
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (state.active && (!document.getElementById(TAB_ID) || !document.getElementById(PANEL_ID))) {
        state.active = false;
        state.hiddenNodes = [];
      }
      ensureTabMounted();
    }, 400);
  }

  const obs = new MutationObserver(scheduleTick);
  obs.observe(document.body, { childList: true, subtree: true });
  setTimeout(ensureTabMounted, 450);

  /* =========================================================================
   * 生成区「穿戴道具自动互斥置灰」守卫 (v1.0)
   * - 纯核心匹配逻辑挂载于 window.__mywWearableGuardCore，支持 Node 端离线压力盲测；
   * - 同段只要已选中角色换装变体，对应已穿戴的空道具自动取消勾选 + 置灰锁定；
   * - 分镜外层 `道具：` 明确挂载的手持/递交/穿脱特写段自动放行，不误杀；
   * - 按住 Alt 点击置灰卡片可临时解锁（导演始终保留最高覆盖权）。
   * ========================================================================= */
  const NON_WEARABLE_END_RE =
    /(?:剑|刀|矛|枪|弓|箭|盾|匕|匕首|斧|锤|杖|鞭|戟|刃|刃组|棒|棍|袋|币|瓶|药|药水|卷|书|页|晶|戒|环|牌|链|锁|盒|箱|灯|桌|椅|床|门|柜|架|车|虫|核心|图纸|碎片|残片|残骸|穿山甲|指甲|手机|电脑|地图|火把|打火机|手铐|核桃|烤肉架|泥窑|矿镐|铁铲|骨指|魔核|本源|蘑菇|花|发簪|步枪|手提箱)$/;
  const WEARABLE_END_RE =
    /(?:甲|铠|盔|战衣|圣衣|防弹衣|衣|袍|服|装|衫|外套|风衣|斗篷|披风|面具|鬼面|面罩|口罩|眼镜|墨镜|护腕|头盔|头带|礼帽|草帽|斗笠|皇冠|王冠|金冠|玉冠)$/;
  const TWO_CHAR_MATERIAL_ARMOR_RE = /^([木皮铁钢铜银金骨藤石布丝鳞兽])甲$/;
  const EXTRACT_WEARABLE_STEM_RE = /([\u4e00-\u9fa5]{0,3}(?:机甲|铠甲|战甲|护甲|软甲|重甲|轻甲|血甲|铁甲|钢甲|皮甲|木甲|银甲|金甲|黑甲|白甲|道袍|黑袍|白袍|法袍|龙袍|西装|军装|校服|警服|风衣|斗篷|披风|头盔|礼帽|草帽|斗笠|口罩))/;
  const ARMOR_TIER_CONFLICT_RE = /(轻甲|重甲|重钢甲|软甲|布甲|皮甲|木甲)/;

  const DEFAULT_BAKED_ALIASES = {
    木甲装: ["粗制木板藤蔓甲"],
    恶兽影傀儡: ["恶兽面具"],
    鬼面魔躯: ["哭笑鬼面·司马错"],
    黑甲战神: ["白起武字漆黑鬼面"],
    现实常服: ["方泽的现实近视眼镜"],
  };

  function isWearablePropName(propName) {
    const p = String(propName || "").trim();
    if (!p) return false;
    if (p.startsWith("UI·") || p.startsWith("UI母版") || p.endsWith("音色")) return false;
    const head = p.includes("·") ? p.split("·", 1)[0].trim() : p;
    if (NON_WEARABLE_END_RE.test(p) || NON_WEARABLE_END_RE.test(head)) return false;
    return WEARABLE_END_RE.test(p) || WEARABLE_END_RE.test(head);
  }

  function matchVariantToWearableProp(variantName, propName, bakedAliases) {
    const v = String(variantName || "").trim();
    const p = String(propName || "").trim();
    if (!v.includes("·") || !p || v === p) return false;

    const dotIdx = v.indexOf("·");
    const base = v.slice(0, dotIdx).trim();
    const suffix = v.slice(dotIdx + 1).trim();
    if (!suffix) return false;
    // Never mistake another variant of the same character for a prop when propSet is unavailable
    if (p.includes("·") && p.slice(0, p.indexOf("·")).trim() === base) return false;

    // 1) Explicit baked wearable alias map FIRST (handles compound prop names like 哭笑鬼面·司马错)
    const aliases = (bakedAliases && bakedAliases[suffix]) || DEFAULT_BAKED_ALIASES[suffix];
    if (Array.isArray(aliases) && aliases.includes(p)) {
      const ownerM = p.match(/^(.+?)的/);
      if (ownerM && ownerM[1] && ownerM[1] !== base) return false;
      return true;
    }

    if (!isWearablePropName(p)) return false;

    // Owner prefix guard for universal matching too (e.g. 苍蝇·近视眼镜 must not match 方泽的近视眼镜)
    const ownerM = p.match(/^(.+?)的/);
    if (ownerM && ownerM[1] && ownerM[1] !== base) return false;

    // Armor tier conflict guard (e.g. 蓝品轻甲 must NEVER match 蓝品重钢甲!)
    const vTier = suffix.match(ARMOR_TIER_CONFLICT_RE);
    const pTier = p.match(ARMOR_TIER_CONFLICT_RE);
    if (vTier && pTier && vTier[1] !== pTier[1]) return false;

    // 2) Exact universal match (e.g. 方泽·粗制皮甲 <-> 粗制皮甲, 林风·玄铁重甲 <-> 玄铁重甲)
    if (p === suffix) return true;

    // 3) Stripped trailing "装" match (e.g. 粗制皮甲装 <-> 粗制皮甲)
    const core = suffix.replace(/装$/, "").trim();
    if (core.length >= 2) {
      if (p === core) return true;
      if (p.includes(core)) return true;
      // Variant suffix contains exact wearable prop name (e.g. 老王·墨镜西装 <-> 墨镜)
      if (p.length >= 2 && suffix.includes(p)) return true;
      // 2-char material armor shorthand (e.g. 木甲装 -> 木甲 -> 粗制木板藤蔓甲)
      const matM = core.match(TWO_CHAR_MATERIAL_ARMOR_RE);
      if (matM && p.endsWith("甲") && p.includes(matM[1])) return true;
      // Compound stem match (skip when variant already has explicit bakedAliases so it never bleeds into other characters' props)
      if (!Array.isArray(aliases) || aliases.length === 0) {
        const stemM = core.match(EXTRACT_WEARABLE_STEM_RE);
        if (stemM && stemM[1] && stemM[1].length >= 2 && p.includes(stemM[1])) return true;
      }
    }
    return false;
  }

  /**
   * Pure deterministic evaluator (used live in DOM AND directly in Node blind stress tests)
   * @param {Array<{name:string, selected:boolean, isAudio?:boolean}>} cards
   * @param {{epNum?:number|null, segNum?:number|null, segKey?:string}} segCtx
   * @param {{propSet?:Set<string>|null, explicitOuterProps?:Record<string,string[]>, bakedSuffixPropAliases?:Record<string,string[]>, manualUnlocked?:Set<string>}} config
   */
  function evaluateWearableGuard(cards, segCtx, config) {
    const cfg = config || {};
    const propSet = cfg.propSet || null;
    const baked = cfg.bakedSuffixPropAliases || DEFAULT_BAKED_ALIASES;
    const manualUnlocked = cfg.manualUnlocked || null;
    const epNum = segCtx && segCtx.epNum != null ? Number(segCtx.epNum) : null;
    const segNum = segCtx && segCtx.segNum != null ? Number(segCtx.segNum) : null;
    const epSegKey =
      epNum != null && segNum != null
        ? `${epNum}:${String(segNum).padStart(2, "0")}`
        : (segCtx && segCtx.segKey) || "";

    const allowedList =
      epSegKey && cfg.explicitOuterProps && Array.isArray(cfg.explicitOuterProps[epSegKey])
        ? cfg.explicitOuterProps[epSegKey]
        : null;
    const allowedSet = allowedList ? new Set(allowedList) : null;

    // Active (selected) character variant cards (image cards only, exclude audio & UI)
    const activeVariants = [];
    for (const c of cards || []) {
      if (!c || !c.selected || c.isAudio) continue;
      const nm = String(c.name || "").trim();
      if (!nm.includes("·") || nm.startsWith("UI·") || nm.startsWith("UI母版") || nm.endsWith("音色")) continue;
      // Exclude prop cards that happen to contain '·' (like 哭笑鬼面·司马错) from being treated as character variants!
      if (propSet && propSet.has(nm)) continue;
      activeVariants.push(nm);
    }

    const mutedMap = new Map(); // propName -> { byVariants: string[], shouldUncheck: boolean }
    if (!activeVariants.length) return mutedMap;
    const activeVariantSet = new Set(activeVariants);

    for (const c of cards || []) {
      if (!c || c.isAudio) continue;
      const nm = String(c.name || "").trim();
      if (!nm) continue;
      // NEVER mute an active character variant card itself (critical offline safety when propSet is null!)
      if (activeVariantSet.has(nm)) continue;
      // If propSet is known from backend, ONLY evaluate actual prop assets (zero chance of touching scenes/characters)
      if (propSet && !propSet.has(nm)) continue;
      // When offline (propSet=null), never treat unselected character variants (Base·Outfit where Base is in activeVariants bases) as props
      if (!propSet && nm.includes("·")) {
        const nmHead = nm.slice(0, nm.indexOf("·")).trim();
        if (!isWearablePropName(nmHead)) continue;
      }
      if (!isWearablePropName(nm)) continue;
      // Explicit outer `道具：` whitelist allows handheld/put-on/take-off segments
      if (allowedSet && allowedSet.has(nm)) continue;
      // Manual Alt+Click director override
      if (manualUnlocked && epSegKey && manualUnlocked.has(`${epSegKey}::${nm}`)) continue;

      const matchedBy = [];
      for (const v of activeVariants) {
        if (matchVariantToWearableProp(v, nm, baked)) matchedBy.push(v);
      }
      if (matchedBy.length > 0) {
        mutedMap.set(nm, {
          byVariants: matchedBy,
          shouldUncheck: Boolean(c.selected),
        });
      }
    }
    return mutedMap;
  }

  window.__mywWearableGuardCore = {
    isWearablePropName,
    matchVariantToWearableProp,
    evaluateWearableGuard,
    DEFAULT_BAKED_ALIASES,
  };

  const LS_GUARD_CACHE_KEY = "myw_wearable_guard_cache_v1";

  const guardState = {
    config: null,
    fetchedAt: 0,
    lastFailedAt: 0,
    fetchPromise: null,
    lastDramaSig: "",
    manualUnlocked: new Set(),
    uncheckHistory: new Map(), // "segKey::name" -> number[] timestamps (anti-loop)
    autoExpandingToggles: new WeakSet(),
    applyingDom: false,
    timer: null,
  };

  function hydrateGuardConfig(data) {
    if (!data || typeof data !== "object" || !data.ok) return null;
    const props = Array.isArray(data.propNames) ? data.propNames.filter((x) => typeof x === "string") : [];
    const explicit = data.explicitOuterProps && typeof data.explicitOuterProps === "object" ? data.explicitOuterProps : {};
    const baked = data.bakedSuffixPropAliases && typeof data.bakedSuffixPropAliases === "object" ? data.bakedSuffixPropAliases : DEFAULT_BAKED_ALIASES;
    return {
      ...data,
      propNames: props,
      explicitOuterProps: explicit,
      bakedSuffixPropAliases: baked,
      propSet: new Set(props),
    };
  }

  function loadGuardConfigFromStorage(expectedDramaName) {
    try {
      const raw = window.localStorage && window.localStorage.getItem(LS_GUARD_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      if (expectedDramaName && parsed.byName && parsed.byName[expectedDramaName]) {
        return hydrateGuardConfig(parsed.byName[expectedDramaName]);
      }
      if (parsed.latest) return hydrateGuardConfig(parsed.latest);
    } catch {}
    return null;
  }

  function saveGuardConfigToStorage(data) {
    try {
      if (!window.localStorage || !data || !data.ok) return;
      let store = { latest: null, byName: {} };
      try {
        const prev = JSON.parse(window.localStorage.getItem(LS_GUARD_CACHE_KEY) || "{}");
        if (prev && typeof prev === "object") {
          store.byName = prev.byName && typeof prev.byName === "object" ? prev.byName : {};
        }
      } catch {}
      store.latest = data;
      if (data.dramaName) store.byName[data.dramaName] = data;
      window.localStorage.setItem(LS_GUARD_CACHE_KEY, JSON.stringify(store));
    } catch {}
  }

  function detectCurrentDramaSignature() {
    // Real Moyuwan sidebar drama switcher: button.project-switch > span > b (always in DOM even when sidebar collapsed!)
    const projSwitch = document.querySelector("button.project-switch, .project-switch");
    if (projSwitch) {
      const bEl = projSwitch.querySelector?.("b");
      const bTxt = (bEl && bEl.textContent ? bEl.textContent : "").trim();
      if (bTxt) return bTxt.slice(0, 80);
      const aria = (projSwitch.getAttribute("aria-label") || projSwitch.getAttribute("title") || "").trim();
      if (aria) return aria.split(" · ")[0].trim().slice(0, 80);
    }
    // Generic fallback for non-standard layouts (NEVER read header.topbar h1, which is the page tab name!)
    const candidates = document.querySelectorAll(
      "[class*='drama-title'], [class*='drama-name'], [class*='drama-select'], [aria-label*='切换剧']"
    );
    for (const el of candidates) {
      if (el.closest(".reference-library, #" + PANEL_ID)) continue;
      const raw = (el.value || el.textContent || el.getAttribute?.("aria-label") || "").trim();
      if (raw) return raw.split(" · ")[0].trim().slice(0, 80);
    }
    return "";
  }

  async function refreshGuardConfig(force = false) {
    const now = Date.now();
    const dramaSig = detectCurrentDramaSignature();
    const dramaSwitched = Boolean(guardState.lastDramaSig && dramaSig && dramaSig !== guardState.lastDramaSig);
    if (dramaSwitched) {
      guardState.lastDramaSig = dramaSig;
      guardState.fetchedAt = 0;
      guardState.manualUnlocked.clear();
      guardState.uncheckHistory.clear();
      // Also refresh variant-outfit tab count when switching dramas
      fetchSummary().then((res) => {
      if (!res) {
        // Boot-race auto-reconnect: if 3890 was still starting when Moyuwan opened, retry at 2.5s and 7s
        setTimeout(() => { if (!state.summary) fetchSummary(); }, 2500);
        setTimeout(() => { if (!state.summary) fetchSummary(); }, 7000);
      }
    });
      force = true;
    } else if (dramaSig) {
      guardState.lastDramaSig = dramaSig;
    }

    if (guardState.fetchPromise) return await guardState.fetchPromise;
    if (!force && guardState.config && now - guardState.fetchedAt < 15000) return guardState.config;
    if (!guardState.config) {
      const preCached = loadGuardConfigFromStorage(dramaSig);
      if (preCached) guardState.config = preCached;
    }
    guardState.fetchPromise = (async () => {
      try {
        const resp = await fetch(`${API_BASE}/api/moyuwan/wearable-guard-map`, { cache: "no-store" });
        if (resp.ok) {
          const data = await resp.json();
          if (data?.ok) {
            guardState.config = hydrateGuardConfig(data);
            guardState.fetchedAt = Date.now();
            guardState.lastFailedAt = 0;
            if (!guardState.lastDramaSig && data.dramaName) {
              guardState.lastDramaSig = String(data.dramaName).trim().slice(0, 80);
            }
            saveGuardConfigToStorage(data);
            if (!state.summary) fetchSummary();
            return guardState.config;
          }
        }
        guardState.lastFailedAt = Date.now();
      } catch {
        guardState.lastFailedAt = Date.now();
        // Offline 3890 fallback: restore persisted localStorage whitelist so handheld exceptions keep working!
        if (!guardState.config) {
          const cached = loadGuardConfigFromStorage(dramaSig);
          if (cached) guardState.config = cached;
        }
      } finally {
        guardState.fetchPromise = null;
      }
      return guardState.config;
    })();
    return await guardState.fetchPromise;
  }

  function extractEpNumFromText(txt) {
    const s = String(txt || "").trim();
    if (!s || s.length > 100) return null;
    const m = s.match(/第\s*0*(\d+)\s*[集章]/);
    return m ? parseInt(m[1], 10) : null;
  }

  function detectActiveEpisodeNumber(scopeEl) {
    // 1) Exact Moyuwan DOM: enclosing <section class="video-chapter"> -> .video-chapter-heading h3
    const chapterSection = scopeEl && scopeEl.closest ? scopeEl.closest("section.video-chapter, .video-chapter, section[data-chapter]") : null;
    if (chapterSection) {
      const heading = chapterSection.querySelector?.(".video-chapter-heading h3, .video-chapter-heading");
      const n = extractEpNumFromText(heading?.textContent);
      if (n != null) return n;
    }
    // 2) Card-level chapter picker (.video-shot-chapter) inside enclosing .video-card-host
    const cardHost = scopeEl && scopeEl.closest ? scopeEl.closest(".video-card-host") : null;
    if (cardHost) {
      const shotSel = cardHost.querySelector?.("select.video-shot-chapter, .video-shot-chapter select, .video-shot-chapter");
      if (shotSel) {
        const val = String(shotSel.value || "").trim();
        if (/^\d+$/.test(val)) return parseInt(val, 10);
        const optTxt = shotSel.options && shotSel.selectedIndex >= 0 ? shotSel.options[shotSel.selectedIndex]?.textContent : shotSel.textContent;
        const n = extractEpNumFromText(optTxt);
        if (n != null) return n;
      }
    }
    // 3) Ancestor heading walk (for custom/synthetic layouts, up to 14 levels)
    let cur = scopeEl || null;
    for (let i = 0; i < 14 && cur && cur !== document.body; i++) {
      const hdr = cur.querySelector?.(".video-chapter-heading h3, [class*='chapter-title'], [class*='episode-title'], h1, h2, h3");
      if (hdr && !hdr.closest?.(".reference-library, #" + PANEL_ID)) {
        const n = extractEpNumFromText(hdr.textContent);
        if (n != null) return n;
      }
      cur = cur.parentElement;
    }
    // 4) Single-chapter top filter select (.video-chapter-select) when NOT set to "all"
    const chapFilterSel = document.querySelector(".video-chapter-select select, select[aria-label='选择章节']");
    if (chapFilterSel && chapFilterSel.value && chapFilterSel.value !== "all") {
      const optTxt = chapFilterSel.options && chapFilterSel.selectedIndex >= 0 ? chapFilterSel.options[chapFilterSel.selectedIndex]?.textContent : "";
      const n = extractEpNumFromText(optTxt);
      if (n != null) return n;
    }
    // 5) Fallback active navigation item (ONLY when there aren't multiple video-chapter sections mounted)
    const chapters = document.querySelectorAll("section.video-chapter, .video-chapter");
    if (chapters.length <= 1) {
      const activeSelectors = [
        "[aria-current='page']",
        "[aria-selected='true']",
        "[class*='chapter'][class*='active']",
        "[class*='episode'][class*='active']",
        ".active",
        ".is-active",
      ];
      for (const sel of activeSelectors) {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          if (el.closest?.(".reference-library, #" + PANEL_ID)) continue;
          const n = extractEpNumFromText(el.textContent);
          if (n != null) return n;
        }
      }
    }
    return null;
  }

  function cleanChipAssetName(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    // Real Moyuwan formats:
    //   "方泽·粗制皮甲（参考图2）" -> "方泽·粗制皮甲"
    //   "粗制皮甲（未引用 · 正文未 @ 或未勾选）" -> "粗制皮甲"
    //   "方泽（未出图，预关联）" -> "方泽"
    return s.replace(/（(?:参考|未引用|未出图)[^）]*）\s*$/, "").trim();
  }

  function parseTopReferenceChip(chipEl) {
    const aria = (chipEl.getAttribute("aria-label") || "").trim();
    const title = (chipEl.getAttribute("title") || "").trim();
    const isAudio = chipEl.classList.contains("video-audio-chip");
    const isMotion = chipEl.classList.contains("video-motion-chip") || chipEl.classList.contains("video-black-chip");

    // 1) Exact Moyuwan inner <span title={n.name}>{n.name}</span>
    const innerSpan = chipEl.querySelector?.("span[title]");
    let name = (innerSpan && (innerSpan.getAttribute("title") || innerSpan.textContent) || "").trim();
    if (!name) {
      const mAria = aria.match(/^引用(.+)$/);
      if (mAria) name = cleanChipAssetName(mAria[1]);
      else if (title) name = cleanChipAssetName(title.split(" · ")[0]);
      else name = cleanChipAssetName(chipEl.textContent || "");
    }

    const thumb = chipEl.closest?.(".video-reference-thumb") || chipEl.parentElement;
    const removeBtn = thumb ? thumb.querySelector?.(".video-reference-remove") : null;
    // Real Moyuwan marks unused top chips with class "is-unused" on .video-reference-thumb AND "未引用" / "未使用" in aria/title
    const isUnused =
      Boolean(thumb && thumb.classList && thumb.classList.contains("is-unused")) ||
      /（未引用|，未使用）/.test(aria) ||
      /（未引用|，未使用）/.test(title);

    return {
      el: chipEl,
      thumbEl: thumb,
      removeBtn,
      name,
      isAudio: isAudio || isMotion || name.endsWith("音色"),
      selected: !isUnused,
    };
  }

  function applyCollapsedChipGuardToDom(cfg) {
    const toggles = document.querySelectorAll(".video-reference-toggle");
    if (!toggles.length) return;
    for (const toggleBtn of toggles) {
      const expanded = toggleBtn.getAttribute("aria-expanded") === "true";
      const aria = (toggleBtn.getAttribute("aria-label") || "").trim();
      const segM = aria.match(/视频0?(\d+)选择参考图/);
      const segNum = segM ? parseInt(segM[1], 10) : null;
      // Walk up to the enclosing video card container
      let segRoot = toggleBtn.closest?.(".video-card-host") || toggleBtn.parentElement;
      if (segRoot && !segRoot.classList?.contains("video-card-host")) {
        for (let i = 0; i < 6 && segRoot && segRoot !== document.body; i++) {
          if (segRoot.querySelector?.(".video-reference-chip")) break;
          segRoot = segRoot.parentElement;
        }
      }
      if (!segRoot || segRoot === document.body) continue;
      const chipEls = Array.from(segRoot.querySelectorAll(".video-reference-chip"));
      if (!chipEls.length) continue;

      const parsedChips = chipEls.map(parseTopReferenceChip);
      const epNum = detectActiveEpisodeNumber(segRoot);
      const segKey =
        epNum != null && segNum != null
          ? `${epNum}:${String(segNum).padStart(2, "0")}`
          : segNum != null
          ? `?:${String(segNum).padStart(2, "0")}`
          : "unknown";

      const mutedMap = evaluateWearableGuard(
        parsedChips,
        { epNum, segNum, segKey },
        {
          propSet: cfg.propSet,
          explicitOuterProps: cfg.explicitOuterProps,
          bakedSuffixPropAliases: cfg.bakedSuffixPropAliases,
          manualUnlocked: guardState.manualUnlocked,
        }
      );

      let needExpandEject = false;
      for (const chip of parsedChips) {
        const info = mutedMap.get(chip.name);
        const host = chip.thumbEl || chip.el;
        if (info) {
          if (host && host.classList && !host.classList.contains("myw-wearable-muted-thumb")) {
            host.classList.add("myw-wearable-muted-thumb");
          }
          if (host && host.dataset) {
            host.dataset.mywWearableMuted = "1";
            host.dataset.mywWearableKey = `${segKey}::${chip.name}`;
            host.dataset.mywWearableBy = info.byVariants.slice(0, 3).join("、");
          }
          // Block accidental single-click inserting @prop in top strip unless Alt+Click
          if (chip.el && chip.el.dataset && !chip.el.dataset.mywWearableChipGuardBound) {
            chip.el.dataset.mywWearableChipGuardBound = "1";
            chip.el.addEventListener(
              "click",
              (ev) => {
                const h = chip.el.closest?.(".video-reference-thumb") || chip.el;
                if (!h || h.dataset?.mywWearableMuted !== "1") return;
                if (ev.altKey) {
                  ev.preventDefault();
                  ev.stopPropagation();
                  const k = h.dataset.mywWearableKey || "";
                  if (k) guardState.manualUnlocked.add(k);
                  showToast(`已临时解锁「${chip.name}」（本段当前会话有效）`, 3000);
                  applyWearableGuardToDom();
                  return;
                }
                ev.preventDefault();
                ev.stopPropagation();
                showToast(
                  `防叠穿保护：「${chip.name}」已穿戴于 ${h.dataset.mywWearableBy || "换装变体"}，已阻止误插 @（按住 Alt 点击可临时解锁）`,
                  3600
                );
              },
              true
            );
          }

          // Active worn prop while panel is collapsed!
          if (!expanded && info.shouldUncheck) {
            const uk = `${segKey}::${chip.name}`;
            if (chip.removeBtn && canAutoUncheck(uk)) {
              chip.removeBtn.click();
              showToast(`折叠态防叠穿：已自动移出「${chip.name}」（已穿戴于 ${info.byVariants[0]} 等）`, 3800);
            } else if (!chip.removeBtn && canAutoUncheck(uk)) {
              // Storyboard-linked asset has no .video-reference-remove button; briefly expand -> uncheck in .reference-library-shot -> collapse back
              needExpandEject = true;
            }
          }
        } else if (host && host.classList && host.classList.contains("myw-wearable-muted-thumb")) {
          host.classList.remove("myw-wearable-muted-thumb");
          if (host.dataset) delete host.dataset.mywWearableMuted;
        }
      }

      if (!expanded && needExpandEject && !guardState.autoExpandingToggles.has(toggleBtn)) {
        guardState.autoExpandingToggles.add(toggleBtn);
        try {
          toggleBtn.click();
        } catch {}
        setTimeout(() => {
          try {
            applyWearableGuardToDom();
          } finally {
            setTimeout(() => {
              try {
                if (toggleBtn.getAttribute("aria-expanded") === "true") toggleBtn.click();
              } catch {}
              guardState.autoExpandingToggles.delete(toggleBtn);
            }, 90);
          }
        }, 90);
      }
    }
  }

  function parseReferenceCard(cardEl) {
    const input = cardEl.querySelector("input[type='checkbox']");
    const nameEl = cardEl.querySelector(".reference-library-name");
    const metaEl = cardEl.querySelector(".reference-library-meta");
    const name = (nameEl ? nameEl.textContent : (cardEl.textContent || "").split("\n")[0] || "").trim();
    const metaTxt = (metaEl ? metaEl.textContent : "").trim();
    const aria = (input && input.getAttribute("aria-label")) || "";
    const isAudio = metaTxt.includes("音频") || aria.includes("参考音色") || name.endsWith("音色");
    const selected = Boolean(cardEl.classList.contains("selected") || (input && input.checked));
    const segM = aria.match(/视频0?(\d+)参考/);
    return {
      el: cardEl,
      input,
      metaEl,
      name,
      isAudio,
      selected,
      segNum: segM ? parseInt(segM[1], 10) : null,
    };
  }

  function canAutoUncheck(key) {
    const now = Date.now();
    // Periodically prune expired keys so long-running sessions never leak memory
    if (guardState.uncheckHistory.size > 64) {
      for (const [k, tsArr] of guardState.uncheckHistory.entries()) {
        const alive = tsArr.filter((t) => now - t < 2500);
        if (alive.length) guardState.uncheckHistory.set(k, alive);
        else guardState.uncheckHistory.delete(k);
      }
    }
    const arr = (guardState.uncheckHistory.get(key) || []).filter((t) => now - t < 2500);
    if (arr.length >= 3) {
      guardState.uncheckHistory.set(key, arr);
      return false;
    }
    arr.push(now);
    guardState.uncheckHistory.set(key, arr);
    return true;
  }

  function applyWearableGuardToDom() {
    if (guardState.applyingDom) return;
    guardState.applyingDom = true;
    try {
      const dramaSig = detectCurrentDramaSignature();
      const nowMs = Date.now();
      const needsBootReconnect = guardState.fetchedAt === 0 && nowMs - guardState.lastFailedAt >= 4000;
      if (dramaSig && !guardState.lastDramaSig) {
        guardState.lastDramaSig = dramaSig;
      }
      if (guardState.lastDramaSig && dramaSig && dramaSig !== guardState.lastDramaSig) {
        refreshGuardConfig(true).then(() => scheduleWearableGuard());
      } else if (!guardState.fetchPromise && (!guardState.config || needsBootReconnect)) {
        if (!guardState.config) {
          const cached = loadGuardConfigFromStorage(dramaSig);
          if (cached) guardState.config = cached;
        }
        refreshGuardConfig(needsBootReconnect).then(() => scheduleWearableGuard());
      }

      const cfg = guardState.config || { propSet: null, explicitOuterProps: {}, bakedSuffixPropAliases: DEFAULT_BAKED_ALIASES };

      // 1) Guard top reference strip (both collapsed auto-eject AND muted click-guard on unused chips!)
      applyCollapsedChipGuardToDom(cfg);

      // 2) Guard inline expanded .reference-library-shot panels ONLY (NEVER hijack the "+" .video-reference-modal!)
      const libs = Array.from(document.querySelectorAll(".reference-library.reference-library-shot, .reference-library")).filter(
        (lib) => {
          if (lib.closest?.(".video-reference-modal, .studio-dialog")) return false;
          // In real Moyuwan DOM, inline shot panel always has .reference-library-shot; also support synthetic test libs lacking the modal wrapper
          const hasAllSearchTools = Boolean(lib.querySelector?.(".reference-library-tools, .reference-library-search"));
          return !hasAllSearchTools;
        }
      );
      if (!libs.length) return;

      for (const lib of libs) {
        const cardEls = Array.from(lib.querySelectorAll(".reference-library-card"));
        if (!cardEls.length) continue;
        const parsed = cardEls.map(parseReferenceCard);
        const segNum = (parsed.find((x) => x.segNum != null) || {}).segNum ?? null;
        const epNum = detectActiveEpisodeNumber(lib);
        const segKey = epNum != null && segNum != null ? `${epNum}:${String(segNum).padStart(2, "0")}` : segNum != null ? `?:${String(segNum).padStart(2, "0")}` : "unknown";

        const mutedMap = evaluateWearableGuard(
          parsed,
          { epNum, segNum, segKey },
          {
            propSet: cfg.propSet,
            explicitOuterProps: cfg.explicitOuterProps,
            bakedSuffixPropAliases: cfg.bakedSuffixPropAliases,
            manualUnlocked: guardState.manualUnlocked,
          }
        );

        for (const item of parsed) {
          const info = mutedMap.get(item.name);
          const existingPill = item.el.querySelector(".myw-wearable-pill");
          if (info) {
            if (!item.el.classList.contains("myw-wearable-muted")) {
              item.el.classList.add("myw-wearable-muted");
            }
            item.el.dataset.mywWearableMuted = "1";
            item.el.dataset.mywWearableKey = `${segKey}::${item.name}`;
            item.el.dataset.mywWearableBy = info.byVariants.slice(0, 3).join("、");
            const nextTitle = `「${item.name}」已穿戴于 ${info.byVariants.slice(0, 3).join("、")}${info.byVariants.length > 3 ? " 等" : ""}，防叠穿已自动置灰禁用；按住 Alt 点击可临时解锁`;
            if (item.el.title !== nextTitle) item.el.title = nextTitle;

            if (!existingPill && item.metaEl) {
              const pill = document.createElement("span");
              pill.className = "myw-wearable-pill";
              pill.textContent = "已穿戴";
              item.metaEl.appendChild(pill);
            }

            if (!item.el.dataset.mywWearableGuardBound) {
              item.el.dataset.mywWearableGuardBound = "1";
              item.el.addEventListener(
                "click",
                (ev) => {
                  if (item.el.dataset.mywWearableMuted !== "1") return;
                  if (ev.altKey) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    const k = item.el.dataset.mywWearableKey || "";
                    if (k) guardState.manualUnlocked.add(k);
                    showToast(`已临时解锁「${item.name}」（本段当前会话有效）`, 3000);
                    applyWearableGuardToDom();
                    return;
                  }
                  ev.preventDefault();
                  ev.stopPropagation();
                  showToast(
                    `防叠穿保护：「${item.name}」已穿戴于 ${item.el.dataset.mywWearableBy || "换装变体"}（按住 Alt 点击可临时解锁）`,
                    3600
                  );
                },
                true
              );
            }

            // Auto-uncheck if accidentally checked (e.g. by 补全艾特)
            if (info.shouldUncheck && item.input && item.input.checked) {
              const uk = `${segKey}::${item.name}`;
              if (canAutoUncheck(uk)) {
                item.el.dataset.mywWearableMuted = "0";
                try {
                  item.input.click();
                  showToast(`已防叠穿：自动取消勾选「${item.name}」（已穿戴于 ${info.byVariants[0]} 等）`, 3600);
                } finally {
                  item.el.dataset.mywWearableMuted = "1";
                }
              }
            }
          } else {
            if (item.el.classList.contains("myw-wearable-muted")) {
              item.el.classList.remove("myw-wearable-muted");
              delete item.el.dataset.mywWearableMuted;
              item.el.removeAttribute("title");
            }
            if (existingPill) existingPill.remove();
          }
        }
      }
    } finally {
      guardState.applyingDom = false;
    }
  }

  function scheduleWearableGuard() {
    if (guardState.timer) return;
    guardState.timer = setTimeout(() => {
      guardState.timer = null;
      applyWearableGuardToDom();
    }, 120);
  }

  window.__mywWearableGuardCore = {
    isWearablePropName,
    matchVariantToWearableProp,
    evaluateWearableGuard,
    cleanChipAssetName,
    parseTopReferenceChip,
    detectCurrentDramaSignature,
    detectActiveEpisodeNumber,
    canAutoUncheck,
    applyWearableGuardToDom,
    refreshGuardConfig,
    loadGuardConfigFromStorage,
    saveGuardConfigToStorage,
    guardState,
    DEFAULT_BAKED_ALIASES,
  };

  const guardObs = new MutationObserver((muts) => {
    if (guardState.applyingDom) return;
    for (const m of muts) {
      const t = m.target;
      if (!t || !t.closest) continue;
      if (t.classList?.contains("myw-wearable-pill")) continue;
      if (
        t.closest(".reference-library-shot") ||
        (t.closest(".reference-library") && !t.closest(".video-reference-modal, .studio-dialog")) ||
        t.closest(".video-reference-strip, .video-reference-chip, .project-switch, .video-chapter-heading") ||
        t.querySelector?.(".reference-library-shot, .video-reference-chip, .project-switch")
      ) {
        scheduleWearableGuard();
        return;
      }
    }
  });
  guardObs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "checked", "aria-expanded", "aria-label"] });
  refreshGuardConfig(true).then(() => scheduleWearableGuard());
})();
