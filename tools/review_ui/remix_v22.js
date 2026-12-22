/**
 * 导演审片台 v2.2 · 路线 3（已有漫剧/短剧 + 原著底层融合精改）前端交互模块
 * - 底层原著轻量索引挂载与上传（UTF-8/GBK 自动兼容）
 * - 全剧水位对账表（非单调多对多事件标签 + 溢出 3 选 1 消解 + 跨集改编账本）
 * - 原片台词源（.srt 导入 + 本机 gemini CLI 0 额外费用看片听音 + Antigravity 接管）
 * - 切镜条升级（真人/漫剧灵敏度档 + 单镜微创精改蓝框 + 邻镜自动缝合黄虚框 + 镜间默认硬切/接缝胶囊）
 * - 局部技法 / 打斗参考片 B 抽屉（3 预设 / 4 维 / 特效档位 / 禁抄红条 / 跨项目常用库）
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const SEAM_CYCLE = [
    { id: "hard_cut", label: "｜硬切", special: false },
    { id: "action_cut", label: "⚡动作接", special: true },
    { id: "eyeline", label: "👁视线反打", special: true },
    { id: "match_cut", label: "🔗匹配剪辑", special: true },
    { id: "wipe", label: "🌀遮挡甩镜", special: true },
    { id: "jl_cut", label: "🎧声画先行", special: true },
  ];

  const state = {
    novel: null,
    episodeMap: null,
    ledgerContent: "",
    techLib: { presets: [], firewalls: [], items: [] },
    transcript: null,
    bound: false,
    recognition: null,
  };

  function bridge() {
    return window.__CR_BRIDGE || null;
  }

  function ensureRemixConfig() {
    const p = bridge()?.getProject?.();
    if (!p) return null;
    if (!p.remixConfig || typeof p.remixConfig !== "object") {
      p.remixConfig = {
        sourceKind: "live",
        styleFirewall: "comic_to_live",
        directorDictation: "",
        shotOverrides: {},
        seams: {},
        continuityLocks: { axis180: true, tailPose: true, motionDir: true },
        techniqueOverrides: [],
        segmentHistories: {},
      };
    }
    return p.remixConfig;
  }

  async function api(url, opts = {}) {
    const b = bridge();
    if (b?.apiJson) return b.apiJson(url, opts);
    const res = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function toast(msg) {
    bridge()?.toast?.(msg);
  }

  async function refreshMeta() {
    try {
      const [novelRes, mapRes, techRes] = await Promise.all([
        api("/api/adaptation/novel"),
        api("/api/adaptation/episode-map"),
        api("/api/adaptation/techniques"),
      ]);
      state.novel = novelRes.novel || null;
      state.episodeMap = mapRes.episodeMap || null;
      state.ledgerContent = mapRes.ledger?.content || "";
      state.techLib = techRes || { presets: [], firewalls: [], items: [] };

      const clip = bridge()?.getActiveClip?.();
      if (clip?.id) {
        try {
          const trRes = await api(`/api/adaptation/transcript?clipId=${encodeURIComponent(clip.id)}`);
          state.transcript = trRes.transcript || null;
        } catch {
          state.transcript = null;
        }
      } else {
        state.transcript = null;
      }
      renderRemixPanel();
    } catch (err) {
      console.warn("[RemixV22] refreshMeta warn:", err);
    }
  }

  function renderRemixPanel() {
    const p = bridge()?.getProject?.();
    if (!p || p.mode !== "remix") return;
    const cfg = ensureRemixConfig();
    if (!cfg) return;

    // 1. Novel pill
    const novelDot = $("rmxNovelDot");
    const novelLbl = $("rmxNovelLabel");
    if (novelDot && novelLbl) {
      if (state.novel?.mounted) {
        novelDot.className = "rmx-dot ok";
        const charsW = ((state.novel.totalChars || 0) / 10000).toFixed(1);
        novelLbl.textContent = `原著已挂载（${state.novel.totalChapters || 0}章 · ${charsW}万字）`;
      } else {
        novelDot.className = "rmx-dot";
        novelLbl.textContent = "原著未挂载（点此上传）";
      }
    }

    // 2. Episode map & overflow indicator
    const ovDot = $("rmxOverflowDot");
    const epLbl = $("rmxEpMapLabel");
    if (ovDot && epLbl) {
      const ovCount = state.episodeMap?.pendingOverflowCount || 0;
      const wm = state.episodeMap?.mainWatermarkChapter || 0;
      ovDot.classList.toggle("hidden", ovCount === 0);
      epLbl.textContent = ovCount > 0
        ? `全剧对账表（${ovCount}处溢出待定）`
        : wm > 0
        ? `全剧对账表（主水位至第${wm}章）`
        : "全剧对账表";
    }

    // 3. Firewall & dictation & locks
    if ($("rmxFirewallSelect")) $("rmxFirewallSelect").value = cfg.styleFirewall || "comic_to_live";
    const dictEl = $("rmxDictationInput");
    if (dictEl && document.activeElement !== dictEl) {
      dictEl.value = cfg.directorDictation || "";
    }
    if ($("rmxLockAxis")) $("rmxLockAxis").checked = cfg.continuityLocks?.axis180 !== false;
    if ($("rmxLockPose")) $("rmxLockPose").checked = cfg.continuityLocks?.tailPose !== false;
    if ($("rmxLockDir")) $("rmxLockDir").checked = cfg.continuityLocks?.motionDir !== false;

    // 4. Source kind switch on cut strip
    $("rmxSourceLiveBtn")?.classList.toggle("active", cfg.sourceKind !== "comic");
    $("rmxSourceComicBtn")?.classList.toggle("active", cfg.sourceKind === "comic");

    // 5. Transcript status badge + preview
    const trBadge = $("rmxTranscriptBadge");
    const trPrev = $("rmxTranscriptPreview");
    if (trBadge && trPrev) {
      if (state.transcript && (state.transcript.lines || []).length) {
        trBadge.className = "rmx-badge ok";
        trBadge.textContent = `台词已就绪（${state.transcript.lines.length}句 · ${state.transcript.engine || "AI"}）`;
        trPrev.classList.remove("hidden");
        const chHints = (state.transcript.chapterHints || [])
          .map((h) => `第${h.chapter}章(${h.scope === "flashback" ? "倒叙" : h.scope || "正叙"})`)
          .join("、");
        const linesHtml = (state.transcript.lines || [])
          .slice(0, 12)
          .map(
            (l) =>
              `<div><span style="opacity:.6;font-family:var(--mono)">${Number(l.start || 0).toFixed(1)}s</span> ${
                l.speaker ? `<strong>${esc(l.speaker)}</strong>` : ""
              }${l.tone ? `<span style="opacity:.7">[${esc(l.tone)}]</span>` : ""}：${esc(l.text)}</div>`
          )
          .join("");
        trPrev.innerHTML =
          (chHints || state.transcript.pacingDiagnosis
            ? `<div style="margin-bottom:4px;color:var(--text);"><strong>AI 看片速览：</strong>${chHints ? `对应原著 ${esc(chHints)} · ` : ""}${esc(state.transcript.pacingDiagnosis || "")}</div>`
            : "") + linesHtml;
      } else {
        trBadge.className = "rmx-badge";
        trBadge.textContent = "台词源：待提取（挂.srt 或点CLI看片）";
        trPrev.classList.add("hidden");
      }
    }

    // 6. Technique library chips & attached list
    renderTechniqueSection(cfg);

    // 7. Enhance left-pane cut strip for Route 3 surgical override + neighbor stitch + seam pills
    enhanceCutStripForRemix(cfg);
  }

  function renderTechniqueSection(cfg) {
    const chipsEl = $("rmxTechLibChips");
    if (chipsEl) {
      const items = state.techLib?.items || [];
      chipsEl.innerHTML = items.length
        ? `<span class="muted-xs">常用库：</span>` +
          items
            .slice(0, 8)
            .map((it) => `<button class="rmx-chip" data-lib-id="${esc(it.id)}" title="${esc(it.description || it.name)}">${esc(it.name)}</button>`)
            .join("")
        : `<span class="muted-xs">常用库暂无保存项（填好后可点「存进常用库」跨剧复用）</span>`;
      chipsEl.querySelectorAll(".rmx-chip").forEach((btn) => {
        btn.addEventListener("click", () => {
          const found = items.find((x) => x.id === btn.dataset.libId);
          if (!found) return;
          fillTechForm(found);
          toast(`已载入常用技法：${found.name}`);
        });
      });
    }

    const listEl = $("rmxAttachedTechList");
    if (listEl) {
      const list = cfg.techniqueOverrides || [];
      if (!list.length) {
        listEl.innerHTML = "";
      } else {
        listEl.innerHTML = list
          .map(
            (t, idx) => `
          <div class="rmx-attached-card">
            <div style="min-width:0;">
              <strong>★ ${esc(t.name)}</strong>
              <span class="muted-xs"> · ${t.applyMode === "mix" ? "混合借鉴" : "替换原剧拍法"} · ${t.vfxMode === "stylized_vfx" ? "保留风格特效" : "实拍质感转译"}</span>
              <div class="muted-xs" style="margin-top:2px;">${esc([t.blocking, t.camera, t.time, t.vfx].filter(Boolean).join(" / "))}</div>
            </div>
            <button class="btn btn-xs btn-ghost rmx-del-tech" data-idx="${idx}">移除</button>
          </div>`
          )
          .join("");
        listEl.querySelectorAll(".rmx-del-tech").forEach((btn) => {
          btn.addEventListener("click", () => {
            cfg.techniqueOverrides.splice(Number(btn.dataset.idx), 1);
            bridge()?.scheduleSave?.(true);
            renderRemixPanel();
          });
        });
      }
    }
  }

  function fillTechForm(preset) {
    if ($("rmxTechName")) $("rmxTechName").value = preset.name || preset.label || "";
    if ($("rmxTechBlocking")) $("rmxTechBlocking").value = Array.isArray(preset.blocking) ? preset.blocking.join("、") : preset.blocking || "";
    if ($("rmxTechCamera")) $("rmxTechCamera").value = Array.isArray(preset.camera) ? preset.camera.join("、") : preset.camera || "";
    if ($("rmxTechTime")) $("rmxTechTime").value = Array.isArray(preset.time) ? preset.time.join("、") : preset.time || "";
    if ($("rmxTechVfx")) $("rmxTechVfx").value = Array.isArray(preset.vfx) ? preset.vfx.join("、") : preset.vfx || "";
    if ($("rmxTechVfxMode") && preset.vfxMode) $("rmxTechVfxMode").value = preset.vfxMode;
    if ($("rmxTechApplyMode") && preset.applyMode) $("rmxTechApplyMode").value = preset.applyMode;
    if ($("rmxTechForbid") && preset.forbid) {
      $("rmxTechForbid").value = Array.isArray(preset.forbid) ? preset.forbid.join("、") : preset.forbid;
    }
  }

  function enhanceCutStripForRemix(cfg) {
    const strip = $("crCutStrip");
    const clip = bridge()?.getActiveClip?.();
    const cuts = clip?.cuts || [];
    const summaryEl = $("rmxChangeSummary");

    // Calculate counts
    const overrides = cfg.shotOverrides || {};
    const surgicalIndices = new Set(
      Object.keys(overrides)
        .filter((k) => overrides[k]?.mode === "surgical")
        .map((k) => Number(k))
    );
    const neighborIndices = new Set();
    for (const idx of surgicalIndices) {
      if (idx - 1 >= 0 && !surgicalIndices.has(idx - 1)) neighborIndices.add(idx - 1);
      if (idx + 1 < cuts.length && !surgicalIndices.has(idx + 1)) neighborIndices.add(idx + 1);
    }

    if (summaryEl) {
      if (!cuts.length) {
        summaryEl.textContent = "⚪ 尚未拆镜（点左侧「拆切镜带」后，单击任意镜标「★局部精改」）";
      } else {
        const baseCount = Math.max(0, cuts.length - surgicalIndices.size - neighborIndices.size);
        summaryEl.innerHTML = `<span style="color:#3b82f6;font-weight:600;">★ 局部精改 ${surgicalIndices.size} 镜</span> · <span style="color:#f59e0b;font-weight:600;">🔗 邻镜自动缝合 ${neighborIndices.size} 镜</span> · <span>⚪ 默认原节奏升级 ${baseCount} 镜</span>`;
      }
    }

    if (!strip || !cuts.length) return;
    // Remove old seam pills first so re-render is idempotent
    strip.querySelectorAll(".rmx-seam-pill").forEach((el) => el.remove());

    const cards = [...strip.querySelectorAll(".cr-cut-card")];
    cards.forEach((card, idx) => {
      card.style.position = "relative";
      card.classList.toggle("rmx-surgical", surgicalIndices.has(idx));
      card.classList.toggle("rmx-neighbor", neighborIndices.has(idx));
      card.querySelector(".rmx-cut-tag")?.remove();
      if (surgicalIndices.has(idx)) {
        const tag = document.createElement("span");
        tag.className = "rmx-cut-tag surgical";
        tag.textContent = "★精改";
        card.appendChild(tag);
      } else if (neighborIndices.has(idx)) {
        const tag = document.createElement("span");
        tag.className = "rmx-cut-tag neighbor";
        tag.textContent = "缝合";
        card.appendChild(tag);
      }

      if (!card.dataset.rmxClickBound) {
        card.dataset.rmxClickBound = "1";
        card.addEventListener("click", () => {
          const p = bridge()?.getProject?.();
          if (!p || p.mode !== "remix") return;
          const c = ensureRemixConfig();
          if (c.shotOverrides[idx]?.mode === "surgical") {
            delete c.shotOverrides[idx];
            toast(`镜 ${idx + 1} 恢复为默认按原片节奏升级`);
          } else {
            c.shotOverrides[idx] = { mode: "surgical", note: "" };
            toast(`★ 镜 ${idx + 1} 已标为局部精改（前后邻镜已自动亮黄框缝合）`);
          }
          bridge()?.scheduleSave?.(true);
          enhanceCutStripForRemix(c);
        });
      }

      // Insert seam pill after card (except last)
      if (idx < cards.length - 1) {
        const seamId = cfg.seams?.[idx] || "hard_cut";
        const seamObj = SEAM_CYCLE.find((s) => s.id === seamId) || SEAM_CYCLE[0];
        const pill = document.createElement("button");
        pill.className = `rmx-seam-pill ${seamObj.special ? "special" : ""}`;
        pill.textContent = seamObj.label;
        pill.title = "点击切换镜间衔接方式（默认干净硬切，仅关键处切特殊转场）";
        pill.addEventListener("click", (e) => {
          e.stopPropagation();
          const c = ensureRemixConfig();
          const curIdx = SEAM_CYCLE.findIndex((s) => s.id === (c.seams[idx] || "hard_cut"));
          const next = SEAM_CYCLE[(curIdx + 1) % SEAM_CYCLE.length];
          if (next.id === "hard_cut") delete c.seams[idx];
          else c.seams[idx] = next.id;
          bridge()?.scheduleSave?.(true);
          enhanceCutStripForRemix(c);
        });
        card.insertAdjacentElement("afterend", pill);
      }
    });
  }

  // ========================================================================
  // Modals: Novel Index & Episode Watermark Map
  // ========================================================================
  async function openNovelModal() {
    $("crNovelModal")?.classList.remove("hidden");
    await refreshMeta();
    const metaEl = $("rmxNovelModalMeta");
    const listEl = $("rmxNovelChapterList");
    if (!metaEl || !listEl) return;
    if (!state.novel?.mounted) {
      metaEl.textContent = "尚未挂载原著文件（请上传 .txt / .md 小说，系统将自动分章索引并沉底存放，绝不占用屏幕视野）";
      listEl.innerHTML = `<div class="muted-xs" style="padding:16px;text-align:center;">01_原著小说/ 目录暂无小说文件</div>`;
      return;
    }
    metaEl.textContent = `已挂载 ${(state.novel.files || []).map((f) => `${f.file}(${f.encoding})`).join("、")} ｜ 共 ${state.novel.totalChapters} 章 · ${state.novel.totalChars} 字`;
    listEl.innerHTML = (state.novel.chapters || [])
      .slice(0, 120)
      .map(
        (c) => `
        <div style="padding:7px 9px;border-radius:6px;background:var(--bg-surface);border:1px solid var(--border);font-size:12px;">
          <div style="display:flex;justify-content:space-between;gap:8px;">
            <strong>第${c.chapterNo}章 · ${esc(c.title)}</strong>
            <span class="muted-xs">${c.charCount} 字</span>
          </div>
          <div class="muted-xs" style="margin-top:3px;">${esc(c.summary)}…</div>
        </div>`
      )
      .join("");
  }

  async function openEpisodeMapModal() {
    $("crEpisodeMapModal")?.classList.remove("hidden");
    await refreshMeta();
    renderEpisodeMapModalBody();
  }

  function renderEpisodeMapModalBody() {
    const em = state.episodeMap || { episodes: [], pendingOverflows: [], mainWatermarkChapter: 0 };
    const ovEl = $("rmxEpMapOverview");
    if (ovEl) {
      ovEl.innerHTML = `<strong>当前主线水位：</strong>已演至原著第 <strong>${em.mainWatermarkChapter || 0}</strong> 章（已登记 ${
        (em.episodes || []).length
      } 集 · 待消解溢出 <strong>${em.pendingOverflowCount || 0}</strong> 处）`;
    }

    const alertBox = $("rmxOverflowAlertBox");
    if (alertBox) {
      const pending = em.pendingOverflows || [];
      if (!pending.length) {
        alertBox.classList.add("hidden");
        alertBox.innerHTML = "";
      } else {
        alertBox.classList.remove("hidden");
        alertBox.innerHTML = pending
          .map(
            (ov) => `
          <div style="display:flex;flex-direction:column;gap:6px;">
            <div style="font-size:12px;font-weight:600;color:var(--amber);">⚠️ 第 ${ov.sourceNewEp} 集扩写产生溢出：${esc(ov.summary)}</div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-xs btn-primary rmx-resolve-ov" data-id="${esc(ov.id)}" data-ep="${ov.sourceNewEp}" data-strategy="absorb">方案 A：顺延进第${ov.sourceNewEp + 1}集并删水抹平（推荐）</button>
              <button class="btn btn-xs btn-ghost rmx-resolve-ov" data-id="${esc(ov.id)}" data-ep="${ov.sourceNewEp}" data-strategy="split_ep">方案 B：拆出独立加集（总集数+1，自动顺延记账）</button>
              <button class="btn btn-xs btn-ghost rmx-resolve-ov" data-id="${esc(ov.id)}" data-ep="${ov.sourceNewEp}" data-strategy="trim">方案 C：本集删水严守 1:1 对齐</button>
            </div>
          </div>`
          )
          .join("");
        alertBox.querySelectorAll(".rmx-resolve-ov").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              const res = await api("/api/adaptation/episode-map/resolve-overflow", {
                method: "POST",
                body: JSON.stringify({
                  overflowId: btn.dataset.id,
                  sourceNewEp: Number(btn.dataset.ep),
                  strategy: btn.dataset.strategy,
                }),
              });
              state.episodeMap = res.episodeMap;
              renderEpisodeMapModalBody();
              renderRemixPanel();
              toast("✅ 已按所选方案更新全剧水位对账表");
            } catch (err) {
              toast(`处理溢出失败：${err.message}`);
            }
          });
        });
      }
    }

    const tbl = $("rmxEpMapTable");
    if (tbl) {
      const eps = em.episodes || [];
      tbl.innerHTML = eps.length
        ? eps
            .map((e) => {
              const tags = (e.chapterTags || [])
                .map((t) => {
                  const sc = t.scope === "flashback" ? "倒叙·不推水位" : t.scope === "original" ? "原剧原创" : t.scope === "part" ? "部分" : "整章";
                  return `<span class="rmx-chip">${t.chapter ? `第${t.chapter}章·` : ""}${sc}${t.note ? `(${esc(t.note)})` : ""}</span>`;
                })
                .join(" ");
              return `
              <div class="rmx-ep-row">
                <strong>新第 ${String(e.newEp).padStart(2, "0")} 集</strong>
                <span class="muted-xs">原第 ${String(e.origEp || e.newEp).padStart(2, "0")} 集</span>
                <span>${esc(e.title || "")}</span>
                <div style="display:flex;gap:4px;flex-wrap:wrap;">${tags || `<span class="muted-xs">未标章节</span>`}</div>
                <span class="muted-xs" style="text-align:right;">${esc(e.status || "draft")}</span>
              </div>`;
            })
            .join("")
        : `<div class="muted-xs" style="padding:10px;text-align:center;">边做边建档：导出或下方登记第 1 集后自动生成全剧水位对账表</div>`;
    }

    if ($("rmxLedgerPre")) {
      $("rmxLedgerPre").textContent = state.ledgerContent || "暂无跨集变动记录（每集定稿/导出后自动追加）";
    }
  }

  function bindEvents() {
    if (state.bound) return;
    state.bound = true;

    $("rmxNovelPillBtn")?.addEventListener("click", openNovelModal);
    $("rmxEpMapPillBtn")?.addEventListener("click", openEpisodeMapModal);

    $("rmxFirewallSelect")?.addEventListener("change", (e) => {
      const cfg = ensureRemixConfig();
      if (!cfg) return;
      cfg.styleFirewall = e.target.value;
      bridge()?.scheduleSave?.(true);
      toast("已更新画风隔离墙策略");
    });

    $("rmxDictationInput")?.addEventListener("input", (e) => {
      const cfg = ensureRemixConfig();
      if (!cfg) return;
      cfg.directorDictation = e.target.value;
      bridge()?.scheduleSave?.();
    });

    ["rmxLockAxis", "rmxLockPose", "rmxLockDir"].forEach((id) => {
      $(id)?.addEventListener("change", () => {
        const cfg = ensureRemixConfig();
        if (!cfg) return;
        cfg.continuityLocks = {
          axis180: Boolean($("rmxLockAxis")?.checked),
          tailPose: Boolean($("rmxLockPose")?.checked),
          motionDir: Boolean($("rmxLockDir")?.checked),
        };
        bridge()?.scheduleSave?.(true);
      });
    });

    // Cut sensitivity toggle (真人短剧 vs 漫剧/动态漫)
    $("rmxSourceLiveBtn")?.addEventListener("click", async () => {
      const cfg = ensureRemixConfig();
      if (!cfg) return;
      cfg.sourceKind = "live";
      bridge()?.scheduleSave?.(true);
      renderRemixPanel();
      toast("已切为「真人短剧」切镜灵敏度（重按「拆切镜带」生效）");
    });
    $("rmxSourceComicBtn")?.addEventListener("click", async () => {
      const cfg = ensureRemixConfig();
      if (!cfg) return;
      cfg.sourceKind = "comic";
      bridge()?.scheduleSave?.(true);
      renderRemixPanel();
      toast("已切为「漫剧/动态漫」防闪白切镜灵敏度（重按「拆切镜带」生效）");
    });

    // Toggle Technique drawer
    $("rmxToggleTechBtn")?.addEventListener("click", () => {
      $("rmxTechDrawer")?.classList.toggle("hidden");
    });

    // 3 quick presets
    document.querySelectorAll(".rmx-preset-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const preset = (state.techLib?.presets || []).find((x) => x.id === btn.dataset.preset);
        if (preset) {
          fillTechForm(preset);
          toast(`已套用「${preset.label}」4 维预设`);
        }
      });
    });

    // Attach technique override to current project
    $("rmxAttachTechBtn")?.addEventListener("click", () => {
      const cfg = ensureRemixConfig();
      if (!cfg) return;
      const name = ($("rmxTechName")?.value || "").trim() || "局部参考技法";
      cfg.techniqueOverrides.push({
        id: `to_${Date.now().toString(36)}`,
        name,
        applyMode: $("rmxTechApplyMode")?.value || "replace",
        vfxMode: $("rmxTechVfxMode")?.value || "practical_realism",
        blocking: ($("rmxTechBlocking")?.value || "").trim(),
        camera: ($("rmxTechCamera")?.value || "").trim(),
        time: ($("rmxTechTime")?.value || "").trim(),
        vfx: ($("rmxTechVfx")?.value || "").trim(),
        forbid: ($("rmxTechForbid")?.value || "").trim(),
      });
      bridge()?.scheduleSave?.(true);
      renderRemixPanel();
      toast(`✅ 已挂入技法参考：${name}`);
    });

    // Save to reusable cross-project technique library
    $("rmxSaveTechToLibBtn")?.addEventListener("click", async () => {
      const name = ($("rmxTechName")?.value || "").trim();
      if (!name) return toast("请先给这条技法起个名字");
      try {
        const res = await api("/api/adaptation/techniques/save", {
          method: "POST",
          body: JSON.stringify({
            name,
            applyMode: $("rmxTechApplyMode")?.value || "replace",
            vfxMode: $("rmxTechVfxMode")?.value || "practical_realism",
            blocking: ($("rmxTechBlocking")?.value || "").split(/[、,，]/).filter(Boolean),
            camera: ($("rmxTechCamera")?.value || "").split(/[、,，]/).filter(Boolean),
            time: ($("rmxTechTime")?.value || "").split(/[、,，]/).filter(Boolean),
            vfx: ($("rmxTechVfx")?.value || "").split(/[、,，]/).filter(Boolean),
            forbid: ($("rmxTechForbid")?.value || "").split(/[、,，]/).filter(Boolean),
          }),
        });
        state.techLib = res;
        renderRemixPanel();
        toast(`✅ 已存入跨项目常用技法库：${name}`);
      } catch (err) {
        toast(`保存失败：${err.message}`);
      }
    });

    // Upload SRT / TXT transcript
    $("rmxUploadSrtInput")?.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f) return;
      const clip = bridge()?.getActiveClip?.();
      if (!clip) return toast("请先在左侧导入原短剧视频");
      const text = await f.text();
      try {
        const res = await api("/api/adaptation/transcript/import-srt", {
          method: "POST",
          body: JSON.stringify({ clipId: clip.id, text }),
        });
        state.transcript = res.transcript;
        bridge()?.scheduleSave?.(true);
        renderRemixPanel();
        toast(`✅ 已挂入台词字幕（${(res.transcript?.lines || []).length} 句）`);
      } catch (err) {
        toast(`字幕导入失败：${err.message}`);
      }
    });

    // Local Gemini CLI multimodal watch & transcribe (0 extra API cost)
    $("rmxCliAnalyzeBtn")?.addEventListener("click", async () => {
      const p = bridge()?.getProject?.();
      const clip = bridge()?.getActiveClip?.();
      if (!p || !clip) return toast("请先在左侧导入原短剧视频");
      const btn = $("rmxCliAnalyzeBtn");
      btn.disabled = true;
      btn.textContent = "CLI 看片中…";
      try {
        const res = await api("/api/adaptation/transcript/analyze-cli", {
          method: "POST",
          body: JSON.stringify({
            projectId: p.id,
            clipId: clip.id,
            directorNote: p.remixConfig?.directorDictation || "",
            sourceKind: p.remixConfig?.sourceKind || "live",
          }),
        });
        if (res.ok && res.transcript) {
          state.transcript = res.transcript;
          bridge()?.scheduleSave?.(true);
          renderRemixPanel();
          toast(`✅ 本机 CLI 看片完成（提取 ${(res.transcript.lines || []).length} 句台词）`);
        } else {
          toast(res.error || "已抽好轻音轨，请切回 Antigravity 对话窗口让我直接看片听词");
        }
      } catch (err) {
        toast(`CLI 看片异常：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = "本机CLI看片";
      }
    });

    // Voice dictation (Web Speech API)
    $("rmxVoiceBtn")?.addEventListener("click", () => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) return toast("当前浏览器不支持网页语音识别，可直接打字或用系统听写");
      const btn = $("rmxVoiceBtn");
      if (state.recognition) {
        state.recognition.stop();
        state.recognition = null;
        btn.textContent = "语音口述";
        return;
      }
      const rec = new SR();
      rec.lang = "zh-CN";
      rec.continuous = true;
      rec.interimResults = false;
      rec.onresult = (ev) => {
        const txt = Array.from(ev.results)
          .slice(ev.resultIndex)
          .map((r) => r[0]?.transcript || "")
          .join("");
        const box = $("rmxDictationInput");
        if (box && txt) {
          box.value = (box.value ? `${box.value} ` : "") + txt;
          box.dispatchEvent(new Event("input"));
        }
      };
      rec.onend = () => {
        state.recognition = null;
        btn.textContent = "语音口述";
      };
      rec.start();
      state.recognition = rec;
      btn.textContent = "● 录音中(点停)";
    });

    // Upload novel file into 01_原著小说/
    $("rmxUploadNovelInput")?.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f) return;
      const buf = await f.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const b64 = btoa(bin);
      try {
        toast("正在上传并自动分章索引（兼容 UTF-8 / GBK）…");
        const res = await api("/api/adaptation/novel/upload", {
          method: "POST",
          body: JSON.stringify({ filename: f.name, contentBase64: b64 }),
        });
        toast(`✅ 原著已挂载：${res.file}（共 ${res.index?.totalChapters || 0} 章）`);
        await openNovelModal();
        bridge()?.scheduleSave?.(true);
      } catch (err) {
        toast(`原著上传失败：${err.message}`);
      }
    });

    $("rmxReindexNovelBtn")?.addEventListener("click", async () => {
      try {
        const res = await api("/api/adaptation/novel/reindex", { method: "POST" });
        state.novel = res.novel;
        await openNovelModal();
        toast(`✅ 已重新分章索引（共 ${res.novel?.totalChapters || 0} 章）`);
      } catch (err) {
        toast(`索引失败：${err.message}`);
      }
    });

    // Save episode map entry
    $("rmxMapSaveBtn")?.addEventListener("click", async () => {
      const newEp = Number($("rmxMapNewEp")?.value || 1);
      const origEp = Number($("rmxMapOrigEp")?.value || newEp);
      const chNo = Number($("rmxMapChNo")?.value || 0);
      const scope = $("rmxMapScope")?.value || "full";
      const overflowSummary = ($("rmxMapOverflowInput")?.value || "").trim();
      try {
        const res = await api("/api/adaptation/episode-map/upsert", {
          method: "POST",
          body: JSON.stringify({
            newEp,
            origEp,
            title: bridge()?.getProject?.()?.title || `第${newEp}集`,
            chapterTags: chNo > 0 || scope === "original" ? [{ chapter: chNo, scope, note: "" }] : [],
            overflowSummary,
          }),
        });
        state.episodeMap = res.episodeMap;
        if ($("rmxMapOverflowInput")) $("rmxMapOverflowInput").value = "";
        renderEpisodeMapModalBody();
        renderRemixPanel();
        toast("✅ 已记入全剧水位对账表");
      } catch (err) {
        toast(`记账失败：${err.message}`);
      }
    });
  }

  window.RemixV22 = {
    onRenderAll() {
      bindEvents();
      renderRemixPanel();
    },
    refreshMeta,
  };

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    setTimeout(() => refreshMeta(), 400);
  });
})();
