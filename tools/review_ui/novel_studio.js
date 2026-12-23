/**
 * 导演审片台 v2.4.6 · 第 0 步「📖 小说原著」专房前端控制器
 * 复用 ② 剧本分镜 的总览卡片、专属角色档案框与双栏对照交互语言：
 *   1. 🗺️ 原著总览：一句话主线 / 爽点机制 / 世界观铁律 & 伏笔账本 / 章节改编脉络 / 原著人物关系卡
 *   2. 📖 原著正文：左目录(本集/下集预读/⭐标记/全书 + 多选章直发写下集) + 角色视角高亮 + 导演划重点(⭐/✂️/💡/📌)
 *   3. ⚖️ 原著×剧本对照：改编取舍速报条 + ⭐必保自动核对清单 + 左原著×右剧本双栏核对
 *   4. 🔍 全书关键词秒搜（后端 555 章毫秒检索，点结果直跳对应章）
 */
(() => {
  const nvState = {
    viewMode: "overview", // overview | reader | compare
    tocScope: "current", // current | next | marked | all
    tocFilterText: "",
    tocRenderLimit: 80,
    overview: null,
    loadedChapters: [], // [{ chapterNo, rawChapterNum, title, paragraphs, marks, episodes }]
    activeChapterNos: [],
    selectedForNextEp: new Set(),
    filterChar: "",
    charOnlyMode: false,
    searchQuery: "",
    searchData: null,
    compareSummaryCollapsed: false,
    loading: false,
    initialized: false,
    lastDocName: "",
  };

  function getWsQuery() {
    const wsId =
      window.__WS_INFO__?.id ||
      new URLSearchParams(window.location.search).get("ws") ||
      "";
    return wsId ? `ws=${encodeURIComponent(wsId)}` : "";
  }

  function apiUrl(basePath, extraParams = {}) {
    const params = new URLSearchParams();
    const wsId =
      window.__WS_INFO__?.id ||
      new URLSearchParams(window.location.search).get("ws") ||
      "";
    if (wsId) params.set("ws", wsId);
    for (const [k, v] of Object.entries(extraParams)) {
      if (v !== undefined && v !== null && v !== "") params.set(k, String(v));
    }
    const qs = params.toString();
    return qs ? `${basePath}?${qs}` : basePath;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function toast(msg) {
    if (typeof window.showToast === "function") return window.showToast(msg);
    const ctx = window.getReviewStudioContext?.();
    if (ctx?.showToast) return ctx.showToast(msg);
    console.log("[NovelStudio]", msg);
  }

  function getCtx() {
    return window.getReviewStudioContext?.() || {};
  }

  function findCharacterAvatar(charName) {
    const ctx = getCtx();
    const assets = ctx.drama?.assets || [];
    const base = String(charName || "").replace(/[（(][^）)]*[）)]/g, "").trim();
    if (!base) return null;
    const hit = assets.find((a) => {
      const n = String(a.name || "").trim();
      return n === base || n.includes(base) || base.includes(n);
    });
    return hit?.imageUrl ? hit : null;
  }

  function matchCharInText(charObjOrName, text) {
    const hay = String(text || "");
    if (!hay || !charObjOrName) return false;
    const names = [];
    if (typeof charObjOrName === "string") {
      names.push(charObjOrName.replace(/[（(][^）)]*[）)]/g, "").trim());
    } else {
      const b = String(charObjOrName.baseName || charObjOrName.name || "")
        .replace(/[（(][^）)]*[）)]/g, "")
        .trim();
      if (b) names.push(b);
      for (const a of charObjOrName.aliases || []) {
        if (a && a.trim()) names.push(a.trim());
      }
    }
    return names.some((n) => n.length >= 2 && hay.includes(n));
  }

  function highlightKeywordHtml(text, keyword) {
    const safe = esc(text);
    const kw = String(keyword || "").trim();
    if (!kw) return safe;
    const escapedKw = esc(kw).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return safe.replace(new RegExp(escapedKw, "gi"), (m) => `<mark>${m}</mark>`);
  }

  function formatChars(n) {
    const num = Number(n || 0);
    if (num >= 10000) return `${(num / 10000).toFixed(1)}万字`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}k字`;
    return `${num}字`;
  }

  async function fetchOverview({ forceReindex = false } = {}) {
    const ctx = getCtx();
    const docName = ctx.currentDocName || document.getElementById("docSelect")?.value || "";
    nvState.lastDocName = docName;
    nvState.loading = true;
    try {
      const url = apiUrl("/api/novel/overview", {
        doc: docName,
        reindex: forceReindex ? "1" : "",
      });
      const resp = await fetch(url);
      const data = await resp.json();
      if (data.ok) {
        nvState.overview = data;
      }
    } catch (err) {
      toast(`加载原著信息失败：${err.message || err}`);
    } finally {
      nvState.loading = false;
    }
    return nvState.overview;
  }

  async function fetchChapters(chapterNos = []) {
    const list = [...new Set(chapterNos.map((x) => Number(x)).filter(Boolean))];
    if (!list.length) {
      nvState.loadedChapters = [];
      nvState.activeChapterNos = [];
      return [];
    }
    try {
      const resp = await fetch(apiUrl("/api/novel/chapters", { list: list.join(",") }));
      const data = await resp.json();
      if (data.ok) {
        nvState.loadedChapters = data.chapters || [];
        nvState.activeChapterNos = list;
      }
    } catch (err) {
      toast(`读取章节失败：${err.message || err}`);
    }
    return nvState.loadedChapters;
  }

  async function runSearch(query) {
    const q = String(query || "").trim();
    nvState.searchQuery = q;
    if (!q) {
      nvState.searchData = null;
      renderSearchPanel();
      return;
    }
    try {
      const resp = await fetch(apiUrl("/api/novel/search", { q, limit: 40 }));
      const data = await resp.json();
      if (data.ok) {
        nvState.searchData = data;
        renderSearchPanel();
      }
    } catch (err) {
      toast(`全书搜索失败：${err.message || err}`);
    }
  }

  function getActiveCharObj() {
    if (!nvState.filterChar || !nvState.overview) return null;
    return (
      (nvState.overview.characters || []).find(
        (c) => c.name === nvState.filterChar || c.baseName === nvState.filterChar
      ) || null
    );
  }

  function buildNovelCharFocusHtml(charObj, { showTrackBtn = true, showOnlyToggle = false } = {}) {
    if (!charObj) return "";
    const asset = findCharacterAvatar(charObj.baseName || charObj.name);
    const avatarHtml = asset?.imageUrl
      ? `<img src="${esc(asset.imageUrl)}" alt="${esc(charObj.name)}" />`
      : `<span>${esc((charObj.baseName || charObj.name || "?").slice(0, 1))}</span>`;
    const epBadges = (charObj.epNums || [])
      .map((ep) => `<span class="nv-tag nv-tag-ep">第${String(ep).padStart(2, "0")}集</span>`)
      .join(" ");

    return `
      <div class="sb-char-focus-box" data-nv-char-focus="1">
        <div class="sb-char-focus-avatar" data-nv-avatar-preview="${esc(charObj.name)}" title="${asset ? "点击放大查看资产立绘" : "暂无定妆立绘"}">
          ${avatarHtml}
        </div>
        <div class="sb-char-focus-main">
          <div class="sb-char-focus-hd">
            <strong style="font-size:15px;">${esc(charObj.name)}</strong>
            <span class="sb-char-role">${esc(charObj.role || "核心角色")}</span>
            ${charObj.firstChapter ? `<span class="nv-tag nv-tag-rule">首次登场：第${charObj.firstChapter}章</span>` : ""}
            ${epBadges}
            <div class="sb-char-focus-actions">
              ${
                showOnlyToggle
                  ? `<button type="button" class="btn btn-xs ${nvState.charOnlyMode ? "btn-primary" : "btn-ghost"}" data-nv-char-only="1">${nvState.charOnlyMode ? "✓ 仅看TA出场段" : "仅看TA出场段"}</button>`
                  : ""
              }
              ${
                showTrackBtn
                  ? `<button type="button" class="btn btn-xs btn-accent" data-nv-track-char="${esc(charObj.name)}">🔍 在原著正文中追踪TA</button>`
                  : ""
              }
              <button type="button" class="btn btn-xs btn-ghost" data-nv-clear-char="1">✕ 收起</button>
            </div>
          </div>
          ${charObj.appearance ? `<div><span class="muted-xs">👤 外貌气质：</span>${esc(charObj.appearance)}</div>` : ""}
          ${charObj.relation ? `<div><span class="muted-xs">🔗 人物关系：</span>${esc(charObj.relation)}</div>` : ""}
          ${charObj.motivation ? `<div><span class="muted-xs">🎯 核心动机/原著作用：</span>${esc(charObj.motivation)}</div>` : ""}
          ${charObj.arc || charObj.status ? `<div><span class="muted-xs">🏁 发展走向/当前状态：</span>${esc(charObj.arc || charObj.status)}</div>` : ""}
          ${
            charObj.segNotes?.length
              ? `<div class="muted-xs">📌 已改编剧集任务：${esc(charObj.segNotes.join(" ｜ "))}</div>`
              : ""
          }
        </div>
      </div>
    `;
  }

  function bindCharFocusBox(root) {
    if (!root) return;
    root.querySelectorAll("[data-nv-clear-char]").forEach((btn) => {
      btn.onclick = () => {
        nvState.filterChar = "";
        nvState.charOnlyMode = false;
        renderMainView();
      };
    });
    root.querySelectorAll("[data-nv-char-only]").forEach((btn) => {
      btn.onclick = () => {
        nvState.charOnlyMode = !nvState.charOnlyMode;
        renderMainView();
      };
    });
    root.querySelectorAll("[data-nv-track-char]").forEach((btn) => {
      btn.onclick = async () => {
        const name = btn.dataset.nvTrackChar;
        nvState.filterChar = name;
        const cObj = getActiveCharObj();
        const chNo = cObj?.firstChapter || nvState.overview?.currentEpisode?.chapters?.[0] || 1;
        await openChaptersInReader([chNo], { scope: "all" });
        toast(`🔍 已切换到原著正文并按「${name}」视角高亮`);
      };
    });
    root.querySelectorAll("[data-nv-avatar-preview]").forEach((el) => {
      el.onclick = () => {
        const asset = findCharacterAvatar(el.dataset.nvAvatarPreview);
        const ctx = getCtx();
        if (asset && ctx.openAssetLightbox) ctx.openAssetLightbox(asset);
      };
    });
  }

  function renderToolbar() {
    const ov = nvState.overview;
    document.querySelectorAll("[data-nvview]").forEach((b) => {
      b.classList.toggle("active", b.dataset.nvview === nvState.viewMode);
    });
    const metaEl = document.getElementById("nvMetaBadge");
    if (metaEl) {
      if (!ov || !ov.mounted) {
        metaEl.textContent = "未挂载原著文件（点右侧导入 .txt）";
      } else {
        const curEp = ov.currentEpisode;
        const epHint = curEp?.chapters?.length
          ? `当前第${String(curEp.epNum).padStart(2, "0")}集对应第${curEp.chapters[0]}~${curEp.chapters[curEp.chapters.length - 1]}章`
          : `已编至第${ov.maxAdaptedChapter}章`;
        metaEl.textContent = `《${ov.bookTitle}》· 共${ov.totalChapters}章 (${formatChars(ov.totalChars)}) · ${epHint}`;
      }
    }
  }

  function renderSearchPanel() {
    const panel = document.getElementById("nvSearchPanel");
    if (!panel) return;
    if (!nvState.searchData || !nvState.searchQuery) {
      panel.classList.add("hidden");
      panel.innerHTML = "";
      return;
    }
    const d = nvState.searchData;
    panel.classList.remove("hidden");
    panel.innerHTML = `
      <div class="nv-search-hd">
        <span>🔍 全书搜索「${esc(d.query)}」：命中 <strong>${d.hitChapters}</strong> 章（共 ${d.totalMatches} 处）${d.hitChapters > d.results.length ? `，当前展示前 ${d.results.length} 章` : ""}</span>
        <button type="button" class="btn btn-xs btn-ghost" id="nvCloseSearchBtn">✕ 关闭搜索</button>
      </div>
      ${
        d.results.length
          ? d.results
              .map(
                (r) => `<div class="nv-search-hit" data-nv-search-ch="${r.rawChapterNum || r.chapterNo}">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong style="font-size:12.5px;">${esc(r.title)}</strong>
                    ${(r.episodes || []).map((ep) => `<span class="nv-tag nv-tag-ep">第${String(ep).padStart(2, "0")}集</span>`).join("")}
                    <span class="muted-xs" style="margin-left:auto;">命中 ${r.matchCount} 处 · 点击直跳正文 →</span>
                  </div>
                  ${(r.snippets || []).map((sn) => `<div class="nv-search-snip">${highlightKeywordHtml(sn, d.query)}</div>`).join("")}
                </div>`
              )
              .join("")
          : `<div class="muted-note">全书未搜索到「${esc(d.query)}」</div>`
      }
    `;
    const closeBtn = document.getElementById("nvCloseSearchBtn");
    if (closeBtn) {
      closeBtn.onclick = () => {
        nvState.searchQuery = "";
        nvState.searchData = null;
        const inp = document.getElementById("nvSearchInput");
        if (inp) inp.value = "";
        renderSearchPanel();
      };
    }
    panel.querySelectorAll("[data-nv-search-ch]").forEach((el) => {
      el.onclick = async () => {
        const chNo = Number(el.dataset.nvSearchCh);
        await openChaptersInReader([chNo], { scope: "all", highlightQuery: d.query });
      };
    });
  }

  function renderEmptyState(container) {
    container.innerHTML = `
      <div class="nv-empty-state">
        <div style="font-size:32px;">📖</div>
        <div style="font-size:15px;font-weight:700;color:var(--text);">当前项目尚未挂载原著小说文件</div>
        <div style="font-size:12.5px;max-width:460px;line-height:1.6;">
          把原著 <code>.txt</code> 或 <code>.md</code> 放进项目的 <code>01_原著小说/</code>（或根目录），或直接点下方按钮导入，审片台会自动按章节切分、对齐剧集大纲，并开启角色视角追踪与原著×剧本对照。
        </div>
        <button type="button" class="btn btn-sm btn-primary" id="nvEmptyUploadBtn">＋ 导入原著小说 (.txt / .md)</button>
      </div>
    `;
    const btn = document.getElementById("nvEmptyUploadBtn");
    if (btn) btn.onclick = () => document.getElementById("nvUploadInput")?.click();
  }

  // =========================================================================
  // 视图 1：🗺️ 原著总览
  // =========================================================================
  function renderOverviewView(container) {
    const ov = nvState.overview;
    if (!ov || !ov.mounted) return renderEmptyState(container);

    const dossier = ov.dossier || {};
    const rules = dossier.worldRules || [];
    const foreshadowing = dossier.foreshadowing || [];
    const episodes = ov.episodes || [];
    const upcomingArcs = dossier.upcomingArcs || [];
    const characters = ov.characters || [];
    const activeChar = getActiveCharObj();
    const marks = ov.marks || [];
    const mustKeepCnt = marks.filter((m) => m.kind === "must_keep").length;

    // Build fallback upcoming row if dossier doesn't specify upcomingArcs
    const nextRows = upcomingArcs.length
      ? upcomingArcs
      : ov.nextPreviewChapters?.length
        ? [
            {
              label: `待编 · 第${String(ov.nextEpNum).padStart(2, "0")}集预读`,
              chapters: ov.nextPreviewChapters,
              summary: ov.nextPreviewChapters
                .map((n) => {
                  const t = ov.toc.find((x) => x.rawChapterNum === n || x.chapterNo === n);
                  return t ? `${t.title}` : `第${n}章`;
                })
                .join(" ｜ "),
              highlights: [],
            },
          ]
        : [];

    const unitOutlines = ov.unitOutlines || [];
    const unitCardsHtml = unitOutlines.length
      ? unitOutlines
          .map((u, uIdx) => {
            const firstEp = u.episodes?.[0]?.epNum || u.startEp || 1;
            const statusPill = u.approved
              ? `<span class="nv-tag" style="background:rgba(16,185,129,0.16);color:#10b981;border:1px solid rgba(16,185,129,0.35);">🟢 已拍板锁定</span>`
              : `<span class="nv-tag" style="background:rgba(245,158,11,0.16);color:#f59e0b;border:1px solid rgba(245,158,11,0.35);">🟡 Stage 0 待导演拍板</span>`;
            const epRows = (u.episodes || [])
              .map(
                (ep) => `
                <div class="nv-unit-ep-row">
                  <div class="nv-unit-ep-left">
                    <span class="nv-tag nv-tag-ep">第${String(ep.epNum).padStart(2, "0")}集</span>
                    <div class="nv-unit-ep-title">${esc(ep.title || `第${ep.epNum}集`)}</div>
                    <div class="muted-xs">${esc(ep.chaptersText || "")}</div>
                  </div>
                  <div class="nv-unit-ep-mid">
                    ${ep.tone ? `<div class="nv-unit-tone">🎭 ${esc(ep.tone)}</div>` : ""}
                    <div class="nv-unit-liner">${esc(ep.oneLiner || "（见下方完整大纲）")}</div>
                    ${ep.openingHook ? `<div class="nv-unit-hook"><strong>⚡前10秒：</strong>${esc(ep.openingHook)}</div>` : ""}
                    ${ep.endingHook ? `<div class="nv-unit-hook"><strong>🪝集尾断头台：</strong>${esc(ep.endingHook)}</div>` : ""}
                  </div>
                  <div class="nv-unit-ep-actions">
                    ${
                      ep.chapters?.length
                        ? `<button type="button" class="btn btn-xs btn-ghost" data-nv-read-chs="${ep.chapters.join(",")}" data-nv-read-scope="all">📖 核对原著</button>`
                        : ""
                    }
                    ${
                      ep.epNum === (ov.nextEpNum || 1)
                        ? `<button type="button" class="btn btn-xs btn-primary" data-nv-unit-approve="${esc(u.fileName)}" data-nv-unit-ep="${ep.epNum}" data-nv-unit-idx="${uIdx}">✍️ 写第${String(ep.epNum).padStart(2, "0")}集剧本</button>`
                        : ep.epNum < (ov.nextEpNum || 1)
                          ? `<span class="nv-tag nv-tag-ep">✅ 剧本已落盘</span>`
                          : `<span class="muted-xs" title="单集剧本必须按顺序接力（需读上一集交接因果卡），防跨集断轴">⏳ 待第${String(ep.epNum - 1).padStart(2, "0")}集完成</span>`
                    }
                  </div>
                </div>`
              )
              .join("");
            return `
            <div class="nv-card nv-unit-card" data-nv-unit-card="${uIdx}">
              <div class="nv-card-hd">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <span>📋 单元分集大纲拍板卡 · ${esc(u.title)}</span>
                  ${statusPill}
                </div>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span class="muted-xs" title="总控 AI 在线时，点按钮会直接交给当前对话继续；不在线则自动新开 AI 对话接手">${ov.controllerListening ? "🟢 总控 AI 在线接棒中" : "⚪ 总控 AI 未监听（将新开对话接手）"}</span>
                  <button type="button" class="btn btn-xs btn-ghost" data-nv-unit-toggle-raw="${uIdx}">📄 展开四维锁死表与全文</button>
                  ${
                    u.approved
                      ? ""
                      : `<button type="button" class="btn btn-sm btn-success" data-nv-unit-approve="${esc(u.fileName)}" data-nv-unit-ep="${ov.nextEpNum || firstEp}" data-nv-unit-idx="${uIdx}">✅ 没问题，拍板 · 继续下一步</button>`
                  }
                </div>
              </div>
              <div class="nv-unit-ep-list">${epRows || `<div class="muted-note">未解析到分集条目，请展开全文查看。</div>`}</div>
              <div class="nv-unit-gate-bar">
                <input type="text" class="nv-unit-note-input" id="nvUnitNote_${uIdx}" value="${esc(u.approvalNote || "")}" placeholder="对这 5 集节奏/边界/钩子有调整意见？直接写在这里，点右侧「提意见修订」或「拍板开写剧本」…" />
                <button type="button" class="btn btn-xs btn-ghost" data-nv-unit-revise="${esc(u.fileName)}" data-nv-unit-idx="${uIdx}">💬 提交意见修订大纲</button>
                <button type="button" class="btn btn-xs btn-success" data-nv-unit-approve="${esc(u.fileName)}" data-nv-unit-ep="${ov.nextEpNum || firstEp}" data-nv-unit-idx="${uIdx}">✅ 拍板大纲 · 开写第${String(ov.nextEpNum || firstEp).padStart(2, "0")}集剧本</button>
              </div>
              <pre class="nv-unit-raw hidden" id="nvUnitRaw_${uIdx}">${esc(u.rawMarkdown || "")}</pre>
            </div>`;
          })
          .join("")
      : "";

    container.innerHTML = `
      <div class="nv-overview-pane">
        <!-- 1. 原著核心档案卡 -->
        <div class="nv-card">
          <div class="nv-card-hd">
            <span>📖 《${esc(ov.bookTitle)}》原著核心档案</span>
            <span class="muted-xs">
              全书 ${ov.totalChapters} 章（${formatChars(ov.totalChars)}） ｜ 已编至第 ${ov.maxAdaptedChapter} 章 ｜ 导演划重点 ${marks.length} 条（⭐必保 ${mustKeepCnt}）
            </span>
          </div>
          <div class="nv-hero-grid">
            <div class="nv-hero-box">
              <strong>🎯 全书一句话主线</strong>
              ${esc(dossier.oneLiner || ov.currentEpisode?.oneLiner || "点击右上角「✨ AI 生成/续写情报卡」，自动通读原著提炼全书核心主线、爽点机制与人物档案。")}
            </div>
            <div class="nv-hero-box">
              <strong>⚡ 核心爽点与世界观基调</strong>
              ${esc(dossier.coreHook || dossier.worldTone || "已自动挂载全书目录与剧集映射，可随时点下方章节阅读原文或切「⚖️ 原著×剧本对照」。")}
            </div>
            <div class="nv-hero-box">
              <strong>🪝 当前改编进度与下集入口</strong>
              已完成 <strong>${episodes.length}</strong> 集（覆盖至第 ${ov.maxAdaptedChapter} 章）。
              ${
                ov.nextPreviewChapters?.length
                  ? `下一集建议预读：<strong>第 ${ov.nextPreviewChapters[0]}～${ov.nextPreviewChapters[ov.nextPreviewChapters.length - 1]} 章</strong>。`
                  : ""
              }
            </div>
          </div>
        </div>
        ${unitCardsHtml}

        <!-- 2. 🔒 世界观铁律 & 🪝 伏笔账本 -->
        <div class="nv-card">
          <div class="nv-card-hd">
            <span>🔒 世界观硬设定铁律 & 🪝 跨集伏笔账本（同步注入 AI 审片切片 · 防数值/设定穿帮）</span>
            <div style="display:flex;gap:6px;">
              <button type="button" class="btn btn-xs btn-ghost" id="nvAddRuleBtn">＋ 记一条铁律</button>
              <button type="button" class="btn btn-xs btn-ghost" id="nvAddForeshadowBtn">＋ 记一条伏笔</button>
            </div>
          </div>
          <div class="nv-rules-grid">
            <div class="nv-rule-col">
              <div class="nv-rule-col-hd">
                <span>🔒 不可篡改的硬设定 / 数值红线 (${rules.length})</span>
              </div>
              ${
                rules.length
                  ? rules
                      .map(
                        (r) => `<div class="nv-rule-item">
                          <span class="nv-tag nv-tag-rule">${esc(r.tag || "铁律")}</span>
                          <div style="flex:1;min-width:0;">${esc(r.rule)}</div>
                          ${r.sourceChapter ? `<button type="button" class="sb-seg-jump" data-nv-jump-ch="${r.sourceChapter}">第${r.sourceChapter}章</button>` : ""}
                        </div>`
                      )
                      .join("")
                  : `<div class="muted-xs">暂无铁律条目（点右上角「＋ 记一条铁律」或让 AI 生成情报卡）</div>`
              }
            </div>

            <div class="nv-rule-col">
              <div class="nv-rule-col-hd">
                <span>🪝 伏笔回收雷达 (${foreshadowing.length})</span>
                <span class="muted-xs">🟡 未收 ${foreshadowing.filter((f) => f.status !== "resolved").length} ｜ 🟢 已收 ${foreshadowing.filter((f) => f.status === "resolved").length}</span>
              </div>
              ${
                foreshadowing.length
                  ? foreshadowing
                      .map(
                        (f) => `<div class="nv-rule-item">
                          <span class="nv-tag ${f.status === "resolved" ? "nv-tag-done" : "nv-tag-open"}" data-nv-toggle-fs="${esc(f.id || f.title)}" style="cursor:pointer;" title="点击切换已回收/未回收状态">${f.status === "resolved" ? "🟢 已收" : "🟡 未收"}</span>
                          <div style="flex:1;min-width:0;">
                            <strong>${esc(f.title)}</strong>${f.detail ? `：${esc(f.detail)}` : ""}
                            ${f.resolvedEpisode ? `<span class="muted-xs">（第${f.resolvedEpisode}集回收）</span>` : ""}
                          </div>
                          ${f.plantedChapter ? `<button type="button" class="sb-seg-jump" data-nv-jump-ch="${f.plantedChapter}">第${f.plantedChapter}章</button>` : ""}
                        </div>`
                      )
                      .join("")
                  : `<div class="muted-xs">暂无伏笔条目（点右上角「＋ 记一条伏笔」记录）</div>`
              }
            </div>
          </div>
        </div>

        <!-- 3. 📑 章节进度与改编脉络 -->
        <div class="nv-card">
          <div class="nv-card-hd">
            <span>📑 章节进度与改编脉络（点任意一行直看原著 / 对照剧本 / 开写下一集）</span>
            <span class="muted-xs">绿色 = 已出大纲 ｜ 紫色虚线 = 下一集预读建议</span>
          </div>
          <div class="nv-arc-list">
            ${episodes
              .map((ep) => {
                const isCur = Number(ep.epNum) === Number(ov.activeEpNum);
                const chRangeLabel = ep.chapters?.length
                  ? `第${ep.chapters[0]}～${ep.chapters[ep.chapters.length - 1]}章`
                  : ep.novelRangeText || "未标章号";
                const epMarksCnt = marks.filter((m) => (ep.chapters || []).includes(Number(m.chapterNo))).length;
                return `<div class="nv-arc-row ${isCur ? "is-current-ep" : ""}">
                  <div>
                    <span class="nv-tag nv-tag-ep">✅ 第${String(ep.epNum).padStart(2, "0")}集</span>
                    ${isCur ? `<span class="muted-xs" style="margin-left:4px;">当前</span>` : ""}
                  </div>
                  <div style="font-weight:600;color:#93c5fd;">${esc(chRangeLabel)}</div>
                  <div style="min-width:0;line-height:1.5;">
                    <div style="font-weight:600;">${esc(ep.title)}</div>
                    <div class="muted-xs">${esc(ep.oneLiner || ep.openingHook || "")}</div>
                    ${epMarksCnt ? `<span class="nv-tag nv-tag-star" style="margin-top:3px;display:inline-block;">⭐ 导演标记 ${epMarksCnt} 条</span>` : ""}
                  </div>
                  <div class="nv-arc-actions">
                    <button type="button" class="btn btn-xs btn-ghost" data-nv-read-chs="${(ep.chapters || []).join(",")}">📖 看原著</button>
                    <button type="button" class="btn btn-xs btn-ghost" data-nv-compare-ep="${ep.epNum}">⚖️ 对照剧本</button>
                    <button type="button" class="btn btn-xs btn-ghost" data-nv-goto-sb="${ep.epNum}">去剧本分镜 →</button>
                  </div>
                </div>`;
              })
              .join("")}

            ${nextRows
              .map((arc) => {
                const chs = arc.chapters || [];
                const chRange = chs.length ? `第${chs[0]}～${chs[chs.length - 1]}章` : "";
                return `<div class="nv-arc-row is-upcoming">
                  <div><span class="nv-tag nv-tag-next">⏳ ${esc(arc.label || "下集预读")}</span></div>
                  <div style="font-weight:600;color:#c4b5fd;">${esc(chRange)}</div>
                  <div style="min-width:0;line-height:1.5;">
                    <div>${esc(arc.summary || "")}</div>
                    ${arc.highlights?.length ? `<div class="muted-xs" style="margin-top:2px;">✨ 看点：${esc(arc.highlights.join(" ｜ "))}</div>` : ""}
                  </div>
                  <div class="nv-arc-actions">
                    <button type="button" class="btn btn-xs btn-accent" data-nv-read-chs="${chs.join(",")}" data-nv-read-scope="next">📖 预读这几章</button>
                    <button type="button" class="btn btn-xs btn-primary" data-nv-start-ep="${chs.join(",")}">🚀 选章开下集</button>
                  </div>
                </div>`;
              })
              .join("")}
          </div>
        </div>

        <!-- 4. 👥 原著核心人物与关系卡（完全复用 ② 剧本分镜 的人物胶囊+档案框体验） -->
        <div class="nv-card">
          <div class="nv-card-hd">
            <span>👥 原著核心人物与关系档案（点击任意角色展开带立绘档案框 & 追踪原著戏份）</span>
            <span class="muted-xs">共 ${characters.length} 位角色</span>
          </div>
          ${
            characters.length
              ? `<div class="sb-char-strip">
                  <span class="sb-char-pill ${!nvState.filterChar ? "active" : ""}" data-nv-char="">全部角色 (${characters.length})</span>
                  ${characters
                    .map(
                      (c) =>
                        `<span class="sb-char-pill ${nvState.filterChar === c.name ? "active" : ""}" data-nv-char="${esc(c.name)}">${esc(c.name)}</span>`
                    )
                    .join("")}
                </div>
                ${activeChar ? buildNovelCharFocusHtml(activeChar, { showTrackBtn: true }) : ""}
                <div class="sb-char-grid">
                  ${characters
                    .map((c) => {
                      const active = nvState.filterChar === c.name;
                      const asset = findCharacterAvatar(c.baseName || c.name);
                      return `<div class="sb-char-card ${active ? "active" : ""}" data-nv-char-card="${esc(c.name)}" style="cursor:pointer;">
                        <div class="sb-char-card-hd">
                          <div style="display:flex;align-items:center;gap:7px;">
                            ${asset?.imageUrl ? `<img src="${esc(asset.imageUrl)}" style="width:28px;height:28px;border-radius:50%;object-fit:cover;object-position:top center;border:1px solid rgba(245,158,11,0.45);" />` : ""}
                            <span class="sb-char-name">${esc(c.name)}</span>
                          </div>
                          <span class="sb-char-role">${esc(c.role || "角色")}</span>
                        </div>
                        ${c.relation ? `<div><span class="muted-xs">🔗 关系：</span>${esc(c.relation)}</div>` : ""}
                        ${c.motivation ? `<div><span class="muted-xs">🎯 动机/作用：</span>${esc(c.motivation)}</div>` : ""}
                        ${c.arc || c.status ? `<div><span class="muted-xs">🏁 状态：</span>${esc(c.arc || c.status)}</div>` : ""}
                        <div class="sb-char-segs">
                          ${c.firstChapter ? `<button type="button" class="sb-seg-jump" data-nv-jump-ch="${c.firstChapter}">首登·第${c.firstChapter}章</button>` : ""}
                          ${(c.epNums || []).map((ep) => `<span class="nv-tag nv-tag-ep">第${String(ep).padStart(2, "0")}集</span>`).join("")}
                          <button type="button" class="btn btn-xs btn-ghost" style="margin-left:auto;" data-nv-track-char="${esc(c.name)}">🔍 追踪原著</button>
                        </div>
                      </div>`;
                    })
                    .join("")}
                </div>`
              : `<div class="muted-note">暂无人物档案，点右上角「✨ AI 生成/续写情报卡」自动提取。</div>`
          }
        </div>
      </div>
    `;

    bindCharFocusBox(container);

    container.querySelectorAll("[data-nv-char]").forEach((el) => {
      el.onclick = () => {
        nvState.filterChar = el.dataset.nvChar || "";
        renderMainView();
      };
    });
    container.querySelectorAll("[data-nv-char-card]").forEach((el) => {
      el.onclick = (e) => {
        if (e.target.closest("button")) return;
        const nm = el.dataset.nvCharCard;
        nvState.filterChar = nvState.filterChar === nm ? "" : nm;
        renderMainView();
      };
    });
    container.querySelectorAll("[data-nv-jump-ch]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        await openChaptersInReader([Number(btn.dataset.nvJumpCh)], { scope: "all" });
      };
    });
    container.querySelectorAll("[data-nv-read-chs]").forEach((btn) => {
      btn.onclick = async () => {
        const chs = String(btn.dataset.nvReadChs || "")
          .split(",")
          .map(Number)
          .filter(Boolean);
        await openChaptersInReader(chs.length ? chs : [1], { scope: btn.dataset.nvReadScope || "current" });
      };
    });
    container.querySelectorAll("[data-nv-compare-ep]").forEach((btn) => {
      btn.onclick = async () => {
        await openCompareForEpisode(Number(btn.dataset.nvCompareEp));
      };
    });
    container.querySelectorAll("[data-nv-goto-sb]").forEach((btn) => {
      btn.onclick = () => {
        const ctx = getCtx();
        if (ctx.switchPage) ctx.switchPage("scriptboard");
      };
    });
    container.querySelectorAll("[data-nv-start-ep]").forEach((btn) => {
      btn.onclick = async () => {
        const chs = String(btn.dataset.nvStartEp || "")
          .split(",")
          .map(Number)
          .filter(Boolean);
        nvState.selectedForNextEp = new Set(chs);
        await openChaptersInReader(chs, { scope: "next" });
        toast(`已预选第 ${chs[0]}～${chs[chs.length - 1]} 章，划完⭐重点后点左下角「🚀 直发 AI 写下一集」`);
      };
    });

    // Quick add World Rule / Foreshadowing / Toggle Foreshadowing
    const addRuleBtn = document.getElementById("nvAddRuleBtn");
    if (addRuleBtn) {
      addRuleBtn.onclick = async () => {
        const text = window.prompt("输入一条不可篡改的原著硬设定/数值铁律（例如：10积分=1副眼镜，无传统主线任务）：");
        if (!text || !text.trim()) return;
        const chRaw = window.prompt("出自原著第几章？（可选，填数字或留空）", "1");
        const nextRules = [
          ...(dossier.worldRules || []),
          {
            id: `wr_${Date.now()}`,
            tag: "导演锁死",
            rule: text.trim(),
            sourceChapter: Number(chRaw) || null,
          },
        ];
        await saveDossierPatch({ worldRules: nextRules });
      };
    }
    const addFsBtn = document.getElementById("nvAddForeshadowBtn");
    if (addFsBtn) {
      addFsBtn.onclick = async () => {
        const title = window.prompt("输入伏笔标题（例如：方泽丢眼镜后只能靠积分重换）：");
        if (!title || !title.trim()) return;
        const chRaw = window.prompt("埋在哪一章？（填数字）", String(ov.maxAdaptedChapter || 1));
        const detail = window.prompt("补充细节/后续预期（可选）：", "") || "";
        const nextFs = [
          ...(dossier.foreshadowing || []),
          {
            id: `fs_${Date.now()}`,
            title: title.trim(),
            status: "open",
            plantedChapter: Number(chRaw) || 1,
            resolvedEpisode: null,
            detail: detail.trim(),
          },
        ];
        await saveDossierPatch({ foreshadowing: nextFs });
      };
    }
    container.querySelectorAll("[data-nv-toggle-fs]").forEach((el) => {
      el.onclick = async () => {
        const key = el.dataset.nvToggleFs;
        const nextFs = (dossier.foreshadowing || []).map((f) =>
          (f.id || f.title) === key
            ? { ...f, status: f.status === "resolved" ? "open" : "resolved" }
            : f
        );
        await saveDossierPatch({ foreshadowing: nextFs });
      };
    });

    // v2.4.7: Stage 0 单元大纲拍板卡交互
    container.querySelectorAll("[data-nv-unit-toggle-raw]").forEach((btn) => {
      btn.onclick = () => {
        const rawEl = document.getElementById(`nvUnitRaw_${btn.dataset.nvUnitToggleRaw}`);
        if (!rawEl) return;
        const nextHidden = !rawEl.classList.contains("hidden");
        rawEl.classList.toggle("hidden", nextHidden);
        btn.textContent = nextHidden ? "📄 展开四维锁死表与全文" : "🔼 收起大纲全文";
      };
    });
    let unitGateBusy = false;
    const submitUnitGate = async ({ fileName, action, epNum, idx }) => {
      if (unitGateBusy) return;
      const noteEl = document.getElementById(`nvUnitNote_${idx}`);
      const note = noteEl ? noteEl.value.trim() : "";
      if (action === "revise" && !note) {
        toast("请先在输入框写下希望修订的大纲意见，再点击提交");
        noteEl?.focus();
        return;
      }
      if (action === "approve" && !window.confirm(`确认拍板该单元大纲，并直发 AI 开写第${String(epNum).padStart(2, "0")}集正式剧本？`)) return;
      unitGateBusy = true;
      container.querySelectorAll("[data-nv-unit-approve],[data-nv-unit-revise]").forEach((b) => (b.disabled = true));
      toast(action === "approve" ? `🚀 正在拍板大纲并直发开写第${String(epNum).padStart(2, "0")}集剧本…` : "💬 正在提交大纲修订意见给 AI…");
      try {
        const resp = await fetch(apiUrl("/api/novel/unit-outline/approve"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName, action, epNum, note, autoDispatch: true }),
        });
        const data = await resp.json();
        if (!data.ok) {
          toast(`操作失败：${data.error || "未知错误"}`);
          return;
        }
        if (data.handoff === "controller") {
          toast(action === "approve"
            ? `✅ 已拍板！已交棒给总控 AI，正在开写第${String(epNum).padStart(2, "0")}集剧本，落盘后审片台自动刷新`
            : "✅ 修改意见已交给总控 AI，修订完会自动刷新这张卡");
        } else if (data.dispatched) {
          toast(`✅ 已记录并直发 AI 任务「${data.conversationTitle}」，落盘后审片台会自动热刷新！`);
        } else {
          try { await navigator.clipboard?.writeText(data.prompt || ""); } catch {}
          toast(`✅ 拍板/意见已落盘（${data.dispatchError || "指令已复制，可直接粘贴给 AI 执行"}）`);
        }
        await fetchOverview();
        renderMainView();
      } catch (err) {
        toast(`提交失败：${err.message || err}`);
      } finally {
        unitGateBusy = false;
        container.querySelectorAll("[data-nv-unit-approve],[data-nv-unit-revise]").forEach((b) => (b.disabled = false));
      }
    };
    container.querySelectorAll("[data-nv-unit-approve]").forEach((btn) => {
      btn.onclick = () =>
        submitUnitGate({
          fileName: btn.dataset.nvUnitApprove,
          action: "approve",
          epNum: Number(btn.dataset.nvUnitEp || 1),
          idx: btn.dataset.nvUnitIdx,
        });
    });
    container.querySelectorAll("[data-nv-unit-revise]").forEach((btn) => {
      btn.onclick = () =>
        submitUnitGate({
          fileName: btn.dataset.nvUnitRevise,
          action: "revise",
          epNum: 1,
          idx: btn.dataset.nvUnitIdx,
        });
    });
  }

  async function saveDossierPatch(patch) {
    try {
      const resp = await fetch(apiUrl("/api/novel/dossier"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await resp.json();
      if (data.ok) {
        if (nvState.overview) nvState.overview.dossier = data.dossier;
        renderMainView();
        toast("✅ 已保存到原著情报卡（并自动同步至 AI 审片防穿帮切片）");
      }
    } catch (err) {
      toast(`保存失败：${err.message || err}`);
    }
  }

  // =========================================================================
  // 视图 2：📖 原著正文
  // =========================================================================
  function getFilteredToc() {
    const ov = nvState.overview;
    if (!ov) return [];
    let list = ov.toc || [];
    if (nvState.tocScope === "current") {
      const set = new Set(ov.currentEpisode?.chapters || []);
      if (set.size) list = list.filter((c) => set.has(c.rawChapterNum) || set.has(c.chapterNo));
    } else if (nvState.tocScope === "next") {
      const start = (ov.maxAdaptedChapter || 0) + 1;
      list = list.filter((c) => c.rawChapterNum >= start && c.rawChapterNum <= start + 14);
    } else if (nvState.tocScope === "marked") {
      list = list.filter((c) => c.marks && c.marks.total > 0);
    }

    const kw = nvState.tocFilterText.trim().toLowerCase();
    if (kw) {
      list = list.filter(
        (c) =>
          String(c.rawChapterNum).includes(kw) ||
          String(c.title || "").toLowerCase().includes(kw) ||
          String(c.summary || "").toLowerCase().includes(kw)
      );
    }
    return list;
  }

  function renderReaderView(container) {
    const ov = nvState.overview;
    if (!ov || !ov.mounted) return renderEmptyState(container);

    const tocList = getFilteredToc();
    const visibleToc = tocList.slice(0, nvState.tocRenderLimit);
    const activeSet = new Set(nvState.activeChapterNos);
    const selChs = [...nvState.selectedForNextEp].sort((a, b) => a - b);
    const selCharSum = selChs.reduce((acc, n) => {
      const hit = (ov.toc || []).find((c) => c.rawChapterNum === n || c.chapterNo === n);
      return acc + (hit?.charCount || 0);
    }, 0);
    const selStarCnt = (ov.marks || []).filter(
      (m) => m.kind === "must_keep" && nvState.selectedForNextEp.has(Number(m.chapterNo))
    ).length;

    const characters = ov.characters || [];
    const activeChar = getActiveCharObj();

    container.innerHTML = `
      <div class="nv-reader-layout">
        <!-- 左栏：章节目录 + 选章开下集 -->
        <aside class="nv-toc-aside">
          <div class="nv-toc-hd">
            <div class="nv-toc-scopes">
              <button type="button" class="nv-scope-pill ${nvState.tocScope === "current" ? "active" : ""}" data-nv-scope="current">本集章</button>
              <button type="button" class="nv-scope-pill ${nvState.tocScope === "next" ? "active" : ""}" data-nv-scope="next">下集预读</button>
              <button type="button" class="nv-scope-pill ${nvState.tocScope === "marked" ? "active" : ""}" data-nv-scope="marked">⭐已标(${(ov.marks || []).length})</button>
              <button type="button" class="nv-scope-pill ${nvState.tocScope === "all" ? "active" : ""}" data-nv-scope="all">全书(${ov.totalChapters})</button>
            </div>
            <input id="nvTocFilterInput" class="nv-toc-filter" value="${esc(nvState.tocFilterText)}" placeholder="筛章号或章节名（如 7 / 封印）…" />
          </div>

          <div class="nv-toc-list" id="nvTocList">
            ${
              visibleToc.length
                ? visibleToc
                    .map((c) => {
                      const num = c.rawChapterNum || c.chapterNo;
                      const isAct = activeSet.has(num) || activeSet.has(c.chapterNo);
                      const isChk = nvState.selectedForNextEp.has(num);
                      return `<div class="nv-toc-item ${isAct ? "active" : ""} ${isChk ? "is-checked" : ""}" data-nv-toc-ch="${num}">
                        <input type="checkbox" class="nv-toc-chk" data-nv-chk-ch="${num}" ${isChk ? "checked" : ""} title="勾选章节，底部一键直发 AI 写下一集大纲" />
                        <div class="nv-toc-main">
                          <div class="nv-toc-title" title="${esc(c.title)}">${esc(c.title)}</div>
                          <div class="nv-toc-sub">
                            <span>${formatChars(c.charCount)}</span>
                            ${(c.episodes || []).map((ep) => `<span class="nv-tag nv-tag-ep">第${String(ep).padStart(2, "0")}集</span>`).join("")}
                            ${c.marks?.mustKeep ? `<span class="nv-tag nv-tag-star">⭐${c.marks.mustKeep}</span>` : ""}
                            ${c.marks && !c.marks.mustKeep && c.marks.total ? `<span class="nv-tag nv-tag-rule">注${c.marks.total}</span>` : ""}
                          </div>
                        </div>
                      </div>`;
                    })
                    .join("") +
                  (tocList.length > visibleToc.length
                    ? `<button type="button" class="btn btn-xs btn-ghost" id="nvTocLoadMoreBtn" style="margin:6px auto;">展开更多章节（剩余 ${tocList.length - visibleToc.length} 章）</button>`
                    : "")
                : `<div class="muted-note" style="padding:16px 8px;">当前筛选下暂无章节</div>`
            }
          </div>

          ${
            selChs.length
              ? `<div class="nv-select-bar">
                  <div class="nv-select-bar-info">已选 ${selChs.length} 章（第${selChs[0]}～${selChs[selChs.length - 1]}章）· ${formatChars(selCharSum)}${selStarCnt ? ` · ⭐${selStarCnt}` : ""}</div>
                  <div class="nv-select-bar-actions">
                    <button type="button" class="btn btn-xs btn-primary" id="nvDispatchNextEpBtn" style="flex:1;">🚀 直发 AI 写第${String(ov.nextEpNum).padStart(2, "0")}集</button>
                    <button type="button" class="btn btn-xs btn-ghost" id="nvClearSelBtn">清空</button>
                  </div>
                </div>`
              : `<div style="padding:6px 10px;border-top:1px solid var(--border);font-size:11px;color:var(--text-muted);">
                  💡 勾选左侧章节，可一键直发 AI 生成下一集大纲
                </div>`
          }
        </aside>

        <!-- 右侧：角色雷达 + 原著正文阅读与划重点 -->
        <div class="nv-reader-main">
          <div class="nv-reader-scroll" id="nvReaderScroll">
            ${
              characters.length
                ? `<div class="sb-char-strip" style="position:sticky;top:-12px;z-index:5;background:var(--bg-root,#0b0e14);padding:8px 0;border-bottom:1px solid var(--border);margin-bottom:4px;">
                    <span class="muted-xs">👥 角色视角高亮：</span>
                    <span class="sb-char-pill ${!nvState.filterChar ? "active" : ""}" data-nv-char="">全部</span>
                    ${characters
                      .map(
                        (c) =>
                          `<span class="sb-char-pill ${nvState.filterChar === c.name ? "active" : ""}" data-nv-char="${esc(c.name)}">${esc(c.name)}</span>`
                      )
                      .join("")}
                  </div>`
                : ""
            }
            ${activeChar ? buildNovelCharFocusHtml(activeChar, { showTrackBtn: false, showOnlyToggle: true }) : ""}

            ${
              nvState.loadedChapters.length
                ? nvState.loadedChapters.map((ch) => buildChapterCardHtml(ch, activeChar)).join("")
                : `<div class="nv-empty-state"><div class="muted-note">点击左侧任意章节开始阅读原著</div></div>`
            }

            ${
              nvState.loadedChapters.length
                ? buildPrevNextFooterHtml()
                : ""
            }
          </div>
        </div>
      </div>
    `;

    bindCharFocusBox(container);
    bindReaderEvents(container);
  }

  function buildChapterCardHtml(ch, activeChar) {
    const num = ch.rawChapterNum || ch.chapterNo;
    const markByPara = new Map();
    for (const m of ch.marks || []) {
      if (Number(m.paraIdx) >= 0) markByPara.set(Number(m.paraIdx), m);
    }

    const parasHtml = (ch.paragraphs || [])
      .map((p) => {
        const mark = markByPara.get(p.idx) || null;
        const charHit = activeChar ? matchCharInText(activeChar, p.text) : false;
        if (activeChar && nvState.charOnlyMode && !charHit) return "";
        const dimmed = activeChar && !charHit ? " is-dimmed" : "";
        const hlCls = charHit ? " is-char-hl" : "";
        const dlgCls = p.isDialogue ? " is-dialogue" : "";
        const markCls = mark ? ` mark-${mark.kind}` : "";
        const displayText = nvState.searchQuery
          ? highlightKeywordHtml(p.text, nvState.searchQuery)
          : esc(p.text);

        const markBanner = mark
          ? `<div class="nv-para-mark-banner">
              <span>${mark.kind === "must_keep" ? "⭐ 导演必保" : mark.kind === "trim" ? "✂️ 标记可略" : "💡 导演备注"}${mark.note ? `：${esc(mark.note)}` : ""}</span>
              <button type="button" class="nv-pt-btn" data-nv-del-mark="${esc(mark.id)}" style="margin-left:auto;">取消标记</button>
            </div>`
          : "";

        return `<div class="nv-para${dlgCls}${hlCls}${dimmed}${markCls}" data-nv-ch="${num}" data-nv-pidx="${p.idx}">
          <div class="nv-para-tools">
            <button type="button" class="nv-pt-btn ${mark?.kind === "must_keep" ? "active" : ""}" data-nv-mark="must_keep" title="标为必保名场面/原话，改编与审片自动提醒 AI 保住">⭐ 必保</button>
            <button type="button" class="nv-pt-btn ${mark?.kind === "trim" ? "active" : ""}" data-nv-mark="trim" title="标为注水/可略写段落">✂️ 可略</button>
            <button type="button" class="nv-pt-btn ${mark?.kind === "note" ? "active" : ""}" data-nv-mark="note" title="写一句导演改编备注">💡 备注</button>
            <button type="button" class="nv-pt-btn" data-nv-quote="1" title="引用这段原著到右侧导演改稿框 / 剪贴板">📌 引用给AI</button>
          </div>
          <div class="nv-para-text">${displayText}</div>
          ${markBanner}
        </div>`;
      })
      .join("");

    return `
      <article class="nv-chapter-card" data-nv-chapter-card="${num}">
        <header class="nv-chapter-hd">
          <div>
            <span class="nv-chapter-hd-title">${esc(ch.title)}</span>
            <span class="muted-xs" style="margin-left:8px;">${formatChars(ch.charCount)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            ${(ch.episodes || []).map((ep) => `<span class="nv-tag nv-tag-ep">✅ 第${String(ep).padStart(2, "0")}集</span>`).join("")}
            ${
              ch.episodes?.length
                ? `<button type="button" class="btn btn-xs btn-ghost" data-nv-compare-ep="${ch.episodes[0]}">⚖️ 对照第${String(ch.episodes[0]).padStart(2, "0")}集剧本</button>`
                : ""
            }
          </div>
        </header>
        <div class="nv-chapter-body">
          ${parasHtml || `<div class="muted-xs">本章无匹配当前筛选角色的段落</div>`}
        </div>
      </article>
    `;
  }

  function buildPrevNextFooterHtml() {
    const ov = nvState.overview;
    const nums = nvState.activeChapterNos;
    const first = nums[0] || 1;
    const last = nums[nums.length - 1] || first;
    return `
      <div style="max-width:880px;width:100%;margin:4px auto 0;display:flex;justify-content:space-between;align-items:center;gap:8px;">
        <button type="button" class="btn btn-xs btn-ghost" id="nvPrevChBtn" ${first <= 1 ? "disabled" : ""}>← 上一章（第${Math.max(1, first - 1)}章）</button>
        <span class="muted-xs">当前阅读：第 ${first}${last !== first ? `～${last}` : ""} 章 / 共 ${ov?.totalChapters || 0} 章</span>
        <button type="button" class="btn btn-xs btn-accent" id="nvNextChBtn" ${last >= (ov?.totalChapters || 1) ? "disabled" : ""}>下一章（第${Math.min(ov?.totalChapters || last, last + 1)}章） →</button>
      </div>
    `;
  }

  function bindReaderEvents(container) {
    container.querySelectorAll("[data-nv-scope]").forEach((btn) => {
      btn.onclick = () => {
        nvState.tocScope = btn.dataset.nvScope;
        nvState.tocRenderLimit = 80;
        renderMainView();
      };
    });

    const filterInp = document.getElementById("nvTocFilterInput");
    if (filterInp) {
      filterInp.oninput = () => {
        nvState.tocFilterText = filterInp.value;
        nvState.tocRenderLimit = 80;
        renderMainView();
        const nextInp = document.getElementById("nvTocFilterInput");
        if (nextInp) {
          nextInp.focus();
          nextInp.setSelectionRange(nextInp.value.length, nextInp.value.length);
        }
      };
    }

    container.querySelectorAll("[data-nv-chk-ch]").forEach((chk) => {
      chk.onclick = (e) => e.stopPropagation();
      chk.onchange = () => {
        const num = Number(chk.dataset.nvChkCh);
        if (chk.checked) nvState.selectedForNextEp.add(num);
        else nvState.selectedForNextEp.delete(num);
        renderMainView();
      };
    });

    container.querySelectorAll("[data-nv-toc-ch]").forEach((el) => {
      el.onclick = async (e) => {
        if (e.target.closest("input")) return;
        const num = Number(el.dataset.nvTocCh);
        await fetchChapters([num]);
        renderMainView();
        document.getElementById("nvReaderScroll")?.scrollTo({ top: 0, behavior: "smooth" });
      };
    });

    const loadMoreBtn = document.getElementById("nvTocLoadMoreBtn");
    if (loadMoreBtn) {
      loadMoreBtn.onclick = () => {
        nvState.tocRenderLimit += 100;
        renderMainView();
      };
    }

    const clearSelBtn = document.getElementById("nvClearSelBtn");
    if (clearSelBtn) {
      clearSelBtn.onclick = () => {
        nvState.selectedForNextEp.clear();
        renderMainView();
      };
    }

    const dispatchBtn = document.getElementById("nvDispatchNextEpBtn");
    if (dispatchBtn) {
      dispatchBtn.onclick = () => handleDispatchNextEpisode();
    }

    container.querySelectorAll("[data-nv-char]").forEach((el) => {
      el.onclick = () => {
        const next = el.dataset.nvChar || "";
        nvState.filterChar = nvState.filterChar === next ? "" : next;
        if (!nvState.filterChar) nvState.charOnlyMode = false;
        renderMainView();
      };
    });

    container.querySelectorAll("[data-nv-compare-ep]").forEach((btn) => {
      btn.onclick = () => openCompareForEpisode(Number(btn.dataset.nvCompareEp));
    });

    // Paragraph mark actions (⭐ / ✂️ / 💡 / 📌)
    container.querySelectorAll("[data-nv-mark]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const paraEl = btn.closest(".nv-para");
        const chNo = Number(paraEl.dataset.nvCh);
        const paraIdx = Number(paraEl.dataset.nvPidx);
        const kind = btn.dataset.nvMark;
        const chObj = nvState.loadedChapters.find((c) => (c.rawChapterNum || c.chapterNo) === chNo);
        const pObj = chObj?.paragraphs?.find((p) => p.idx === paraIdx);
        const existing = (chObj?.marks || []).find((m) => Number(m.paraIdx) === paraIdx);

        let note = existing?.note || "";
        if (kind === "note") {
          const input = window.prompt("写一句给 AI 的改编备注（例如：这里保留压迫感、改用特写表现）：", note);
          if (input === null) return;
          note = input.trim();
        } else if (existing && existing.kind === kind) {
          // Clicking same mark toggles it off
          await removeMarkById(existing.id);
          return;
        }

        await saveMark({
          chapterNo: chNo,
          chapterTitle: chObj?.title || `第${chNo}章`,
          paraIdx,
          quote: pObj?.text || "",
          kind,
          note,
        });
      };
    });

    container.querySelectorAll("[data-nv-del-mark]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        await removeMarkById(btn.dataset.nvDelMark);
      };
    });

    container.querySelectorAll("[data-nv-quote]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const paraEl = btn.closest(".nv-para");
        const chNo = Number(paraEl.dataset.nvCh);
        const paraIdx = Number(paraEl.dataset.nvPidx);
        const chObj = nvState.loadedChapters.find((c) => (c.rawChapterNum || c.chapterNo) === chNo);
        const pObj = chObj?.paragraphs?.find((p) => p.idx === paraIdx);
        const quote = `【原著第${chNo}章参考】「${String(pObj?.text || "").slice(0, 140)}」— 请按这段原著意境/台词调整：`;
        const dcInp = document.getElementById("dcInput");
        if (dcInp) {
          dcInp.value = dcInp.value.trim() ? `${dcInp.value.trim()}\n${quote}` : quote;
          dcInp.dispatchEvent(new Event("input"));
        }
        try {
          await navigator.clipboard.writeText(quote);
        } catch {}
        toast("📌 已将原著片段带入导演改稿框（并复制到剪贴板）");
      };
    });

    const prevBtn = document.getElementById("nvPrevChBtn");
    if (prevBtn) {
      prevBtn.onclick = async () => {
        const prev = Math.max(1, (nvState.activeChapterNos[0] || 1) - 1);
        await fetchChapters([prev]);
        renderMainView();
        document.getElementById("nvReaderScroll")?.scrollTo({ top: 0, behavior: "smooth" });
      };
    }
    const nextBtn = document.getElementById("nvNextChBtn");
    if (nextBtn) {
      nextBtn.onclick = async () => {
        const last = nvState.activeChapterNos[nvState.activeChapterNos.length - 1] || 1;
        const nxt = Math.min(nvState.overview?.totalChapters || last, last + 1);
        await fetchChapters([nxt]);
        renderMainView();
        document.getElementById("nvReaderScroll")?.scrollTo({ top: 0, behavior: "smooth" });
      };
    }
  }

  async function saveMark(payload) {
    try {
      const resp = await fetch(apiUrl("/api/novel/marks"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (data.ok) {
        if (nvState.overview) nvState.overview.marks = data.marks;
        await fetchOverview();
        await fetchChapters(nvState.activeChapterNos);
        renderMainView();
        toast(
          payload.kind === "must_keep"
            ? "⭐ 已标为必保名场面（对照与改稿自动生效）"
            : payload.kind === "trim"
              ? "✂️ 已标为可压缩段落"
              : "💡 已保存导演备注"
        );
      }
    } catch (err) {
      toast(`保存标记失败：${err.message || err}`);
    }
  }

  async function removeMarkById(id) {
    try {
      const resp = await fetch(apiUrl(`/api/novel/marks/${encodeURIComponent(id)}`), { method: "DELETE" });
      const data = await resp.json();
      if (data.ok) {
        await fetchOverview();
        await fetchChapters(nvState.activeChapterNos);
        renderMainView();
        toast("已取消原著标记");
      }
    } catch (err) {
      toast(`删除标记失败：${err.message || err}`);
    }
  }

  // =========================================================================
  // 视图 3：⚖️ 原著×剧本对照
  // =========================================================================
  function renderCompareView(container) {
    const ov = nvState.overview;
    if (!ov || !ov.mounted) return renderEmptyState(container);
    const ep = ov.currentEpisode || ov.episodes?.[0] || null;
    if (!ep) {
      container.innerHTML = `<div class="nv-empty-state">
        <div>当前工作区尚未生成 <code>02_拆段大纲/*.md</code>，请先在「📖 原著正文」选章生成第01集大纲后再来对照。</div>
      </div>`;
      return;
    }

    const guide = ep.dossierGuide || {};
    const epChSet = new Set(ep.chapters || []);
    const mustKeepMarks = (ov.marks || []).filter(
      (m) => m.kind === "must_keep" && epChSet.has(Number(m.chapterNo))
    );
    const fullScriptText = (ep.scriptSections || []).map((s) => `${s.summary} ${s.text}`).join("\n");

    // Auto-check whether director's ⭐ must-keep quote tokens appear in episode script
    const checkedStars = mustKeepMarks.map((m) => {
      const tokens = String(m.quote || "")
        .replace(/[“”"'《》【】（）()\s，。！？、：；…—\-]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 2)
        .slice(0, 6);
      const hit = tokens.some((w) => fullScriptText.includes(w));
      return { ...m, hit };
    });

    const epSelectorHtml =
      (ov.episodes || []).length > 1
        ? `<select id="nvCompareEpSelect" class="select select-xs">
            ${ov.episodes
              .map(
                (e) =>
                  `<option value="${e.epNum}" ${e.epNum === ep.epNum ? "selected" : ""}>第${String(e.epNum).padStart(2, "0")}集 · ${esc(e.title.slice(0, 18))}</option>`
              )
              .join("")}
          </select>`
        : `<span>第${String(ep.epNum).padStart(2, "0")}集</span>`;

    container.innerHTML = `
      <div class="nv-compare-layout">
        <!-- 顶部：改编取舍速报条 + ⭐必保自动核对 -->
        <div class="nv-compare-summary">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;">
              <span>⚖️ 改编取舍速报</span>
              ${epSelectorHtml}
              <span class="muted-xs">原著：${esc(ep.novelRangeText || `第${(ep.chapters || []).join("、")}章`)}</span>
            </div>
            <button type="button" class="btn btn-xs btn-ghost" id="nvToggleCmpSumBtn">${nvState.compareSummaryCollapsed ? "展开速报 ▾" : "收起速报 ▴"}</button>
          </div>
          ${
            nvState.compareSummaryCollapsed
              ? ""
              : `<div class="nv-compare-summary-grid">
                  <div class="nv-cmp-pill-box kept">
                    <strong style="color:#34d399;">✅ 已保留核心点</strong>
                    <div>${(guide.keptPoints || []).length ? guide.keptPoints.map((x) => `• ${esc(x)}`).join("<br/>") : esc(ep.oneLiner || "（可在原著情报卡中补充本集保留要点）")}</div>
                  </div>
                  <div class="nv-cmp-pill-box compressed">
                    <strong style="color:#60a5fa;">✂️ 压缩 / 对话外化处理</strong>
                    <div>${(guide.compressedPoints || []).length ? guide.compressedPoints.map((x) => `• ${esc(x)}`).join("<br/>") : "（点击「✨ AI 补全情报卡」自动提炼本集删改对比）"}</div>
                  </div>
                  <div class="nv-cmp-pill-box deferred">
                    <strong style="color:#fbbf24;">⏳ 留待后续 / ⭐导演必保核对 (${checkedStars.length})</strong>
                    <div>
                      ${(guide.deferredPoints || []).map((x) => `• [暂留] ${esc(x)}`).join("<br/>")}
                      ${
                        checkedStars.length
                          ? checkedStars
                              .map(
                                (m) =>
                                  `<div>${m.hit ? "✅" : "⚠️"} [第${m.chapterNo}章⭐] 「${esc(m.quote.slice(0, 38))}…」</div>`
                              )
                              .join("")
                          : !(guide.deferredPoints || []).length
                            ? "在「📖 原著正文」标 ⭐ 必保后，这里会自动核对剧本是否保住"
                            : ""
                      }
                    </div>
                  </div>
                </div>`
          }
        </div>

        <!-- 双栏对照：左原著 vs 右剧本 -->
        <div class="nv-compare-cols">
          <div class="nv-compare-pane">
            <div class="nv-compare-pane-hd">
              <span>📖 原著原文（${(ep.chapters || []).map((n) => `第${n}章`).join(" · ") || "未匹配章节"}）</span>
              <button type="button" class="btn btn-xs btn-ghost" id="nvCmpOpenReaderBtn">在正文模式细读 →</button>
            </div>
            <div class="nv-compare-scroll">
              ${
                nvState.loadedChapters.length
                  ? nvState.loadedChapters.map((ch) => buildChapterCardHtml(ch, null)).join("")
                  : `<div class="muted-note">正在加载本集对应的原著章节…</div>`
              }
            </div>
          </div>

          <div class="nv-compare-pane">
            <div class="nv-compare-pane-hd">
              <span>📜 本集改编大纲与分集剧本（${ep.scriptSections?.length || ep.outlineRows?.length || 0} 段）</span>
              <button type="button" class="btn btn-xs btn-accent" id="nvCmpGoScriptBoardBtn">去「② 剧本分镜」精修 →</button>
            </div>
            <div class="nv-compare-scroll">
              ${
                (ep.scriptSections?.length ? ep.scriptSections : ep.outlineRows || [])
                  .map(
                    (seg) => `<div class="sb-full-seg-card">
                      <div class="sb-full-seg-hd">
                        <div>
                          <strong style="color:#93c5fd;">${esc(seg.heading || `第${String(seg.segNum).padStart(2, "0")}段`)}</strong>
                          <span class="muted-xs" style="margin-left:6px;">${esc(seg.duration || "")}${seg.scene ? ` ｜ ${esc(seg.scene)}` : ""}</span>
                        </div>
                        <button type="button" class="btn btn-xs btn-ghost" data-nv-cmp-jump-seg="${seg.segNum}">去剧本分镜 →</button>
                      </div>
                      <div class="sb-full-seg-body" style="font-size:12.5px;line-height:1.7;">
                        ${seg.summary ? `<div class="muted-xs" style="margin-bottom:6px;">🎯 节拍：${esc(seg.summary)}</div>` : ""}
                        ${
                          seg.text
                            ? seg.text
                                .split(/\r?\n\s*\r?\n/)
                                .map((p) => p.trim())
                                .filter(Boolean)
                                .map((p) =>
                                  /[“"「]/.test(p)
                                    ? `<div class="script-dialogue-box">${esc(p)}</div>`
                                    : `<div class="script-line">${esc(p)}</div>`
                                )
                                .join("")
                            : ""
                        }
                      </div>
                    </div>`
                  )
                  .join("")
              }
            </div>
          </div>
        </div>
      </div>
    `;

    bindReaderEvents(container);

    const sel = document.getElementById("nvCompareEpSelect");
    if (sel) {
      sel.onchange = () => openCompareForEpisode(Number(sel.value));
    }
    const tog = document.getElementById("nvToggleCmpSumBtn");
    if (tog) {
      tog.onclick = () => {
        nvState.compareSummaryCollapsed = !nvState.compareSummaryCollapsed;
        renderMainView();
      };
    }
    const openReaderBtn = document.getElementById("nvCmpOpenReaderBtn");
    if (openReaderBtn) {
      openReaderBtn.onclick = () => openChaptersInReader(ep.chapters || [1], { scope: "current" });
    }
    const goSbBtn = document.getElementById("nvCmpGoScriptBoardBtn");
    if (goSbBtn) {
      goSbBtn.onclick = () => getCtx().switchPage?.("scriptboard");
    }
    container.querySelectorAll("[data-nv-cmp-jump-seg]").forEach((btn) => {
      btn.onclick = () => {
        const ctx = getCtx();
        const targetSeg = Number(btn.dataset.nvCmpJumpSeg);
        const docVids = ctx.getDocVideos?.() || [];
        const hit = docVids.find((v) => Number(v.segNum) === targetSeg);
        if (hit && ctx.selectSegment) ctx.selectSegment(hit.id);
        ctx.switchPage?.("scriptboard");
      };
    });
  }

  function renderMainView() {
    renderToolbar();
    renderSearchPanel();
    const host = document.getElementById("nvMainHost");
    if (!host) return;
    if (nvState.viewMode === "overview") renderOverviewView(host);
    else if (nvState.viewMode === "reader") renderReaderView(host);
    else if (nvState.viewMode === "compare") renderCompareView(host);
  }

  async function openChaptersInReader(chapterNos, { scope, highlightQuery } = {}) {
    nvState.viewMode = "reader";
    if (scope) nvState.tocScope = scope;
    if (highlightQuery !== undefined) nvState.searchQuery = highlightQuery;
    await fetchChapters(chapterNos);
    renderMainView();
    document.getElementById("nvReaderScroll")?.scrollTo({ top: 0 });
  }

  async function openCompareForEpisode(epNum) {
    if (!nvState.overview) await fetchOverview();
    const ep = (nvState.overview?.episodes || []).find((e) => Number(e.epNum) === Number(epNum));
    if (ep && nvState.overview) {
      nvState.overview.currentEpisode = ep;
      nvState.overview.activeEpNum = ep.epNum;
    }
    nvState.viewMode = "compare";
    const chs = ep?.chapters?.length ? ep.chapters : [1];
    await fetchChapters(chs);
    renderMainView();
  }

  async function handleDispatchNextEpisode() {
    const ov = nvState.overview;
    const chs = [...nvState.selectedForNextEp].sort((a, b) => a - b);
    if (!chs.length) return toast("请先勾选要改编的原著章节");
    const extraNote = window.prompt(
      `准备按第 ${chs[0]}～${chs[chs.length - 1]} 章生成第${String(ov?.nextEpNum || 1).padStart(2, "0")}集大纲（已自动带上你标的⭐必保/✂️略写标记）。\n可补充一句导演要求（直接回车跳过）：`,
      ""
    );
    if (extraNote === null) return;

    toast("🚀 正在打包章节范围与导演标记直发 Antigravity…");
    try {
      const resp = await fetch(apiUrl("/api/novel/dispatch-next-ep"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chapterNos: chs,
          nextEpNum: ov?.nextEpNum || 1,
          extraNote,
          autoDispatch: true,
        }),
      });
      const data = await resp.json();
      if (data.dispatched) {
        nvState.selectedForNextEp.clear();
        renderMainView();
        toast(`✅ 已直发 Antigravity 满血 Pro 专窗「${data.conversationTitle}」开写！`);
      } else {
        try {
          await navigator.clipboard.writeText(data.prompt || "");
        } catch {}
        toast(`📋 未直连 Antigravity（${data.dispatchError || ""}），指令已复制到剪贴板，Cmd+V 发送即可`);
      }
    } catch (err) {
      toast(`直发失败：${err.message || err}`);
    }
  }

  async function handleDispatchDossier() {
    const ov = nvState.overview;
    if (!ov || !ov.mounted) return toast("请先导入原著小说文件");
    const defaultFrom = Math.max(1, (ov.maxAdaptedChapter || 0) + 1);
    const defaultTo = Math.min(ov.totalChapters || 20, defaultFrom + 11);
    const rangeStr = window.prompt(
      `要让 AI 补全/续写哪一段章节的原著情报卡（世界观铁律 / 伏笔 / 人物关系 / 章节摘要）？\n输入起止章号，例如 1-15 或 ${defaultFrom}-${defaultTo}：`,
      `${defaultFrom}-${defaultTo}`
    );
    if (!rangeStr) return;
    const m = rangeStr.match(/(\d+)\s*[-~～,，到至]\s*(\d+)/) || rangeStr.match(/(\d+)/);
    const fromChapter = m ? Number(m[1]) : defaultFrom;
    const toChapter = m && m[2] ? Number(m[2]) : Math.min(ov.totalChapters, fromChapter + 11);

    toast(`✨ 正在直发 AI 分析第 ${fromChapter}～${toChapter} 章情报卡…`);
    try {
      const resp = await fetch(apiUrl("/api/novel/dispatch-dossier"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromChapter, toChapter, autoDispatch: true }),
      });
      const data = await resp.json();
      if (data.dispatched) {
        toast(`✅ 已直发 Antigravity 专窗「${data.conversationTitle}」，生成完点刷新即可看到！`);
      } else {
        try {
          await navigator.clipboard.writeText(data.prompt || "");
        } catch {}
        toast("📋 生成情报卡指令已复制到剪贴板，粘到 Antigravity 发送即可");
      }
    } catch (err) {
      toast(`发送失败：${err.message || err}`);
    }
  }

  async function handleUploadFile(file) {
    if (!file) return;
    toast(`正在导入并建立章节索引：${file.name}…`);
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const res = String(reader.result || "");
        const base64 = res.includes(",") ? res.split(",")[1] : "";
        const resp = await fetch(apiUrl("/api/novel/upload"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename: file.name, contentBase64: base64 }),
        });
        const data = await resp.json();
        if (data.ok) {
          await fetchOverview({ forceReindex: true });
          renderMainView();
          toast(`✅ 已导入《${file.name}》，索引共 ${data.index?.totalChapters || 0} 章`);
        } else {
          toast(`导入失败：${data.error || "未知错误"}`);
        }
      } catch (err) {
        toast(`导入失败：${err.message || err}`);
      }
    };
    reader.readAsDataURL(file);
  }

  function bindToolbarOnce() {
    if (nvState.initialized) return;
    nvState.initialized = true;

    document.querySelectorAll("[data-nvview]").forEach((btn) => {
      btn.onclick = async () => {
        const nextMode = btn.dataset.nvview;
        nvState.viewMode = nextMode;
        if (nextMode === "reader" && !nvState.loadedChapters.length) {
          const chs = nvState.overview?.currentEpisode?.chapters?.length
            ? nvState.overview.currentEpisode.chapters
            : [1];
          await fetchChapters(chs);
        } else if (nextMode === "compare") {
          const ep = nvState.overview?.currentEpisode || nvState.overview?.episodes?.[0];
          const chs = ep?.chapters?.length ? ep.chapters : [1];
          await fetchChapters(chs);
        }
        renderMainView();
      };
    });

    const searchInp = document.getElementById("nvSearchInput");
    const searchBtn = document.getElementById("nvSearchBtn");
    if (searchBtn && searchInp) {
      searchBtn.onclick = () => runSearch(searchInp.value);
      searchInp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          runSearch(searchInp.value);
        }
      });
    }

    const uploadInp = document.getElementById("nvUploadInput");
    const uploadBtn = document.getElementById("nvUploadBtn");
    if (uploadBtn && uploadInp) {
      uploadBtn.onclick = () => uploadInp.click();
      uploadInp.onchange = () => {
        const f = uploadInp.files?.[0];
        if (f) handleUploadFile(f);
        uploadInp.value = "";
      };
    }

    const dossierBtn = document.getElementById("nvGenDossierBtn");
    if (dossierBtn) dossierBtn.onclick = () => handleDispatchDossier();

    const reindexBtn = document.getElementById("nvReindexBtn");
    if (reindexBtn) {
      reindexBtn.onclick = async () => {
        toast("🔄 正在重新扫描原著章节与剧集大纲…");
        await fetchOverview({ forceReindex: true });
        if (nvState.activeChapterNos.length) await fetchChapters(nvState.activeChapterNos);
        renderMainView();
        toast("✅ 原著索引与情报卡已刷新");
      };
    }
  }

  async function activate({ forceRefresh = false } = {}) {
    bindToolbarOnce();
    const curDoc = document.getElementById("docSelect")?.value || "";
    if (!nvState.overview || forceRefresh || curDoc !== nvState.lastDocName) {
      await fetchOverview();
      if (nvState.viewMode === "compare") {
        const chs = nvState.overview?.currentEpisode?.chapters?.length
          ? nvState.overview.currentEpisode.chapters
          : [1];
        await fetchChapters(chs);
      } else if (nvState.viewMode === "reader" && !nvState.loadedChapters.length) {
        const chs = nvState.overview?.currentEpisode?.chapters?.length
          ? nvState.overview.currentEpisode.chapters
          : [1];
        await fetchChapters(chs);
      }
    }
    renderMainView();
  }

  window.NovelStudio = {
    activate,
    refresh: () => activate({ forceRefresh: true }),
    openChapter: (chNo) => openChaptersInReader([Number(chNo)], { scope: "all" }),
    openCompare: (epNum) => openCompareForEpisode(epNum),
    openOverview: () => {
      nvState.viewMode = "overview";
      renderMainView();
    },
  };
})();
