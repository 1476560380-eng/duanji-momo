/**
 * 导演审片台 · 局部补拍与 0 积分本地无缝拼回面板 (v2.4.12)
 * - 零闲置开销：不打开时不发任何请求、不跑任何定时器
 * - 完整支持 I / Q（或 O）手动框选 + 懒人自动贴切点 + 4.0s 硬下限 + 资产精准裁剪 + 防双扣积分
 * - 4 个快捷处方（原戏防崩重抽 / 换景别躲穿帮 / 切反应镜救场 / 局部补加特效）
 * - 一键推入墨鱼丸「🩹 本章补拍」抽屉 + 本地 ffmpeg 0 积分拼回 v2 + 永久保留 v1 一键回退
 */
(function () {
  if (window.__reviewRetakePanelMounted) return;
  window.__reviewRetakePanelMounted = true;

  const PRESETS = [
    { id: "redraw_stable", label: "原戏防崩重抽", note: "保持原剧情动作与机位，修复人物穿帮/手部/穿模，稳住一致性" },
    { id: "change_angle", label: "换景别躲穿帮", note: "改用近景/过肩/特写切开原穿帮部位，保持台词与情绪连贯" },
    { id: "cutaway_save", label: "切反应镜/空镜救场", note: "切入对手微表情反应镜或环境细节空镜，自然过渡掩盖原片穿帮" },
    { id: "add_vfx", label: "局部补加特效", note: "在当前区间补充定向光效/粒子/冲击/搞笑2D特效，强化视觉反馈" },
  ];

  const st = {
    open: false,
    loading: false,
    planData: null,
    jobs: [],
    segmentVersions: {},
    selectedPreset: "redraw_stable",
    note: "",
    customIn: null,
    customOut: null,
    splicingJobId: "",
  };

  function injectStyle() {
    if (document.getElementById("rv-retake-style")) return;
    const style = document.createElement("style");
    style.id = "rv-retake-style";
    style.textContent = `
      #tlRetakeOpenBtn.has-retake-range {
        background: rgba(245, 158, 11, 0.16);
        color: #b45309;
        border-color: rgba(245, 158, 11, 0.45);
        font-weight: 600;
      }
      [data-theme="dark"] #tlRetakeOpenBtn.has-retake-range {
        color: #fbbf24;
      }
      .rv-rtk-backdrop {
        position: fixed; inset: 0; z-index: 9500;
        background: rgba(15, 23, 42, 0.34);
        backdrop-filter: blur(3px);
        display: flex; justify-content: flex-end;
      }
      .rv-rtk-backdrop.hidden { display: none !important; }
      .rv-rtk-drawer {
        width: min(500px, 95vw); height: 100vh;
        background: var(--panel, #161a24);
        color: var(--text, #e8ecf4);
        border-left: 1px solid var(--line, rgba(255,255,255,0.1));
        display: flex; flex-direction: column;
        box-shadow: -16px 0 48px rgba(0, 0, 0, 0.32);
        font-size: 13px;
      }
      .rv-rtk-hd {
        flex-shrink: 0; padding: 14px 18px;
        border-bottom: 1px solid var(--line, rgba(255,255,255,0.1));
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
      }
      .rv-rtk-hd h3 { margin: 0; font-size: 15px; font-weight: 600; }
      .rv-rtk-sub { font-size: 11px; color: var(--muted, #94a3b8); margin-top: 2px; }
      .rv-rtk-body {
        flex: 1; overflow-y: auto; padding: 14px 18px;
        display: flex; flex-direction: column; gap: 12px;
      }
      .rv-rtk-card {
        border: 1px solid var(--line, rgba(255,255,255,0.12));
        background: var(--surface, rgba(255,255,255,0.03));
        border-radius: 10px; padding: 12px;
      }
      .rv-rtk-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
      .rv-rtk-kpi-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 8px; }
      .rv-rtk-kpi {
        padding: 8px 10px; border-radius: 8px;
        background: rgba(148, 163, 184, 0.08);
        border: 1px solid var(--line, rgba(255,255,255,0.08));
      }
      .rv-rtk-kpi .k { font-size: 11px; color: var(--muted, #94a3b8); }
      .rv-rtk-kpi .v { font-size: 15px; font-weight: 700; margin-top: 2px; }
      .rv-rtk-kpi .v.good { color: #10b981; }
      .rv-rtk-kpi .v.warn { color: #f59e0b; }
      .rv-rtk-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
      .rv-rtk-chip {
        display: inline-flex; align-items: center; gap: 4px;
        padding: 3px 8px; border-radius: 999px; font-size: 11px;
        border: 1px solid var(--line, rgba(255,255,255,0.14));
        background: rgba(148, 163, 184, 0.1);
      }
      .rv-rtk-chip.keep { border-color: rgba(16,185,129,0.4); background: rgba(16,185,129,0.12); color: #10b981; }
      .rv-rtk-chip.drop { opacity: 0.65; text-decoration: line-through; }
      .rv-rtk-presets { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 6px; }
      .rv-rtk-preset {
        padding: 7px 10px; border-radius: 8px; text-align: left; cursor: pointer;
        border: 1px solid var(--line, rgba(255,255,255,0.14));
        background: transparent; color: inherit; font-size: 12px; font-weight: 500;
      }
      .rv-rtk-preset.active {
        border-color: #f59e0b; background: rgba(245, 158, 11, 0.15); color: #f59e0b;
      }
      .rv-rtk-alert {
        padding: 9px 11px; border-radius: 8px; font-size: 12px; line-height: 1.45;
      }
      .rv-rtk-alert.danger { background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.4); color: #f87171; }
      .rv-rtk-alert.warn { background: rgba(245,158,11,0.14); border: 1px solid rgba(245,158,11,0.38); color: #fbbf24; }
      .rv-rtk-alert.ok { background: rgba(16,185,129,0.12); border: 1px solid rgba(16,185,129,0.35); color: #34d399; }
      .rv-rtk-ta {
        width: 100%; min-height: 62px; resize: vertical; margin-top: 6px;
        border-radius: 8px; padding: 8px 10px; box-sizing: border-box;
        border: 1px solid var(--line, rgba(255,255,255,0.16));
        background: rgba(15, 23, 42, 0.22); color: inherit; font-size: 12px;
      }
      .rv-rtk-input {
        width: 100%; border-radius: 7px; padding: 6px 9px; box-sizing: border-box;
        border: 1px solid var(--line, rgba(255,255,255,0.16));
        background: rgba(15, 23, 42, 0.22); color: inherit; font-size: 12px;
      }
      .rv-rtk-btn {
        padding: 6px 12px; border-radius: 8px; cursor: pointer; font-size: 12px; font-weight: 600;
        border: 1px solid var(--line, rgba(255,255,255,0.16));
        background: rgba(148, 163, 184, 0.14); color: inherit;
      }
      .rv-rtk-btn.primary { background: #f59e0b; border-color: #f59e0b; color: #111827; }
      .rv-rtk-btn.primary:disabled { opacity: 0.45; cursor: not-allowed; }
      .rv-rtk-btn.success { background: #10b981; border-color: #10b981; color: #052e16; }
      .rv-rtk-job {
        border: 1px solid var(--line, rgba(255,255,255,0.12));
        border-radius: 8px; padding: 10px; margin-top: 8px;
        display: flex; flex-direction: column; gap: 6px;
      }
      .rv-rtk-video-preview {
        width: 100%; max-height: 190px; border-radius: 8px; background: #000; margin-top: 6px;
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

  function getBridge() {
    return window.__REVIEW_BRIDGE__ || null;
  }

  function getCurrentContext() {
    const br = getBridge();
    const s = br?.state;
    const vid = br?.getCurrentVideo?.();
    const dramaId = s?.drama?.id || s?.drama?.dramaId || window.__WS_BOUND_DRAMA_ID__ || window.__EMBED_DRAMA_ID__ || "";
    const epMatch = String(s?.currentDocName || vid?.docName || "").match(/第\s*0*(\d+)\s*[集章]/);
    const chapterNumber = vid?.chapterNumber ?? (epMatch ? Number(epMatch[1]) : 1);
    const segMatch = String(vid?.title || vid?.number || "").match(/(\d+)/);
    const segmentNumber = segMatch ? Number(segMatch[1]) : 1;
    const shots = br?.getEffectiveShots?.(vid) || vid?.shots || [];
    const range = s?.tlRange || { inSec: null, outSec: null };
    const currentSec = Number(s?.currentTimeSec || 0);
    return {
      dramaId,
      dramaName: s?.drama?.name || "",
      videoId: vid?.id || "",
      chapterNumber,
      segmentNumber,
      parentTitle: vid?.title || `第${String(segmentNumber).padStart(2, "0")}段`,
      shots,
      inSec: st.customIn != null ? st.customIn : range.inSec,
      outSec: st.customOut != null ? st.customOut : range.outSec,
      defectSec: currentSec,
      duration: Number(vid?.duration || 0),
    };
  }

  function ensureDrawerDom() {
    let backdrop = document.getElementById("rvRetakeBackdrop");
    if (backdrop) return backdrop;
    backdrop = document.createElement("div");
    backdrop.id = "rvRetakeBackdrop";
    backdrop.className = "rv-rtk-backdrop hidden";
    backdrop.innerHTML = `
      <div class="rv-rtk-drawer" role="dialog" aria-label="局部补拍与0积分拼回">
        <div class="rv-rtk-hd">
          <div>
            <h3>🩹 局部补拍 & 0 积分无缝拼回</h3>
            <div class="rv-rtk-sub" id="rvRtkSubtitle">按 I / Q 框出穿帮区间，最低 4 秒兜底，仅重抽局部</div>
          </div>
          <button type="button" class="rv-rtk-btn" id="rvRtkCloseBtn">关闭</button>
        </div>
        <div class="rv-rtk-body" id="rvRtkBody"></div>
      </div>
    `;
    document.body.appendChild(backdrop);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) closeDrawer();
    });
    document.getElementById("rvRtkCloseBtn").addEventListener("click", closeDrawer);
    return backdrop;
  }

  function closeDrawer() {
    st.open = false;
    document.getElementById("rvRetakeBackdrop")?.classList.add("hidden");
  }

  async function refreshPlanAndJobs() {
    const ctx = getCurrentContext();
    const sub = document.getElementById("rvRtkSubtitle");
    if (sub) sub.textContent = `第${ctx.chapterNumber}章 · ${ctx.parentTitle}  |  快捷键 I 起点 / Q 终点`;
    const body = document.getElementById("rvRtkBody");
    if (!ctx.videoId) {
      if (body) body.innerHTML = `<div class="rv-rtk-alert warn">请先在顶部选中一个段落，再打开局部补拍。</div>`;
      return;
    }
    st.loading = true;
    renderBody();
    try {
      const [planResp, listResp] = await Promise.all([
        fetch("/api/retakes/plan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dramaId: ctx.dramaId,
            dramaName: ctx.dramaName,
            videoId: ctx.videoId,
            chapterNumber: ctx.chapterNumber,
            segmentNumber: ctx.segmentNumber,
            inSec: ctx.inSec,
            outSec: ctx.outSec,
            defectSec: ctx.defectSec,
            videoDuration: ctx.duration || undefined,
            shots: ctx.shots,
          }),
        }).then((r) => r.json()),
        fetch(`/api/retakes/list?dramaId=${encodeURIComponent(ctx.dramaId)}&chapter=${encodeURIComponent(ctx.chapterNumber)}`).then((r) => r.json()),
      ]);
      st.planData = planResp?.ok ? planResp : { error: planResp?.error || "规划失败" };
      st.jobs = (listResp?.jobs || []).filter((j) => j.parentVideoId === ctx.videoId);
      st.segmentVersions = listResp?.segmentVersions || {};
    } catch (err) {
      st.planData = { error: err?.message || String(err) };
    } finally {
      st.loading = false;
      renderBody();
    }
  }

  function renderBody() {
    const body = document.getElementById("rvRtkBody");
    if (!body) return;
    if (st.loading) {
      body.innerHTML = `<div class="rv-rtk-card">正在扫描成片真实切镜点并核算最小补拍区间（纯本地 0 积分）…</div>`;
      return;
    }
    const ctx = getCurrentContext();
    const pd = st.planData;
    if (!pd || pd.error) {
      body.innerHTML = `<div class="rv-rtk-alert danger">${esc(pd?.error || "无法生成补拍方案")}</div>`;
      return;
    }
    const p = pd.plan;
    const presetObj = PRESETS.find((x) => x.id === st.selectedPreset) || PRESETS[0];
    const vers = st.segmentVersions?.[ctx.videoId] || [];
    const activeVer = vers.find((v) => v.active);

    const keepChars = (p.assets?.characters || []).map((c) => `<span class="rv-rtk-chip keep">👤 ${esc(c.name)}</span>`).join("");
    const dropChars = (p.assets?.droppedCharacters || []).map((c) => `<span class="rv-rtk-chip drop" title="${esc(c.reason)}">👤 ${esc(c.name)}</span>`).join("");
    const keepScenes = (p.assets?.scenes || []).map((s) => `<span class="rv-rtk-chip keep">🏞️ ${esc(s.name)}</span>`).join("");
    const keepProps = (p.assets?.props || []).map((x) => `<span class="rv-rtk-chip keep">🧩 ${esc(x.name)}</span>`).join("");
    const dropProps = (p.assets?.droppedProps || []).map((x) => `<span class="rv-rtk-chip drop" title="${esc(x.reason)}">🧩 ${esc(x.name)}</span>`).join("");

    const jobsHtml = st.jobs.length
      ? st.jobs.map((j) => `
          <div class="rv-rtk-job" data-job-id="${esc(j.id)}">
            <div class="rv-rtk-row">
              <strong>${esc(j.label)}</strong>
              <span class="rv-rtk-chip ${j.status === "spliced" ? "keep" : ""}">
                ${j.status === "spliced" ? "✅ 已拼回 v2" : "🩹 待补拍/待拼回"} · ${j.inSec}s~${j.outSec}s (${j.spanSec}s)
              </span>
            </div>
            <div style="font-size:11px;color:var(--muted,#94a3b8);">${esc(j.note || j.fixPreset || "局部补拍")}</div>
            <input type="text" class="rv-rtk-input rv-rtk-mp4-in" data-job-id="${esc(j.id)}" value="${esc(j.retakeMp4Path || "")}" placeholder="粘贴墨鱼丸生成的补拍小段 .mp4 绝对路径，然后点右侧 0 积分拼回" />
            <div class="rv-rtk-row">
              <button type="button" class="rv-rtk-btn success rv-rtk-splice-btn" data-job-id="${esc(j.id)}" ${st.splicingJobId === j.id ? "disabled" : ""}>
                ${st.splicingJobId === j.id ? "正在本地拼接…" : "✂️ 0积分无缝拼回 v2"}
              </button>
              <button type="button" class="rv-rtk-btn rv-rtk-archive-btn" data-job-id="${esc(j.id)}">归档隐藏</button>
            </div>
            ${j.splicedPath ? `<video class="rv-rtk-video-preview" controls src="/api/retakes/media?file=${encodeURIComponent(j.splicedPath)}"></video>` : ""}
          </div>
        `).join("")
      : `<div style="font-size:12px;color:var(--muted,#94a3b8);margin-top:6px;">本段暂无补拍记录。点击上方「推入墨鱼丸本章补拍」即可建立独立补拍单（绝不打乱主段编号）。</div>`;

    body.innerHTML = `
      ${pd.doubleSpendWarning ? `<div class="rv-rtk-alert danger">⛔ ${esc(pd.doubleSpendWarning)}</div>` : ""}
      ${p.warning ? `<div class="rv-rtk-alert warn">⚠️ ${esc(p.warning)}</div>` : ""}

      <div class="rv-rtk-card">
        <div class="rv-rtk-row">
          <strong>最小补拍建议书 ${p.autoExpanded ? "（已触发 ≥4 秒硬下限自动顺延）" : ""}</strong>
          <span class="rv-rtk-chip">切镜点 ${pd.cuts?.length || 0} 个</span>
        </div>
        <div class="rv-rtk-kpi-grid">
          <div class="rv-rtk-kpi">
            <div class="k">磁吸补拍区间</div>
            <div class="v">${p.inSec}s ~ ${p.outSec}s</div>
          </div>
          <div class="rv-rtk-kpi">
            <div class="k">补拍时长 / 镜号</div>
            <div class="v">${p.spanSec}s · ${p.targetShotNos?.length ? "镜" + p.targetShotNos.join(",") : "局部"}</div>
          </div>
          <div class="rv-rtk-kpi">
            <div class="k">预计省积分</div>
            <div class="v good">省 ${p.savePct}%（约 ${p.retakeCredits}/${p.origCredits}）</div>
          </div>
        </div>
        <div class="rv-rtk-row" style="margin-top:10px;">
          <label style="font-size:11px;">微调起点(s) <input id="rvRtkInInput" type="number" step="0.1" min="0" max="${p.videoDuration}" value="${p.inSec}" class="rv-rtk-input" style="width:76px;display:inline-block;" /></label>
          <label style="font-size:11px;">微调终点(s) <input id="rvRtkOutInput" type="number" step="0.1" min="0" max="${p.videoDuration}" value="${p.outSec}" class="rv-rtk-input" style="width:76px;display:inline-block;" /></label>
          <button type="button" class="rv-rtk-btn" id="rvRtkReplanBtn">重算切点</button>
        </div>
        <div class="rv-rtk-alert ${p.seamStrategy?.inOnCut && p.seamStrategy?.outOnCut ? "ok" : "warn"}" style="margin-top:8px;">
          ${esc(p.seamStrategy?.tip || "")}
        </div>
      </div>

      <div class="rv-rtk-card">
        <strong>精准继承资产（自动剔除未入镜人物与道具）</strong>
        <div class="rv-rtk-chips">
          ${keepScenes || '<span class="rv-rtk-chip">沿用原段场景</span>'}
          ${keepChars || '<span class="rv-rtk-chip">无人物出场</span>'}
          ${keepProps}
        </div>
        ${(dropChars || dropProps) ? `
          <div style="font-size:11px;color:var(--muted,#94a3b8);margin-top:8px;">已自动剔除（本局部区间未出场，避免干扰生视频）：</div>
          <div class="rv-rtk-chips">${dropChars}${dropProps}</div>
        ` : ""}
      </div>

      <div class="rv-rtk-card">
        <strong>导演补拍处方（四选一 + 可补充口述）</strong>
        <div class="rv-rtk-presets">
          ${PRESETS.map((pr) => `<button type="button" class="rv-rtk-preset ${st.selectedPreset === pr.id ? "active" : ""}" data-preset="${pr.id}">${esc(pr.label)}</button>`).join("")}
        </div>
        <textarea id="rvRtkNoteTa" class="rv-rtk-ta" placeholder="补充修改要求（留空则使用上方处方）…">${esc(st.note || presetObj.note)}</textarea>
        <div class="rv-rtk-row" style="margin-top:10px;">
          <button type="button" class="rv-rtk-btn primary" id="rvRtkCreateBtn" ${pd.isWholeSegRunning ? "disabled" : ""}>
            🩹 推入墨鱼丸「第${ctx.chapterNumber}章 · 本章补拍」
          </button>
          <span style="font-size:11px;color:var(--muted,#94a3b8);">0 积分建单 · 不改主分镜</span>
        </div>
      </div>

      <div class="rv-rtk-card">
        <div class="rv-rtk-row">
          <strong>本段补拍队列 & 0 积分本地拼回</strong>
          ${vers.length > 1 ? `<button type="button" class="rv-rtk-btn" id="rvRtkRollbackBtn">↩️ 退回原片 v1（当前 v${activeVer?.ver || 1}）</button>` : ""}
        </div>
        ${jobsHtml}
      </div>
    `;

    // Bind events
    body.querySelectorAll(".rv-rtk-preset").forEach((btn) => {
      btn.addEventListener("click", () => {
        st.selectedPreset = btn.dataset.preset;
        const found = PRESETS.find((x) => x.id === st.selectedPreset);
        st.note = found?.note || "";
        renderBody();
      });
    });
    body.querySelector("#rvRtkReplanBtn")?.addEventListener("click", () => {
      st.customIn = Number(body.querySelector("#rvRtkInInput")?.value || 0);
      st.customOut = Number(body.querySelector("#rvRtkOutInput")?.value || 4);
      refreshPlanAndJobs();
    });
    body.querySelector("#rvRtkCreateBtn")?.addEventListener("click", async () => {
      const note = body.querySelector("#rvRtkNoteTa")?.value?.trim() || presetObj.note;
      st.note = note;
      const resp = await fetch("/api/retakes/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dramaId: ctx.dramaId,
          dramaName: ctx.dramaName,
          chapterNumber: ctx.chapterNumber,
          parentVideoId: ctx.videoId,
          parentTitle: ctx.parentTitle,
          parentSegmentNo: ctx.segmentNumber,
          mode: p.mode,
          inSec: p.inSec,
          outSec: p.outSec,
          targetShotNos: p.targetShotNos,
          targetGenSec: p.targetGenSec,
          savePct: p.savePct,
          seamStrategy: p.seamStrategy,
          assets: p.assets,
          fixPreset: presetObj.label,
          note,
          origMp4Path: pd.mp4Path || "",
        }),
      }).then((r) => r.json());
      if (!resp?.ok) {
        window.showToast?.(resp?.error || "建单失败");
        return;
      }
      window.showToast?.(resp.deduplicated ? "已存在相同补拍单，无需重复创建" : `✅ 已推入墨鱼丸「第${ctx.chapterNumber}章 · 本章补拍」`);
      await refreshPlanAndJobs();
    });
    body.querySelectorAll(".rv-rtk-splice-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const jobId = btn.dataset.jobId;
        const inp = body.querySelector(`.rv-rtk-mp4-in[data-job-id="${CSS.escape(jobId)}"]`);
        const retakeMp4Path = inp?.value?.trim() || "";
        if (!retakeMp4Path) {
          window.showToast?.("请先填入生成的补拍小段 .mp4 路径");
          return;
        }
        st.splicingJobId = jobId;
        renderBody();
        try {
          const resp = await fetch("/api/retakes/splice", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ dramaId: ctx.dramaId, jobId, retakeMp4Path }),
          }).then((r) => r.json());
          if (!resp?.ok) {
            window.showToast?.(resp?.error || "拼回失败");
          } else {
            window.showToast?.(`✅ 0 积分无缝拼回 v${resp.version?.active?.ver || 2} 成功（耗时 ${resp.splice?.elapsedMs}ms，音画差 ${resp.splice?.avDiffMs}ms）`);
          }
        } finally {
          st.splicingJobId = "";
          await refreshPlanAndJobs();
        }
      });
    });
    body.querySelectorAll(".rv-rtk-archive-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const jobId = btn.dataset.jobId;
        await fetch("/api/retakes/update", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dramaId: ctx.dramaId, jobId, status: "archived" }),
        });
        window.showToast?.("已归档该补拍记录");
        await refreshPlanAndJobs();
      });
    });
    body.querySelector("#rvRtkRollbackBtn")?.addEventListener("click", async () => {
      const resp = await fetch("/api/retakes/rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dramaId: ctx.dramaId, parentVideoId: ctx.videoId, targetVer: 1 }),
      }).then((r) => r.json());
      if (resp?.ok) {
        window.showToast?.("↩️ 已切回原片 v1（原片完整保留）");
        await refreshPlanAndJobs();
      }
    });
  }

  function openDrawer() {
    injectStyle();
    const bd = ensureDrawerDom();
    st.open = true;
    st.customIn = null;
    st.customOut = null;
    bd.classList.remove("hidden");
    refreshPlanAndJobs();
  }

  function bindTrigger() {
    injectStyle();
    const btn = document.getElementById("tlRetakeOpenBtn");
    if (btn && !btn.dataset.rtkBound) {
      btn.dataset.rtkBound = "1";
      btn.addEventListener("click", openDrawer);
    }
    // 监听 I / Q 快捷键按钮点击，轻量高亮「局部补拍」提示
    const syncRangeHighlight = () => {
      const r = getBridge()?.state?.tlRange;
      const hasRange = Boolean(r && r.inSec != null && r.outSec != null && r.outSec > r.inSec);
      btn?.classList.toggle("has-retake-range", hasRange);
    };
    document.getElementById("tlMarkInBtn")?.addEventListener("click", () => setTimeout(syncRangeHighlight, 30));
    document.getElementById("tlMarkOutBtn")?.addEventListener("click", () => setTimeout(syncRangeHighlight, 30));
    document.getElementById("tlClearRangeBtn")?.addEventListener("click", () => setTimeout(syncRangeHighlight, 30));

    // 支持从墨鱼丸直跳打开：?retake=1&ep=6&seg=3&videoId=...
    const params = new URLSearchParams(window.location.search);
    if (params.get("retake") === "1") {
      const targetEp = params.get("ep");
      const targetVid = params.get("videoId");
      let tries = 0;
      const waitReady = setInterval(() => {
        tries++;
        const br = getBridge();
        if (br?.state?.drama && (br.getCurrentVideo?.() || tries > 30)) {
          clearInterval(waitReady);
          if (targetEp) {
            const docSel = document.getElementById("docSelect");
            if (docSel) {
              const epPad = String(Number(targetEp)).padStart(2, "0");
              const opt = Array.from(docSel.options).find((o) => o.value.includes(`第${epPad}集`) || o.value.includes(`第${targetEp}集`));
              if (opt && docSel.value !== opt.value) {
                docSel.value = opt.value;
                docSel.dispatchEvent(new Event("change", { bubbles: true }));
              }
            }
          }
          setTimeout(() => {
            if (targetVid && typeof br?.selectSegment === "function") {
              br.selectSegment(targetVid);
            }
            setTimeout(() => openDrawer(), 350);
          }, 350);
        }
      }, 250);
    }
  }

  window.ReviewRetakePanel = { open: openDrawer, close: closeDrawer, refresh: refreshPlanAndJobs };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(bindTrigger, 200));
  } else {
    setTimeout(bindTrigger, 200);
  }
})();
