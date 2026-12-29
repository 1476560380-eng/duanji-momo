/**
 * 墨鱼丸资产工作台 · 「UI / 系统」独立专区与母版垫图填字闭环 (v1.2)
 *
 * 功能：
 * 1. 在资产工作台分类 Tab 栏（紧贴「音视频资产」右侧）原生注入「UI / 系统」Tab；
 * 2. 点击「UI / 系统」进入双层工作台：
 *    - 上半区：UI 风格母版区（UM01–UM05），支持「✦ 直接生成（自动填提示词）」、「✦ 垫入子卡」、「详情/换图」；
 *    - 下半区：带字成品实例卡区（U01–U34），支持「✦ 直接生成（自动填提示词）」、「详情」，并排对比 [母版参考图 → 成品带字图]；
 *    - 顶部一键批量：「✦ 一键生成未出母版」「✦ 一键垫入全部已出母版到子卡」「✦ 批量生成待生字卡」；
 * 3. 在全局资产卡片上同步渲染 [UI母版] / [UI ①] / [UI ②] / [UI ✔] 彩色状态角标；
 * 4. 在「道具」Tab 激活时自动隐藏 UI 资产卡，保持物理道具栏干净不串位。
 */
(function () {
  if (window.__mywUiTemplateTabMounted) return;
  window.__mywUiTemplateTabMounted = true;

  const STYLE_ID = "myw-ui-tab-style-v2";
  const TAB_ID = "mywUiSystemTabBtn";
  const PANEL_ID = "mywUiSystemPanel";

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const old = document.getElementById("myw-ui-tab-style-v1");
    if (old) old.remove();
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
      #${TAB_ID}:hover { color: #2563eb; }
      #${TAB_ID}.is-active {
        color: #2563eb;
        font-weight: 700;
        border-bottom-color: #2563eb;
      }
      #${TAB_ID} .myw-ui-tab-count {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 999px;
        background: #eff6ff;
        color: #2563eb;
        font-size: 11px;
        font-weight: 700;
      }
      #${TAB_ID}.is-active .myw-ui-tab-count {
        background: #2563eb;
        color: #ffffff;
      }

      /* Card pills on regular tabs */
      .myw-ui-pill {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 700;
        line-height: 1.4;
        color: #ffffff !important;
        pointer-events: none;
        user-select: none;
        vertical-align: middle;
        margin-right: 6px;
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.12);
      }
      .myw-ui-pill-tpl   { background: linear-gradient(135deg, #2563eb, #4f46e5); }
      .myw-ui-pill-need  { background: linear-gradient(135deg, #ea580c, #f97316); }
      .myw-ui-pill-ready { background: linear-gradient(135deg, #0891b2, #06b6d4); }
      .myw-ui-pill-done  { background: linear-gradient(135deg, #059669, #10b981); }
      .myw-ui-pill-gen   { background: linear-gradient(135deg, #7c3aed, #9333ea); }

      /* Dedicated UI / System panel */
      #${PANEL_ID} {
        margin-top: 12px;
        padding: 16px;
        border-radius: 14px;
        background: #f8fafc;
        border: 1px solid #e2e8f0;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
      }
      .myw-ui-topbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding-bottom: 14px;
        margin-bottom: 16px;
        border-bottom: 1px solid #e2e8f0;
      }
      .myw-ui-title-wrap {
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .myw-ui-title {
        font-size: 15px;
        font-weight: 700;
        color: #0f172a;
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .myw-ui-sub {
        font-size: 12px;
        color: #64748b;
      }
      .myw-ui-actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
      }
      .myw-ui-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        padding: 7px 12px;
        border-radius: 9px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        border: 1px solid #cbd5e1;
        background: #ffffff;
        color: #1e293b;
        transition: all 0.15s ease;
        white-space: nowrap;
      }
      .myw-ui-btn:hover:not(:disabled) {
        border-color: #94a3b8;
        background: #f1f5f9;
      }
      .myw-ui-btn.primary {
        border-color: #2563eb;
        background: linear-gradient(135deg, #2563eb, #4f46e5);
        color: #ffffff;
        box-shadow: 0 2px 8px rgba(37, 99, 235, 0.22);
      }
      .myw-ui-btn.primary:hover:not(:disabled) { filter: brightness(1.07); }
      .myw-ui-btn.cyan {
        border-color: #0891b2;
        background: linear-gradient(135deg, #0891b2, #0284c7);
        color: #ffffff;
      }
      .myw-ui-btn.cyan:hover:not(:disabled) { filter: brightness(1.07); }
      .myw-ui-btn.emerald {
        border-color: #059669;
        background: linear-gradient(135deg, #059669, #10b981);
        color: #ffffff;
      }
      .myw-ui-btn.emerald:hover:not(:disabled) { filter: brightness(1.07); }
      .myw-ui-btn.sm {
        padding: 4px 8px;
        font-size: 11px;
        border-radius: 7px;
      }
      .myw-ui-btn:disabled {
        opacity: 0.48;
        cursor: not-allowed;
      }

      .myw-ui-section-hd {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin: 0 0 10px;
        flex-wrap: wrap;
      }
      .myw-ui-section-title {
        font-size: 13px;
        font-weight: 700;
        color: #1e293b;
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .myw-ui-tpl-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(225px, 1fr));
        gap: 12px;
        margin-bottom: 20px;
      }
      .myw-ui-tpl-card {
        background: #ffffff;
        border: 1.5px solid #dbeafe;
        border-radius: 12px;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        transition: box-shadow 0.16s ease, border-color 0.16s ease;
      }
      .myw-ui-tpl-card:hover {
        box-shadow: 0 6px 18px rgba(37, 99, 235, 0.1);
        border-color: #60a5fa;
      }
      .myw-ui-tpl-card.is-ready { border-color: #6ee7b7; }
      .myw-ui-tpl-thumb {
        height: 112px;
        background: #0f172a;
        display: flex;
        align-items: center;
        justify-content: center;
        position: relative;
        overflow: hidden;
        cursor: pointer;
      }
      .myw-ui-tpl-thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      .myw-ui-tpl-empty {
        color: #94a3b8;
        font-size: 11px;
        text-align: center;
        padding: 8px;
        line-height: 1.5;
      }
      .myw-ui-tpl-code {
        position: absolute;
        top: 7px;
        left: 7px;
        padding: 2px 7px;
        border-radius: 6px;
        background: rgba(15, 23, 42, 0.8);
        color: #f8fafc;
        font-size: 11px;
        font-weight: 700;
      }
      .myw-ui-tpl-status {
        position: absolute;
        top: 7px;
        right: 7px;
        padding: 2px 7px;
        border-radius: 999px;
        background: rgba(124, 58, 237, 0.92);
        color: #ffffff;
        font-size: 10px;
        font-weight: 700;
      }
      .myw-ui-tpl-body {
        padding: 10px 11px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        flex: 1;
      }
      .myw-ui-tpl-name {
        font-size: 13px;
        font-weight: 700;
        color: #0f172a;
        line-height: 1.3;
      }
      .myw-ui-tpl-meta {
        font-size: 11px;
        color: #64748b;
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .myw-ui-tpl-foot {
        display: flex;
        gap: 5px;
        margin-top: auto;
        padding-top: 6px;
      }
      .myw-ui-tpl-foot .myw-ui-btn { flex: 1; }
      .myw-ui-tpl-foot .myw-ui-btn.icon-only { flex: 0 0 auto; padding: 4px 7px; }

      .myw-ui-filters {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        align-items: center;
      }
      .myw-ui-chip {
        padding: 4px 10px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 600;
        border: 1px solid #cbd5e1;
        background: #ffffff;
        color: #475569;
        cursor: pointer;
      }
      .myw-ui-chip.active {
        background: #2563eb;
        border-color: #2563eb;
        color: #ffffff;
      }

      .myw-ui-inst-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(295px, 1fr));
        gap: 12px;
      }
      .myw-ui-inst-card {
        background: #ffffff;
        border: 1px solid #e2e8f0;
        border-radius: 12px;
        padding: 11px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .myw-ui-inst-card.stage-need_template { border-left: 3.5px solid #f97316; }
      .myw-ui-inst-card.stage-ready { border-left: 3.5px solid #06b6d4; }
      .myw-ui-inst-card.stage-done { border-left: 3.5px solid #10b981; }

      .myw-ui-inst-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 6px;
      }
      .myw-ui-inst-name {
        font-size: 13px;
        font-weight: 700;
        color: #0f172a;
      }
      .myw-ui-inst-btns {
        display: flex;
        gap: 4px;
        flex-shrink: 0;
      }
      .myw-ui-inst-previews {
        display: grid;
        grid-template-columns: 78px 1fr;
        gap: 8px;
        align-items: stretch;
      }
      .myw-ui-mini-box {
        height: 78px;
        border-radius: 8px;
        background: #0f172a;
        overflow: hidden;
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #94a3b8;
        font-size: 10px;
        text-align: center;
        padding: 4px;
      }
      .myw-ui-mini-box img {
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      .myw-ui-mini-tag {
        position: absolute;
        bottom: 3px;
        left: 3px;
        padding: 1px 5px;
        border-radius: 4px;
        background: rgba(15, 23, 42, 0.78);
        color: #e2e8f0;
        font-size: 9px;
      }
      .myw-ui-text-box {
        background: #f1f5f9;
        border: 1px dashed #cbd5e1;
        border-radius: 8px;
        padding: 7px 9px;
        font-size: 12px;
        line-height: 1.45;
        color: #1e293b;
        word-break: break-word;
      }
      .myw-ui-prompt-preview {
        margin-top: 4px;
        padding: 6px 8px;
        border-radius: 7px;
        background: #0f172a;
        color: #cbd5e1;
        font-size: 10.5px;
        line-height: 1.45;
        max-height: 110px;
        overflow: auto;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        display: none;
      }
      .myw-ui-prompt-preview.open { display: block; }
      .myw-ui-refs {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        align-items: center;
      }
      .myw-ui-ref-tag {
        padding: 1px 6px;
        border-radius: 5px;
        background: #eff6ff;
        color: #1d4ed8;
        font-size: 10px;
        font-weight: 600;
      }
      .myw-ui-toast {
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
        max-width: 420px;
        pointer-events: none;
      }
      .myw-ui-hidden-native { display: none !important; }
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
  function showToast(msg, ms = 3600) {
    let el = document.getElementById("mywUiToast");
    if (!el) {
      el = document.createElement("div");
      el.id = "mywUiToast";
      el.className = "myw-ui-toast";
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
    summary: null,
    filterTpl: "ALL",
    filterStage: "ALL",
    hiddenNodes: [],
    generatingNames: new Set(),
    pollTimer: null,
  };

  let lastAutoLocatedName = "";

  function findTabBarAnchor() {
    const candidates = Array.from(document.querySelectorAll("button, [role='tab'], a"));
    const avBtn = candidates.find((el) => /^\s*音视频资产/.test(el.textContent || ""));
    if (!avBtn || !avBtn.parentElement) return null;
    return { avBtn, bar: avBtn.parentElement };
  }

  function getActiveNativeTabLabel(bar) {
    if (!bar) return "";
    const btns = Array.from(bar.querySelectorAll("button, [role='tab']"));
    for (const b of btns) {
      if (b.id === TAB_ID) continue;
      const cls = b.className || "";
      const cs = window.getComputedStyle(b);
      if (
        /active|selected|border-blue|text-blue|font-semibold/i.test(cls) ||
        (cs.borderBottomWidth && parseFloat(cs.borderBottomWidth) >= 1.5 && cs.borderBottomColor !== "rgba(0, 0, 0, 0)")
      ) {
        return (b.textContent || "").trim();
      }
    }
    return "";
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
          child.classList.add("myw-ui-hidden-native");
          state.hiddenNodes.push(child);
        }
      }
    } else {
      for (const node of state.hiddenNodes) {
        if (node && node.classList) node.classList.remove("myw-ui-hidden-native");
      }
      state.hiddenNodes = [];
      container.querySelectorAll(".myw-ui-hidden-native").forEach((n) => n.classList.remove("myw-ui-hidden-native"));
    }
  }

  function setSearchBoxValue(val) {
    const input = document.querySelector("input[placeholder*='搜索资产']");
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, val);
    else input.value = val;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function setReactTextareaValue(ta, val) {
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    if (setter) setter.call(ta, val);
    else ta.value = val;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function clickNativeTabByPrefix(prefix) {
    const anchor = findTabBarAnchor();
    if (!anchor) return false;
    const re = new RegExp("^\\s*" + prefix);
    const btn =
      Array.from(anchor.bar.children).find((b) => b.id !== TAB_ID && re.test(b.textContent || "")) ||
      Array.from(anchor.bar.querySelectorAll("button, [role='tab'], div, span")).find(
        (b) => b.id !== TAB_ID && re.test(b.textContent || "")
      );
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  }

  function clickAllAssetsTab() {
    return clickNativeTabByPrefix("全部资产");
  }

  function clickUnboundAssetsTab() {
    return clickNativeTabByPrefix("无绑定分镜");
  }

  async function locateNativeCardAcrossTabs(item) {
    const preferUnbound = !item.refsCount || item.refsCount === 0 || item.uiRole === "template";
    const order = preferUnbound ? [clickUnboundAssetsTab, clickAllAssetsTab] : [clickAllAssetsTab, clickUnboundAssetsTab];
    for (const switchTab of order) {
      switchTab();
      await sleep(160);
      setSearchBoxValue(item.name);
      await sleep(260);
      for (let t = 0; t < 8; t++) {
        const card = findVisibleNativeCardByName(item.name);
        if (card) return card;
        await sleep(90);
      }
    }
    return null;
  }

  function findVisibleNativeCardByName(assetName) {
    const root = document.getElementById("root") || document.body;
    const panel = document.getElementById(PANEL_ID);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const val = (node.nodeValue || "").trim();
      if (!val || (val !== assetName && !val.includes(assetName))) continue;
      const el = node.parentElement;
      if (!el || (panel && panel.contains(el)) || el.closest("input, textarea, script, style")) continue;
      // Walk up to clickable asset card
      let cur = el;
      for (let i = 0; i < 6 && cur && cur !== document.body; i++) {
        const r = cur.getBoundingClientRect ? cur.getBoundingClientRect() : null;
        if (r && r.width >= 160 && r.width <= 700 && r.height >= 100 && r.height <= 680) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return el;
    }
    return null;
  }

  function findOpenAssetDrawer() {
    const buttons = Array.from(document.querySelectorAll("button"));
    const genBtn = buttons.find((b) => {
      if (b.closest("#mywMgPromptPopover, .myw-mg-inline-wrap, #" + PANEL_ID)) return false;
      const t = (b.textContent || "").trim();
      if (t !== "生成图片") return false;
      const r = b.getBoundingClientRect();
      return r.width > 40 && r.height > 20;
    });
    if (!genBtn) return null;
    let cur = genBtn.parentElement;
    for (let i = 0; i < 10 && cur && cur !== document.body; i++) {
      const r = cur.getBoundingClientRect();
      if (r.width >= 380 && r.height >= 360) {
        if (cur.querySelector("textarea") || (cur.textContent || "").includes("生图提示词")) {
          return { drawer: cur, genBtn };
        }
      }
      cur = cur.parentElement;
    }
    return { drawer: document.body, genBtn };
  }

  function closeOpenAssetDrawer(drawer) {
    if (drawer && drawer !== document.body) {
      const closeBtn = Array.from(drawer.querySelectorAll("button")).find((b) => {
        const t = (b.textContent || "").trim();
        const aria = (b.getAttribute("aria-label") || "").toLowerCase();
        const title = (b.getAttribute("title") || "").toLowerCase();
        return t === "×" || t === "✕" || t === "关闭" || aria.includes("close") || title.includes("关闭");
      });
      if (closeBtn) {
        closeBtn.click();
        return;
      }
    }
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  }

  function findBatchToolbarControls() {
    // Locate the row containing "共 X 项资产" / "已选 X 项" checkbox and "批量生图" button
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
      toolbarRow,
      visibleCount: countM ? parseInt(countM[1], 10) : null,
      selectedCount: selM ? parseInt(selM[1], 10) : 0,
    };
  }

  async function submitViaNativeBatchGen(searchKeyword, preferUnbound) {
    const order = preferUnbound ? [clickUnboundAssetsTab, clickAllAssetsTab] : [clickAllAssetsTab, clickUnboundAssetsTab];
    let matched = false;
    for (const switchTab of order) {
      switchTab();
      await sleep(180);
      setSearchBoxValue(searchKeyword);
      await sleep(300);
      const tb = findBatchToolbarControls();
      if (tb.visibleCount && tb.visibleCount > 0 && tb.visibleCount <= 5) {
        matched = true;
        break;
      }
      // Fallback: check if any card matching keyword is rendered even if count text shows "已选 X 项"
      if (tb.selectedCount > 0 || findVisibleNativeCardByName(searchKeyword)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { ok: false, reason: `未在资产列表中找到「${searchKeyword}」` };
    }

    let tb = findBatchToolbarControls();
    if (!tb.selectAllCb || !tb.batchGenBtn) {
      return { ok: false, reason: "未找到原生「全选 / 批量生图」工具条" };
    }

    // Ensure the filtered cards are selected
    if (!tb.selectAllCb.checked) {
      tb.selectAllCb.click();
      await sleep(180);
    } else if (tb.selectedCount === 0) {
      tb.selectAllCb.click();
      await sleep(150);
      tb = findBatchToolbarControls();
      if (!tb.selectAllCb.checked) {
        tb.selectAllCb.click();
        await sleep(180);
      }
    }

    tb = findBatchToolbarControls();
    if (!tb.batchGenBtn || tb.batchGenBtn.disabled) {
      return { ok: false, reason: "原生「批量生图」按钮仍不可点击（请检查选中项或生图模型配置）" };
    }

    tb.batchGenBtn.click();
    await sleep(320);

    // Cleanly uncheck select-all after submitting
    tb = findBatchToolbarControls();
    if (tb.selectAllCb && tb.selectAllCb.checked) {
      tb.selectAllCb.click();
      await sleep(120);
    }
    return { ok: true, count: tb.visibleCount || tb.selectedCount || 1 };
  }

  /**
   * 核心：直接在 UI / 系统 专区一键触发墨鱼丸原生「批量生图」（不绕弯开抽屉，100% 走墨鱼丸原生生图通道）
   */
  async function directGenerateAssets(items, { stayInUiTab = true, batchKeyword = "" } = {}) {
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

      if (batchKeyword) {
        // Fast path: submit all 5 UI母版 in ONE native batch!
        const preferUnbound = items.every((x) => !x.refsCount || x.uiRole === "template");
        showToast(`正在通过原生「批量生图」一次提交 ${items.length} 张…`, 4000);
        const res = await submitViaNativeBatchGen(batchKeyword, preferUnbound);
        if (res.ok) {
          submitted = items.length;
          items.forEach((it) => state.generatingNames.add(it.name));
        } else {
          lastReason = res.reason || "批量提交失败";
        }
      } else {
        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx];
          const preferUnbound = !item.refsCount || item.refsCount === 0 || item.uiRole === "template";
          showToast(`(${idx + 1}/${items.length}) 正在提交「${item.name}」生图…`, 4000);
          const res = await submitViaNativeBatchGen(item.name, preferUnbound);
          if (res.ok) {
            submitted++;
            state.generatingNames.add(item.name);
            await sleep(220);
          } else {
            lastReason = res.reason || "";
          }
        }
      }

      if (submitted > 0) {
        setSearchBoxValue("");
        await sleep(100);
      }
    } finally {
      state.busy = false;
      if (submitted > 0 && stayInUiTab) {
        if (panel) panel.style.display = "";
        setNativeContentVisible(container, false);
        await fetchSummary(false);
        renderPanel();
        startAutoPollWhileGenerating();
        showToast(`✅ 已通过原生「批量生图」提交 ${submitted} 张生图任务！完成后缩略图将自动刷新`, 5000);
      } else if (submitted === 0) {
        // Leave the native filtered card visible so the user can inspect / click directly!
        state.active = false;
        const tabBtn = document.getElementById(TAB_ID);
        if (tabBtn) tabBtn.classList.remove("is-active");
        if (panel) panel.remove();
        showToast(`⚠️ 自动提交未触发（${lastReason || "请核对当前筛选"}），已为你停在资产列表，可直接勾选点「批量生图」`, 6500);
      }
    }
  }

  function startAutoPollWhileGenerating() {
    if (state.pollTimer) return;
    let ticks = 0;
    state.pollTimer = setInterval(async () => {
      ticks++;
      if (!state.active || ticks > 20 || state.generatingNames.size === 0) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
        if (ticks > 20) state.generatingNames.clear();
        return;
      }
      if (document.hidden || state.busy) return;
      const prevReady = state.summary?.stats?.templatesReady || 0;
      const prevDone = state.summary?.stats?.done || 0;
      const res = await fetchSummary(false);
      if (!res) return;
      for (const t of res.templates || []) {
        if (t.imageUrl) state.generatingNames.delete(t.name);
      }
      for (const it of res.instances || []) {
        if (it.imageUrl) state.generatingNames.delete(it.name);
      }
      if (
        (res.stats?.templatesReady || 0) !== prevReady ||
        (res.stats?.done || 0) !== prevDone ||
        state.generatingNames.size === 0
      ) {
        renderPanel();
      }
    }, 10000);
  }

  async function fetchSummary(syncFirst = false) {
    if (!window.studio) return null;
    try {
      const fn = syncFirst ? window.studio.mywUiSyncFromWorkspace : window.studio.mywUiGetSummary;
      if (typeof fn !== "function") return null;
      const res = await fn({});
      if (res && res.ok) {
        state.summary = res;
        updateTabBadgeCount();
        return res;
      }
    } catch (err) {
      console.warn("[ui-template-tab] fetchSummary error:", err);
    }
    return null;
  }

  function updateTabBadgeCount() {
    const btn = document.getElementById(TAB_ID);
    if (!btn) return;
    const cnt = btn.querySelector(".myw-ui-tab-count");
    if (cnt) cnt.textContent = String(state.summary?.stats?.total ?? 0);
  }

  function openAssetDetailDrawer(assetName) {
    const allItems = [...(state.summary?.templates || []), ...(state.summary?.instances || [])];
    const item = allItems.find((x) => x.name === assetName) || { name: assetName, refsCount: 0, uiRole: /UI母版/.test(assetName) ? "template" : "instance" };
    deactivateUiTab();
    lastAutoLocatedName = assetName;
    setTimeout(async () => {
      const card = await locateNativeCardAcrossTabs(item);
      if (card) {
        card.click();
        showToast(`已打开「${assetName}」详情（可查看提示词、生成图片或上传自定义模板）`);
      } else {
        showToast(`已搜索「${assetName}」，若在未绑定列表请点一下「无绑定分镜」标签`);
      }
    }, 80);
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
      container.appendChild(panel);
    }

    const s = state.summary;
    const templates = s?.templates || [];
    const instances = s?.instances || [];
    const stats = s?.stats || {
      total: 0,
      templatesTotal: 0,
      templatesReady: 0,
      instancesTotal: 0,
      needRef: 0,
      readyToGen: 0,
      done: 0,
    };

    const ungeneratedTpls = templates.filter((t) => !t.imageUrl);
    const readyInstances = instances.filter((i) => i.stage === "ready");

    const filteredInstances = instances.filter((it) => {
      if (state.filterTpl !== "ALL" && it.uiTemplateCode !== state.filterTpl) return false;
      if (state.filterStage !== "ALL" && it.stage !== state.filterStage) return false;
      return true;
    });

    const stageBadge = (item) => {
      if (state.generatingNames.has(item.name)) {
        return `<span class="myw-ui-pill myw-ui-pill-gen">⏳ 生图中…</span>`;
      }
      if (item.stage === "done") return `<span class="myw-ui-pill myw-ui-pill-done">✔ 已出字卡</span>`;
      if (item.stage === "ready") return `<span class="myw-ui-pill myw-ui-pill-ready">② 已垫母版·待生字</span>`;
      return `<span class="myw-ui-pill myw-ui-pill-need">① 待垫母版 (${esc(item.uiTemplateCode || "UM")})</span>`;
    };

    const tplCardsHtml = templates.length
      ? templates
          .map((t) => {
            const hasImg = Boolean(t.imageUrl);
            const isGen = state.generatingNames.has(t.name);
            return `
              <div class="myw-ui-tpl-card ${hasImg ? "is-ready" : ""}">
                <div class="myw-ui-tpl-thumb" data-ui-detail="${esc(t.name)}" title="点击打开详情查看/上传自定义母版图">
                  <span class="myw-ui-tpl-code">${esc(t.uiCode || "UM")}</span>
                  ${isGen ? `<span class="myw-ui-tpl-status">⏳ 生图中…</span>` : ""}
                  ${
                    hasImg
                      ? `<img src="${esc(t.imageUrl)}" alt="${esc(t.name)}" />`
                      : `<div class="myw-ui-tpl-empty">${isGen ? "正在生成母版图…<br/>完成后自动刷新" : "已自动配好无字提示词<br/>点下方「✦ 直接生成」立即出图"}</div>`
                  }
                </div>
                <div class="myw-ui-tpl-body">
                  <div class="myw-ui-tpl-name">${esc(t.name)}</div>
                  <div class="myw-ui-tpl-meta">
                    <span>子卡 ${t.childTotal || 0}</span>
                    <span>· 待垫 ${t.childNeedRef || 0}</span>
                    <span>· 待生字 ${t.childReady || 0}</span>
                    <span>· 完成 ${t.childDone || 0}</span>
                  </div>
                  <div class="myw-ui-tpl-foot">
                    <button type="button" class="myw-ui-btn sm primary" data-ui-gen-tpl="${esc(t.id)}" ${isGen ? "disabled" : ""} title="自动填入无字风格母版提示词并直接调用当前生图模型出图">${hasImg ? "✦ 重抽母版" : "✦ 直接生成"}</button>
                    <button type="button" class="myw-ui-btn sm cyan" data-ui-apply-tpl="${esc(t.id)}" ${hasImg ? "" : "disabled"} title="${hasImg ? "将此母版主图一键垫入旗下所有实例子卡的参考图槽" : "请先生成或上传该母版图"}">✦ 垫入子卡</button>
                    <button type="button" class="myw-ui-btn sm icon-only" data-ui-detail="${esc(t.name)}" title="打开详情（查看多图/上传自定义模板/改提示词）">详情</button>
                  </div>
                </div>
              </div>
            `;
          })
          .join("")
      : `<div style="padding:18px;color:#64748b;font-size:12px;">暂无 UI 风格母版卡。请点击右上角「🔄 同步 UI 卡」从工作区 <code>出卡结果.md</code> 导入。</div>`;

    const instCardsHtml = filteredInstances.length
      ? filteredInstances
          .map((it) => {
            const isGen = state.generatingNames.has(it.name);
            const genBtnCls = it.stage === "ready" ? "emerald" : it.stage === "done" ? "" : "primary";
            const genBtnTxt = isGen ? "⏳ 生图中" : it.stage === "done" ? "✦ 重抽字卡" : "✦ 直接生成";
            return `
              <div class="myw-ui-inst-card stage-${esc(it.stage)}">
                <div class="myw-ui-inst-head">
                  <div>
                    <div class="myw-ui-inst-name">${esc(it.uiCode ? `${it.uiCode} · ` : "")}${esc(it.name)}</div>
                    <div style="margin-top:4px;">
                      ${stageBadge(it)}
                      <span style="font-size:11px;color:#64748b;">母版：${esc(it.uiTemplateCode || "-")}</span>
                    </div>
                  </div>
                  <div class="myw-ui-inst-btns">
                    <button type="button" class="myw-ui-btn sm ${genBtnCls}" data-ui-gen-inst="${esc(it.id)}" ${isGen ? "disabled" : ""} title="自动填入精准中文填字提示词（并带母版参考图）直接提交生图">${genBtnTxt}</button>
                    <button type="button" class="myw-ui-btn sm" data-ui-detail="${esc(it.name)}" title="打开详情选图或微调提示词">详情</button>
                  </div>
                </div>
                <div class="myw-ui-inst-previews">
                  <div class="myw-ui-mini-box">
                    ${it.referenceUrl ? `<img src="${esc(it.referenceUrl)}" alt="母版参考" />` : `<span>未垫母版</span>`}
                    <span class="myw-ui-mini-tag">母版参考</span>
                  </div>
                  <div class="myw-ui-mini-box">
                    ${it.imageUrl ? `<img src="${esc(it.imageUrl)}" alt="成品字卡" />` : `<span>${isGen ? "⏳ 正在生图…" : "已配填字提示词"}</span>`}
                    <span class="myw-ui-mini-tag">带字成品</span>
                  </div>
                </div>
                ${
                  it.uiTextContent
                    ? `<div class="myw-ui-text-box"><strong>渲染文字：</strong>${esc(it.uiTextContent)}</div>`
                    : `<div class="myw-ui-text-box" style="color:#64748b;">${esc(it.description || "已配置专属填字提示词")}</div>`
                }
                <div class="myw-ui-refs">
                  ${
                    it.refsSummary && it.refsSummary.length
                      ? it.refsSummary.map((r) => `<span class="myw-ui-ref-tag">${esc(r)}</span>`).join("")
                      : `<span style="font-size:11px;color:#94a3b8;">待合入新版分镜绑定</span>`
                  }
                  <button type="button" class="myw-ui-btn sm" style="margin-left:auto;padding:1px 7px;font-size:10px;" data-ui-toggle-prompt="${esc(it.id)}">查看提示词</button>
                </div>
                <div class="myw-ui-prompt-preview" id="mywUiPrompt_${esc(it.id)}">${esc(it.prompt || "暂无提示词")}</div>
              </div>
            `;
          })
          .join("")
      : `<div style="padding:18px;color:#64748b;font-size:12px;">当前筛选条件下暂无 UI 实例卡。</div>`;

    const tplFilterChips = [
      `<button type="button" class="myw-ui-chip ${state.filterTpl === "ALL" ? "active" : ""}" data-ui-ftpl="ALL">全部母版</button>`,
      ...templates.map(
        (t) =>
          `<button type="button" class="myw-ui-chip ${state.filterTpl === t.uiCode ? "active" : ""}" data-ui-ftpl="${esc(t.uiCode)}">${esc(t.uiCode)}</button>`
      ),
    ].join("");

    const stageFilterChips = [
      ["ALL", `全部 (${stats.instancesTotal})`],
      ["need_template", `① 待垫母版 (${stats.needRef})`],
      ["ready", `② 待生字 (${stats.readyToGen})`],
      ["done", `✔ 已出字卡 (${stats.done})`],
    ]
      .map(
        ([k, lbl]) =>
          `<button type="button" class="myw-ui-chip ${state.filterStage === k ? "active" : ""}" data-ui-fstage="${k}">${lbl}</button>`
      )
      .join("");

    panel.innerHTML = `
      <div class="myw-ui-topbar">
        <div class="myw-ui-title-wrap">
          <div class="myw-ui-title">
            <span>🖥 UI / 系统双层资产台</span>
            <span style="font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px;background:#e0e7ff;color:#3730a3;">
              母版 ${stats.templatesReady}/${stats.templatesTotal} 就绪 · 实例 ${stats.done}/${stats.instancesTotal} 出图
            </span>
          </div>
          <div class="myw-ui-sub">提示词已全部自动预填：① 点「✦ 直接生成」抽定 5 张无字母版 → ② 点「✦ 一键垫入全部子卡」→ ③ 点「✦ 批量生成待生字卡」直出高清汉字卡。</div>
        </div>
        <div class="myw-ui-actions">
          <button type="button" class="myw-ui-btn" id="mywUiSyncBtn">🔄 刷新/同步</button>
          <button type="button" class="myw-ui-btn primary" id="mywUiGenAllTplsBtn" ${ungeneratedTpls.length ? "" : "disabled"}>✦ 一键生成未出母版 (${ungeneratedTpls.length})</button>
          <button type="button" class="myw-ui-btn cyan" id="mywUiApplyAllBtn" ${stats.templatesReady ? "" : "disabled"}>✦ 一键垫入全部已出母版到子卡</button>
          <button type="button" class="myw-ui-btn emerald" id="mywUiGenBatchInstBtn" ${readyInstances.length ? "" : "disabled"}>✦ 批量生成待生字卡 (${Math.min(5, readyInstances.length)}/${readyInstances.length})</button>
        </div>
      </div>

      <div class="myw-ui-section-hd">
        <div class="myw-ui-section-title">① UI 风格母版区（已自动写好无字空壳提示词，直接点生成）</div>
      </div>
      <div class="myw-ui-tpl-grid">${tplCardsHtml}</div>

      <div class="myw-ui-section-hd">
        <div class="myw-ui-section-title">② 带字成品实例卡区（${filteredInstances.length} / ${instances.length}）</div>
        <div class="myw-ui-filters">${tplFilterChips} <span style="color:#cbd5e1;">|</span> ${stageFilterChips}</div>
      </div>
      <div class="myw-ui-inst-grid">${instCardsHtml}</div>
    `;

    // Bind events
    panel.querySelector("#mywUiSyncBtn")?.addEventListener("click", async () => {
      showToast("正在从工作区同步最新 UI 提示词与状态…");
      const res = await fetchSummary(true);
      if (res) {
        const changedCnt = (res.created?.length || 0) + (res.updated?.length || 0);
        if (changedCnt > 0) {
          try {
            sessionStorage.setItem("myw_ui_reopen_tab", "1");
            sessionStorage.setItem(
              "myw_ui_post_toast",
              `✅ 已同步 ${changedCnt} 张最新 UI 提示词到内存！现在点重抽就是新版单框`
            );
          } catch {}
          showToast(`已写入 ${changedCnt} 张新版提示词，正在刷新界面载入内存…`, 1800);
          setTimeout(() => window.location.reload(), 350);
          return;
        }
        showToast(`已是最新：母版 ${res.stats?.templatesReady || 0}/${res.stats?.templatesTotal || 0}，实例已出 ${res.stats?.done || 0}/${res.stats?.instancesTotal || 0}`);
        renderPanel();
      }
    });

    panel.querySelector("#mywUiGenAllTplsBtn")?.addEventListener("click", async () => {
      if (!ungeneratedTpls.length) return;
      const canSingleBatch = ungeneratedTpls.length === templates.length && templates.length <= 5;
      await directGenerateAssets(ungeneratedTpls.slice(0, 5), {
        batchKeyword: canSingleBatch ? "UI母版" : "",
      });
    });

    panel.querySelector("#mywUiGenBatchInstBtn")?.addEventListener("click", async () => {
      if (!readyInstances.length) return;
      await directGenerateAssets(readyInstances.slice(0, 5));
    });

    panel.querySelector("#mywUiApplyAllBtn")?.addEventListener("click", async () => {
      if (!window.studio?.mywUiApplyTemplate) return;
      showToast("正在将全部已出母版图一键垫入对应子卡…");
      const res = await window.studio.mywUiApplyTemplate({ overwriteExisting: true });
      if (res?.ok) {
        const n = res.applied?.length || 0;
        if (n > 0) {
          try {
            sessionStorage.setItem("myw_ui_reopen_tab", "1");
            sessionStorage.setItem(
              "myw_ui_post_toast",
              `✅ 已为 ${n} 张子卡垫入母版参考图并载入内存！现在可直接点「✦ 批量生成待生字卡」`
            );
          } catch {}
          showToast(`已垫入 ${n} 张子卡，正在刷新视图载入参考图…`, 1800);
          setTimeout(() => window.location.reload(), 350);
          return;
        }
        state.summary = res;
        updateTabBadgeCount();
        renderPanel();
        showToast(
          res.skippedNoImage?.length
            ? `暂未垫入（${res.skippedNoImage.length} 张母版尚未出图）`
            : "所有对应子卡均已垫入最新母版图",
          4200
        );
      } else {
        showToast("垫图失败：" + (res?.error || "未知错误"));
      }
    });

    panel.querySelectorAll("[data-ui-gen-tpl]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-ui-gen-tpl");
        const tpl = templates.find((x) => x.id === id);
        if (tpl) await directGenerateAssets([tpl]);
      });
    });

    panel.querySelectorAll("[data-ui-gen-inst]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-ui-gen-inst");
        const inst = instances.find((x) => x.id === id);
        if (!inst) return;
        if (inst.stage === "need_template") {
          showToast("提示：该子卡尚未垫入母版图，建议先出母版再点「垫入子卡」；本次先按提示词提交生图…", 4200);
        }
        await directGenerateAssets([inst]);
      });
    });

    panel.querySelectorAll("[data-ui-apply-tpl]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const tplId = btn.getAttribute("data-ui-apply-tpl");
        if (!tplId || !window.studio?.mywUiApplyTemplate) return;
        const res = await window.studio.mywUiApplyTemplate({ templateAssetId: tplId, overwriteExisting: true });
        if (res?.ok) {
          const n = res.applied?.length || 0;
          if (n > 0) {
            try {
              sessionStorage.setItem("myw_ui_reopen_tab", "1");
              sessionStorage.setItem("myw_ui_post_toast", `✅ 已将该母版图垫入 ${n} 张子卡并载入内存！`);
            } catch {}
            showToast(`已垫入 ${n} 张子卡，正在刷新视图载入参考图…`, 1800);
            setTimeout(() => window.location.reload(), 350);
            return;
          }
          state.summary = res;
          updateTabBadgeCount();
          renderPanel();
          showToast("旗下子卡均已垫入最新母版图！");
        } else {
          showToast("垫图失败：" + (res?.error || "未知错误"));
        }
      });
    });

    panel.querySelectorAll("[data-ui-detail]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const name = btn.getAttribute("data-ui-detail");
        if (name) openAssetDetailDrawer(name);
      });
    });

    panel.querySelectorAll("[data-ui-toggle-prompt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-ui-toggle-prompt");
        const box = document.getElementById(`mywUiPrompt_${id}`);
        if (box) {
          const open = box.classList.toggle("open");
          btn.textContent = open ? "收起提示词" : "查看提示词";
        }
      });
    });

    panel.querySelectorAll("[data-ui-ftpl]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filterTpl = btn.getAttribute("data-ui-ftpl") || "ALL";
        renderPanel();
      });
    });

    panel.querySelectorAll("[data-ui-fstage]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.filterStage = btn.getAttribute("data-ui-fstage") || "ALL";
        renderPanel();
      });
    });
  }

  async function activateUiTab() {
    const anchor = findTabBarAnchor();
    if (!anchor) return;
    const container = findAssetsSectionContainer(anchor.bar);
    state.active = true;
    const btn = document.getElementById(TAB_ID);
    if (btn) btn.classList.add("is-active");
    setNativeContentVisible(container, false);
    const res = await fetchSummary(false);
    if (!res || !res.stats || res.stats.total === 0) {
      await fetchSummary(true);
    }
    renderPanel();
  }

  function deactivateUiTab() {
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
    // Fast O(1) short-circuit: do NOT scan entire DOM if tab is already mounted!
    if (document.getElementById(TAB_ID)) return;
    const anchor = findTabBarAnchor();
    if (!anchor) return;
    const { avBtn, bar } = anchor;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = TAB_ID;
    btn.innerHTML = `<span>UI / 系统</span><span class="myw-ui-tab-count">${state.summary?.stats?.total ?? 0}</span>`;
    btn.title = "UI 风格母版与带字系统面板实例卡专区（类 MG 垫图闭环）";
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (state.active) return;
      activateUiTab();
    });
    avBtn.insertAdjacentElement("afterend", btn);

    if (!bar.dataset.mywUiListenerBound) {
      bar.dataset.mywUiListenerBound = "1";
      bar.addEventListener(
        "click",
        (ev) => {
          const targetBtn = ev.target && ev.target.closest ? ev.target.closest("button, [role='tab']") : null;
          if (targetBtn && targetBtn.id !== TAB_ID) {
            if (state.active) deactivateUiTab();
            if (ev.isTrusted && lastAutoLocatedName) {
              const input = document.querySelector("input[placeholder*='搜索资产']");
              if (input && input.value === lastAutoLocatedName) {
                setSearchBoxValue("");
              }
              lastAutoLocatedName = "";
            }
          }
        },
        true
      );
    }

    fetchSummary(false);

    // Auto-reopen UI / 系统 tab after sync/apply-template reload
    try {
      if (sessionStorage.getItem("myw_ui_reopen_tab") === "1") {
        sessionStorage.removeItem("myw_ui_reopen_tab");
        const msg = sessionStorage.getItem("myw_ui_post_toast") || "";
        sessionStorage.removeItem("myw_ui_post_toast");
        setTimeout(() => {
          activateUiTab();
          if (msg) showToast(msg, 4800);
        }, 120);
      }
    } catch {}
  }

  let lastPillScanAt = 0;
  function scanUiCardPills() {
    if (state.active || state.busy) return;
    const now = Date.now();
    if (now - lastPillScanAt < 1200) return;
    lastPillScanAt = now;

    const tabBtn = document.getElementById(TAB_ID);
    if (!tabBtn || !tabBtn.parentElement) return;
    const activeTabLabel = getActiveNativeTabLabel(tabBtn.parentElement);
    const isPropTab = /^道具\b/.test(activeTabLabel);

    const container = findAssetsSectionContainer(tabBtn.parentElement);
    const scope = container || document.getElementById("root") || document.body;
    if (!scope) return;

    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const val = node.nodeValue || "";
      if (!val.includes("[UI")) continue;
      const parent = node.parentElement;
      if (!parent || parent.closest("textarea, input, script, style, .myw-ui-pill")) continue;
      let pillMeta = null;
      if (val.includes("[UI母版")) pillMeta = { cls: "tpl", label: "UI 母版" };
      else if (val.includes("[UI ①")) pillMeta = { cls: "need", label: "UI ① 待垫母版" };
      else if (val.includes("[UI ②")) pillMeta = { cls: "ready", label: "UI ② 待生字" };
      else if (val.includes("[UI ✔")) pillMeta = { cls: "done", label: "UI ✔ 已出字卡" };
      if (!pillMeta) continue;

      const existing = parent.querySelector(":scope > .myw-ui-pill");
      if (!existing) {
        const span = document.createElement("span");
        span.className = `myw-ui-pill myw-ui-pill-${pillMeta.cls}`;
        span.textContent = pillMeta.label;
        parent.insertBefore(span, parent.firstChild);
      } else if (existing.textContent !== pillMeta.label) {
        existing.className = `myw-ui-pill myw-ui-pill-${pillMeta.cls}`;
        existing.textContent = pillMeta.label;
      }

      if (isPropTab) {
        let card = parent;
        for (let i = 0; i < 6 && card && card !== scope; i++) {
          const rect = card.getBoundingClientRect ? card.getBoundingClientRect() : null;
          if (rect && rect.width >= 180 && rect.width <= 680 && rect.height >= 120 && rect.height <= 680) {
            card.style.display = "none";
            break;
          }
          card = card.parentElement;
        }
      }
    }
  }

  injectStyles();
  let scanTimer = null;
  function scheduleTick() {
    // 若用户从「UI / 系统」直接点左侧栏切去审片台/其他页面再切回，React 会销毁旧 DOM，
    // 必须自动复位失效的 state.active，否则「UI / 系统」Tab 会被拦截不再重挂！
    if (state.active && (!document.getElementById(TAB_ID) || !document.getElementById(PANEL_ID))) {
      state.active = false;
      state.hiddenNodes = [];
    }
    // Zero CPU work while user is inside the UI / 系统 panel or running a batch
    if (state.active || state.busy) return;
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (state.active && (!document.getElementById(TAB_ID) || !document.getElementById(PANEL_ID))) {
        state.active = false;
        state.hiddenNodes = [];
      }
      ensureTabMounted();
      scanUiCardPills();
    }, 350);
  }

  const obs = new MutationObserver(scheduleTick);
  obs.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => {
    ensureTabMounted();
    scanUiCardPills();
  }, 300);
})();
