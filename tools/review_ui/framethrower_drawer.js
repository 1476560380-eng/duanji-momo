/**
 * FrameThrower 摄影参考库折叠抽屉（审片台独立模块化插件）
 * - 平时折叠在顶栏「参考库」按钮，不占审片主视野；
 * - 全部缩略图永久缓存到本地 05_审片复盘/refs/framethrower/，重复查看 0 积分；
 * - 禁用 full (5分) / large (2分) 原图下载；仅支持免费缩略图、按需 Depth 深度图(2分) 与动画5帧连镜(5分)；
 * - 一键绑定写入 bindings.json + active_marks.json，AI 直接读取用于改分镜或出图。
 */
(function initFrameThrowerDrawer() {
  const FT_PRESETS = {
    film: [
      { label: "神殿王座封面", q: "epic dark throne room god rays dramatic wide shot" },
      { label: "逆光剪影压迫", q: "dramatic backlit silhouette low angle rim light" },
      { label: "赛博霓虹雨夜", q: "cyberpunk neon rain night wet street reflections" },
      { label: "悬崖云海孤影", q: "lone figure cliff overlooking vast clouds epic scale" },
      { label: "红黑对峙特写", q: "red dark lighting tense confrontation close up" },
    ],
    animation: [
      { label: "挥剑斩击动作", q: "dynamic sword slash action impact sparks" },
      { label: "高速空中追逐", q: "aerial combat speed lines dynamic perspective" },
      { label: "能量爆发仰拍", q: "glowing energy burst dramatic low angle anime" },
      { label: "风吹衣袂特写", q: "wind blowing cloak dramatic close up silhouette" },
    ],
    commercial: [
      { label: "光影慢镜转场", q: "dramatic light transition slow motion particle" },
      { label: "高速微距质感", q: "macro liquid gold metallic dark studio lighting" },
      { label: "俯冲镜头运动", q: "dynamic camera sweep urban night neon" },
    ],
  };

  const LIB_META = {
    film: { label: "🎬 电影库", cost: 2 },
    animation: { label: "⚡ 动画打斗库", cost: 4 },
    commercial: { label: "📺 广告镜头库", cost: 2 },
  };

  const ftState = {
    open: false,
    activeTab: "search", // search | bindings | cache
    library: "film",
    query: "",
    colorHex: "",
    loading: false,
    creditsRemaining: null,
    results: [],
    lastMeta: null,
    cachedQueries: [],
    bindings: [],
    activeSequence: null,
    activeDepthPreview: null,
    lightboxItem: null,
  };

  function esc(str) {
    return String(str ?? "")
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
    if (typeof window.showToast === "function") {
      window.showToast(msg);
    } else {
      console.log("[FrameThrower]", msg);
    }
  }

  function getActiveContext() {
    const dramaSelect = document.getElementById("dramaSelect");
    const docSelect = document.getElementById("docSelect");
    const activeSegBtn = document.querySelector("#segmentBar .seg-pill.active, #segmentBar button.active");
    const dramaId = dramaSelect?.value || "";
    const docName = docSelect?.value || "";
    const segLabel = activeSegBtn ? activeSegBtn.textContent.trim().replace(/\s+/g, " ") : "全剧 / 封面参考";
    const videoId = activeSegBtn?.dataset?.videoId || activeSegBtn?.dataset?.id || "";
    return { dramaId, docName, videoId, segLabel };
  }

  function ensureDom() {
    if (document.getElementById("ftDrawer")) return;

    const backdrop = document.createElement("div");
    backdrop.id = "ftBackdrop";
    backdrop.className = "ft-backdrop";
    backdrop.addEventListener("click", () => toggleDrawer(false));

    const drawer = document.createElement("aside");
    drawer.id = "ftDrawer";
    drawer.className = "ft-drawer";
    drawer.innerHTML = `
      <div class="ft-hd">
        <div class="ft-hd-title">
          <span>🎞️ FrameThrower 摄影参考库</span>
          <span id="ftCreditPill" class="ft-credit-pill">积分 --</span>
        </div>
        <button id="ftCloseBtn" class="btn btn-xs btn-ghost" title="关闭抽屉 (Esc)">✕ 关闭</button>
      </div>
      <div class="ft-guard-bar">
        <span>🛡️ 左开不挡聊天 · 直接把卡片拖到右边聊天框或已发气泡上</span>
        <span id="ftCacheCountLabel">缓存 0</span>
      </div>
      <div class="ft-tabs">
        <button class="ft-tab active" data-tab="search">🔍 检索参考</button>
        <button class="ft-tab" data-tab="bindings">📌 已绑定 (<span id="ftBindTabCount">0</span>)</button>
        <button class="ft-tab" data-tab="cache">🗂️ 缓存历史 (<span id="ftCacheTabCount">0</span>)</button>
      </div>
      <div id="ftBody" class="ft-body"></div>
    `;

    const lightbox = document.createElement("div");
    lightbox.id = "ftLightbox";
    lightbox.className = "ft-lightbox hidden";
    lightbox.addEventListener("click", (e) => {
      if (e.target === lightbox) closeLightbox();
    });

    document.body.appendChild(backdrop);
    document.body.appendChild(drawer);
    document.body.appendChild(lightbox);

    drawer.querySelector("#ftCloseBtn").addEventListener("click", () => toggleDrawer(false));
    drawer.querySelectorAll(".ft-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        ftState.activeTab = btn.dataset.tab;
        drawer.querySelectorAll(".ft-tab").forEach((b) => b.classList.toggle("active", b === btn));
        renderBody();
      });
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!lightbox.classList.contains("hidden")) {
          closeLightbox();
        } else if (ftState.open) {
          toggleDrawer(false);
        }
      }
    });
  }

  function updateHeaderBadges() {
    const pill = document.getElementById("ftCreditPill");
    if (pill) {
      pill.textContent =
        ftState.creditsRemaining !== null && ftState.creditsRemaining !== undefined
          ? `剩余 ${ftState.creditsRemaining} 积分`
          : "未同步积分";
    }
    const bindCnt = document.getElementById("ftBindTabCount");
    if (bindCnt) bindCnt.textContent = String(ftState.bindings.length);
    const cacheCnt = document.getElementById("ftCacheTabCount");
    if (cacheCnt) cacheCnt.textContent = String(ftState.cachedQueries.length);
    const dot = document.getElementById("ftTriggerDot");
    if (dot) dot.classList.toggle("hidden", ftState.bindings.length === 0);
  }

  async function refreshStatus() {
    try {
      const r = await fetch(withWs("/api/framethrower/status")).then((res) => res.json());
      if (!r?.ok) return;
      ftState.creditsRemaining = r.creditsRemaining;
      ftState.cachedQueries = r.cachedQueries || [];
      ftState.bindings = r.bindings || [];
      const cacheLbl = document.getElementById("ftCacheCountLabel");
      if (cacheLbl && r.cacheStats) {
        cacheLbl.textContent = `本地图 ${r.cacheStats.thumbs} · Depth ${r.cacheStats.depthMaps}`;
      }
      // 若当前未搜过但已有本地缓存，直接默认展示最近一次缓存（0 积分秒开！）
      if (!ftState.results.length && ftState.cachedQueries.length) {
        const latest = ftState.cachedQueries[0];
        ftState.results = latest.items || [];
        ftState.query = latest.query || "";
        ftState.library = latest.library || "film";
        ftState.lastMeta = { cached: true, creditsCharged: 0, query: latest.query, total: ftState.results.length };
      }
      updateHeaderBadges();
      renderBody();
    } catch (err) {
      toast("加载 FrameThrower 状态失败：" + (err?.message || err));
    }
  }

  async function runSearch({ mode = "text", q = "", hex = "", frameId = "", refresh = false } = {}) {
    if (ftState.loading) return;
    ftState.loading = true;
    ftState.activeSequence = null;
    ftState.activeDepthPreview = null;
    renderBody();
    try {
      const resp = await fetch(withWs("/api/framethrower/search"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          library: ftState.library,
          mode,
          q: q || ftState.query,
          hex,
          frameId,
          limit: 24,
          refresh,
        }),
      });
      const data = await resp.json();
      if (!data?.ok) throw new Error(data?.error || "搜索失败");
      ftState.results = data.items || [];
      if (data.creditsRemaining !== null && data.creditsRemaining !== undefined) {
        ftState.creditsRemaining = data.creditsRemaining;
      }
      ftState.lastMeta = {
        cached: Boolean(data.cached),
        creditsCharged: data.creditsCharged ?? 0,
        query: data.query || q || hex || frameId,
        total: ftState.results.length,
      };
      toast(
        data.cached
          ? `命中本地缓存（0 积分），共 ${ftState.results.length} 张`
          : `检索完成（-${data.creditsCharged} 积分，余 ${data.creditsRemaining ?? "--"}），已永久缓存 ${ftState.results.length} 张`
      );
      await refreshStatusLite();
    } catch (err) {
      toast("FrameThrower 检索失败：" + (err?.message || err));
    } finally {
      ftState.loading = false;
      updateHeaderBadges();
      renderBody();
    }
  }

  async function refreshStatusLite() {
    try {
      const r = await fetch(withWs("/api/framethrower/status")).then((res) => res.json());
      if (r?.ok) {
        ftState.creditsRemaining = r.creditsRemaining;
        ftState.cachedQueries = r.cachedQueries || [];
        ftState.bindings = r.bindings || [];
        const cacheLbl = document.getElementById("ftCacheCountLabel");
        if (cacheLbl && r.cacheStats) {
          cacheLbl.textContent = `本地图 ${r.cacheStats.thumbs} · Depth ${r.cacheStats.depthMaps}`;
        }
      }
    } catch {}
  }

  async function requestDepth(item) {
    if (ftState.loading) return;
    if (!item.localDepthUrl) {
      const ok = window.confirm(`确认为《${item.title}》提取黑白 Depth 深度图？\n将消耗 2 积分（提取后永久缓存在本地，后续免费复用）。`);
      if (!ok) return;
    }
    ftState.loading = true;
    renderBody();
    try {
      const data = await fetch(withWs("/api/framethrower/depth"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ frameId: item.id }),
      }).then((r) => r.json());
      if (!data?.ok) throw new Error(data?.error || "Depth 提取失败");
      item.localDepthUrl = data.localDepthUrl;
      item.localDepthAbsPath = data.absPath;
      if (data.creditsRemaining !== null && data.creditsRemaining !== undefined) {
        ftState.creditsRemaining = data.creditsRemaining;
      }
      ftState.activeDepthPreview = { item, depthUrl: data.localDepthUrl };
      toast(data.cached ? "已从本地缓存打开 Depth 深度图（0 积分）" : `Depth 深度图已缓存（-${data.creditsCharged} 积分）`);
      await refreshStatusLite();
    } catch (err) {
      toast("Depth 深度图失败：" + (err?.message || err));
    } finally {
      ftState.loading = false;
      updateHeaderBadges();
      renderBody();
    }
  }

  async function requestSequence(item, withClips = false) {
    if (ftState.loading) return;
    const costTip = withClips ? "5 帧连镜 + 1 条连续 MP4 短片（约 6 积分）" : "前后共 5 帧静态连镜（5 积分，不拉 MP4）";
    const ok = window.confirm(`确认为《${item.title}》拉取 ${costTip}？\n提取后永久缓存到本地。`);
    if (!ok) return;
    ftState.loading = true;
    renderBody();
    try {
      const data = await fetch(withWs("/api/framethrower/sequence"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ frameId: item.id, before: 2, after: 2, clips: withClips }),
      }).then((r) => r.json());
      if (!data?.ok) throw new Error(data?.error || "连镜提取失败");
      if (data.creditsRemaining !== null && data.creditsRemaining !== undefined) {
        ftState.creditsRemaining = data.creditsRemaining;
      }
      ftState.activeSequence = {
        sourceItem: item,
        frames: data.frames || [],
        runUrl: data.localRunUrl || data.runUrl || "",
        withClips,
      };
      toast(data.cached ? "已命中本地连镜缓存（0 积分）" : `已拉取 ${(data.frames || []).length} 帧连镜（-${data.creditsCharged} 积分）`);
      await refreshStatusLite();
    } catch (err) {
      toast("动画连镜失败：" + (err?.message || err));
    } finally {
      ftState.loading = false;
      updateHeaderBadges();
      renderBody();
    }
  }

  async function bindFrame(item, extraSequence = null) {
    const ctx = getActiveContext();
    const note =
      typeof window.uiPrompt === "function"
        ? await window.uiPrompt(`绑定到「${ctx.segLabel}」· 写一句想借用的点（留空默认构图+布光）`, "借用构图与主光角度，角色和服化道按本剧原设定")
        : "";
    if (note === null) return;
    try {
      const framePayload = {
        ...item,
        sequenceThumbs: extraSequence ? extraSequence.frames.map((f) => f.localThumbUrl).filter(Boolean) : [],
        localRunUrl: extraSequence?.runUrl || "",
      };
      const data = await fetch(withWs("/api/framethrower/bind"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dramaId: ctx.dramaId,
          docName: ctx.docName,
          videoId: ctx.videoId,
          segLabel: ctx.segLabel,
          usage: item.localDepthUrl ? "封面/主场景构图+Depth骨架" : extraSequence ? "打斗/调度连镜参考" : "构图与布光参考",
          note: note || "构图与布光参考",
          frame: framePayload,
        }),
      }).then((r) => r.json());
      if (!data?.ok) throw new Error(data?.error || "绑定失败");
      ftState.bindings = data.bindings || [];
      updateHeaderBadges();
      toast(`已绑定《${item.title}》到 ${ctx.segLabel}，并同步至 active_marks.json`);
      renderBody();
    } catch (err) {
      toast("绑定失败：" + (err?.message || err));
    }
  }

  async function removeBinding(bindId) {
    try {
      const data = await fetch(withWs(`/api/framethrower/bindings/${encodeURIComponent(bindId)}`), { method: "DELETE" }).then((r) => r.json());
      if (data?.ok) {
        ftState.bindings = data.bindings || [];
        updateHeaderBadges();
        renderBody();
        toast("已移除参考绑定");
      }
    } catch (err) {
      toast("移除失败：" + (err?.message || err));
    }
  }

  function copyPromptSkeleton(binding) {
    const f = binding.frame || {};
    const lines = [
      `【FrameThrower 参考骨架（严禁照搬原片人物与服装，仅借构图/光影/机位）】`,
      `- 绑定位置：${binding.segLabel || "全剧/封面"}`,
      `- 导演备注：${binding.note || binding.usage || "构图与布光参考"}`,
      `- 参考出处：${f.title || ""} ${f.year ? `(${f.year})` : ""} [ID:${f.id || ""}]`,
      f.craftTags?.length ? `- 摄影参数：${f.craftTags.join(" / ")}` : "",
      f.palette?.length ? `- 精确色板：${f.palette.join(", ")}` : "",
      f.description ? `- 画面骨架：${f.description}` : "",
      f.localThumbAbsPath ? `- 本地参考缩略图：${f.localThumbAbsPath}` : "",
      f.localDepthAbsPath ? `- 本地 Depth 深度图：${f.localDepthAbsPath}` : "",
    ].filter(Boolean);
    navigator.clipboard?.writeText(lines.join("\n"));
    toast("已复制参考骨架，可直接粘贴到对话窗口让我改分镜或出图");
  }

  function openLightbox(item) {
    const lb = document.getElementById("ftLightbox");
    if (!lb) return;
    const imgUrl = withWs(item.localThumbUrl) || item.remoteThumbUrl;
    lb.innerHTML = `
      <div class="ft-lightbox-card">
        <img src="${esc(imgUrl)}" alt="${esc(item.title)}" />
        <div class="ft-lightbox-ft">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <strong style="font-size:14px;">${esc(item.title)} ${item.year ? `(${esc(item.year)})` : ""}</strong>
            <button id="ftLbClose" class="btn btn-xs btn-ghost">✕ 关闭</button>
          </div>
          ${item.description ? `<div style="font-size:12px;color:var(--text-dim);line-height:1.5;">${esc(item.description)}</div>` : ""}
          <div class="ft-tags">${(item.craftTags || []).map((t) => `<span class="ft-tag">${esc(t)}</span>`).join("")}</div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div class="ft-palette">
              ${(item.palette || []).map((hex) => `<span class="ft-swatch" style="background:${esc(hex)}" title="点击复制 ${esc(hex)}" data-copy-hex="${esc(hex)}"></span>`).join("")}
              <span style="font-size:11px;color:var(--text-muted);">${esc((item.palette || []).join(" "))}</span>
            </div>
            <div style="display:flex;gap:6px;">
              <button id="ftLbBind" class="btn btn-xs btn-primary">📌 绑定当前段 (0分)</button>
              ${item.supportsDepth ? `<button id="ftLbDepth" class="btn btn-xs btn-accent">${item.localDepthUrl ? "🗺️ 查看已缓存 Depth (0分)" : "🗺️ 提取 Depth 深度图 (2分)"}</button>` : ""}
            </div>
          </div>
        </div>
      </div>
    `;
    lb.classList.remove("hidden");
    lb.querySelector("#ftLbClose")?.addEventListener("click", closeLightbox);
    lb.querySelector("#ftLbBind")?.addEventListener("click", () => {
      closeLightbox();
      bindFrame(item);
    });
    lb.querySelector("#ftLbDepth")?.addEventListener("click", () => {
      closeLightbox();
      requestDepth(item);
    });
    lb.querySelectorAll("[data-copy-hex]").forEach((sw) => {
      sw.addEventListener("click", () => {
        navigator.clipboard?.writeText(sw.dataset.copyHex);
        toast(`已复制色值 ${sw.dataset.copyHex}`);
      });
    });
  }

  function closeLightbox() {
    document.getElementById("ftLightbox")?.classList.add("hidden");
  }

  function renderSearchTab(container) {
    const libInfo = LIB_META[ftState.library] || LIB_META.film;
    const presets = FT_PRESETS[ftState.library] || [];
    const ctx = getActiveContext();

    let html = `
      <div class="ft-lib-row">
        ${Object.entries(LIB_META)
          .map(
            ([k, m]) => `
            <button class="ft-lib-btn ${ftState.library === k ? "active" : ""}" data-lib="${k}">
              <span>${m.label}</span>
              <span class="ft-price-tag">${m.cost}分</span>
            </button>`
          )
          .join("")}
      </div>

      <div class="ft-search-row">
        <input id="ftQueryInput" class="ft-input" value="${esc(ftState.query)}" placeholder="输入英文摄影关键词（例：dark throne room god rays low angle）" />
        <button id="ftSearchBtn" class="btn btn-sm btn-primary" ${ftState.loading ? "disabled" : ""}>
          ${ftState.loading ? "检索中…" : `搜 24 张 (${libInfo.cost}分)`}
        </button>
      </div>

      <div class="ft-presets">
        <span style="font-size:11px;color:var(--text-muted);">快捷词：</span>
        ${presets.map((p) => `<button class="ft-preset-chip" data-preset-q="${esc(p.q)}">${esc(p.label)}</button>`).join("")}
      </div>
    `;

    if (ftState.library === "film") {
      html += `
        <div style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--text-dim);">
          <span>🎨 按主色调搜 (2分)：</span>
          <input id="ftColorInput" type="color" value="${esc(ftState.colorHex || "#1b2845")}" style="width:28px;height:22px;border:none;background:none;cursor:pointer;" />
          <input id="ftHexText" class="ft-input" style="max-width:110px;padding:4px 7px;font-size:11.5px;" value="${esc(ftState.colorHex || "#1B2845")}" />
          <button id="ftColorSearchBtn" class="btn btn-xs btn-ghost" ${ftState.loading ? "disabled" : ""}>搜同色板 (2分)</button>
          <span style="margin-left:auto;font-size:11px;color:var(--text-muted);">当前绑定目标：${esc(ctx.segLabel)}</span>
        </div>
      `;
    }

    if (ftState.activeDepthPreview) {
      const { item, depthUrl } = ftState.activeDepthPreview;
      html += `
        <div class="ft-depth-preview">
          <div>
            <div style="font-size:11px;color:var(--text-dim);margin-bottom:4px;">原参考构图（免费缩略图）</div>
            <img src="${esc(withWs(item.localThumbUrl) || item.remoteThumbUrl)}" />
          </div>
          <div>
            <div style="font-size:11px;color:var(--green);margin-bottom:4px;display:flex;justify-content:space-between;">
              <span>🗺️ Depth 黑白深度骨架（已永久缓存）</span>
              <button id="ftCloseDepthBtn" class="btn btn-xs btn-ghost" style="padding:0 5px;">✕</button>
            </div>
            <img src="${esc(withWs(depthUrl))}" />
          </div>
        </div>
      `;
    }

    if (ftState.activeSequence) {
      const seq = ftState.activeSequence;
      html += `
        <div class="ft-seq-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
            <strong style="font-size:12px;">🎞️ 《${esc(seq.sourceItem.title)}》5 帧连镜分镜条</strong>
            <div style="display:flex;gap:5px;">
              ${!seq.runUrl ? `<button id="ftLoadSeqClipBtn" class="btn btn-xs btn-accent">▶ 按需加载 MP4 短片 (+1分)</button>` : ""}
              <button id="ftBindSeqBtn" class="btn btn-xs btn-primary">📌 整组绑定当前段</button>
              <button id="ftCloseSeqBtn" class="btn btn-xs btn-ghost">✕</button>
            </div>
          </div>
          <div class="ft-seq-strip">
            ${seq.frames.map((f, i) => `<img src="${esc(withWs(f.localThumbUrl) || f.remoteThumbUrl)}" title="第 ${i + 1} 帧" />`).join("")}
          </div>
          ${seq.runUrl ? `<video class="ft-seq-video" src="${esc(withWs(seq.runUrl))}" controls loop muted playsinline></video>` : `<div style="font-size:11px;color:var(--text-dim);">当前为省分纯静态连镜模式（0 视频扣费）；需要看动态运镜再点右上「加载 MP4 短片」。</div>`}
        </div>
      `;
    }

    if (ftState.lastMeta) {
      html += `
        <div class="ft-meta-bar">
          <span>关键词：<strong>${esc(ftState.lastMeta.query)}</strong>（${ftState.lastMeta.total} 张）</span>
          <span class="${ftState.lastMeta.cached ? "ft-cache-hit" : ""}">
            ${ftState.lastMeta.cached ? "⚡ 本地缓存命中 · 0 积分" : `本次消耗 -${ftState.lastMeta.creditsCharged} 积分 · 已自动缓存`}
          </span>
        </div>
      `;
    }

    if (!ftState.results.length) {
      html += `
        <div class="ft-empty">
          点上方一个「快捷词」或输入英文关键词开始检索。<br/>
          所有搜出的缩略图会自动存入当前项目 <code>05_审片复盘/refs/framethrower/</code>，<br/>
          后续回看与复用<strong>全部 0 积分、永不过期</strong>。
        </div>
      `;
    } else {
      html += `<div class="ft-grid">`;
      ftState.results.forEach((item, idx) => {
        const imgUrl = withWs(item.localThumbUrl) || item.remoteThumbUrl;
        html += `
          <div class="ft-card" draggable="true" data-idx="${idx}" title="按住可直接拖到右侧导演聊天框或已发气泡上">
            <div class="ft-card-media" data-zoom="${idx}">
              <img src="${esc(imgUrl)}" loading="lazy" alt="${esc(item.title)}" draggable="false" />
              <span class="ft-card-badge">#${idx + 1}${item.year ? ` · ${esc(item.year)}` : ""}</span>
              ${item.localDepthUrl ? `<span class="ft-depth-badge">✓ Depth</span>` : ""}
            </div>
            <div class="ft-card-body">
              <div class="ft-card-title" title="${esc(item.title)}">${esc(item.title)}</div>
              ${item.description ? `<div class="ft-card-sub">${esc(item.description)}</div>` : ""}
              ${item.craftTags?.length ? `<div class="ft-tags">${item.craftTags.slice(0, 4).map((t) => `<span class="ft-tag">${esc(t)}</span>`).join("")}</div>` : ""}
              ${
                item.palette?.length
                  ? `<div class="ft-palette">${item.palette.map((hex) => `<span class="ft-swatch" style="background:${esc(hex)}" title="复制色值 ${esc(hex)}" data-hex="${esc(hex)}"></span>`).join("")}</div>`
                  : ""
              }
              <div class="ft-card-actions">
                <button class="btn btn-xs btn-primary" data-act="chat" data-idx="${idx}" title="扔进右侧聊天框，自动预选3秒智能胶囊">💬 扔进聊天</button>
                ${
                  item.supportsDepth
                    ? `<button class="btn btn-xs btn-ghost" data-act="depth" data-idx="${idx}">${item.localDepthUrl ? "🗺️ 看Depth(0分)" : "🗺️ Depth(2分)"}</button>`
                    : ""
                }
                ${
                  item.supportsSequence
                    ? `<button class="btn btn-xs btn-accent" data-act="seq" data-idx="${idx}">🎞️ 5帧连镜(5分)</button>`
                    : ""
                }
                <button class="btn btn-xs btn-ghost" data-act="similar" data-idx="${idx}" title="找相似构图 (2分)">相似(2分)</button>
              </div>
            </div>
          </div>
        `;
      });
      html += `</div>`;
    }

    container.innerHTML = html;

    // Bind events
    container.querySelectorAll(".ft-lib-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        ftState.library = btn.dataset.lib;
        renderBody();
      });
    });
    const qInput = container.querySelector("#ftQueryInput");
    qInput?.addEventListener("input", (e) => {
      ftState.query = e.target.value;
    });
    qInput?.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") runSearch({ mode: "text", q: qInput.value });
    });
    container.querySelector("#ftSearchBtn")?.addEventListener("click", () => {
      runSearch({ mode: "text", q: qInput?.value || "" });
    });
    container.querySelectorAll(".ft-preset-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        ftState.query = chip.dataset.presetQ;
        if (qInput) qInput.value = ftState.query;
        runSearch({ mode: "text", q: ftState.query });
      });
    });
    const colorPicker = container.querySelector("#ftColorInput");
    const hexText = container.querySelector("#ftHexText");
    colorPicker?.addEventListener("input", () => {
      ftState.colorHex = colorPicker.value.toUpperCase();
      if (hexText) hexText.value = ftState.colorHex;
    });
    hexText?.addEventListener("input", () => {
      ftState.colorHex = hexText.value.trim();
    });
    container.querySelector("#ftColorSearchBtn")?.addEventListener("click", () => {
      runSearch({ mode: "color", hex: hexText?.value || colorPicker?.value || "#1B2845" });
    });

    container.querySelector("#ftCloseDepthBtn")?.addEventListener("click", () => {
      ftState.activeDepthPreview = null;
      renderBody();
    });
    container.querySelector("#ftCloseSeqBtn")?.addEventListener("click", () => {
      ftState.activeSequence = null;
      renderBody();
    });
    container.querySelector("#ftLoadSeqClipBtn")?.addEventListener("click", () => {
      if (ftState.activeSequence?.sourceItem) requestSequence(ftState.activeSequence.sourceItem, true);
    });
    container.querySelector("#ftBindSeqBtn")?.addEventListener("click", () => {
      if (ftState.activeSequence?.sourceItem) {
        const seqPayload = {
          ...ftState.activeSequence.sourceItem,
          isSequence: true,
          sequenceThumbs: ftState.activeSequence.frames.map((f) => f.localThumbUrl).filter(Boolean),
          localRunUrl: ftState.activeSequence.runUrl || "",
        };
        if (window.DirectorChat?.attachReference) {
          window.DirectorChat.attachReference(seqPayload);
        } else {
          bindFrame(ftState.activeSequence.sourceItem, ftState.activeSequence);
        }
      }
    });

    // 支持直接拖拽卡片到右侧导演聊天框或已发出的气泡上
    container.querySelectorAll(".ft-card[draggable='true']").forEach((card) => {
      card.addEventListener("dragstart", (e) => {
        const item = ftState.results[Number(card.dataset.idx)];
        if (!item) return;
        const payload = JSON.stringify({ ...item, source: "framethrower" });
        e.dataTransfer.setData("application/x-framethrower-ref", payload);
        e.dataTransfer.setData("text/plain", item.title || item.id);
        e.dataTransfer.effectAllowed = "copy";
      });
    });

    container.querySelectorAll("[data-zoom]").forEach((el) => {
      el.addEventListener("click", () => {
        const item = ftState.results[Number(el.dataset.zoom)];
        if (item) openLightbox(item);
      });
    });
    container.querySelectorAll("[data-hex]").forEach((sw) => {
      sw.addEventListener("click", (e) => {
        e.stopPropagation();
        navigator.clipboard?.writeText(sw.dataset.hex);
        toast(`已复制色值 ${sw.dataset.hex}`);
      });
    });
    container.querySelectorAll("[data-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = ftState.results[Number(btn.dataset.idx)];
        if (!item) return;
        const act = btn.dataset.act;
        if (act === "chat") {
          if (window.DirectorChat?.attachReference) {
            window.DirectorChat.attachReference({ ...item, source: "framethrower" });
          } else {
            bindFrame(item);
          }
        } else if (act === "bind") bindFrame(item);
        else if (act === "depth") requestDepth(item);
        else if (act === "seq") requestSequence(item, false);
        else if (act === "similar") runSearch({ mode: "similar", frameId: item.id });
      });
    });
  }

  function renderBindingsTab(container) {
    if (!ftState.bindings.length) {
      container.innerHTML = `<div class="ft-empty">当前工作区还没有绑定任何摄影参考。<br/>在「检索参考」里选中满意的构图，点 <strong>📌 绑定</strong> 即可同步给 AI。</div>`;
      return;
    }
    container.innerHTML = `
      <div style="font-size:11.5px;color:var(--text-dim);">
        以下绑定已自动同步到 <code>05_审片复盘/active_marks.json</code>，你在对话里让我改分镜或出封面时我会直接读取。
      </div>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${ftState.bindings
          .map(
            (b, i) => `
          <div class="ft-card">
            <div style="display:grid;grid-template-columns:160px 1fr;gap:10px;padding:9px;">
              <div>
                <img src="${esc(withWs(b.frame?.localThumbUrl || ""))}" style="width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:5px;background:#000;" />
                ${b.frame?.localDepthUrl ? `<img src="${esc(withWs(b.frame.localDepthUrl))}" style="width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:5px;margin-top:5px;border:1px solid var(--green);" />` : ""}
              </div>
              <div style="display:flex;flex-direction:column;gap:5px;min-width:0;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                  <strong style="font-size:12.5px;color:var(--text-strong);">${esc(b.segLabel || "全剧参考")}</strong>
                  <span class="ft-tag">${esc(b.usage || "参考")}</span>
                </div>
                <div style="font-size:12px;color:var(--accent-text);">${esc(b.frame?.title || "")} ${b.frame?.year ? `(${esc(b.frame.year)})` : ""}</div>
                <div style="font-size:11.5px;color:var(--text-dim);">${esc(b.note || "")}</div>
                ${
                  b.frame?.palette?.length
                    ? `<div class="ft-palette">${b.frame.palette.map((hex) => `<span class="ft-swatch" style="background:${esc(hex)}" title="${esc(hex)}"></span>`).join("")}</div>`
                    : ""
                }
                <div style="display:flex;gap:6px;margin-top:auto;">
                  <button class="btn btn-xs btn-primary" data-copy-bind="${i}">📋 复制骨架给 AI</button>
                  <button class="btn btn-xs btn-ghost" data-del-bind="${esc(b.bindId)}">删除</button>
                </div>
              </div>
            </div>
          </div>`
          )
          .join("")}
      </div>
    `;
    container.querySelectorAll("[data-copy-bind]").forEach((btn) => {
      btn.addEventListener("click", () => copyPromptSkeleton(ftState.bindings[Number(btn.dataset.copyBind)]));
    });
    container.querySelectorAll("[data-del-bind]").forEach((btn) => {
      btn.addEventListener("click", () => removeBinding(btn.dataset.delBind));
    });
  }

  function renderCacheTab(container) {
    if (!ftState.cachedQueries.length) {
      container.innerHTML = `<div class="ft-empty">当前工作区还没有历史缓存记录。</div>`;
      return;
    }
    container.innerHTML = `
      <div style="font-size:11.5px;color:var(--text-dim);">
        以下历史检索结果全部永久存在本地硬盘，点任意一条 <strong>0 积分秒开</strong>：
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;">
        ${ftState.cachedQueries
          .map(
            (q, i) => `
          <div class="ft-card" style="cursor:pointer;padding:8px 10px;display:flex;flex-direction:row;align-items:center;gap:10px;" data-open-cache="${i}">
            ${q.previewUrl ? `<img src="${esc(withWs(q.previewUrl))}" style="width:96px;aspect-ratio:16/9;object-fit:cover;border-radius:4px;flex-shrink:0;" />` : ""}
            <div style="min-width:0;flex:1;">
              <div class="ft-card-title">${esc(q.query || "未命名查询")}</div>
              <div style="font-size:11px;color:var(--text-dim);margin-top:2px;">
                ${esc(LIB_META[q.library]?.label || q.library)} · ${q.total} 张 · ${esc(String(q.savedAt || "").slice(0, 16).replace("T", " "))}
              </div>
            </div>
            <span class="ft-cache-hit" style="font-size:11px;flex-shrink:0;">0分打开 →</span>
          </div>`
          )
          .join("")}
      </div>
    `;
    container.querySelectorAll("[data-open-cache]").forEach((card) => {
      card.addEventListener("click", () => {
        const entry = ftState.cachedQueries[Number(card.dataset.openCache)];
        if (!entry) return;
        ftState.library = entry.library || "film";
        ftState.query = entry.query || "";
        ftState.results = entry.items || [];
        ftState.lastMeta = { cached: true, creditsCharged: 0, query: entry.query, total: ftState.results.length };
        ftState.activeTab = "search";
        document.querySelectorAll("#ftDrawer .ft-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === "search"));
        renderBody();
      });
    });
  }

  function renderBody() {
    const body = document.getElementById("ftBody");
    if (!body) return;
    if (ftState.activeTab === "search") renderSearchTab(body);
    else if (ftState.activeTab === "bindings") renderBindingsTab(body);
    else renderCacheTab(body);
  }

  function toggleDrawer(force) {
    ensureDom();
    ftState.open = typeof force === "boolean" ? force : !ftState.open;
    document.getElementById("ftDrawer")?.classList.toggle("open", ftState.open);
    document.getElementById("ftBackdrop")?.classList.toggle("open", ftState.open);
    document.getElementById("openFtDrawerBtn")?.classList.toggle("active", ftState.open);
    if (ftState.open) {
      refreshStatus();
    }
  }

  function mountTriggerButton() {
    const btn = document.getElementById("openFtDrawerBtn");
    if (btn) {
      btn.addEventListener("click", () => toggleDrawer());
      // 静默拉取本地状态点亮绑定绿点（0 积分）
      fetch(withWs("/api/framethrower/status"))
        .then((r) => r.json())
        .then((d) => {
          if (d?.ok) {
            ftState.creditsRemaining = d.creditsRemaining;
            ftState.bindings = d.bindings || [];
            ftState.cachedQueries = d.cachedQueries || [];
            updateHeaderBadges();
          }
        })
        .catch(() => {});
    }
  }

  window.openFrameThrowerDrawer = () => toggleDrawer(true);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountTriggerButton);
  } else {
    mountTriggerButton();
  }
})();
