/**
 * 导演审片台 v2.0.0 · DaVinci Resolve 风格前端逻辑（原生单服务多项目工作区支持）
 * 架构：所有后端通信收敛在 reviewApi，后续迁入墨鱼丸 Electron 侧边栏或对接 MCP 时零 UI 重写。
 */

// 1. 多项目工作区全局上下文：自动把 ?ws= 注入到所有 /api/ 请求头，实现单服务浏览器多标签/分屏物理隔离
const ACTIVE_WORKSPACE_ID = new URLSearchParams(window.location.search).get("ws") || "default";
window.__REVIEW_WS__ = ACTIVE_WORKSPACE_ID;
window.__WS_INFO__ = null;

(function installWorkspaceFetchInterceptor() {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    try {
      const urlStr = typeof input === "string" ? input : input?.url || "";
      if (urlStr.startsWith("/api/") || urlStr.startsWith(`${window.location.origin}/api/`)) {
        const headers = new Headers(init.headers || (typeof input !== "string" && input?.headers) || undefined);
        if (!headers.has("X-Workspace")) {
          headers.set("X-Workspace", window.__REVIEW_WS__ || "default");
        }
        return nativeFetch(input, { ...init, headers });
      }
    } catch {}
    return nativeFetch(input, init);
  };
})();

// 2. 失焦休眠省内存：切换浏览器标签页或墨鱼丸副窗失焦时自动暂停前台视频预览（绝不影响后台任务）
function pauseAllPreviewMedia() {
  document.querySelectorAll("video, audio").forEach((m) => {
    try {
      if (!m.paused) m.pause();
    } catch {}
  });
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pauseAllPreviewMedia();
});

// 2.2 通用内置输入弹窗（替代 Electron 原生禁用的 window.prompt，浏览器和墨鱼丸 100% 通用）
window.uiPrompt = function uiPrompt(title, defaultValue = "", opts = {}) {
  return new Promise((resolve) => {
    const existing = document.getElementById("uiPromptBackdrop");
    if (existing) existing.remove();
    const backdrop = document.createElement("div");
    backdrop.id = "uiPromptBackdrop";
    backdrop.className = "ui-prompt-backdrop";
    const readonlyAttr = opts.readOnly ? "readonly" : "";
    backdrop.innerHTML = `
      <div class="ui-prompt-box" role="dialog" aria-modal="true">
        <div class="ui-prompt-title"></div>
        <input id="uiPromptInput" class="ui-prompt-input" type="text" ${readonlyAttr} />
        <div class="ui-prompt-actions">
          <button type="button" class="btn btn-sm btn-ghost" id="uiPromptCancel">取消</button>
          <button type="button" class="btn btn-sm btn-primary" id="uiPromptOk">确定</button>
        </div>
      </div>
    `;
    backdrop.querySelector(".ui-prompt-title").textContent = String(title || "请输入");
    const inp = backdrop.querySelector("#uiPromptInput");
    inp.value = defaultValue == null ? "" : String(defaultValue);
    document.body.appendChild(backdrop);

    const finish = (val) => {
      backdrop.remove();
      resolve(val);
    };
    backdrop.querySelector("#uiPromptCancel").onclick = () => finish(null);
    backdrop.querySelector("#uiPromptOk").onclick = () => finish(inp.value);
    backdrop.onclick = (e) => { if (e.target === backdrop) finish(null); };
    inp.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); finish(inp.value); }
      else if (e.key === "Escape") { e.preventDefault(); finish(null); }
    };
    setTimeout(() => { inp.focus(); inp.select(); }, 20);
  });
};

// 2.5 墨鱼丸一体双窗联动：接收同剧只读防撞锁（Premiere Lock）与失焦休眠信号 + 服务端代理推入候选轨
(function installMoyuwanEmbedBridge() {
  const sp = new URLSearchParams(window.location.search);
  const isEmbed = sp.get("embed") === "moyuwan";
  const embedDramaId = sp.get("dramaId") || "";
  window.__IS_MOYUWAN_EMBED__ = isEmbed;
  window.__EMBED_DRAMA_ID__ = embedDramaId;

  function applyReadOnlyLock(readOnly, reason) {
    window.__MYW_READONLY_LOCK__ = Boolean(readOnly);
    document.body.classList.toggle("myw-readonly-lock", Boolean(readOnly));
    let bar = document.getElementById("mywReadOnlyLockBar");
    if (readOnly) {
      if (!bar) {
        bar = document.createElement("div");
        bar.id = "mywReadOnlyLockBar";
        bar.className = "myw-readonly-lock-bar";
        document.body.prepend(bar);
      }
      bar.textContent = reason || "同剧防撞锁已开启：主窗口正在编辑同一部剧，当前副窗已自动降级为只读审片模式（切换任意窗口剧目即自动解锁）";
    } else if (bar) {
      bar.remove();
    }
  }

  if (sp.get("lock") === "readonly") {
    document.addEventListener("DOMContentLoaded", () => applyReadOnlyLock(true, ""));
  }

  window.addEventListener("message", (ev) => {
    const msg = ev?.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "myw:window-blur") {
      pauseAllPreviewMedia();
    } else if (msg.type === "myw:lock-state") {
      applyReadOnlyLock(Boolean(msg.sameDramaLock), msg.reason || "");
    } else if (msg.type === "VIDEOGEN_CHAPTER_CHANGED") {
      const nextCh = Number(msg.chapter || 0);
      if (nextCh > 0) {
        const docs = getDramaDocNames();
        const hitDoc = docs.find((d) => {
          const m = /(\d+)/.exec(String(d || ""));
          return m && Number(m[1]) === nextCh;
        });
        if (hitDoc && hitDoc !== state.currentDocName) {
          state.currentDocName = hitDoc;
          if ($("docSelect")) $("docSelect").value = hitDoc;
          saveNavState?.();
        }
      }
    }
  });

  window.pushCurrentWorkspaceToMoyuwanStaging = async () => {
    if (window.__MYW_READONLY_LOCK__) {
      showToast?.("当前副窗处于同剧只读锁状态，请先切到不同剧目再推送");
      return;
    }
    const targetDrama =
      window.__WS_BOUND_DRAMA_ID__ ||
      document.getElementById("dramaSelect")?.value ||
      embedDramaId ||
      "";
    if (!targetDrama) {
      showToast?.("当前工作区未绑定墨鱼丸剧目，请先在左上角选择目标剧目");
      return;
    }
    try {
      const r = await fetch("/api/moyuwan/push-staging", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dramaId: targetDrama,
          sourceLabel: `审片台推送 (${window.__WS_INFO__?.name || window.__REVIEW_WS__})`,
        }),
      });
      const d = await r.json();
      if (!d?.ok) {
        showToast?.("推入候选轨失败：" + (d?.error || "未知错误"));
        return;
      }
      if (d.offlineQueued) {
        showToast?.(d.message || "已暂存离线候选队列，下次打开墨鱼丸自动入轨");
      } else if (d.skipped) {
        showToast?.(d.reason || "与墨鱼丸当前正式轨一致，无需重复推送");
      } else if (d.deduplicated) {
        showToast?.("候选轨已有相同待合入版本，无需重复推送");
      } else {
        showToast?.(`已免重启静默推入候选轨（更新 ${d.summary?.totalModified || 0} 段 / 新增 ${d.summary?.totalAdded || 0} 段）`);
      }
      if (state.draft?.segmentState) {
        let cleared = false;
        for (const st of Object.values(state.draft.segmentState)) {
          if (st?.needsMoyuwanSync) {
            st.needsMoyuwanSync = false;
            cleared = true;
          }
        }
        if (cleared) {
          scheduleSave?.();
          renderSegmentBar?.();
        }
      }
      setTimeout(() => window.refreshMoyuwanSyncStatus?.(), 900);
    } catch (err) {
      showToast?.("推送异常：" + (err?.message || err));
    }
  };

  window.openWorkspaceInDualWindow = async (wsObj) => {
    const wsId = wsObj?.id || "default";
    const url = wsId === "default" ? "/" : `/?ws=${encodeURIComponent(wsId)}`;
    if (window.__IS_MOYUWAN_EMBED__) {
      try {
        const res = await fetch("/api/moyuwan/open-popout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            wsId,
            dramaId: wsObj?.moyuwanDramaId || "",
            dramaName: wsObj?.moyuwanDramaName || wsObj?.name || wsId,
            color: wsObj?.color || "#3b82f6",
          }),
        }).then((r) => r.json());
        if (res?.ok) {
          showToast?.(`已在墨鱼丸受控副窗打开「${wsObj?.name || wsId}」`);
          return;
        }
      } catch {}
    }
    window.open(url, "_blank");
  };
})();

async function initWorkspaceSwitcherUI() {
  try {
    const res = await fetch("/api/workspaces").then((r) => r.json());
    if (!res?.ok) return;
    const cur = res.current;
    window.__WS_INFO__ = cur;
    window.__WORKSPACES__ = res.workspaces || [];
    try { renderQuickTags(); } catch {}
    document.documentElement.style.setProperty("--ws-color", cur.color || "#3b82f6");
    const dot = document.getElementById("wsColorDot");
    const lbl = document.getElementById("wsNameLabel");
    if (dot) dot.style.background = cur.color || "#3b82f6";
    if (lbl) lbl.textContent = cur.name || cur.id;
    document.title = `${cur.name || cur.id} · 导演审片台`;

    // If this workspace is locked to a specific Moyuwan drama, hint it to default selection
    if (cur.moyuwanDramaId) {
      window.__WS_BOUND_DRAMA_ID__ = cur.moyuwanDramaId;
    }

    const renderList = (list) => {
      const wrap = document.getElementById("wsListWrap");
      if (!wrap) return;
      wrap.innerHTML = (list || [])
        .map((w) => {
          const isCur = w.id === cur.id;
          const wsUrl = w.id === "default" ? "/" : `/?ws=${encodeURIComponent(w.id)}`;
          return `
          <div class="ws-row ${isCur ? "active" : ""}">
            <div class="ws-row-meta">
              <div class="ws-row-title">
                <span class="ws-color-dot" style="background:${w.color || "#3b82f6"};"></span>
                <span>${w.name || w.id}</span>
                ${isCur ? `<span class="badge" style="font-size:9.5px;">当前窗口</span>` : ""}
                ${w.moyuwanDramaName ? `<span class="muted-xs">· 锁剧：${w.moyuwanDramaName}</span>` : ""}
              </div>
              <div class="ws-row-path" title="${w.root}">${w.root}</div>
            </div>
            <div style="display:flex;gap:5px;flex-shrink:0;">
              ${!isCur ? `<button class="btn btn-xs btn-ghost ws-switch-here" data-url="${wsUrl}">切到此仓</button>` : ""}
              <button class="btn btn-xs btn-accent ws-open-tab" data-url="${wsUrl}" title="在新标签/新窗口打开，实现双项目分屏并行">新标签双开</button>
              ${!w.isDefault ? `<button class="btn btn-xs btn-ghost ws-del-btn" data-id="${w.id}" title="仅从列表移除（不删硬盘文件）">✕</button>` : ""}
            </div>
          </div>`;
        })
        .join("");
      wrap.querySelectorAll(".ws-switch-here").forEach((b) => {
        b.addEventListener("click", () => {
          const base = b.dataset.url;
          if (window.__IS_MOYUWAN_EMBED__) {
            const sep = base.includes("?") ? "&" : "?";
            window.location.href = `${base}${sep}embed=moyuwan`;
          } else {
            window.location.href = base;
          }
        });
      });
      wrap.querySelectorAll(".ws-open-tab").forEach((b) => {
        b.addEventListener("click", () => {
          const targetWs = (list || []).find((w) => (w.id === "default" ? "/" : `/?ws=${encodeURIComponent(w.id)}`) === b.dataset.url);
          window.openWorkspaceInDualWindow(targetWs || { id: "default" });
        });
      });
      wrap.querySelectorAll(".ws-del-btn").forEach((b) => {
        b.addEventListener("click", async () => {
          if (!window.confirm("仅从工作区列表中移除该快捷入口（绝不删除硬盘里的任何文件），确认？")) return;
          const out = await fetch(`/api/workspaces/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" }).then((r) => r.json());
          if (out?.ok) renderList(out.workspaces);
        });
      });
    };

    const btn = document.getElementById("wsSwitchBtn");
    const modal = document.getElementById("wsModal");
    if (btn && modal && !btn.dataset.wsBound) {
      btn.dataset.wsBound = "1";
      btn.addEventListener("click", async () => {
        const latest = await fetch("/api/workspaces").then((r) => r.json());
        renderList(latest.workspaces || []);
        const dramaSel = document.getElementById("wsNewDramaSelect");
        const globalDramaSel = document.getElementById("dramaSelect");
        if (dramaSel && globalDramaSel) {
          dramaSel.innerHTML = `<option value="">不绑定墨鱼丸剧目（可稍后绑定）</option>` + globalDramaSel.innerHTML;
          dramaSel.value = "";
        }
        modal.classList.remove("hidden");
      });
      document.getElementById("wsCreateOpenBtn")?.addEventListener("click", async () => {
        const name = (document.getElementById("wsNewNameInput")?.value || "").trim();
        const customRoot = (document.getElementById("wsNewRootInput")?.value || "").trim();
        const color = document.getElementById("wsNewColorInput")?.value || "#a855f7";
        const dSel = document.getElementById("wsNewDramaSelect");
        const moyuwanDramaId = dSel?.value || "";
        const moyuwanDramaName = moyuwanDramaId ? (dSel.options[dSel.selectedIndex]?.textContent || "").replace(/\s*\(当前\)\s*$/, "") : "";
        if (!name) return alert("请先填写新项目工作区名称");
        const out = await fetch("/api/workspaces", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, customRoot, moyuwanDramaId, moyuwanDramaName, color }),
        }).then((r) => r.json());
        if (!out?.ok) return alert(out?.error || "创建失败");
        renderList(out.workspaces || []);
        document.getElementById("wsNewNameInput").value = "";
        document.getElementById("wsNewRootInput").value = "";
        modal.classList.add("hidden");
        window.openWorkspaceInDualWindow(out.workspace);
      });
    }
  } catch {}
}
window.addEventListener("DOMContentLoaded", () => {
  setTimeout(initWorkspaceSwitcherUI, 60);
});

const reviewApi = {
  async listDramas() {
    return (await fetch("/api/dramas")).json();
  },
  async loadDrama(dramaId) {
    const data = await (await fetch(`/api/drama/${encodeURIComponent(dramaId)}`)).json();
    if (data?.episodeAuditSummary && typeof data.episodeAuditSummary === "object") {
      state.episodeAuditSummary = data.episodeAuditSummary;
    }
    return data;
  },
  async saveDraft(dramaId, draft) {
    return (
      await fetch(`/api/draft/${encodeURIComponent(dramaId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      })
    ).json();
  },
  async loadTaste() {
    return (await fetch("/api/taste")).json();
  },
  async uploadVideo(dramaId, videoId, file) {
    const q = new URLSearchParams({ dramaId, videoId, filename: file.name });
    return (await fetch(`/api/upload/video?${q}`, { method: "POST", body: file })).json();
  },
  async uploadStoryboard(dramaId, videoId, file) {
    const q = new URLSearchParams({ dramaId, videoId, filename: file.name });
    return (await fetch(`/api/upload/storyboard?${q}`, { method: "POST", body: file })).json();
  },
  async uploadReference(file) {
    const q = new URLSearchParams({ filename: file.name });
    return (await fetch(`/api/upload/reference?${q}`, { method: "POST", body: file })).json();
  },
  async uploadAudio(file) {
    const q = new URLSearchParams({ filename: file.name });
    return (await fetch(`/api/upload/audio?${q}`, { method: "POST", body: file })).json();
  },
  async uploadDoc(kind, file) {
    const q = new URLSearchParams({ kind, filename: file.name });
    return (await fetch(`/api/upload/doc?${q}`, { method: "POST", body: file })).json();
  },
  async saveFrame(payload) {
    return (
      await fetch("/api/save-frame", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async trimReference(refId, startSec, endSec) {
    return (
      await fetch("/api/trim-reference", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refId, startSec, endSec }),
      })
    ).json();
  },
  async exportPack(dramaId, docName, markProcessing = true, autoDispatch = true) {
    return (
      await fetch("/api/export-pack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dramaId, docName, markProcessing, autoDispatch }),
      })
    ).json();
  },
  async episodePostAudit(dramaId, docName, autoDispatch = true) {
    const data = await (
      await fetch("/api/episode-post-audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dramaId, docName, autoDispatch }),
      })
    ).json();
    if (data?.episodeAuditSummary && typeof data.episodeAuditSummary === "object") {
      state.episodeAuditSummary = data.episodeAuditSummary;
    }
    return data;
  },
  async setEpisodeAuditState(dramaId, docName, action) {
    const data = await (
      await fetch("/api/episode-audit-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dramaId, docName, action }),
      })
    ).json();
    if (data?.episodeAuditSummary && typeof data.episodeAuditSummary === "object") {
      state.episodeAuditSummary = data.episodeAuditSummary;
    }
    if (data?.draft) state.draft = data.draft;
    return data;
  },
  async getAiStatus(dramaId) {
    return (await fetch(`/api/ai-status/${encodeURIComponent(dramaId)}`)).json();
  },
  async setAiStatus(dramaId, payload) {
    return (
      await fetch(`/api/ai-status/${encodeURIComponent(dramaId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async updateShotDialogue(payload) {
    return (
      await fetch("/api/update-shot-dialogue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async updateSegmentScript(payload) {
    return (
      await fetch("/api/update-segment-script", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async updateShotFields(payload) {
    return (
      await fetch("/api/update-shot-fields", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async splitShot(payload) {
    return (
      await fetch("/api/split-shot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async applyShotOps(payload) {
    return (
      await fetch("/api/apply-shot-ops", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async insertSegment(payload) {
    return (
      await fetch("/api/insert-segment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async replaceSegments(payload) {
    return (
      await fetch("/api/replace-segments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async deleteSegment(payload) {
    return (
      await fetch("/api/delete-segment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async applyScriptRewrite(payload) {
    return (
      await fetch("/api/apply-script-rewrite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async listTtsVoices() {
    return (await fetch("/api/tts/voices")).json();
  },
  async synthesizeTts(payload) {
    return (
      await fetch("/api/tts/synthesize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async prefetchSegmentTts(lines) {
    return (
      await fetch("/api/tts/prefetch-segment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lines }),
      })
    ).json();
  },
  async listRecentFiles() {
    return (await fetch("/api/recent-files")).json();
  },
  async importRecent(payload) {
    return (
      await fetch("/api/import-recent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    ).json();
  },
  async listVersions(dramaId) {
    const q = new URLSearchParams({ dramaId: dramaId || "" });
    return (await fetch(`/api/versions?${q}`)).json();
  },
  async createToolSnapshot(version, note) {
    return (
      await fetch("/api/versions/tool-snapshot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version, note }),
      })
    ).json();
  },
  async rollbackTool(version) {
    return (
      await fetch("/api/versions/tool-rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version }),
      })
    ).json();
  },
  async createContentSnapshot(dramaId, docName, note) {
    return (
      await fetch("/api/versions/content-snapshot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dramaId, docName, note }),
      })
    ).json();
  },
  async rollbackContent(dramaId, snapId) {
    return (
      await fetch("/api/versions/content-rollback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dramaId, snapId }),
      })
    ).json();
  },
};

const QUICK_TAGS = {
  剧本: ["台词太装", "字数太赶", "钩子不够狠", "情绪跳步", "人设偏移", "删减合并"],
  分镜: ["切太碎", "太拖沓", "景别太远", "换特写", "缺反应镜", "太暗太浓", "画风跑偏", "动作穿帮", "运镜太晃"],
  资产底图: ["底图太暗太浓", "脸型年龄偏了", "服装配色不对", "场景缺交互件", "人物串脸"],
  纯重抽: ["手部畸变", "脸部崩糊", "口型没对上", "偶发穿模·词没错"],
};

function getActiveWorkspaceConfig() {
  if (window.__WS_INFO__) return window.__WS_INFO__;
  const list = Array.isArray(window.__WORKSPACES__) ? window.__WORKSPACES__ : [];
  const wsId = window.__ACTIVE_WS__ || new URLSearchParams(location.search).get("ws") || "default";
  return list.find((w) => w.id === wsId || w.name === wsId) || list[0] || null;
}

function computeShotHash(s) {
  const raw = `${s?.title || ""}|${s?.camera || ""}|${s?.action || ""}|${s?.vfx || ""}|${s?.dialogue || ""}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function hasRealVfx(vfxText) {
  const t = String(vfxText || "").trim();
  if (!t) return false;
  if (/^(无|无特效|无特效与碰撞|无特殊特效|纯实拍|纯实拍无特效|纯黑幕|无明显特效|暂无|—|-|none)$/i.test(t)) return false;
  if (/^无特效[，,。；;（(\s]/.test(t) && t.length <= 16) return false;
  return true;
}

function hasRealFeedback(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (/^(无|无反馈|无明显反馈|无受击反馈|无对手反应|暂无|—|-|none)$/i.test(t)) return false;
  return true;
}

function classifyVfx(vfxText) {
  const fullText = String(vfxText || "").trim();
  if (!hasRealVfx(fullText)) {
    return {
      has: false,
      kind: "none",
      cls: "is-none",
      icon: "○",
      typeLabel: "无特效",
      miniTag: "",
      brief: "",
      shortLabel: "无特效",
      fullText: fullText || "无特效与碰撞",
    };
  }
  // 去掉写给视频模型看的“底层·环境异象（65%）：”之类技术前缀，提炼人话短句
  const plainBody = fullText
    .replace(/^(?:底层|中层|顶层|轻碰撞级?|重碰撞级?|大招爆发|2D搞笑特效|搞笑特效|3D特效|光效|镜头转场)[^：:]{0,16}[：:]\s*/, "")
    .trim();
  const firstClause = (plainBody || fullText).split(/[，。；;、\n]/)[0].trim();
  const brief = firstClause.length > 10 ? `${firstClause.slice(0, 9)}…` : firstClause;

  let kind = "fx";
  let cls = "vfx-fx";
  let icon = "✨";
  let typeLabel = "特效";
  let miniTag = "特效";

  if (/(2D|搞笑|喜剧|Q版|乌鸦|冷汗|石化|黑线|裂开|气泡|吐血|翻白眼|沙雕|吐槽|问号|感叹号|卡通|漫画|滑稽|表情包|花字|弹窗|速度线|爱心|星星眼|头顶)/.test(fullText)) {
    kind = "comic";
    cls = "vfx-comic";
    icon = "🎭";
    typeLabel = "2D搞笑";
    miniTag = "2D笑";
  } else if (/(希区柯克|物理转场|白屏转场|拉镜转场|光学呼吸微震|强光填满视野|坍缩.*转场|时间减速|定格转场)/.test(fullText)) {
    kind = "trans";
    cls = "vfx-trans";
    icon = "🌀";
    typeLabel = "镜头转场";
    miniTag = "转场";
  } else if (/(冲击帧|冲击波|火花|崩飞|重碰撞|轻碰撞|震颤|气浪|爆散|撞击|对撞|猛沉)/.test(fullText)) {
    kind = "impact";
    cls = "vfx-impact";
    icon = "💥";
    typeLabel = "打击冲击";
    miniTag = "冲击";
  } else if (/(3D|粒子|星尘|碎瓷|剥离|崩塌|裂痕|龟裂|尘暴|水花|巨浪|巨塔|解离|化尘|云雾|火焰|雷电|冰雪|烟雾|编织|坍缩|虚影|彩带)/.test(fullText)) {
    kind = "vfx3d";
    cls = "vfx-3d";
    icon = "🧊";
    typeLabel = "3D特效";
    miniTag = "3D";
  } else if (/(光幕|光纹|光柱|流光|微光|光晕|逆光|聚光|闪光|反光|丁达尔|光斑|光弧|轮廓光|冷白光|暖金|银白|频闪|发光)/.test(fullText)) {
    kind = "light";
    cls = "vfx-light";
    icon = "💡";
    typeLabel = "光效";
    miniTag = "光效";
  }

  return {
    has: true,
    kind,
    cls,
    icon,
    typeLabel,
    miniTag,
    brief,
    shortLabel: typeLabel,
    plainBody: plainBody || fullText,
    fullText,
  };
}

function focusVfxDictation(shotNo, hasVfx) {
  if (!state.rightPanelOpen) {
    state.rightPanelOpen = true;
    applyPanelVisibility();
  }
  const dcInp = document.getElementById("dcInput");
  const prefix = `镜${shotNo}${hasVfx ? "特效修改：" : "加特效："}`;
  if (dcInp) {
    const cur = dcInp.value.trim();
    if (!cur) dcInp.value = prefix;
    else if (!cur.includes(`镜${shotNo}`)) dcInp.value = `${cur}\n${prefix}`;
    dcInp.focus();
    dcInp.setSelectionRange(dcInp.value.length, dcInp.value.length);
    showToast(`🎤 已定位镜${shotNo}，直接打字或点「口述」说明要加/改什么特效`);
    return;
  }
  selectTrack("分镜");
  if ($("annShotSelect")) $("annShotSelect").value = String(shotNo);
  if ($("annNoteInput")) {
    $("annNoteInput").value = prefix;
    $("annNoteInput").focus();
  }
}

window.ReviewVfxUtils = { hasRealVfx, hasRealFeedback, classifyVfx, focusVfxDictation };

// ==========================================================================
// 🔥 v2.4.13 重点镜头（⚔️打戏 / 🔥高燃 / ⭐名场面）· 智谱交叉审查 + 跨段速跳 + 只生重点图
// ==========================================================================
const HL_META = {
  fight: { icon: "⚔️", label: "打戏", cls: "hl-fight", order: 0 },
  hype: { icon: "🔥", label: "高燃", cls: "hl-hype", order: 1 },
  comedy: { icon: "😂", label: "搞笑", cls: "hl-comedy", order: 2 },
  iconic: { icon: "⭐", label: "名场面", cls: "hl-iconic", order: 3 },
};
const HL_CYCLE = [null, "fight", "hype", "comedy", "iconic"];
const hlUiState = { scanning: false, filter: "all" };

function getHighlightsDocKey() {
  return state.currentDocName || "__all__";
}

function getEpisodeHighlightsRecord() {
  if (!state.draft) return null;
  if (!state.draft.episodeHighlights) state.draft.episodeHighlights = {};
  return state.draft.episodeHighlights[getHighlightsDocKey()] || null;
}

function ensureEpisodeHighlightsRecord() {
  if (!state.draft) return null;
  if (!state.draft.episodeHighlights) state.draft.episodeHighlights = {};
  const key = getHighlightsDocKey();
  if (!state.draft.episodeHighlights[key]) {
    state.draft.episodeHighlights[key] = {
      analyzedAt: "",
      model: "",
      elapsedMs: 0,
      episodePacingVerdict: "",
      items: [],
      manualOverrides: {},
    };
  }
  if (!state.draft.episodeHighlights[key].manualOverrides) {
    state.draft.episodeHighlights[key].manualOverrides = {};
  }
  return state.draft.episodeHighlights[key];
}

function getMergedEpisodeHighlights() {
  const rec = getEpisodeHighlightsRecord();
  if (!rec) return [];
  const docVideos = getDocVideos();
  const vidBySeg = new Map(docVideos.map((v) => [Number(v.segNum), v]));
  const overrides = rec.manualOverrides || {};
  const map = new Map();

  for (const it of rec.items || []) {
    const key = `${Number(it.segNum)}:${Number(it.shotNo)}`;
    const ov = overrides[key];
    if (ov?.hidden) continue;
    const vObj = vidBySeg.get(Number(it.segNum));
    if (!vObj) continue;
    const shObj = (vObj.shots || []).find((x) => Number(x.shotNo) === Number(it.shotNo));
    if (!shObj) continue;
    map.set(key, {
      ...it,
      videoId: vObj.id,
      segTitle: vObj.title || `第${String(it.segNum).padStart(2, "0")}段`,
      shotTitle: shObj.title || it.shotTitle || `镜${it.shotNo}`,
      duration: shObj.duration || it.duration || 0,
      type: ov?.type || it.type || "hype",
      manual: Boolean(ov?.type),
    });
  }

  for (const [key, ov] of Object.entries(overrides)) {
    if (!ov || ov.hidden || !ov.type || map.has(key)) continue;
    const [snStr, shStr] = key.split(":");
    const sn = Number(snStr);
    const shNo = Number(shStr);
    const vObj = vidBySeg.get(sn);
    if (!vObj) continue;
    const shObj = (vObj.shots || []).find((x) => Number(x.shotNo) === shNo);
    if (!shObj) continue;
    map.set(key, {
      segNum: sn,
      videoId: vObj.id,
      segTitle: vObj.title || `第${String(sn).padStart(2, "0")}段`,
      shotNo: shNo,
      shotTitle: shObj.title || `镜${shNo}`,
      duration: shObj.duration || 0,
      type: ov.type,
      reason: ov.reason || "导演手动标为重点镜头",
      auditStatus: "ok",
      auditNote: "导演手动标记",
      manual: true,
    });
  }

  return [...map.values()].sort((a, b) => a.segNum - b.segNum || a.shotNo - b.shotNo);
}

function getShotHighlight(v, shotNo) {
  if (!v || !shotNo) return null;
  const list = getMergedEpisodeHighlights();
  return list.find((x) => Number(x.segNum) === Number(v.segNum) && Number(x.shotNo) === Number(shotNo)) || null;
}

function cycleManualShotHighlight(v, shotNo) {
  if (!v || !shotNo) return;
  const rec = ensureEpisodeHighlightsRecord();
  if (!rec) return;
  const key = `${Number(v.segNum)}:${Number(shotNo)}`;
  const cur = getShotHighlight(v, shotNo);
  const curIdx = cur ? HL_CYCLE.indexOf(cur.type) : 0;
  const nextType = HL_CYCLE[(curIdx + 1) % HL_CYCLE.length];
  if (!nextType) {
    const inAuto = (rec.items || []).some((x) => `${Number(x.segNum)}:${Number(x.shotNo)}` === key);
    if (inAuto) rec.manualOverrides[key] = { hidden: true };
    else delete rec.manualOverrides[key];
    showToast(`已取消 镜${shotNo} 重点标记`);
  } else {
    rec.manualOverrides[key] = { type: nextType, updatedAt: new Date().toISOString() };
    const m = HL_META[nextType];
    showToast(`${m.icon} 已标 镜${shotNo} 为「${m.label}」`);
  }
  scheduleSave();
  renderSegmentBar();
  renderTimelineShots(v);
  const eff = getEffectiveShots(v);
  renderHudHighlight(v, eff[state.reelShotIdx] || eff[0]);
  if (!$("highlightsModal")?.classList.contains("hidden")) renderHighlightsModal();
}

function dismissHighlightItem(segNum, shotNo) {
  const rec = ensureEpisodeHighlightsRecord();
  if (!rec) return;
  const key = `${Number(segNum)}:${Number(shotNo)}`;
  const inAuto = (rec.items || []).some((x) => `${Number(x.segNum)}:${Number(x.shotNo)}` === key);
  if (inAuto) rec.manualOverrides[key] = { hidden: true };
  else delete rec.manualOverrides[key];
  scheduleSave();
  renderSegmentBar();
  const curV = getCurrentVideo();
  if (curV) {
    renderTimelineShots(curV);
    const eff = getEffectiveShots(curV);
    renderHudHighlight(curV, eff[state.reelShotIdx] || eff[0]);
  }
  renderHighlightsModal();
  showToast(`已移除 第${String(segNum).padStart(2, "0")}段·镜${shotNo} 重点标记`);
}

function jumpToHighlightShot(item, closeModal = true) {
  if (!item) return;
  const docVideos = getDocVideos();
  const targetV = docVideos.find((x) => x.id === item.videoId || Number(x.segNum) === Number(item.segNum));
  if (!targetV) return;
  if (state.activePage !== "edit") switchPage("edit");
  if (targetV.id !== state.currentVideoId) selectSegment(targetV.id);
  const shots = getEffectiveShots(targetV);
  const idx = shots.findIndex((s) => Number(s.shotNo) === Number(item.shotNo));
  if (idx >= 0) jumpToShotIndex(idx);
  if (closeModal) $("highlightsModal")?.classList.add("hidden");
  const m = HL_META[item.type] || HL_META.hype;
  showToast(`${m.icon} ${targetV.title} · 镜${item.shotNo}｜${item.reason || m.label}`);
}

function stepHighlightShot(dir = 1) {
  const list = getMergedEpisodeHighlights();
  if (!list.length) {
    openHighlightsModal(true);
    return;
  }
  const curV = getCurrentVideo();
  const curSeg = Number(curV?.segNum || 0);
  const curShotNo = Number(getEffectiveShots(curV)[state.reelShotIdx]?.shotNo || 0);
  let target = null;
  if (dir > 0) {
    target = list.find((x) => x.segNum > curSeg || (x.segNum === curSeg && x.shotNo > curShotNo)) || list[0];
  } else {
    for (let i = list.length - 1; i >= 0; i--) {
      const x = list[i];
      if (x.segNum < curSeg || (x.segNum === curSeg && x.shotNo < curShotNo)) {
        target = x;
        break;
      }
    }
    if (!target) target = list[list.length - 1];
  }
  if (target) jumpToHighlightShot(target, false);
}

async function runZhipuHighlightsAnalysis() {
  if (hlUiState.scanning || !state.currentDramaId) return;
  hlUiState.scanning = true;
  renderSegmentBar();
  const rescanBtn = $("hlRescanBtn");
  if (rescanBtn) {
    rescanBtn.disabled = true;
    rescanBtn.textContent = "⏳ 智谱通读标重点中…";
  }
  if (!$("highlightsModal")?.classList.contains("hidden")) renderHighlightsModal();
  showToast("🔥 智谱正在通读整集分镜，筛选打戏/高燃/名场面并做交叉审查（约 5～10 秒）…");
  try {
    const res = await fetch("/api/highlights/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dramaId: state.currentDramaId,
        docName: state.currentDocName || "",
      }),
    }).then((r) => r.json());
    if (!res.ok) throw new Error(res.error || "分析失败");
    if (!state.draft.episodeHighlights) state.draft.episodeHighlights = {};
    state.draft.episodeHighlights[res.docKey || getHighlightsDocKey()] = res.highlights;
    const cnt = getMergedEpisodeHighlights().length;
    const warnCnt = getMergedEpisodeHighlights().filter((x) => x.auditStatus === "warn").length;
    showToast(`✅ 智谱（${res.highlights.model} · ${(res.highlights.elapsedMs / 1000).toFixed(1)}s）已标出 ${cnt} 个重点镜${warnCnt ? `（含 ${warnCnt} 条审查建议）` : "（全部过关）"}`);
  } catch (err) {
    showToast(`智谱标重点失败：${err?.message || err}`);
  } finally {
    hlUiState.scanning = false;
    if (rescanBtn) {
      rescanBtn.disabled = false;
      rescanBtn.textContent = "✨ 智谱标重点 + 审查";
    }
    renderSegmentBar();
    const curV = getCurrentVideo();
    if (curV) {
      renderTimelineShots(curV);
      const eff = getEffectiveShots(curV);
      renderHudHighlight(curV, eff[state.reelShotIdx] || eff[0]);
    }
    if (!$("highlightsModal")?.classList.contains("hidden")) renderHighlightsModal();
  }
}

function renderHudHighlight(v, shot) {
  const btn = $("hudHighlightBtn");
  if (!btn) return;
  if (!v || !shot) {
    btn.classList.add("hidden");
    return;
  }
  btn.classList.remove("hidden");
  const hl = getShotHighlight(v, shot.shotNo);
  if (hl) {
    const m = HL_META[hl.type] || HL_META.hype;
    btn.className = `hud-hl-btn ${m.cls}`;
    btn.textContent = `${m.icon} ${m.label}${hl.auditStatus === "warn" ? " ⚠️" : ""}`;
    btn.title = [
      `${m.icon} ${m.label}：${hl.reason || ""}`,
      hl.auditNote ? `${hl.auditStatus === "warn" ? "⚠️ 审查建议" : "✅ 审查"}：${hl.auditNote}` : "",
      "（点击切换：打戏 → 高燃 → 搞笑 → 名场面 → 取消）",
    ].filter(Boolean).join("\n");
  } else {
    btn.className = "hud-hl-btn is-none";
    btn.textContent = "☆";
    btn.title = "点击手动标本镜为重点（⚔️打戏 / 🔥高燃 / 😂搞笑 / ⭐名场面）";
  }
  btn.onclick = (e) => {
    e.stopPropagation();
    cycleManualShotHighlight(v, shot.shotNo);
  };
}

function openHighlightsModal(autoScanIfEmpty = false) {
  const modal = $("highlightsModal");
  if (!modal) return;
  modal.classList.remove("hidden");
  renderHighlightsModal();
  const rec = getEpisodeHighlightsRecord();
  if (autoScanIfEmpty && (!rec || !rec.analyzedAt) && !hlUiState.scanning) {
    runZhipuHighlightsAnalysis();
  }
}

function renderHighlightsModal() {
  const body = $("hlModalBody");
  const titleEl = $("hlModalTitle");
  const metaEl = $("hlMetaBadge");
  if (!body) return;
  const docLabel = (state.currentDocName || "当前集").replace(/\.md$/i, "");
  if (titleEl) titleEl.textContent = `🔥 ${docLabel} 重点镜头 · 打戏 / 高燃 / 搞笑 / 名场面`;

  const rec = getEpisodeHighlightsRecord();
  const list = getMergedEpisodeHighlights();
  const docVideos = getDocVideos();
  const totalShots = docVideos.reduce((acc, v) => acc + (v.shots || []).length, 0);

  if (metaEl) {
    metaEl.textContent = rec?.analyzedAt
      ? `${rec.model || "glm"} · ${list.length}/${totalShots}镜`
      : `共 ${totalShots} 镜 · 尚未智谱扫描`;
  }

  if (hlUiState.scanning && !list.length) {
    body.innerHTML = `<div style="padding:36px 20px;text-align:center;color:var(--text-dim);">
      <div style="font-size:26px;margin-bottom:8px;">🔥</div>
      <div style="font-size:13.5px;font-weight:600;color:var(--text-strong);margin-bottom:4px;">智谱正在独立通读整集 ${docVideos.length} 段（共 ${totalShots} 镜）…</div>
      <div class="muted-xs">筛选核心打戏 / 高燃奇观 / 出圈名场面，并顺手做一轮动作穿模与节奏审查（约 5～10 秒）</div>
    </div>`;
    return;
  }

  if (!list.length) {
    body.innerHTML = `<div style="padding:32px 20px;text-align:center;">
      <div style="font-size:28px;margin-bottom:8px;">⚔️ 🔥 ⭐</div>
      <div style="font-size:13.5px;font-weight:600;color:var(--text-strong);margin-bottom:6px;">还没有梳理本集的打戏与名场面</div>
      <div class="muted-xs" style="max-width:420px;margin:0 auto 14px;line-height:1.6;">
        点右上角「✨ 智谱标重点 + 审查」，智谱会通读整集把最值钱的 15%～25% 核心镜头拎出来并顺手查硬伤（结果本地永久缓存，不重复扣费）；你也可以随时在监视器顶部点 ☆ 手动标记。
      </div>
      <button type="button" class="btn btn-sm btn-accent" id="hlEmptyStartBtn">✨ 立即用智谱梳理本集重点 + 审查</button>
    </div>`;
    $("hlEmptyStartBtn").onclick = () => runZhipuHighlightsAnalysis();
    return;
  }

  // 1. 全集高光分布热力条（1 秒看穿冷场）
  const curV = getCurrentVideo();
  const bySeg = new Map();
  for (const it of list) {
    if (!bySeg.has(it.segNum)) bySeg.set(it.segNum, []);
    bySeg.get(it.segNum).push(it);
  }
  const heatCellsHtml = docVideos
    .map((v) => {
      const sn = Number(v.segNum);
      const arr = bySeg.get(sn) || [];
      const hasFight = arr.some((x) => x.type === "fight");
      const hasHype = arr.some((x) => x.type === "hype");
      const hasComedy = arr.some((x) => x.type === "comedy");
      const hasIconic = arr.some((x) => x.type === "iconic");
      const cls = hasFight ? "is-fight" : hasHype ? "is-hot" : hasComedy ? "is-comedy" : hasIconic ? "is-iconic" : "";
      const icons = [hasFight ? "⚔️" : "", hasHype ? "🔥" : "", hasComedy ? "😂" : "", hasIconic ? "⭐" : ""].filter(Boolean).join("") || "·";
      const isCur = curV && curV.id === v.id ? "is-cur" : "";
      const tip = arr.length
        ? `${v.title}（${arr.length}个重点镜）：${arr.map((x) => `镜${x.shotNo} ${x.reason}`).join("；")}`
        : `${v.title}（普通文戏/过场，无重点标）`;
      return `<div class="hl-heat-cell ${cls} ${isCur}" data-heat-vid="${escapeHtml(v.id)}" title="${escapeHtml(tip)}">
        <span>${String(sn).padStart(2, "0")}</span>
        <span style="font-size:10px;line-height:1.1;">${icons}</span>
      </div>`;
    })
    .join("");

  const cntFight = list.filter((x) => x.type === "fight").length;
  const cntHype = list.filter((x) => x.type === "hype").length;
  const cntComedy = list.filter((x) => x.type === "comedy").length;
  const cntIconic = list.filter((x) => x.type === "iconic").length;
  const cntWarn = list.filter((x) => x.auditStatus === "warn").length;
  const filtered = list.filter((x) => {
    if (hlUiState.filter === "all") return true;
    if (hlUiState.filter === "warn") return x.auditStatus === "warn";
    return x.type === hlUiState.filter;
  });

  // 统计未出图重点镜数，便于提示省钱额度
  let needGenCnt = 0;
  for (const it of list) {
    const dv = docVideos.find((x) => x.id === it.videoId || Number(x.segNum) === Number(it.segNum));
    if (!dv) continue;
    const dSegSt = getSegState(dv.id);
    const ds = getEffectiveShots(dv).find((x) => Number(x.shotNo) === Number(it.shotNo));
    if (!ds) continue;
    const k = String(ds.shotNo);
    const hasImg = Boolean(dSegSt?.shotImages?.[k]);
    const savedH = dSegSt?.shotImageHashes?.[k];
    if (!hasImg || (savedH && savedH !== computeShotHash(ds))) needGenCnt++;
  }

  body.innerHTML = `
    <div class="hl-heat-wrap">
      <div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:var(--text-dim);">
        <span>📊 全集高光分布热力条（亮格=打戏/高燃/名场面 · 灰格=普通文戏 · 点击直跳）</span>
        <span>占比 ${totalShots ? Math.round((list.length / totalShots) * 100) : 0}%（${list.length}/${totalShots}镜）</span>
      </div>
      <div class="hl-heat-strip">${heatCellsHtml}</div>
      ${rec?.episodePacingVerdict ? `<div class="hl-verdict">🎯 <strong>节奏诊断：</strong>${escapeHtml(rec.episodePacingVerdict)}</div>` : ""}
    </div>

    <div class="hl-toolbar">
      <div class="hl-filters">
        <button type="button" class="hl-filter-btn ${hlUiState.filter === "all" ? "active" : ""}" data-hl-f="all">全部 (${list.length})</button>
        <button type="button" class="hl-filter-btn ${hlUiState.filter === "fight" ? "active" : ""}" data-hl-f="fight">⚔️ 打戏 (${cntFight})</button>
        <button type="button" class="hl-filter-btn ${hlUiState.filter === "hype" ? "active" : ""}" data-hl-f="hype">🔥 高燃 (${cntHype})</button>
        <button type="button" class="hl-filter-btn ${hlUiState.filter === "comedy" ? "active" : ""}" data-hl-f="comedy">😂 搞笑 (${cntComedy})</button>
        <button type="button" class="hl-filter-btn ${hlUiState.filter === "iconic" ? "active" : ""}" data-hl-f="iconic">⭐ 名场面 (${cntIconic})</button>
        ${cntWarn ? `<button type="button" class="hl-filter-btn ${hlUiState.filter === "warn" ? "active" : ""}" data-hl-f="warn" style="color:#fcd34d;">⚠️ 审查建议 (${cntWarn})</button>` : ""}
      </div>
      <button type="button" class="btn btn-xs btn-success" id="hlGenOnlyBtn" title="跳过普通文戏，只用 Gemini 1K 给本集标出的重点镜出图（省约75%额度）">
        🍌 ${needGenCnt > 0 ? `仅生重点镜图 (${needGenCnt}镜)` : "重点镜图已齐全 ✓"}
      </button>
    </div>

    <div class="hl-list">
      ${
        filtered.length
          ? filtered
              .map((it) => {
                const m = HL_META[it.type] || HL_META.hype;
                const isWarn = it.auditStatus === "warn";
                return `<div class="hl-item ${isWarn ? "is-warn" : ""}" data-hl-seg="${it.segNum}" data-hl-shot="${it.shotNo}" data-hl-vid="${escapeHtml(it.videoId)}">
                  <div class="hl-item-main">
                    <div class="hl-item-hd">
                      <span class="hl-type-pill ${m.cls}">${m.icon} ${m.label}</span>
                      <span>${escapeHtml(it.segTitle)} · 镜${it.shotNo}（${it.duration}s）</span>
                      <span class="muted-xs" style="font-weight:400;">${escapeHtml(it.shotTitle)}</span>
                    </div>
                    <div class="hl-item-reason">${escapeHtml(it.reason || "重点镜头")}</div>
                    ${
                      it.auditNote
                        ? `<div class="hl-item-audit ${isWarn ? "warn" : "ok"}">${isWarn ? "⚠️ 审查建议：" : "✅ 审查："}${escapeHtml(it.auditNote)}</div>`
                        : ""
                    }
                  </div>
                  <div class="hl-item-acts">
                    <button type="button" class="btn btn-xs ${isWarn ? "btn-warning" : "btn-ghost"} hl-fix-btn" data-hl-seg="${it.segNum}" data-hl-shot="${it.shotNo}" data-hl-vid="${escapeHtml(it.videoId)}" data-hl-note="${escapeHtml(it.auditNote || it.reason || "")}" title="跳到该镜并把问题直接带入右侧讨论/秒改框">${isWarn ? "⚡ 送去改" : "✎ 精修"}</button>
                    <button type="button" class="btn btn-xs btn-ghost hl-dismiss-btn" data-hl-seg="${it.segNum}" data-hl-shot="${it.shotNo}" title="不算重点，取消标记">✕</button>
                  </div>
                </div>`;
              })
              .join("")
          : `<div class="muted-note" style="text-align:center;padding:20px;">当前筛选下暂无重点镜头</div>`
      }
    </div>
  `;

  body.querySelectorAll("[data-heat-vid]").forEach((el) => {
    el.onclick = () => {
      if (state.activePage !== "edit") switchPage("edit");
      selectSegment(el.dataset.heatVid);
      $("highlightsModal")?.classList.add("hidden");
    };
  });
  body.querySelectorAll("[data-hl-f]").forEach((btn) => {
    btn.onclick = () => {
      hlUiState.filter = btn.dataset.hlF;
      renderHighlightsModal();
    };
  });
  const genBtn = $("hlGenOnlyBtn");
  if (genBtn) {
    genBtn.onclick = () => {
      $("highlightsModal")?.classList.add("hidden");
      requestVisualFrames("gemini_highlights");
    };
  }
  body.querySelectorAll(".hl-item").forEach((row) => {
    row.onclick = (e) => {
      if (e.target.closest("button")) return;
      const item = list.find((x) => Number(x.segNum) === Number(row.dataset.hlSeg) && Number(x.shotNo) === Number(row.dataset.hlShot));
      if (item) jumpToHighlightShot(item, true);
    };
  });
  body.querySelectorAll(".hl-fix-btn").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const item = list.find((x) => Number(x.segNum) === Number(btn.dataset.hlSeg) && Number(x.shotNo) === Number(btn.dataset.hlShot));
      if (!item) return;
      jumpToHighlightShot(item, true);
      if (!state.rightPanelOpen) {
        state.rightPanelOpen = true;
        applyPanelVisibility();
      }
      const fixMsg = item.auditStatus === "warn" && item.auditNote
        ? `镜${item.shotNo}（${(HL_META[item.type] || HL_META.hype).label}）按审查建议优化：${item.auditNote}`
        : `镜${item.shotNo}（${(HL_META[item.type] || HL_META.hype).label}）精修：`;
      if (window.DirectorChat?.prefillShotFix) {
        window.DirectorChat.prefillShotFix(item.shotNo, fixMsg, false);
      } else if ($("annNoteInput")) {
        $("annNoteInput").value = fixMsg;
        $("annNoteInput").focus();
      }
      showToast(`⚡ 已跳到 镜${item.shotNo} 并带入审查建议，直接发右侧「秒改/讨论」即可！`);
    };
  });
  body.querySelectorAll(".hl-dismiss-btn").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      dismissHighlightItem(Number(btn.dataset.hlSeg), Number(btn.dataset.hlShot));
    };
  });
}

const SCOPE_LABELS = {
  storyboard_only: "🟢 仅改分镜·不动剧本",
  allow_micro_script: "🟡 允许微调剧本",
  rewrite_script_first: "🔴 先改剧本再重排",
};

const STATUS_ICON = {
  待出分镜图: "⚪",
  分镜图初审: "🖼️",
  待生视频: "🎬",
  视频精审: "🔍",
  定稿过审: "🟢",
};

const PLAYBACK_RATE_STORAGE_KEY = "myw_review_default_speed_v1";
const DEFAULT_PLAYBACK_RATE = 1.5;

function loadSavedPlaybackRate() {
  try {
    const raw = localStorage.getItem(PLAYBACK_RATE_STORAGE_KEY);
    if (raw != null && raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n) && n >= 0.5 && n <= 3.0) return n;
    }
  } catch {}
  return DEFAULT_PLAYBACK_RATE;
}

function savePlaybackRate(rate) {
  try {
    localStorage.setItem(PLAYBACK_RATE_STORAGE_KEY, String(rate));
  } catch {}
}

function formatPlaybackRate(rate) {
  const r = Number(rate) || DEFAULT_PLAYBACK_RATE;
  return Number.isInteger(r) ? `${r}.0x` : `${r}x`;
}

const state = {
  playbackRate: loadSavedPlaybackRate(),
  dramas: [],
  currentDramaId: null,
  drama: null,
  draft: null,
  episodeAuditSummary: {},
  currentDocName: null,
  currentVideoId: null,
  lastVideoByDoc: {},
  lastShotByVideo: {},
  activePage: "edit", // media | scriptboard | edit | compare | deliver
  stageMode: "reel", // reel | storyboard | video
  versionView: "orig", // orig | ai
  leftDrawerTab: "action", // action | script | shots
  leftDrawerOpen: true,
  rightPanelOpen: true,
  dualViewerOpen: false,
  popoutOpen: false,
  sbViewMode: "both", // overview | script | both | shots
  sbScriptScope: "full", // full | seg (used in 'script' mode)
  sbFilterChar: "", // character name highlight filter in overview/script
  sbCharOnlyMode: false, // when true in full-script mode, hide segments without active character
  sbOvLayout: "A", // A (心跳+审戏卡) | B (人物泳道) | C (秒数节奏波浪)
  sbOvCompact: false, // compact mode for Layout A
  sbOvSelectedSeg: 0, // highlighted segment in overview A/B/C

  // Track & Composer
  selectedTrack: "分镜",
  filterAllTracks: false,
  selectedScope: "storyboard_only",
  selectedQuickTags: new Set(),
  pendingFrame: null,
  pendingAssetName: null,
  pendingDialogue: null,

  // 3-Color Semantic Drawover (normalized 0..1 coordinates!)
  drawTool: "off", // off | pen-red | arrow-yellow | box-green
  symbolEditMode: false,
  symbolDrag: null,
  drawStrokes: [],
  isDrawing: false,
  drawStart: null,
  currentPenPoints: [],

  // Storyboard Reel & Multi-track Timeline
  activeBoardIdx: 0,
  reelShotIdx: 0,
  reelPlaying: false,
  reelPlaySeq: 0,
  reelRaf: null,
  reelShotStartedAt: 0,
  sliceCache: {},
  currentSlices: [],
  tlZoom: 1.0,
  currentTimeSec: 0,
  autoNextSeg: true,

  // Seam & Full episode
  seamLoop: null,
  fullPlayIdx: 0,
  fullTimer: null,

  // AI Status & Compare Modal
  aiStatus: { state: "idle", stage: "" },
  aiPollTimer: null,
  activeCompareAnnId: null,
  compareMode: "left", // left | right | both
  compareDemoTimer: null,
  compareDemoSeq: 0,

  // Misc
  saveTimer: null,
  lightboxAsset: null,
  recentItems: [],
  recentFilter: "all",
  recentModalMode: "all",
  // Multi-role Neural TTS (edge-tts)
  ttsAvailable: false,
  ttsVoices: [],
  ttsUrlCache: {}, // key -> mp3 url
  ttsPendingMap: {}, // key -> Promise<string|null>
  ttsPlaySeq: 0,
  ttsResolveDone: null,
  ttsFallbackTimer: null,
};

const $ = (id) => document.getElementById(id);

function showToast(msg, actionOpts = null) {
  const t = $("toast");
  t.innerHTML = "";
  const span = document.createElement("span");
  span.textContent = msg;
  t.appendChild(span);
  if (actionOpts && actionOpts.label && typeof actionOpts.onClick === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-act-btn";
    btn.textContent = actionOpts.label;
    btn.onclick = () => {
      t.classList.add("hidden");
      actionOpts.onClick();
    };
    t.appendChild(btn);
  }
  t.classList.remove("hidden");
  clearTimeout(t._timer);
  const ms = actionOpts?.durationMs || (actionOpts ? 9000 : 2700);
  t._timer = setTimeout(() => t.classList.add("hidden"), ms);
}

function fmtSec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = (s % 60).toFixed(1).padStart(4, "0");
  return `${String(m).padStart(2, "0")}:${r}`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getDocVideos() {
  if (!state.drama) return [];
  return (state.drama.videos || []).filter((v) => !state.currentDocName || v.docName === state.currentDocName);
}

function getCurrentVideo() {
  return (state.drama?.videos || []).find((v) => v.id === state.currentVideoId) || null;
}

function getSegState(videoId) {
  if (!state.draft.segmentState) state.draft.segmentState = {};
  if (!state.draft.segmentState[videoId]) {
    state.draft.segmentState[videoId] = {
      status: "待出分镜图",
      uploadedVideos: [],
      selectedVideoUrl: null,
      storyboardImages: [],
      activeRefId: null,
      refIn: 0,
      refOut: 15,
      trimmedRefPath: null,
      extractDims: ["光影色调", "剪辑节奏", "景别运镜", "情绪表演"],
      directorVision: "",
      patch: { enabled: false, cutSec: 0, mode: "tail", tailFramePath: null },
      bgm: { url: null, name: "", absPath: null, offsetSec: 0, volume: 0.35, beats: [] },
      lockedShots: [],
      shotDurationOverrides: {},
      aiShotOverrides: {}, // { [shotNo]: { imageUrl, camera, action, dialogue, duration } }
    };
  }
  const st = state.draft.segmentState[videoId];
  if (!st.bgm) st.bgm = { url: null, name: "", absPath: null, offsetSec: 0, volume: 0.35, beats: [] };
  if (!st.lockedShots) st.lockedShots = [];
  if (!st.shotDurationOverrides) st.shotDurationOverrides = {};
  if (!st.aiShotOverrides) st.aiShotOverrides = {};
  return st;
}

function getCustomTags() {
  if (!state.draft) return [];
  if (!Array.isArray(state.draft.customTags)) state.draft.customTags = [];
  return state.draft.customTags;
}

/**
 * Compute effective shot timings honoring director's timeline duration nudges & AI version view
 */
function getEffectiveShots(v) {
  const shots = v?.shots || [];
  if (!shots.length) return [];
  const segSt = getSegState(v.id);
  const useAi = state.versionView === "ai";
  let cursor = 0;
  return shots.map((s) => {
    const aiOv = segSt.aiShotOverrides?.[String(s.shotNo)] || null;
    const manualDur = segSt.shotDurationOverrides?.[String(s.shotNo)];
    const dur = Math.max(
      0.5,
      Number((useAi && aiOv?.duration != null ? aiOv.duration : manualDur != null ? manualDur : s.duration) || 2.5)
    );
    const startSec = cursor;
    cursor += dur;
    return {
      ...s,
      origDuration: s.duration,
      duration: Number(dur.toFixed(1)),
      startSec: Number(startSec.toFixed(2)),
      endSec: Number(cursor.toFixed(2)),
      camera: useAi && aiOv?.camera ? aiOv.camera : s.camera,
      action: useAi && aiOv?.action ? aiOv.action : s.action,
      vfx: useAi && aiOv?.vfx ? aiOv.vfx : s.vfx,
      reaction: useAi && aiOv?.reaction ? aiOv.reaction : s.reaction,
      env: useAi && aiOv?.env ? aiOv.env : s.env,
      sfx: useAi && aiOv?.sfx ? aiOv.sfx : s.sfx,
      dialogue: useAi && aiOv?.dialogue ? aiOv.dialogue : s.dialogue,
      aiOverride: aiOv,
      durModified: manualDur != null && Number(manualDur) !== Number(s.duration),
    };
  });
}

function getEffectiveTotalDuration(v) {
  const eff = getEffectiveShots(v);
  if (eff.length) return eff[eff.length - 1].endSec;
  return Number(v?.duration || 20);
}

function scheduleSave() {
  if (!state.currentDramaId || !state.draft) return;
  $("saveIndicator").textContent = "保存中…";
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(async () => {
    try {
      const res = await reviewApi.saveDraft(state.currentDramaId, state.draft);
      if (res?.merged && res?.draft) {
        state.draft = res.draft;
        renderAll();
        if (!$("compareAnnModal").classList.contains("hidden")) renderCompareModal();
      } else if (res?.draftRev != null) {
        state.draft.draftRev = res.draftRev;
      }
      $("saveIndicator").textContent = `已存 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    } catch {
      $("saveIndicator").textContent = "保存失败";
    }
  }, 420);
}

function getAllVideoSources(v) {
  const segSt = getSegState(v.id);
  const list = [];
  (segSt.uploadedVideos || []).forEach((u, idx) => {
    list.push({ label: `📥 本地 v${segSt.uploadedVideos.length - idx} (${u.name})`, url: u.url, source: "local-upload", id: u.id });
  });
  (v.moyuwanVideos || []).forEach((m, idx) => {
    list.push({
      label: `🎬 墨鱼丸 v${v.moyuwanVideos.length - idx}${m.id === v.activeMoyuwanVideoId ? " ★" : ""}`,
      url: m.url,
      source: "moyuwan",
      id: m.id,
    });
  });
  return list;
}

function getActiveVideoUrl(v) {
  const segSt = getSegState(v.id);
  const sources = getAllVideoSources(v);
  if (segSt.selectedVideoUrl && sources.some((s) => s.url === segSt.selectedVideoUrl)) return segSt.selectedVideoUrl;
  return sources[0]?.url || null;
}

function svgIc(name, cls = "ic-xs") {
  return `<svg class="ic ${cls}"><use href="#ic-${name}"/></svg>`;
}

function setPlayBtnState(playing) {
  const btn = $("playPauseBtn");
  if (!btn) return;
  btn.innerHTML = playing ? `${svgIc("pause")}<span>暂停</span>` : `${svgIc("play")}<span>播放</span>`;
}

function applyTheme(theme) {
  const isLight = theme === "light";
  document.body.classList.toggle("theme-light", isLight);
  $("themeIconSun")?.classList.toggle("hidden", !isLight);
  $("themeIconMoon")?.classList.toggle("hidden", isLight);
  if ($("themeToggleLabel")) $("themeToggleLabel").textContent = isLight ? "深灰" : "简白";
  try { localStorage.setItem("review_studio_theme", isLight ? "light" : "dark"); } catch {}
}

function initTheme() {
  let saved = "dark";
  try { saved = localStorage.getItem("review_studio_theme") || "dark"; } catch {}
  applyTheme(saved);
}

// ==========================================================================
// Init & Load
// ==========================================================================
const NAV_STORAGE_KEY = `reviewStudio_navState_v1_${ACTIVE_WORKSPACE_ID}`;
function saveNavState() {
  try {
    localStorage.setItem(
      NAV_STORAGE_KEY,
      JSON.stringify({
        dramaId: state.currentDramaId || "",
        docName: state.currentDocName || "",
        videoId: state.currentVideoId || "",
        reelShotIdx: Number(state.reelShotIdx || 0),
        page: state.activePage || "edit",
        lastVideoByDoc: state.lastVideoByDoc || {},
        lastShotByVideo: state.lastShotByVideo || {},
      })
    );
  } catch {}
}
function readNavState() {
  try {
    return JSON.parse(localStorage.getItem(NAV_STORAGE_KEY) || "null") || {};
  } catch {
    return {};
  }
}

function rememberShotProgress(videoId, shotIdx, opts = {}) {
  if (!videoId) return;
  const idx = Math.max(0, Number(shotIdx) || 0);
  const prevMem = state.lastShotByVideo[videoId];
  state.lastShotByVideo[videoId] = idx;
  if (prevMem !== idx || opts.forceNavSave) {
    saveNavState();
  }
  if (opts.persistDraft !== false && state.draft) {
    const segSt = getSegState(videoId);
    if (Number(segSt.lastShotIdx ?? -1) !== idx) {
      segSt.lastShotIdx = idx;
      scheduleSave();
    }
  }
}

function getSavedShotIdxForVideo(videoId, shotCount) {
  if (!videoId || shotCount <= 0) return 0;
  const clamp = (n) => Math.max(0, Math.min(Number(n) || 0, shotCount - 1));
  if (state.lastShotByVideo[videoId] != null && Number.isFinite(Number(state.lastShotByVideo[videoId]))) {
    return clamp(state.lastShotByVideo[videoId]);
  }
  const segSt = getSegState(videoId);
  if (segSt?.lastShotIdx != null && Number.isFinite(Number(segSt.lastShotIdx))) {
    return clamp(segSt.lastShotIdx);
  }
  return 0;
}

async function init() {
  initTheme();
  initAutoNextSegPreference();
  const savedNav = readNavState();
  if (savedNav.lastVideoByDoc && typeof savedNav.lastVideoByDoc === "object") {
    state.lastVideoByDoc = { ...savedNav.lastVideoByDoc };
  }
  if (savedNav.lastShotByVideo && typeof savedNav.lastShotByVideo === "object") {
    state.lastShotByVideo = { ...savedNav.lastShotByVideo };
  }
  const res = await reviewApi.listDramas();
  state.dramas = res.dramas || [];
  $("dramaSelect").innerHTML = state.dramas
    .map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.name)}${d.active ? " (当前)" : ""}</option>`)
    .join("");
  const urlParams = new URLSearchParams(window.location.search);
  const urlDramaRaw = urlParams.get("dramaId") || "";
  const urlDocRaw = urlParams.get("doc") || "";
  const urlDrama = urlDramaRaw && state.dramas.some((d) => d.id === urlDramaRaw) ? urlDramaRaw : null;
  const boundDrama = res.workspace?.moyuwanDramaId && state.dramas.some((d) => d.id === res.workspace.moyuwanDramaId) ? res.workspace.moyuwanDramaId : null;
  const isUnboundCustomWs = Boolean(res.workspace && !res.workspace.isDefault && !res.workspace.moyuwanDramaId);
  const restoredDrama = savedNav.dramaId && state.dramas.some((d) => d.id === savedNav.dramaId) ? savedNav.dramaId : null;
  state.currentDramaId =
    urlDrama ||
    boundDrama ||
    (isUnboundCustomWs ? "__workspace__" : null) ||
    restoredDrama ||
    res.activeId ||
    state.dramas[0]?.id;
  $("dramaSelect").value = state.currentDramaId;
  const canRestoreNav = Boolean(!urlDocRaw && restoredDrama && restoredDrama === state.currentDramaId);
  await loadSelectedDrama(state.currentDramaId, {
    preferDocName: urlDocRaw || (canRestoreNav ? savedNav.docName : ""),
    preferVideoId: canRestoreNav ? savedNav.videoId : "",
    preferShotIdx: canRestoreNav ? Number(savedNav.reelShotIdx || 0) : 0,
    preferUnreviewed: !urlDocRaw,
  });
  bindGlobalEvents();
  initSplitters();
  initSpeechRecognition();
  if (getDocVideos().length === 0) {
    // 刚开盘的新项目（仅有原著/Stage 0 大纲、尚未有分镜或单集剧本）：自动直达「📖 小说原著」单元大纲拍板卡
    switchPage("novel");
  } else if (savedNav.page && ["novel", "create", "media", "scriptboard", "edit", "compare", "deliver"].includes(savedNav.page)) {
    switchPage(savedNav.page);
  }
  initWorkspaceLiveEvents();
  let bootedToolVersion = "";
  try {
    const vInfo = await reviewApi.listVersions(state.currentDramaId);
    if (vInfo.toolVersion) {
      bootedToolVersion = vInfo.toolVersion;
      $("toolVersionBadge").textContent = vInfo.toolVersion;
    }
  } catch {}
  // 自动检测后台版本升级：切回页面时若发现服务端已升级，自动刷新拉取新版界面（避免卡在老页面看不到新功能/新图）
  const checkToolVersionUpgrade = async () => {
    if (!bootedToolVersion || document.hidden) return;
    try {
      const vInfo = await reviewApi.listVersions(state.currentDramaId);
      if (vInfo.toolVersion && vInfo.toolVersion !== bootedToolVersion) {
        const ae = document.activeElement;
        const isTyping = ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
        if (!isTyping) {
          bootedToolVersion = vInfo.toolVersion;
          showToast(`✨ 审片台已升级到 ${vInfo.toolVersion}，正在自动刷新加载最新界面…`);
          setTimeout(() => location.reload(), 600);
        } else {
          showToast(`✨ 审片台已升级到 ${vInfo.toolVersion}，按 Cmd+R 即可切到新版界面`);
        }
      }
    } catch {}
  };
  window.addEventListener("focus", checkToolVersionUpgrade);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkToolVersionUpgrade(); });
  try {
    const tInfo = await reviewApi.listTtsVoices();
    state.ttsAvailable = Boolean(tInfo.available);
    state.ttsVoices = tInfo.voices || [];
  } catch {}
  checkAiStatusOnce();
  if ($("reelTtsChk")?.checked) prefetchCurrentSegmentTts(true);
}

function initWorkspaceLiveEvents() {
  if (window.__WS_SSE_SOURCE__) {
    try { window.__WS_SSE_SOURCE__.close(); } catch {}
  }
  if (typeof EventSource === "undefined") return;
  // EventSource 无法带 X-Workspace 头，必须显式用 ?ws= 锁定与当前页面一致的工作区（防监听到默认仓）
  const wsId = window.__REVIEW_WS__ || new URLSearchParams(window.location.search).get("ws") || "default";
  const sseUrl = `/api/events?ws=${encodeURIComponent(wsId)}`;
  const es = new EventSource(sseUrl);
  window.__WS_SSE_SOURCE__ = es;
  let reloadTimer = null;
  es.addEventListener("workspace-changed", (ev) => {
    let info = {};
    try { info = JSON.parse(ev.data || "{}"); } catch {}
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(async () => {
      const ae = document.activeElement;
      const isTyping = ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
      if (isTyping) {
        showToast(`⚡ 检测到新文件「${info.file || "更新"}」，输入完成后将自动同步`);
        return;
      }
      try {
        const hadVideos = getDocVideos().length;
        await loadSelectedDrama(state.currentDramaId, {
          preferDocName: state.currentDocName,
          preferVideoId: state.currentVideoId,
          preferShotIdx: state.reelShotIdx,
          preserveStageMode: true,
        });
        if (state.activePage === "novel" || info.scope === "script" || info.scope === "novel") {
          window.NovelStudio?.refresh?.();
        }
        const nowVideos = getDocVideos().length;
        if (hadVideos === 0 && nowVideos > 0 && info.scope === "script") {
          showToast(`✨ 检测到新剧本「${info.file || ""}」，已自动加载到「② 剧本分镜」`);
        } else {
          showToast(`⚡ 工作区已热更新（${info.file || info.scope || "最新内容"}）`);
        }
      } catch {}
    }, 350);
  });
  es.addEventListener("discuss-updated", (ev) => {
    let info = {};
    try { info = JSON.parse(ev.data || "{}"); } catch {}
    window.DirectorChat?.onRemoteDiscussUpdated?.(info);
  });
  es.addEventListener("ai-status-updated", (ev) => {
    let info = {};
    try { info = JSON.parse(ev.data || "{}"); } catch {}
    if (!info?.dramaId || info.dramaId !== state.currentDramaId || !info.status) return;
    state.aiStatus = info.status;
    renderAiLivePill();
    const s = info.status.state;
    if (s === "queued" || s === "processing" || s === "running") {
      startAiPolling();
    }
  });
  es.addEventListener("ai-response-ready", (ev) => {
    let info = {};
    try { info = JSON.parse(ev.data || "{}"); } catch {}
    if (!info?.dramaId || info.dramaId !== state.currentDramaId) return;
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    checkAiStatusOnce({ forceReload: true, pushedStatus: info.status || null, pushedDraftRev: info.draftRev || null });
  });
}

function isSegmentReviewed(videoId) {
  if (!videoId) return false;
  const segSt = getSegState(videoId);
  const revSt = segSt.reviewStatus || (segSt.locked ? "approved" : "editing");
  return Boolean(segSt.humanSeen || revSt === "approved" || segSt.status === "定稿过审");
}

function getVideosForDoc(docName) {
  return (state.drama?.videos || []).filter((v) => !docName || v.docName === docName);
}

function findUnreviewedTarget(docs, preferDocName = "", preferVideoId = "") {
  const validDocs = Array.isArray(docs) ? docs.filter(Boolean) : [];
  if (!validDocs.length) return null;

  // 1) 若指定了目标集（例如刷新前所在集）：优先留在当前未审核段，否则找本集第一个未审核段，再顺延往后找下一集未审核段
  if (preferDocName && validDocs.includes(preferDocName)) {
    const curVideos = getVideosForDoc(preferDocName);
    if (preferVideoId && curVideos.some((v) => v.id === preferVideoId) && !isSegmentReviewed(preferVideoId)) {
      return { docName: preferDocName, videoId: preferVideoId, jumped: false };
    }
    const firstUnrev = curVideos.find((v) => !isSegmentReviewed(v.id));
    if (firstUnrev) {
      return {
        docName: preferDocName,
        videoId: firstUnrev.id,
        jumped: firstUnrev.id !== preferVideoId,
      };
    }
    // 本集全部审过，往后续集找第一个未审核段
    const curIdx = validDocs.indexOf(preferDocName);
    for (let i = curIdx + 1; i < validDocs.length; i++) {
      const nextVids = getVideosForDoc(validDocs[i]);
      const hit = nextVids.find((v) => !isSegmentReviewed(v.id));
      if (hit) {
        return { docName: validDocs[i], videoId: hit.id, jumped: true };
      }
    }
    return null;
  }

  // 2) 冷启动/无上次记录：优先找「正在审但尚未审完」的最新一集（已有打勾且还有未打勾）
  let inProgressHit = null;
  let lastAllDoneIdx = -1;
  for (let i = 0; i < validDocs.length; i++) {
    const vids = getVideosForDoc(validDocs[i]);
    if (!vids.length) continue;
    const reviewedCnt = vids.filter((v) => isSegmentReviewed(v.id)).length;
    if (reviewedCnt > 0 && reviewedCnt < vids.length) {
      const firstUnrev = vids.find((v) => !isSegmentReviewed(v.id));
      if (firstUnrev) inProgressHit = { docName: validDocs[i], videoId: firstUnrev.id, jumped: true };
    } else if (reviewedCnt === vids.length) {
      lastAllDoneIdx = i;
    }
  }
  if (inProgressHit) return inProgressHit;

  // 3) 若没有半途中的集，但前面有全集审完的集，顺延到它的下一集第1个未审核段
  if (lastAllDoneIdx >= 0) {
    for (let i = lastAllDoneIdx + 1; i < validDocs.length; i++) {
      const vids = getVideosForDoc(validDocs[i]);
      const hit = vids.find((v) => !isSegmentReviewed(v.id));
      if (hit) return { docName: validDocs[i], videoId: hit.id, jumped: true };
    }
  }
  return null;
}

async function loadSelectedDrama(dramaId, opts = {}) {
  state.currentDramaId = dramaId;
  if ($("dramaSelect")) $("dramaSelect").value = dramaId;
  const { drama, draft } = await reviewApi.loadDrama(dramaId);
  state.drama = drama;
  state.draft = draft || { dramaId, segmentState: {}, referenceLibrary: [], annotations: [], positives: [], customTags: [] };
  if (!state.draft.referenceLibrary) state.draft.referenceLibrary = [];
  if (!state.draft.annotations) state.draft.annotations = [];
  if (!state.draft.positives) state.draft.positives = [];

  const docs = (drama.documents || []).map((d) => (typeof d === "string" ? d : d?.name || "")).filter(Boolean);
  $("docSelect").innerHTML =
    docs.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join("") || `<option value="">全部段落</option>`;
  const preferDoc = opts.preferDocName && docs.includes(opts.preferDocName) ? opts.preferDocName : "";

  let autoUnrevTarget = null;
  if (opts.preferUnreviewed) {
    autoUnrevTarget = findUnreviewedTarget(docs, preferDoc, opts.preferVideoId || "");
  }

  // Default to the NEWEST imported storyboard doc (last in list) instead of the oldest legacy doc[0]
  state.currentDocName = autoUnrevTarget?.docName || preferDoc || docs[docs.length - 1] || "";
  $("docSelect").value = state.currentDocName;

  const videos = getDocVideos();
  const desiredVid = autoUnrevTarget?.videoId || opts.preferVideoId || "";
  const preferVid = desiredVid && videos.some((x) => x.id === desiredVid) ? desiredVid : "";
  state.currentVideoId = preferVid || videos[0]?.id || null;
  if (state.currentDocName && state.currentVideoId) {
    state.lastVideoByDoc[state.currentDocName] = state.currentVideoId;
  }
  const firstVid = getCurrentVideo();
  const effShots = firstVid ? getEffectiveShots(firstVid) : [];
  const effCnt = effShots.length;
  const keptExactShot = Boolean(
    preferVid &&
      opts.preferShotIdx != null &&
      (!autoUnrevTarget || !autoUnrevTarget.jumped) &&
      preferVid === opts.preferVideoId
  );
  if (keptExactShot) {
    const savedForVid = getSavedShotIdxForVideo(state.currentVideoId, effCnt);
    const reqIdx = effCnt > 0 ? Math.max(0, Math.min(Number(opts.preferShotIdx) || 0, effCnt - 1)) : 0;
    state.reelShotIdx = reqIdx > 0 ? reqIdx : savedForVid;
  } else if (state.currentVideoId && !isSegmentReviewed(state.currentVideoId)) {
    state.reelShotIdx = getSavedShotIdxForVideo(state.currentVideoId, effCnt);
  } else {
    state.reelShotIdx = 0;
  }
  if (state.currentVideoId && effCnt > 0) {
    state.lastShotByVideo[state.currentVideoId] = state.reelShotIdx;
  }
  if (!opts.preserveStageMode) {
    state.stageMode = firstVid && getActiveVideoUrl(firstVid) ? "video" : "reel";
  }
  saveNavState();
  renderAll();
  if (firstVid && effShots[state.reelShotIdx]) {
    window.DirectorChat?.onShotChanged?.(effShots[state.reelShotIdx].shotNo);
  }
  if (firstVid && (autoUnrevTarget?.jumped || (opts.preferUnreviewed && state.reelShotIdx > 0))) {
    const shotNoDisp = effShots[state.reelShotIdx]?.shotNo || (state.reelShotIdx + 1);
    showToast(`✨ 已续接未审核进度：${formatEpisodeShortLabel(state.currentDocName)} · ${firstVid.title} · 镜${shotNoDisp}`);
  }
  refreshMoyuwanSyncStatus?.();
}

function renderAll() {
  // 纯剧本集（尚未拆分镜）没有镜头/视频，剪辑/对照/交付页无内容可渲染，自动落到「② 剧本分镜」
  const cv = getCurrentVideo();
  const forceScriptBoard = Boolean(cv?.isScriptOnly && ["edit", "compare", "deliver", "media"].includes(state.activePage));
  renderSegmentBar();
  try {
    renderCurrentSegment();
  } catch (err) {
    if (!cv?.isScriptOnly) throw err;
  }
  if (forceScriptBoard) {
    switchPage("scriptboard");
  } else {
    renderActivePageContent();
  }
  updateGlobalCounts();
  renderEpisodeAuditChrome();
  renderMoyuwanSyncBadges?.();
}

function isAnnotationPendingForAi(a) {
  if (!a) return false;
  if (a.aiResponse) {
    return a.aiResponse.status === "rejected";
  }
  return a.aiStatus !== "processing";
}

function updateGlobalCounts() {
  const docVidSet = new Set(getDocVideos().map((v) => v.id));
  const pending = (state.draft?.annotations || []).filter(
    (a) => (!docVidSet.size || docVidSet.has(a.videoId)) && isAnnotationPendingForAi(a)
  ).length;
  $("annTotalCount").textContent = String(pending);
  const poolCnt = (state.drama?.moyuwanStoryboardPool || []).length;
  $("moyuwanBoardCount").textContent = String(poolCnt);
  $("mediaBoardPoolCount").textContent = String(poolCnt);
}

// ==========================================================================
// DaVinci 6-Room Navigation & Panel Toggles
// ==========================================================================
function switchPage(page) {
  const prevPage = state.activePage;
  state.activePage = page;
  saveNavState();
  document.querySelectorAll(".dock-tab").forEach((b) => b.classList.toggle("active", b.dataset.page === page));
  $("pageNovel")?.classList.toggle("hidden", page !== "novel");
  $("pageCreate")?.classList.toggle("hidden", page !== "create");
  $("pageMedia").classList.toggle("hidden", page !== "media");
  $("pageScriptBoard").classList.toggle("hidden", page !== "scriptboard");
  $("pageEdit").classList.toggle("hidden", page !== "edit");
  $("pageCompare").classList.toggle("hidden", page !== "compare");
  $("pageDeliver").classList.toggle("hidden", page !== "deliver");
  $("pageVideoGen")?.classList.toggle("hidden", page !== "videogen");
  $("segmentBar")?.classList.toggle("hidden", page === "create" || page === "novel" || page === "videogen");

  const showRight = (page === "edit" || page === "scriptboard") && state.rightPanelOpen;
  $("directorRightPanel").classList.toggle("hidden", !showRight);
  $("splitCenterRight").classList.toggle("hidden", !showRight);

  if (prevPage === "videogen" && page !== "videogen") {
    try {
      $("videoGenFrame")?.contentWindow?.postMessage({ type: "REVIEW_STAGE_DEACTIVATE" }, "*");
    } catch {}
  }

  if (page === "videogen") {
    // 切入 ④ 视频生成时自动暂停隐藏的外层审片页面视频/音频，减少同渲染进程解码器占用
    ["pageMedia", "pageEdit", "pageCompare", "pageDeliver"].forEach((pid) => {
      const el = $(pid);
      if (!el) return;
      el.querySelectorAll("video, audio").forEach((m) => {
        try { if (!m.paused) m.pause(); } catch {}
      });
    });
    const frame = $("videoGenFrame");
    if (frame) {
      const wsId = new URLSearchParams(window.location.search).get("ws") || state.currentWorkspace?.id || "";
      const docM = /(\d+)/.exec(String(state.currentDocName || ""));
      const epNum = docM ? Number(docM[1]) : 0;
      const curVid = String(state.selectedVideoId || state.currentVideoId || "");
      const qs = new URLSearchParams();
      if (wsId) qs.set("ws", wsId);
      if (epNum > 0) qs.set("chapter", String(epNum));
      const targetUrl = `/videogen${qs.toString() ? "?" + qs.toString() : ""}`;
      if (frame.dataset.loadedWs !== wsId || !frame.getAttribute("src")) {
        frame.dataset.loadedWs = wsId;
        frame.src = targetUrl;
      } else {
        try {
          frame.contentWindow?.postMessage(
            { type: "REVIEW_STAGE_ACTIVATE", wsId, chapter: epNum, videoId: curVid },
            "*"
          );
        } catch {}
      }
    }
  }

  if (prevPage === "create" && page !== "create") {
    window.CreationStudio?.deactivate?.();
  }
  if (page === "create") {
    window.CreationStudio?.activate?.();
  }
  if (page === "novel") {
    window.NovelStudio?.activate?.();
  }

  renderActivePageContent();
  if (page === "edit") {
    requestAnimationFrame(() => {
      resizeDrawCanvas();
      redrawTimelineWaveforms();
    });
  }
}

function syncVideoGenFrameToActiveDoc() {
  const frame = $("videoGenFrame");
  if (!frame) return;
  const wsId = new URLSearchParams(window.location.search).get("ws") || state.currentWorkspace?.id || "";
  const docM = /(\d+)/.exec(String(state.currentDocName || ""));
  const epNum = docM ? Number(docM[1]) : 0;
  const curVid = String(state.selectedVideoId || state.currentVideoId || "");
  const qs = new URLSearchParams();
  if (wsId) qs.set("ws", wsId);
  if (epNum > 0) qs.set("chapter", String(epNum));
  const targetUrl = `/videogen${qs.toString() ? "?" + qs.toString() : ""}`;
  if (frame.dataset.loadedWs !== wsId || !frame.getAttribute("src")) {
    frame.dataset.loadedWs = wsId;
    frame.src = targetUrl;
  } else {
    try {
      frame.contentWindow?.postMessage(
        { type: "REVIEW_STAGE_ACTIVATE", wsId, chapter: epNum, videoId: curVid },
        "*"
      );
    } catch {}
  }
}

function renderActivePageContent() {
  if (state.activePage === "novel") window.NovelStudio?.activate?.();
  else if (state.activePage === "media") renderMediaPage();
  else if (state.activePage === "scriptboard") renderScriptBoardPage();
  else if (state.activePage === "compare") renderComparePage();
  else if (state.activePage === "deliver") renderDeliverPage();
  else if (state.activePage === "videogen") syncVideoGenFrameToActiveDoc();
}

function togglePopoutFocus(forceVal) {
  state.popoutOpen = typeof forceVal === "boolean" ? forceVal : !state.popoutOpen;
  if (state.popoutOpen && state.activePage !== "edit") {
    switchPage("edit");
  }
  document.body.classList.toggle("popout-focus", state.popoutOpen);
  const v = getCurrentVideo();
  if (v) $("popoutSegTitle").textContent = v.title;
  requestAnimationFrame(() => {
    resizeDrawCanvas();
    redrawTimelineWaveforms();
  });
}

function applyPanelVisibility() {
  $("editLeftDrawer").classList.toggle("hidden", !state.leftDrawerOpen);
  $("splitLeftCenter").classList.toggle("hidden", !state.leftDrawerOpen);
  $("toggleLeftBtn").classList.toggle("active", state.leftDrawerOpen);

  const showRight = (state.activePage === "edit" || state.activePage === "scriptboard") && state.rightPanelOpen;
  $("directorRightPanel").classList.toggle("hidden", !showRight);
  $("splitCenterRight").classList.toggle("hidden", !showRight);
  $("toggleRightBtn").classList.toggle("active", state.rightPanelOpen);

  $("dualRefPane").classList.toggle("hidden", !state.dualViewerOpen);
  $("toggleDualBtn").classList.toggle("active", state.dualViewerOpen);
  if (state.dualViewerOpen) syncDualRefViewer();
  requestAnimationFrame(resizeDrawCanvas);
}

function getDramaDocNames() {
  return (state.drama?.documents || [])
    .map((d) => (typeof d === "string" ? d : d?.name || ""))
    .filter(Boolean);
}

function formatEpisodeShortLabel(docName) {
  const raw = String(docName || "").replace(/\.md$/i, "").trim();
  return raw || "全部段落";
}

function switchEpisodeDoc(nextDocName, opts = {}) {
  const target = String(nextDocName || "");
  if (!target || target === state.currentDocName) return;
  if (state.currentDocName && state.currentVideoId) {
    state.lastVideoByDoc[state.currentDocName] = state.currentVideoId;
  }
  stopReelPlayback();
  stopSeamPlayback();
  clearDrawCanvas();
  state.currentDocName = target;
  if ($("docSelect")) $("docSelect").value = target;
  const videos = getDocVideos();
  const rememberedVid = state.lastVideoByDoc[target];
  const hasRemembered = rememberedVid && videos.some((v) => v.id === rememberedVid);
  const firstUnrevVid = videos.find((v) => !isSegmentReviewed(v.id))?.id || null;
  state.currentVideoId = opts.preferLast
    ? videos[videos.length - 1]?.id || null
    : hasRemembered && !isSegmentReviewed(rememberedVid)
    ? rememberedVid
    : firstUnrevVid || (hasRemembered ? rememberedVid : videos[0]?.id || null);
  state.activeBoardIdx = 0;
  const nextV = getCurrentVideo();
  const nextShots = nextV ? getEffectiveShots(nextV) : [];
  state.reelShotIdx =
    nextV && !isSegmentReviewed(nextV.id)
      ? getSavedShotIdxForVideo(nextV.id, nextShots.length)
      : 0;
  state.currentTimeSec = nextShots[state.reelShotIdx]?.startSec || 0;
  state.pendingFrame = null;
  state.pendingDialogue = null;
  state.pendingAssetName = null;
  state.stageMode = nextV && getActiveVideoUrl(nextV) ? "video" : "reel";
  saveNavState();
  renderAll();
  if (nextV && nextShots[state.reelShotIdx]) {
    window.DirectorChat?.onShotChanged?.(nextShots[state.reelShotIdx].shotNo);
  }
  showToast(`已切换到 ${formatEpisodeShortLabel(target)}`);
}

// ==========================================================================
// Episode Post-Audit Pure-Color State & Popover (Zero Icons)
// ==========================================================================
function formatAuditTimeShort(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return hhmm;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
}

function getEpisodeAuditInfo(docName) {
  if (!docName) return { state: "none" };
  const base = state.episodeAuditSummary?.[docName] || { state: "none" };
  if (base.state === "done" && !base.hasDurOverrides && state.drama?.videos && state.draft?.segmentState) {
    const hasLiveOverrides = (state.drama.videos || []).some(
      (v) => v.docName === docName && Object.keys(state.draft.segmentState[v.id]?.shotDurationOverrides || {}).length > 0
    );
    if (hasLiveOverrides) {
      return { ...base, state: "stale", hasDurOverrides: true, liveDurDirty: true };
    }
  }
  return base;
}

function getEpisodeAuditClass(st) {
  if (st === "done") return "ep-audit-done";
  if (st === "stale") return "ep-audit-stale";
  if (st === "running") return "ep-audit-running";
  return "";
}

function buildEpisodeAuditTooltip(docName, info) {
  const label = formatEpisodeShortLabel(docName);
  const st = info?.state || "none";
  const t = formatAuditTimeShort(info?.completedAt || info?.startedAt);
  const counts = [];
  if (Number(info?.fixCount) > 0) counts.push(`${info.fixCount}必改`);
  if (Number(info?.upgradeCount) > 0) counts.push(`${info.upgradeCount}升级`);
  const detail = [t, counts.join(" "), info?.manual ? "手动标记" : ""].filter(Boolean).join(" · ");
  if (st === "done") return `${label} · 已总检${detail ? `（${detail}）` : ""}`;
  if (st === "stale") return `${label} · 改后待复检${detail ? `（上次总检 ${detail}）` : ""}`;
  if (st === "running") return `${label} · 总检进行中${t ? `（发起于 ${t}）` : ""}`;
  return `${label} · 未总检`;
}

function applyAuditStateClasses(el, st) {
  if (!el) return;
  el.classList.remove("ep-audit-done", "ep-audit-stale", "ep-audit-running");
  const cls = getEpisodeAuditClass(st);
  if (cls) el.classList.add(cls);
}

function renderEpisodeAuditChrome() {
  const curDoc = state.currentDocName || "";
  const info = getEpisodeAuditInfo(curDoc);
  const st = info.state || "none";
  const tip = buildEpisodeAuditTooltip(curDoc, info);

  const docSel = $("docSelect");
  if (docSel) {
    applyAuditStateClasses(docSel, st);
    docSel.title = `${tip}\n切换分集文档`;
  }

  const segTrigger = $("segEpSelect");
  if (segTrigger) {
    applyAuditStateClasses(segTrigger, st);
    segTrigger.title = `${tip}\n点击展开全剧选集与总检进度`;
  }

  const auditBtn = $("episodePostAuditBtn");
  if (auditBtn && !auditBtn.disabled) {
    applyAuditStateClasses(auditBtn, st);
    const labelText =
      st === "running" ? "总检中…" : st === "done" ? "已总检" : st === "stale" ? "待复检" : "整集总检";
    auditBtn.innerHTML = `<span>${labelText}</span>`;
    auditBtn.title =
      st === "done"
        ? `${tip}\n点击可重新跑一次整集总检`
        : st === "stale"
        ? `${tip}\n本集在上次总检后有新改动，点击重新总检`
        : st === "running"
        ? `${tip}\n总检正在后台执行`
        : "整集改完后一键触发：先跑项目全套 CLI 硬门禁，再直发 Antigravity 审查并回写青标可回滚改稿";
  }

  const pop = $("epAuditPopover");
  if (pop && !pop.classList.contains("hidden")) {
    renderEpisodeAuditPopoverContent(pop);
  }
}

let epAuditPopoverAnchor = null;

function ensureEpisodeAuditPopover() {
  let pop = $("epAuditPopover");
  if (pop) return pop;
  pop = document.createElement("div");
  pop.id = "epAuditPopover";
  pop.className = "ep-audit-popover hidden";
  document.body.appendChild(pop);
  document.addEventListener("mousedown", (e) => {
    if (pop.classList.contains("hidden")) return;
    if (pop.contains(e.target)) return;
    const trigger = $("segEpSelect");
    if (trigger && trigger.contains(e.target)) return;
    closeEpisodeAuditPopover();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !pop.classList.contains("hidden")) {
      closeEpisodeAuditPopover();
    }
  });
  window.addEventListener("resize", () => {
    if (!pop.classList.contains("hidden")) closeEpisodeAuditPopover();
  });
  return pop;
}

function closeEpisodeAuditPopover() {
  const pop = $("epAuditPopover");
  if (pop) pop.classList.add("hidden");
  epAuditPopoverAnchor = null;
}

function renderEpisodeAuditPopoverContent(pop) {
  const docs = getDramaDocNames();
  const curDoc = state.currentDocName || docs[0] || "";
  const curIdx = docs.indexOf(curDoc);
  const infos = docs.map((d) => ({ doc: d, info: getEpisodeAuditInfo(d) }));
  const doneCnt = infos.filter((x) => x.info.state === "done").length;
  const staleCnt = infos.filter((x) => x.info.state === "stale").length;

  // Find next unaudited or stale episode (wrapping from curIdx + 1)
  let nextPendingDoc = "";
  if (docs.length) {
    for (let offset = 1; offset <= docs.length; offset++) {
      const cand = infos[(Math.max(curIdx, 0) + offset) % docs.length];
      if (cand && (cand.info.state === "none" || cand.info.state === "stale")) {
        nextPendingDoc = cand.doc;
        break;
      }
    }
  }

  const curInfo = getEpisodeAuditInfo(curDoc);
  const curIsDone = curInfo.state === "done";
  const curTipShort = buildEpisodeAuditTooltip(curDoc, curInfo);

  pop.innerHTML = `
    <div class="ep-pop-head">
      <div class="ep-pop-stats">
        <span>全剧总检</span>
        <span class="ep-stat-num">${doneCnt} / ${docs.length}</span>
        ${staleCnt ? `<span class="ep-stat-stale">· ${staleCnt} 待复检</span>` : ""}
      </div>
      <button type="button" class="ep-pop-next-btn" id="epPopNextBtn" ${nextPendingDoc ? "" : "disabled"} title="${nextPendingDoc ? `跳到 ${escapeHtml(formatEpisodeShortLabel(nextPendingDoc))}` : "全部剧集已完成总检"}">
        ${nextPendingDoc ? `下一未检 · ${escapeHtml(formatEpisodeShortLabel(nextPendingDoc))}` : "全剧已总检"}
      </button>
    </div>
    <div class="ep-pop-legend">
      <span class="ep-legend-item"><span class="ep-dot is-done"></span>已总检</span>
      <span class="ep-legend-item"><span class="ep-dot is-stale"></span>改后待复检</span>
      <span class="ep-legend-item"><span class="ep-dot is-running"></span>总检中</span>
      <span class="ep-legend-item"><span class="ep-dot is-none"></span>未总检</span>
    </div>
    <div class="ep-pop-grid">
      ${infos
        .map(({ doc, info }) => {
          const cls = getEpisodeAuditClass(info.state);
          const isCur = doc === curDoc ? "is-current" : "";
          const tip = buildEpisodeAuditTooltip(doc, info);
          return `<button type="button" class="ep-pop-tile ${cls} ${isCur}" data-ep-doc="${escapeHtml(doc)}" title="${escapeHtml(tip)}">${escapeHtml(formatEpisodeShortLabel(doc))}</button>`;
        })
        .join("")}
    </div>
    <div class="ep-pop-foot">
      <span class="ep-pop-cur-info" title="${escapeHtml(curTipShort)}">${escapeHtml(curTipShort)}</span>
      <button type="button" class="ep-pop-toggle-btn ${curIsDone ? "is-clear" : ""}" id="epPopManualToggleBtn">
        ${curIsDone ? "清除标记" : "标为已总检"}
      </button>
    </div>
  `;

  const nextBtn = pop.querySelector("#epPopNextBtn");
  if (nextBtn && nextPendingDoc) {
    nextBtn.onclick = () => {
      closeEpisodeAuditPopover();
      switchEpisodeDoc(nextPendingDoc);
    };
  }
  pop.querySelectorAll(".ep-pop-tile").forEach((btn) => {
    btn.onclick = () => {
      const target = btn.dataset.epDoc;
      closeEpisodeAuditPopover();
      if (target && target !== state.currentDocName) {
        switchEpisodeDoc(target);
      }
    };
  });
  const toggleBtn = pop.querySelector("#epPopManualToggleBtn");
  if (toggleBtn && curDoc) {
    toggleBtn.onclick = async () => {
      toggleBtn.disabled = true;
      try {
        const action = curIsDone ? "clear" : "mark_done";
        const res = await reviewApi.setEpisodeAuditState(state.currentDramaId, curDoc, action);
        if (!res.ok) return showToast(res.error || "更新总检状态失败");
        renderSegmentBar();
        renderEpisodeAuditChrome();
        showToast(action === "clear" ? `已清除 ${formatEpisodeShortLabel(curDoc)} 总检标记` : `已标记 ${formatEpisodeShortLabel(curDoc)} 为已总检`);
      } finally {
        toggleBtn.disabled = false;
      }
    };
  }
}

function toggleEpisodeAuditPopover(anchorEl) {
  const pop = ensureEpisodeAuditPopover();
  if (!pop.classList.contains("hidden") && epAuditPopoverAnchor === anchorEl) {
    closeEpisodeAuditPopover();
    return;
  }
  epAuditPopoverAnchor = anchorEl;
  renderEpisodeAuditPopoverContent(pop);
  pop.classList.remove("hidden");
  const rect = anchorEl.getBoundingClientRect();
  const popW = pop.offsetWidth || 332;
  const left = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10));
  const top = Math.min(rect.bottom + 6, window.innerHeight - (pop.offsetHeight || 280) - 10);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(Math.max(40, top))}px`;
}

// ==========================================================================
// Segment Bar & Current Segment Render
// ==========================================================================
function renderSegmentBar() {
  const videos = getDocVideos();
  const bar = $("segmentBar");
  const docs = getDramaDocNames();
  const curDoc = state.currentDocName || docs[0] || "";
  const curDocIdx = docs.indexOf(curDoc);
  const prevDoc = curDocIdx > 0 ? docs[curDocIdx - 1] : "";
  const nextDoc = curDocIdx >= 0 && curDocIdx < docs.length - 1 ? docs[curDocIdx + 1] : "";
  const curAuditInfo = getEpisodeAuditInfo(curDoc);
  const curAuditCls = getEpisodeAuditClass(curAuditInfo.state);
  const curAuditTip = `${buildEpisodeAuditTooltip(curDoc, curAuditInfo)}\n点击展开全剧选集与总检进度`;
  const epDockHtml = docs.length
    ? `<div class="seg-ep-dock" title="快速切换分集（颜色指示总检进度，点击展开全剧网格）">
        <button type="button" id="segEpPrevBtn" class="seg-ep-step" ${prevDoc ? "" : "disabled"} title="${prevDoc ? `切换到上一集：${escapeHtml(formatEpisodeShortLabel(prevDoc))}` : "已经是第一集"}">‹ 上集</button>
        <button type="button" id="segEpSelect" class="seg-ep-select ${curAuditCls}" title="${escapeHtml(curAuditTip)}">
          <span>${escapeHtml(formatEpisodeShortLabel(curDoc))}</span><span class="seg-ep-caret">▾</span>
        </button>
        <button type="button" id="segEpNextBtn" class="seg-ep-step" ${nextDoc ? "" : "disabled"} title="${nextDoc ? `切换到下一集：${escapeHtml(formatEpisodeShortLabel(nextDoc))}` : "已经是最后一集"}">下集 ›</button>
      </div>`
    : "";
  const hlList = getMergedEpisodeHighlights();
  const hlWarnCnt = hlList.filter((x) => x.auditStatus === "warn").length;
  const hlBySeg = new Map();
  for (const it of hlList) {
    if (!hlBySeg.has(it.segNum)) hlBySeg.set(it.segNum, new Set());
    hlBySeg.get(it.segNum).add(it.type);
  }
  const hlDockHtml = videos.length
    ? `<div class="seg-hl-dock">
        <button type="button" id="segHlOpenBtn" class="seg-hl-trigger ${hlList.length ? "" : "is-empty"} ${hlUiState.scanning ? "is-scanning" : ""}" title="${hlList.length ? `点击查看本集 ${hlList.length} 个打戏/高燃/名场面与智谱交叉审查清单` : "点击调用智谱(glm-5.4)一键标出本集打戏/高燃/名场面并做交叉审查"}">
          ${hlUiState.scanning ? "⏳ 标重点中…" : hlList.length ? `🔥 重点 ${hlList.length}` : "🔥 标重点"}
          ${hlWarnCnt ? `<span class="seg-hl-warn-dot" title="${hlWarnCnt} 条智谱审查建议">⚠️${hlWarnCnt}</span>` : ""}
        </button>
        ${
          hlList.length
            ? `<button type="button" id="segHlPrevBtn" class="seg-hl-step" title="跨段跳到上一个重点镜">‹</button>
               <button type="button" id="segHlNextBtn" class="seg-hl-step" title="跨段跳到下一个重点镜">›</button>`
            : ""
        }
      </div>`
    : "";
  bar.innerHTML = epDockHtml + hlDockHtml + videos
    .map((v) => {
      const segSt = getSegState(v.id);
      const revSt = segSt.reviewStatus || (segSt.locked ? "approved" : "editing");
      const dotCls =
        revSt === "approved" || segSt.status === "定稿过审"
          ? "done"
          : segSt.upstreamChanged
          ? "board"
          : segSt.status === "视频精审" || segSt.status === "待生视频"
          ? "review"
          : segSt.status === "分镜图初审"
          ? "board"
          : "";
      const anns = (state.draft.annotations || []).filter((a) => a.videoId === v.id);
      const activeAnns = anns.filter((a) => !a.aiResponse || (a.aiResponse.status !== "approved" && a.aiResponse.status !== "reverted"));
      const hasAi = anns.some((a) => a.aiResponse && a.aiResponse.status === "proposed");
      const hasRef = anns.some((a) => Boolean(a.attachedRef));
      const active = v.id === state.currentVideoId ? "active" : "";
      const hasVid = Boolean(getActiveVideoUrl(v));
      const statusFlag =
        revSt === "approved"
          ? `<span title="已通过并锁定" style="margin-left:2px;">🔒</span>`
          : revSt === "redo"
          ? `<span title="标记重做" style="margin-left:2px;">🔁</span>`
          : segSt.upstreamChanged
          ? `<span title="上游${escapeHtml(segSt.upstreamSourceTitle || "段落")}已定稿修改，建议核对本段第1镜衔接" style="margin-left:2px;color:#fbbf24;">⚠️</span>`
          : "";
      const effDur = getEffectiveTotalDuration(v);
      const dispDur = effDur > 0 ? Number(effDur.toFixed(1)) : v.duration;
      const syncFlag = segSt.needsMoyuwanSync
        ? `<span title="本段分镜已在审片台拍板更新，尚未重新推入墨鱼丸候选轨" style="margin-left:2px;color:#38bdf8;">🔄</span>`
        : "";
      const segShots = v.shots || [];
      const vfxCnt = segShots.filter((s) => hasRealVfx(s.vfx)).length;
      const vfxSegTag = vfxCnt > 0
        ? `<span class="seg-vfx-chip" title="本段 ${vfxCnt}/${segShots.length} 镜有特效设计">✨${vfxCnt}</span>`
        : "";
      const segHlTypes = hlBySeg.get(Number(v.segNum));
      const segHlTag = segHlTypes && segHlTypes.size
        ? `<span class="seg-hl-icons" title="本段含重点镜头：${[...segHlTypes].map((t) => HL_META[t]?.label || t).join("/")}">${[...segHlTypes].map((t) => HL_META[t]?.icon || "").join("")}</span>`
        : "";
      const humanSeen = Boolean(segSt.humanSeen);
      return `<div class="seg-pill ${active} ${humanSeen ? "is-human-seen" : ""}" role="button" tabindex="0" data-vid="${escapeHtml(v.id)}">
        <button type="button" class="seg-seen-btn ${humanSeen ? "is-checked" : ""}" data-seen-vid="${escapeHtml(v.id)}" title="${humanSeen ? "已标记「我看过没问题」（再点取消 · 纯个人记录，不触发AI判断）" : "点一下标记「我看过没问题」（纯个人记录，不锁定也不触发AI判断）"}" aria-label="标记我看过没问题">${humanSeen ? "✓" : ""}</button>
        <span>${escapeHtml(v.title)} (${dispDur}s)</span>
        ${segHlTag}
        ${vfxSegTag}
        ${statusFlag}
        ${syncFlag}
        ${hasRef ? `<span title="本段已挂摄影参考图" style="margin-left:2px;">📌</span>` : ""}
        ${hasVid ? svgIc("play") : ""}
        ${activeAnns.length ? `<span class="seg-badge" title="本段有 ${activeAnns.length} 条待发/待验收指令（已拍板的不计入）">${activeAnns.length}</span>` : ""}
        ${hasAi ? `<span class="seg-ai-dot" title="有 AI 新方案待验收"></span>` : ""}
      </div>`;
    })
    .join("");
  const epPrevBtn = $("segEpPrevBtn");
  if (epPrevBtn && prevDoc) epPrevBtn.onclick = () => switchEpisodeDoc(prevDoc);
  const epNextBtn = $("segEpNextBtn");
  if (epNextBtn && nextDoc) epNextBtn.onclick = () => switchEpisodeDoc(nextDoc);
  const epSelect = $("segEpSelect");
  if (epSelect) {
    epSelect.onclick = (e) => {
      e.stopPropagation();
      toggleEpisodeAuditPopover(epSelect);
    };
  }
  renderEpisodeAuditChrome();
  const openBtn = $("segHlOpenBtn");
  if (openBtn) openBtn.onclick = () => openHighlightsModal(hlList.length === 0);
  const prevBtn = $("segHlPrevBtn");
  if (prevBtn) prevBtn.onclick = () => stepHighlightShot(-1);
  const nextBtn = $("segHlNextBtn");
  if (nextBtn) nextBtn.onclick = () => stepHighlightShot(1);
  bar.querySelectorAll(".seg-seen-btn").forEach((chkBtn) => {
    chkBtn.onclick = (e) => {
      e.stopPropagation();
      e.preventDefault();
      const vid = chkBtn.dataset.seenVid;
      if (!vid) return;
      const st = getSegState(vid);
      st.humanSeen = !st.humanSeen;
      scheduleSave();
      renderSegmentBar();
    };
  });
  bar.querySelectorAll(".seg-pill").forEach((btn) => {
    btn.onclick = () => selectSegment(btn.dataset.vid);
    btn.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectSegment(btn.dataset.vid);
      }
    };
  });
}

function selectSegment(videoId) {
  stopReelPlayback();
  stopSeamPlayback();
  clearDrawCanvas();
  state.currentVideoId = videoId;
  if (state.currentDocName && videoId) {
    state.lastVideoByDoc[state.currentDocName] = videoId;
  }
  state.activeBoardIdx = 0;
  const nextV = getCurrentVideo();
  const nextShots = nextV ? getEffectiveShots(nextV) : [];
  state.reelShotIdx =
    nextV && !isSegmentReviewed(nextV.id)
      ? getSavedShotIdxForVideo(nextV.id, nextShots.length)
      : 0;
  state.currentTimeSec = nextShots[state.reelShotIdx]?.startSec || 0;
  state.pendingFrame = null;
  state.pendingDialogue = null;
  state.pendingAssetName = null;
  state.stageMode = nextV && getActiveVideoUrl(nextV) ? "video" : "reel";
  saveNavState();
  renderSegmentBar();
  renderCurrentSegment();
  renderActivePageContent();
  if (nextV && nextShots[state.reelShotIdx]) {
    window.DirectorChat?.onShotChanged?.(nextShots[state.reelShotIdx].shotNo);
  }
}

function countStaleModifiedShots(v) {
  if (!v) return 0;
  const segSt = getSegState(v.id);
  const shots = getEffectiveShots(v);
  let cnt = 0;
  for (const s of shots) {
    const k = String(s.shotNo);
    const explicitlyInvalid = Boolean(segSt?.invalidatedShots?.[k]);
    const hasImg = Boolean(segSt?.shotImages?.[k]);
    const savedH = segSt?.shotImageHashes?.[k];
    const hashMismatch = Boolean(hasImg && savedH && savedH !== computeShotHash(s));
    if (explicitlyInvalid || hashMismatch) cnt++;
  }
  return cnt;
}

function updateSegmentHudBadges(v) {
  if (!v) return;
  const staleBtn = $("quickRegenStaleBtn");
  if (staleBtn) {
    const staleCnt = countStaleModifiedShots(v);
    if (staleCnt > 0) {
      staleBtn.textContent = `🎨 补生已改 ${staleCnt} 镜`;
      staleBtn.classList.remove("hidden");
      staleBtn.onclick = () => requestVisualFrames("gemini_stale");
    } else {
      staleBtn.classList.add("hidden");
    }
  }
  const durPill = $("hudDurTrafficLight");
  if (durPill) {
    const total = Number(getEffectiveTotalDuration(v) || 0);
    if (total > 0) {
      const nearest = Math.round(total);
      const diff = Number((nearest - total).toFixed(1));
      const isInt = Math.abs(diff) < 0.05;
      durPill.classList.remove("hidden", "warn", "danger");
      if (!isInt) {
        durPill.classList.add("warn");
        durPill.textContent = `⏱️ 本段 ${total.toFixed(1)}s（自然顺延中 · 差 ${diff > 0 ? "+" : ""}${diff.toFixed(1)}s 凑整）`;
        durPill.title = "先按节拍改戏不强压，整段戏全定稿后可手动调或点「🎬 AI节奏终审」按戏剧节奏收成整数秒";
      } else if (total > 45) {
        durPill.classList.add("danger");
        durPill.textContent = `🔴 本段 ${nearest}s（超 45s 建议按气口切两段）`;
        durPill.title = "超过 15~45s 单段安全上限，建议点「🎬 AI节奏终审」在自然气口处切一刀分为两段";
      } else if (total < 15) {
        durPill.classList.add("warn");
        durPill.textContent = `⚠️ 本段 ${nearest}s（偏短 <15s）`;
        durPill.title = "单段时长低于 15s 弹性区间下限，可检查是否缺过渡或反应留白";
      } else {
        durPill.textContent = `✓ 本段 ${nearest}s`;
        durPill.title = "整数秒且在 15~45s 弹性安全区间内";
      }
    } else {
      durPill.classList.add("hidden");
    }
  }
}

function dismissAnnotationProposal(annId) {
  const ann = (state.draft?.annotations || []).find((a) => a.id === annId);
  if (!ann) return;
  if (!ann.aiResponse) ann.aiResponse = {};
  ann.aiResponse.status = "approved";
  ann.aiResponse.dismissedAsMerged = true;
  ann.aiStatus = "done";
  scheduleSave();
  renderAll();
  showToast("✓ 已归并关闭该重复提案（未覆写磁盘，角标与琥珀框已清除）");
}

function renderCurrentSegment() {
  const v = getCurrentVideo();
  if (!v) return;
  const segSt = getSegState(v.id);

  // Auto-select stageMode smartly
  const activeUrl = getActiveVideoUrl(v);
  if (state.stageMode === "video" && !activeUrl) state.stageMode = "reel";

  $("segStatusSelect").value = segSt.status || "待出分镜图";
  const revStatus = segSt.reviewStatus || (segSt.locked ? "approved" : "editing");
  document.querySelectorAll(".seg-status-btn").forEach((b) => b.classList.toggle("active", b.dataset.status === revStatus));
  $("directorVisionInput").value = segSt.directorVision || "";
  $("compareVisionSync").value = segSt.directorVision || "";
  $("popoutSegTitle").textContent = v.title;

  // Video source dropdown
  const sources = getAllVideoSources(v);
  const srcSel = $("videoSourceSelect");
  if (sources.length) {
    srcSel.classList.remove("hidden");
    srcSel.innerHTML = sources.map((s) => `<option value="${escapeHtml(s.url)}">${escapeHtml(s.label)}</option>`).join("");
    srcSel.value = activeUrl || sources[0].url;
  } else {
    srcSel.classList.add("hidden");
  }

  // AI Override badge count
  const aiCount = Object.keys(segSt.aiShotOverrides || {}).length;
  const aiBadge = $("aiOverrideCountBadge");
  aiBadge.textContent = String(aiCount);
  aiBadge.classList.toggle("hidden", aiCount === 0);

  // Shot selector in right composer
  const effShots = getEffectiveShots(v);
  $("annShotSelect").innerHTML =
    `<option value="">整段</option>` +
    effShots.map((s) => `<option value="${s.shotNo}">镜${s.shotNo} (${s.duration}s)</option>`).join("");

  renderStageView(v);
  updateSegmentHudBadges(v);
  renderLeftDrawer(v);
  renderBgmUi(v);
  renderPatchUi(v);
  renderRightPanel(v);
  renderTimeline(v);
  if (state.ttsAvailable && $("reelTtsChk")?.checked) prefetchCurrentSegmentTts(true);
}

// ==========================================================================
// Center Stage: Dynamic Storyboard Reel / Full Board / Rendered Video
// ==========================================================================
function setStageMode(mode) {
  state.stageMode = mode;
  $("stageReelTab").classList.toggle("active", mode === "reel");
  $("stageBoardTab").classList.toggle("active", mode === "storyboard");
  $("stageVideoTab").classList.toggle("active", mode === "video");
  const v = getCurrentVideo();
  if (v) renderStageView(v);
}

function setVersionView(ver) {
  state.versionView = ver;
  $("verOrigBtn").classList.toggle("active", ver === "orig");
  $("verAiBtn").classList.toggle("active", ver === "ai");
  const v = getCurrentVideo();
  if (v) {
    renderStageView(v);
    renderLeftDrawer(v);
    renderTimeline(v);
  }
}

function renderStageView(v) {
  const segSt = getSegState(v.id);
  const vidEl = $("mainVideo");
  const boardEl = $("boardImg");
  const reelEl = $("reelStage");
  const emptyEl = $("leftEmptyHint");
  const activeUrl = getActiveVideoUrl(v);

  $("stageReelTab").classList.toggle("active", state.stageMode === "reel");
  $("stageBoardTab").classList.toggle("active", state.stageMode === "storyboard");
  $("stageVideoTab").classList.toggle("active", state.stageMode === "video");

  const showSeam = state.stageMode === "video" && Boolean(activeUrl);
  $("seamPrevBtn").classList.toggle("hidden", !showSeam);
  $("seamNextBtn").classList.toggle("hidden", !showSeam);
  $("tlHdrA1").classList.toggle("hidden", !showSeam);
  $("trackA1").classList.toggle("hidden", !showSeam);

  if (state.stageMode === "video") {
    stopReelPlayback();
    boardEl.classList.add("hidden");
    reelEl.classList.add("hidden");
    if (activeUrl) {
      emptyEl.classList.add("hidden");
      vidEl.classList.remove("hidden");
      if (vidEl.dataset.loadedUrl !== activeUrl) {
        vidEl.src = activeUrl;
        vidEl.dataset.loadedUrl = activeUrl;
        drawVideoWaveform(activeUrl);
      }
      syncTimeUi(vidEl.currentTime || 0);
    } else {
      vidEl.pause();
      vidEl.classList.add("hidden");
      emptyEl.classList.remove("hidden");
      syncTimeUi(0);
    }
  } else if (state.stageMode === "storyboard") {
    stopReelPlayback();
    vidEl.pause();
    vidEl.classList.add("hidden");
    reelEl.classList.add("hidden");
    $("subtitleOverlay").classList.add("hidden");
    const boards = segSt.storyboardImages || [];
    if (boards.length) {
      state.activeBoardIdx = Math.min(state.activeBoardIdx, boards.length - 1);
      boardEl.src = boards[state.activeBoardIdx].url;
      boardEl.classList.remove("hidden");
      emptyEl.classList.add("hidden");
    } else {
      boardEl.classList.add("hidden");
      emptyEl.classList.remove("hidden");
    }
  } else {
    // 🎞️ Dynamic Storyboard Reel
    vidEl.pause();
    vidEl.classList.add("hidden");
    boardEl.classList.add("hidden");
    emptyEl.classList.add("hidden");
    reelEl.classList.remove("hidden");
    prepareReelSlices(v).then(() => {
      renderReelActiveShot(v, state.reelShotIdx, 0);
      renderTimelineShots(v);
    });
  }
  requestAnimationFrame(resizeDrawCanvas);
}

// Grid Auto-Slicer (reused cleanly from v1.2.0)
function inferGridRows(shotCount, layoutVal) {
  if (layoutVal && layoutVal !== "auto") return layoutVal.split(",").map(Number).filter(Boolean);
  if (shotCount <= 1) return [1];
  if (shotCount <= 4) return [2, 2];
  if (shotCount <= 6) return [3, 3];
  if (shotCount === 7) return [2, 2, 3];
  if (shotCount <= 9) return [3, 3, 3];
  if (shotCount <= 12) return [4, 4, 4];
  return [4, 4, 4, 4];
}

async function sliceGridImage(url, rows) {
  const key = `${url}|${rows.join(",")}`;
  if (state.sliceCache[key]) return state.sliceCache[key];
  if (rows.length === 1 && rows[0] === 1) {
    state.sliceCache[key] = [url];
    return [url];
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const slices = [];
      const rowH = img.naturalHeight / rows.length;
      const c = document.createElement("canvas");
      const ctx = c.getContext("2d");
      rows.forEach((cols, rIdx) => {
        const colW = img.naturalWidth / cols;
        for (let cIdx = 0; cIdx < cols; cIdx++) {
          const padX = Math.round(colW * 0.015);
          const padY = Math.round(rowH * 0.02);
          c.width = Math.max(40, Math.round(colW - padX * 2));
          c.height = Math.max(40, Math.round(rowH - padY * 2));
          ctx.drawImage(img, cIdx * colW + padX, rIdx * rowH + padY, colW - padX * 2, rowH - padY * 2, 0, 0, c.width, c.height);
          slices.push(c.toDataURL("image/jpeg", 0.86));
        }
      });
      state.sliceCache[key] = slices;
      resolve(slices);
    };
    img.onerror = () => resolve([]);
    img.src = url;
  });
}

async function prepareReelSlices(v) {
  const segSt = getSegState(v.id);
  const boards = segSt.storyboardImages || [];
  const shots = getEffectiveShots(v);
  if (!boards.length) {
    state.currentSlices = [];
    return;
  }
  const layoutVal = $("gridLayoutSelect")?.value || "auto";
  if (segSt.preferStaticBoard || boards[0]?.staticBoard || layoutVal === "1") {
    state.currentSlices = [boards[0].url];
    return;
  }
  if (boards.length >= Math.max(2, shots.length)) {
    state.currentSlices = boards.map((b) => b.url);
    return;
  }
  const rows = inferGridRows(shots.length, layoutVal);
  state.currentSlices = await sliceGridImage(boards[0].url, rows);
}

function getShotVisualUrl(v, idx, effShot) {
  const aiImg = state.versionView === "ai" && effShot?.aiOverride?.imageUrl ? effShot.aiOverride.imageUrl : null;
  if (aiImg) return { url: aiImg, isAi: true, isInvalidated: false, isStaticBoard: false };
  const segSt = v ? getSegState(v.id) : null;
  // 完整分镜整图静态模式：整段跳转镜1→镜N时画面始终固定为这1张完整分镜图，不切格、不动弹
  if (segSt?.preferStaticBoard && segSt?.storyboardImages?.[0]?.url) {
    return { url: segSt.storyboardImages[0].url, isAi: false, isInvalidated: false, isStaticBoard: true };
  }
  const sKey = String(effShot?.shotNo ?? "");
  // 若该镜已按 AI 方案拍板改写了画面/运镜且尚未重新生图，直接撤下旧图防误导！
  const explicitlyInvalid = Boolean(sKey && segSt?.invalidatedShots?.[sKey]);
  const savedHash = sKey ? segSt?.shotImageHashes?.[sKey] : "";
  const chInfo = v && effShot?.shotNo ? getSegmentShotChangeMap(v).get(Number(effShot.shotNo)) : null;
  const approvedHashChanged = Boolean(chInfo?.status === "approved" && savedHash && effShot && savedHash !== computeShotHash(effShot));
  if (explicitlyInvalid || approvedHashChanged) {
    return { url: null, isAi: false, isInvalidated: true, isStaticBoard: false };
  }
  const adoptedImg = effShot?.aiOverride?.adoptedImageUrl || null;
  if (adoptedImg) return { url: adoptedImg, isAi: false, isInvalidated: false, isStaticBoard: false };
  const rawSingle = segSt?.shotImages?.[sKey];
  const hdSingle = typeof rawSingle === "string" ? rawSingle : rawSingle?.url || null;
  if (hdSingle) return { url: hdSingle, isAi: false, isInvalidated: false, isStaticBoard: false };
  const slice = state.currentSlices[idx] || (state.currentSlices.length === 1 ? state.currentSlices[0] : null);
  const isStatic = Boolean(slice && state.currentSlices.length === 1 && (segSt?.storyboardImages?.[0]?.staticBoard || $("gridLayoutSelect")?.value === "1"));
  return { url: slice, isAi: false, isInvalidated: false, isStaticBoard: isStatic };
}

function closeVfxPopover() {
  const pop = $("vfxDetailPopover");
  if (pop) pop.classList.add("hidden");
}

function renderHudVfx(shot) {
  const badge = $("hudVfxBadge");
  const pop = $("vfxDetailPopover");
  if (!shot) {
    if (badge) badge.classList.add("hidden");
    closeVfxPopover();
    return;
  }
  const info = classifyVfx(shot.vfx);
  const hasReact = hasRealFeedback(shot.reaction);
  const hasEnv = hasRealFeedback(shot.env);

  if (badge) {
    badge.classList.remove("hidden");
    badge.className = `hud-vfx-pill ${info.cls}`;
    badge.textContent = info.has
      ? `${info.icon} ${info.typeLabel}${info.brief ? ` · ${info.brief}` : ""}`
      : "○ 无特效";
    const tipParts = [
      info.has ? `${info.icon} ${info.typeLabel}：${info.plainBody}` : "○ 本镜无特效与碰撞",
      hasReact ? `💥 反应/反馈：${shot.reaction}` : "",
      hasEnv ? `🌿 环境反馈：${shot.env}` : "",
      "（点击展开详情或口述加/改特效）",
    ].filter(Boolean);
    badge.title = tipParts.join("\n");
    badge.onclick = (e) => {
      e.stopPropagation();
      if (!pop) return focusVfxDictation(shot.shotNo, info.has);
      const isOpen = !pop.classList.contains("hidden") && pop.dataset.shotNo === String(shot.shotNo);
      if (isOpen) {
        pop.classList.add("hidden");
        return;
      }
      pop.dataset.shotNo = String(shot.shotNo);
      pop.innerHTML = `
        <div class="vfx-pop-hd">
          <span class="vfx-mini-badge ${info.has ? info.cls : "no-vfx"}" style="margin-left:0;font-size:11px;padding:1px 8px;">${info.icon} 镜${shot.shotNo} · ${info.typeLabel}</span>
          <button type="button" class="btn btn-xs btn-ghost vfx-pop-close" title="收起">✕</button>
        </div>
        <div>${info.has ? escapeHtml(info.fullText) : `<span class="muted-xs">本镜为纯实拍表演，暂未设计视觉特效。</span>`}</div>
        ${hasReact ? `<div class="vfx-pop-row"><strong>💥 反应/反馈：</strong>${escapeHtml(shot.reaction)}</div>` : ""}
        ${hasEnv ? `<div class="vfx-pop-row"><strong>🌿 环境反馈：</strong>${escapeHtml(shot.env)}</div>` : ""}
        <div class="vfx-pop-ft">
          <span class="muted-xs">底层模型提示词自动保留，不消耗积分</span>
          <button type="button" class="btn btn-xs btn-accent vfx-pop-dictate">${info.has ? "🎤 口述改特效" : "🎤 口述加特效"}</button>
        </div>
      `;
      pop.classList.remove("hidden");
      pop.querySelector(".vfx-pop-close").onclick = (ev) => { ev.stopPropagation(); closeVfxPopover(); };
      pop.querySelector(".vfx-pop-dictate").onclick = (ev) => {
        ev.stopPropagation();
        closeVfxPopover();
        focusVfxDictation(shot.shotNo, info.has);
      };
    };
  }
  if (pop && !pop.classList.contains("hidden") && pop.dataset.shotNo !== String(shot.shotNo)) {
    pop.classList.add("hidden");
  }
}

function renderReelActiveShot(v, idx, progressRatio = 0, opts = {}) {
  const shots = getEffectiveShots(v);
  if (!shots.length) return;
  const clamped = Math.max(0, Math.min(idx, shots.length - 1));
  state.reelShotIdx = clamped;
  if (!opts.skipRemember && v?.id) {
    rememberShotProgress(v.id, clamped);
  }
  const s = shots[clamped];

  // ⬆️ Update Top Camera Movement HUD (+ Stale frame hash check + VFX badge & strip)
  const segStForHash = getSegState(v.id);
  const savedHash = segStForHash?.shotImageHashes?.[String(s.shotNo)];
  const isFrameStale = Boolean(savedHash && savedHash !== computeShotHash(s));
  $("hudShotBadge").textContent = `镜 ${s.shotNo} / ${shots.length} · ${s.duration}s${s.durModified ? " (已调)" : ""}${isFrameStale ? " · ⚠️画面待更新" : ""}`;
  $("hudCameraText").textContent = s.camera || s.title || "（无运镜说明）";
  $("hudAiDiffTag").classList.toggle("hidden", !(state.versionView === "ai" && s.aiOverride));
  renderHudHighlight(v, s);
  renderHudVfx(s);

  // Center Screen Image or Minimal Empty Card (action lives on the LEFT drawer!)
  const { url: imgUrl, isAi, isInvalidated, isStaticBoard } = getShotVisualUrl(v, clamped, s);
  const imgEl = $("reelSliceImg");
  const emptyCard = $("reelEmptyCard");
  $("reelAiBadge").classList.toggle("hidden", !isAi);

  if (imgUrl) {
    imgEl.dataset.staticBoard = isStaticBoard ? "1" : "";
    if (imgEl.dataset.activeUrl !== imgUrl) {
      imgEl.src = imgUrl;
      imgEl.dataset.activeUrl = imgUrl;
    }
    imgEl.classList.remove("hidden");
    emptyCard.classList.add("hidden");
  } else {
    imgEl.dataset.staticBoard = "";
    imgEl.dataset.activeUrl = "";
    imgEl.classList.add("hidden");
    emptyCard.classList.remove("hidden");
    const poolCnt = (state.drama?.moyuwanStoryboardPool || []).length;
    const prog = state.frameGenProgress;
    const activeKeys = Array.isArray(prog?.activeShotKeys) ? prog.activeShotKeys : null;
    const curShotKey = `${v.id}::${s.shotNo}`;
    const curBoardKey = `${v.id}::board`;
    const isPendingBoard = Boolean(activeKeys && state.frameGenPending && state.frameGenPending.state === "running" && activeKeys.includes(curBoardKey));
    const isPendingThisSeg = activeKeys
      ? state.frameGenPending && state.frameGenPending.state === "running" && (activeKeys.includes(curShotKey) || activeKeys.includes(curBoardKey))
      : state.frameGenPending && state.frameGenPending.videoId === v.id;
    const progText = isPendingBoard
      ? "（整段只生成 1 张完整分镜图，出图后切镜保持不动）"
      : isPendingThisSeg && prog && prog.totalCount > 0
        ? `（实时进度：已生成 ${prog.completedCount} / ${prog.totalCount} 镜，落盘即亮屏）`
        : "（生成完成后自动填回「单镜精看」与「多格整图」）";
    const pendingEng = String(state.frameGenPending?.engine || state.frameGenPending?.mode || "");
    const pendingTitle = isPendingBoard
      ? "🧩 Gemini 完整分镜整图生成中…"
      : pendingEng.includes("gemini")
        ? "🍌 Gemini 1K API 直连生图中…"
        : pendingEng.includes("zhipu")
          ? "⚡ 智谱 API 后台生图中…"
          : "⏳ Antigravity 后台生图中…";
    const staleCnt = countStaleModifiedShots(v);
    const docVideosNow = getDocVideos();
    const missingBoardSegCnt = docVideosNow.filter((dv) => !Boolean(getSegState(dv.id)?.storyboardImages?.[0]?.url)).length;
    emptyCard.innerHTML = isPendingThisSeg
      ? `
      <div class="reel-empty-title" style="color:#fbbf24;">${pendingTitle}</div>
      <div class="reel-empty-sub">镜 ${s.shotNo} · ${escapeHtml(s.title)}${progText}</div>
      `
      : `
      <div class="reel-empty-title">${isInvalidated ? "🔄 " : ""}镜 ${s.shotNo} · ${escapeHtml(s.title)}${isInvalidated ? "（已按新方案改写，旧图已撤下）" : ""}</div>
      <div class="reel-empty-sub">${isInvalidated ? "旧画面已失效清空，点下方按钮直接按新分镜重画改过的镜（未改过的镜保留原图、不花额度）" : "角色动作在左侧 · 镜头运动在上方 · 台词在下方"}</div>
      <div style="margin-top:12px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
        <button class="btn btn-sm btn-primary" id="emptyAiGenBoardBtn" title="用 Gemini API 直接生成 1 张本段完整分镜头整图（只花1张额度），切镜和播放时画面稳稳保持不动">🧩 生成完整分镜图 (Gemini)</button>
        ${
          missingBoardSegCnt > 1
            ? `<button class="btn btn-sm" id="emptyAiGenBoardEpBtn" style="background:linear-gradient(135deg,#0284c7,#0ea5e9);border:1px solid rgba(56,189,248,0.65);color:#fff;font-weight:600;" title="一次性将本集尚未出完整分镜图的全部 ${missingBoardSegCnt} 个片段排入后台队列，每段生成 1 张完整分镜整图（自动跳过已有整图的段）">🧩 一键生本集全部段 (${missingBoardSegCnt}段)</button>`
            : ""
        }
        ${
          isInvalidated && staleCnt > 0
            ? `<button class="btn btn-sm btn-warning" id="emptyAiGenStaleBtn" title="仅重画本段刚改过的 ${staleCnt} 镜（未改的镜保留原图，最省钱）">🎨 补生已改 ${staleCnt} 镜 (Gemini 1K)</button>`
            : `<button class="btn btn-sm btn-success" id="emptyAiGenGeminiBtn" title="调用你的 Gemini 1K 图片 API 逐镜生成整段（默认最省 Lite 档，自动记账）">🍌 Gemini 1K 逐镜</button>`
        }
        <button class="btn btn-sm btn-accent" id="emptyAiGenGeminiOneBtn" title="用 Gemini 1K 只生成当前第 ${s.shotNo} 镜（约 $0.034）">🍌 只生当前这1镜</button>
        <button class="btn btn-sm btn-ghost" id="emptyAiGenHdBtn" title="使用 Antigravity 带角色基准图逐镜生成 16:9 高清大图">✨ 逐镜高清（带参考图）</button>
      </div>
      <div style="margin-top:8px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
        ${poolCnt ? `<button class="btn btn-xs btn-ghost" id="emptyPickMoyuwanBtn">从墨鱼丸挑选分镜图 (${poolCnt}张)</button>` : ""}
        <button class="btn btn-xs btn-ghost" id="emptyGoMediaBtn">🗂️ 去媒体页导入本地图</button>
      </div>
    `;
    const boardGenBtn = $("emptyAiGenBoardBtn");
    if (boardGenBtn) boardGenBtn.onclick = () => requestVisualFrames("gemini_board");
    const boardEpGenBtn = $("emptyAiGenBoardEpBtn");
    if (boardEpGenBtn) boardEpGenBtn.onclick = () => requestVisualFrames("gemini_board_episode");
    const staleGenBtn = $("emptyAiGenStaleBtn");
    if (staleGenBtn) staleGenBtn.onclick = () => requestVisualFrames("gemini_stale");
    const geminiBtn = $("emptyAiGenGeminiBtn");
    if (geminiBtn) geminiBtn.onclick = () => requestVisualFrames("gemini_fast");
    const geminiOneBtn = $("emptyAiGenGeminiOneBtn");
    if (geminiOneBtn) geminiOneBtn.onclick = () => requestVisualFrames("gemini_single");
    const hdBtn = $("emptyAiGenHdBtn");
    if (hdBtn) hdBtn.onclick = () => requestVisualFrames("hd_per_shot");
    const pickBtn = $("emptyPickMoyuwanBtn");
    if (pickBtn) pickBtn.onclick = () => $("moyuwanBoardsBtn").click();
    const goMediaBtn = $("emptyGoMediaBtn");
    if (goMediaBtn) goMediaBtn.onclick = () => switchPage("media");
  }

  // 📺 In-Screen Dialogue Subtitle (never detached from the screen!)
  renderInScreenSubtitle(s);

  // 📐 Minimalist Precision Storyboard SVG Overlay + Live Camera Motion Reset/Apply
  renderStoryboardSymbols(s, Boolean(imgUrl) && !isStaticBoard);
  applyReelCameraMotion(s, progressRatio, Boolean(imgUrl) && !isStaticBoard);

  // Sync timeline playhead & timecode
  updateReelPlaybackFrame(v, s, progressRatio, Boolean(imgUrl) && !isStaticBoard);

  // Sync Left Drawer Sandwich Action Cards & Timeline active shot + T1 dialogue block
  renderActionSandwich(v, clamped);
  document.querySelectorAll(".shot-block").forEach((el, i) => el.classList.toggle("active", i === clamped));
  document.querySelectorAll(".dlg-block").forEach((el, i) => el.classList.toggle("active", i === clamped));
  document.querySelectorAll(".shot-card").forEach((c) => c.classList.toggle("current", Number(c.dataset.shot) === s.shotNo));
  const activeCard = document.querySelector(".shot-card.current");
  if (activeCard && !state.reelPlaying) {
    try { activeCard.scrollIntoView({ block: "nearest" }); } catch {}
  }
}

function updateReelPlaybackFrame(v, s, progressRatio, hasImage = true) {
  const curSec = s.startSec + s.duration * progressRatio;
  state.currentTimeSec = curSec;
  const total = getEffectiveTotalDuration(v);
  $("timeReadout").textContent = `${fmtSec(curSec)} / ${fmtSec(total)}`;
  $("annTimeBadge").textContent = fmtSec(curSec);
  $("annShotSelect").value = String(s.shotNo);
  updatePlayheadPosition(curSec, total);
  applyReelCameraMotion(s, progressRatio, hasImage);
}

function buildAutoSymbolsForShot(shot) {
  const cam = String(shot.camera || "");
  const act = String(shot.action || "");
  const full = `${cam} ${act}`;
  const lensM = full.match(/(24mm|35mm|50mm|85mm|100mm|广角|微距)/);
  const lens = lensM ? lensM[1] : "电影定焦";

  let subjX = 800;
  if (/【画面左侧】/.test(act) && !/【画面正中】/.test(act)) subjX = 520;
  else if (/【画面右侧】/.test(act) && !/【画面正中】/.test(act)) subjX = 1080;

  const sym = { lens, camType: "static", targetBox: null, rackFocus: null, arrows: [] };

  if (/移焦/.test(cam)) {
    sym.camType = "rack";
    const ax = /右侧/.test(act.slice(0, 60)) ? 1140 : 380;
    const bx = ax < 800 ? 1120 : 420;
    sym.rackFocus = { ax, ay: 340, alabel: "焦A·前景", bx, by: 340, blabel: "焦B·目标" };
  } else if (/环摇|环绕/.test(cam)) {
    sym.camType = "orbit";
    sym.arrows.push({ kind: "cam", x1: 360, y1: 690, x2: 1240, y2: 690, cx: 800, cy: 780, label: "弧形环摇 ↻" });
  } else if (/缓推|推进|推近|压实/.test(cam)) {
    sym.camType = "push";
    sym.targetBox = { x: Math.max(180, Math.min(540, subjX - 300)), y: 60, w: 600, h: 460, label: "缓推 IN" };
  } else if (/拉远|缓拉/.test(cam)) {
    sym.camType = "pull";
    sym.targetBox = { x: 420, y: 120, w: 760, h: 460, label: "缓拉 OUT" };
  } else if (/横摇|侧跟|跟拍/.test(cam)) {
    sym.camType = "track";
    const r2l = /右侧.*左侧/.test(act);
    sym.arrows.push({ kind: "cam", x1: r2l ? 1220 : 360, y1: 95, x2: r2l ? 360 : 1220, y2: 95, label: /侧跟|跟拍/.test(cam) ? "侧跟 TRACK ⇒" : "横摇 PAN ⇒" });
  } else if (/微距|定格/.test(cam)) {
    sym.camType = "macro";
    sym.targetBox = { x: 420, y: 240, w: 760, h: 400, label: "微距定格" };
  }

  if (/朝【画面深处】|走向.*深处|步入/.test(act)) {
    sym.arrows.push({ kind: "move", x1: 640, y1: 680, x2: 860, y2: 410, label: "🏃 步入深处" });
  } else if (/自【画面左侧】向【画面右侧】|从【画面左侧】.*【画面右侧】|迈步走向/.test(act)) {
    sym.arrows.push({ kind: "move", x1: 360, y1: 660, x2: 1180, y2: 660, label: "🏃 左 → 右" });
  }
  if (/扫视|环顾|回眸|淡瞥/.test(act)) {
    sym.arrows.push({ kind: "gaze", x1: 620, y1: 280, x2: 1080, y2: 310, label: "👁️ 视线扫视" });
  }
  return sym;
}

function getShotSymbols(shot) {
  if (shot?.aiOverride?.symbols) return shot.aiOverride.symbols;
  return buildAutoSymbolsForShot(shot);
}

function ensureEditableSymbolsForCurrentShot() {
  const v = getCurrentVideo();
  if (!v) return null;
  const shots = getEffectiveShots(v);
  const s = shots[state.reelShotIdx];
  if (!s) return null;
  const segSt = getSegState(v.id);
  const key = String(s.shotNo);
  if (!segSt.aiShotOverrides[key]) segSt.aiShotOverrides[key] = {};
  if (!segSt.aiShotOverrides[key].symbols) {
    segSt.aiShotOverrides[key].symbols = JSON.parse(JSON.stringify(buildAutoSymbolsForShot(s)));
  }
  return { v, s, symbols: segSt.aiShotOverrides[key].symbols };
}

function applyReelCameraMotion(shot, progressRatio, hasImage) {
  const imgEl = $("reelSliceImg");
  if (!imgEl) return;
  const isStatic = imgEl.dataset.staticBoard === "1";
  const motionOn = !isStatic && $("enableMotionChk")?.checked && state.reelPlaying && hasImage && state.drawTool === "off" && !state.symbolEditMode;
  if (!motionOn || !shot) {
    imgEl.style.transform = "none";
    imgEl.style.filter = "none";
    return;
  }
  const sym = getShotSymbols(shot);
  // Smooth cubic ease-in-out
  const t = Math.min(1, Math.max(0, progressRatio));
  const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;

  // Compute focus origin from targetBox if available!
  let ox = 50, oy = 45;
  if (sym.targetBox) {
    ox = Math.min(82, Math.max(18, ((sym.targetBox.x + sym.targetBox.w / 2) / 1600) * 100));
    oy = Math.min(80, Math.max(18, ((sym.targetBox.y + sym.targetBox.h / 2) / 900) * 100));
  }
  imgEl.style.transformOrigin = `${ox.toFixed(1)}% ${oy.toFixed(1)}%`;

  if (sym.camType === "push") {
    imgEl.style.transform = `scale(${(1 + ease * 0.13).toFixed(4)})`;
    imgEl.style.filter = "none";
  } else if (sym.camType === "pull") {
    imgEl.style.transform = `scale(${(1.13 - ease * 0.13).toFixed(4)})`;
    imgEl.style.filter = "none";
  } else if (sym.camType === "track") {
    const camArr = (sym.arrows || []).find((a) => a.kind === "cam");
    const isUp = camArr && Math.abs(camArr.y2 - camArr.y1) > Math.abs(camArr.x2 - camArr.x1);
    if (isUp) {
      imgEl.style.transform = `scale(${(1 + ease * 0.1).toFixed(4)})`;
    } else {
      const dir = camArr && camArr.x2 < camArr.x1 ? 1 : -1;
      const dx = (ease - 0.5) * 4.8 * dir;
      imgEl.style.transform = `scale(1.07) translateX(${dx.toFixed(2)}%)`;
    }
    imgEl.style.filter = "none";
  } else if (sym.camType === "orbit") {
    const dx = (ease - 0.5) * 3.8;
    const rot = (ease - 0.5) * 1.1;
    imgEl.style.transform = `scale(1.07) translateX(${dx.toFixed(2)}%) rotate(${rot.toFixed(2)}deg)`;
    imgEl.style.filter = "none";
  } else if (sym.camType === "rack") {
    // Subtle focus snap in first 35% of shot
    const blur = t < 0.35 ? (1 - t / 0.35) * 2.4 : 0;
    imgEl.style.transform = `scale(${(1 + ease * 0.04).toFixed(4)})`;
    imgEl.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : "none";
  } else {
    imgEl.style.transform = `scale(${(1 + ease * 0.03).toFixed(4)})`;
    imgEl.style.filter = "none";
  }
}

function renderStoryboardSymbols(shot, hasImage) {
  const svg = $("storyboardSymbolSvg");
  if (!svg) return;
  if (!$("showSymbolsChk")?.checked || !shot || !hasImage) {
    svg.classList.add("hidden");
    svg.classList.remove("editable");
    svg.innerHTML = "";
    return;
  }

  const sym = getShotSymbols(shot);
  const editable = state.symbolEditMode && state.drawTool === "off";
  svg.classList.toggle("editable", editable);

  // Ultra-clean minimalist film-storyboard micro-pill (never blocks faces!)
  const tag = (x, y, text, color = "#38bdf8") => {
    if (!text) return "";
    const w = Math.max(76, text.length * 16 + 22);
    const cx = Math.min(1510 - w / 2, Math.max(90 + w / 2, x));
    const cy = Math.min(760, Math.max(36, y));
    return `<g transform="translate(${cx},${cy})">
      <rect x="${-w / 2}" y="-14" width="${w}" height="26" rx="13" fill="rgba(7,10,16,0.68)" stroke="${color}" stroke-width="1.3" stroke-opacity="0.85" />
      <text x="0" y="4" text-anchor="middle" fill="${color}" font-size="14.5" font-weight="600" font-family="-apple-system,PingFang SC,sans-serif">${escapeHtml(text)}</text>
    </g>`;
  };

  const layers = [];

  // 1. Minimal Cinema Viewfinder Corner Ticks + Tiny Lens Indicator
  layers.push(`
    <g stroke="rgba(255,255,255,0.34)" stroke-width="2" fill="none">
      <path d="M44 82 L44 44 L82 44" />
      <path d="M1556 82 L1556 44 L1518 44" />
      <path d="M44 818 L44 856 L82 856" />
      <path d="M1556 818 L1556 856 L1518 856" />
    </g>
    <text x="64" y="74" fill="rgba(226,232,240,0.78)" font-size="15" font-weight="600" font-family="ui-monospace,Menlo,monospace" style="paint-order:stroke;stroke:rgba(0,0,0,0.7);stroke-width:4px;">${escapeHtml(sym.lens || "85mm")} ${sym.userEdited ? "· 已微调" : ""}</text>
  `);

  // 2. Target Framing Box (Push / Pull / Macro — crisp dashed crop corners, face stays 100% open!)
  if (sym.targetBox) {
    const { x, y, w, h, label } = sym.targetBox;
    const isPull = sym.camType === "pull";
    const isPush = sym.camType === "push";
    const cornerLen = Math.min(46, w * 0.16, h * 0.18);
    layers.push(`
      <g stroke="#38bdf8" fill="none" opacity="0.9">
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" stroke-width="2" stroke-dasharray="10 8" stroke-opacity="0.72" ${editable ? `data-drag="box-move" style="cursor:move;fill:rgba(56,189,248,0.06);"` : ""}/>
        <!-- Crisp solid corner brackets -->
        <path d="M${x} ${y + cornerLen} L${x} ${y} L${x + cornerLen} ${y}" stroke-width="3.5"/>
        <path d="M${x + w - cornerLen} ${y} L${x + w} ${y} L${x + w} ${y + cornerLen}" stroke-width="3.5"/>
        <path d="M${x} ${y + h - cornerLen} L${x} ${y + h} L${x + cornerLen} ${y + h}" stroke-width="3.5"/>
        <path d="M${x + w - cornerLen} ${y + h} L${x + w} ${y + h} L${x + w} ${y + h - cornerLen}" stroke-width="3.5"/>
        ${
          isPush
            ? `<line x1="${Math.max(60, x - 95)}" y1="${Math.max(60, y - 55)}" x2="${x - 10}" y2="${y - 6}" stroke-width="2.8" marker-end="url(#arrCyan)"/>
               <line x1="${Math.min(1540, x + w + 95)}" y1="${Math.max(60, y - 55)}" x2="${x + w + 10}" y2="${y - 6}" stroke-width="2.8" marker-end="url(#arrCyan)"/>
               <line x1="${Math.max(60, x - 95)}" y1="${Math.min(820, y + h + 55)}" x2="${x - 10}" y2="${y + h + 6}" stroke-width="2.8" marker-end="url(#arrCyan)"/>
               <line x1="${Math.min(1540, x + w + 95)}" y1="${Math.min(820, y + h + 55)}" x2="${x + w + 10}" y2="${y + h + 6}" stroke-width="2.8" marker-end="url(#arrCyan)"/>`
            : isPull
            ? `<line x1="${x - 8}" y1="${y - 6}" x2="${Math.max(60, x - 95)}" y2="${Math.max(60, y - 55)}" stroke-width="2.8" marker-end="url(#arrCyan)"/>
               <line x1="${x + w + 8}" y1="${y - 6}" x2="${Math.min(1540, x + w + 95)}" y2="${Math.max(60, y - 55)}" stroke-width="2.8" marker-end="url(#arrCyan)"/>`
            : ""
        }
        ${editable ? `<circle class="sb-handle sb-handle-resize" data-drag="box-resize" cx="${x + w}" cy="${y + h}" r="11" fill="#38bdf8" stroke="#081018" stroke-width="2.5"/>` : ""}
      </g>
      ${tag(x + w / 2, y > 55 ? y - 20 : y + h + 22, label, "#38bdf8")}
    `);
  }

  // 3. Rack Focus A -> B Circles
  if (sym.rackFocus) {
    const rf = sym.rackFocus;
    const midX = (rf.ax + rf.bx) / 2;
    const midY = Math.min(rf.ay, rf.by) - 75;
    layers.push(`
      <g stroke="#38bdf8" fill="none">
        <circle cx="${rf.ax}" cy="${rf.ay}" r="48" stroke-width="2.2" stroke-dasharray="8 6" opacity="0.78" ${editable ? `class="sb-handle" data-drag="rack-a" style="fill:rgba(56,189,248,0.08);"` : ""}/>
        <circle cx="${rf.bx}" cy="${rf.by}" r="56" stroke-width="3.2" ${editable ? `class="sb-handle" data-drag="rack-b" style="fill:rgba(56,189,248,0.08);"` : ""}/>
        <path d="M${rf.ax + (rf.bx > rf.ax ? 52 : -52)} ${rf.ay} Q${midX} ${midY} ${rf.bx + (rf.bx > rf.ax ? -62 : 62)} ${rf.by}" stroke-width="3" stroke-dasharray="10 7" marker-end="url(#arrCyan)"/>
      </g>
      ${tag(rf.ax, rf.ay + 72, rf.alabel || "焦A", "#7dd3fc")}
      ${tag(rf.bx, rf.by + 80, rf.blabel || "焦B", "#38bdf8")}
    `);
  }

  // 4. Clean Directional Arrows (cam=cyan, move=orange, gaze=yellow)
  (sym.arrows || []).forEach((a, idx) => {
    const color = a.kind === "cam" ? "#38bdf8" : a.kind === "gaze" ? "#fde047" : "#fb923c";
    const marker = a.kind === "cam" ? "url(#arrCyan)" : a.kind === "gaze" ? "url(#arrYellow)" : "url(#arrOrange)";
    const dash = a.kind === "gaze" ? `stroke-dasharray="8 7"` : a.kind === "cam" ? `stroke-dasharray="12 8"` : "";
    const width = a.kind === "move" ? 4.2 : 3.2;
    const cx = a.cx != null ? a.cx : (a.x1 + a.x2) / 2;
    const cy = a.cy != null ? a.cy : (a.y1 + a.y2) / 2 - (Math.abs(a.x2 - a.x1) > 160 ? 22 : 0);
    layers.push(`
      <g>
        <path d="M${a.x1} ${a.y1} Q${cx} ${cy} ${a.x2} ${a.y2}" stroke="rgba(0,0,0,0.55)" stroke-width="${width + 3}" fill="none" stroke-linecap="round"/>
        <path d="M${a.x1} ${a.y1} Q${cx} ${cy} ${a.x2} ${a.y2}" stroke="${color}" stroke-width="${width}" ${dash} fill="none" stroke-linecap="round" marker-end="${marker}"/>
        ${
          editable
            ? `<circle class="sb-handle" data-drag="arr-start" data-aidx="${idx}" cx="${a.x1}" cy="${a.y1}" r="10" fill="${color}" stroke="#081018" stroke-width="2.5"/>
               <circle class="sb-handle" data-drag="arr-end" data-aidx="${idx}" cx="${a.x2}" cy="${a.y2}" r="10" fill="#fff" stroke="${color}" stroke-width="3"/>`
            : ""
        }
      </g>
      ${tag(cx, cy - 22, a.label, color)}
    `);
  });

  svg.innerHTML = `
    <defs>
      <marker id="arrCyan" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M0 1 L12 6 L0 11 z" fill="#38bdf8" />
      </marker>
      <marker id="arrOrange" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M0 1 L12 6 L0 11 z" fill="#fb923c" />
      </marker>
      <marker id="arrYellow" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path d="M0 1 L12 6 L0 11 z" fill="#fde047" />
      </marker>
    </defs>
    ${layers.join("")}
  `;
  svg.classList.remove("hidden");
}

function renderInScreenSubtitle(shot) {
  const subEl = $("subtitleOverlay");
  if (!$("showSubtitleChk").checked || !shot) {
    subEl.classList.add("hidden");
    return;
  }
  if (shot.isSilent || !shot.dialogue) {
    if (shot.sfx) {
      subEl.innerHTML = `<div class="sub-silent">🔊 ${escapeHtml(shot.sfx)}</div>`;
      subEl.classList.remove("hidden");
    } else {
      subEl.classList.add("hidden");
    }
    return;
  }
  // Split main spoken line vs all trailing parenthetical tone/pace hints for movie-grade readability
  const raw = String(shot.dialogue).trim();
  const m = raw.match(/^(.*?)((?:\s*[（(][^（）()]+[）)])+)\s*$/);
  if (m && m[1].trim()) {
    subEl.innerHTML = `<div class="sub-main">${escapeHtml(m[1].trim())}</div><div class="sub-meta">${escapeHtml(m[2].trim())}</div>`;
  } else {
    subEl.innerHTML = `<div class="sub-main">${escapeHtml(raw)}</div>`;
  }
  subEl.classList.remove("hidden");
}

function syncTimeUi(sec) {
  const v = getCurrentVideo();
  if (!v) return;
  const total = $("mainVideo").duration || getEffectiveTotalDuration(v) || 1;
  state.currentTimeSec = sec;
  $("timeReadout").textContent = `${fmtSec(sec)} / ${fmtSec(total)}`;
  $("annTimeBadge").textContent = fmtSec(sec);
  updatePlayheadPosition(sec, total);

  const shots = getEffectiveShots(v);
  const idx = Math.max(0, shots.findIndex((s) => sec >= s.startSec && sec < s.endSec));
  const curShot = shots[idx] || shots[shots.length - 1];
  if (curShot) {
    state.reelShotIdx = idx;
    $("hudShotBadge").textContent = `镜 ${curShot.shotNo} / ${shots.length} · ${curShot.duration}s`;
    $("hudCameraText").textContent = curShot.camera || curShot.title || "";
    $("annShotSelect").value = String(curShot.shotNo);
    renderHudHighlight(v, curShot);
    renderHudVfx(curShot);
    renderInScreenSubtitle(curShot);
    renderActionSandwich(v, idx);
    document.querySelectorAll(".shot-block").forEach((el, i) => el.classList.toggle("active", i === idx));
    document.querySelectorAll(".dlg-block").forEach((el, i) => el.classList.toggle("active", i === idx));
  }
}

function updatePlayheadPosition(sec, total) {
  const pct = total > 0 ? Math.min(100, Math.max(0, (sec / total) * 100)) : 0;
  $("tlPlayhead").style.left = `${pct}%`;
}

// ==========================================================================
// Playback (Reel Animatic + Video + Optional BGM + TTS)
// ==========================================================================
const AUTO_NEXT_SEG_STORAGE_KEY = "review_studio_auto_next_seg";

function initAutoNextSegPreference() {
  let enabled = true;
  try {
    const saved = localStorage.getItem(AUTO_NEXT_SEG_STORAGE_KEY);
    if (saved === "0") enabled = false;
  } catch {}
  state.autoNextSeg = enabled;
  const chk = $("autoNextSegChk");
  if (chk) chk.checked = enabled;
}

function getNextSegmentVideo(currentVideoId = state.currentVideoId) {
  const videos = getDocVideos();
  if (!Array.isArray(videos) || !videos.length) return null;
  const idx = videos.findIndex((item) => item.id === currentVideoId);
  if (idx < 0 || idx >= videos.length - 1) return null;
  return videos[idx + 1] || null;
}

function hasActiveIoRange() {
  const r = state.tlRange;
  return Boolean(r && r.inSec !== null && r.outSec !== null && r.outSec > r.inSec);
}

function shouldAutoAdvanceSegment() {
  const chk = $("autoNextSegChk");
  const enabled = chk ? Boolean(chk.checked) : Boolean(state.autoNextSeg);
  if (!enabled) return false;
  if (hasActiveIoRange()) return false;
  if (state.seamLoop) return false;
  return true;
}

function advanceToNextSegmentAndPlay(fromMode = "reel") {
  const videos = getDocVideos();
  if (!Array.isArray(videos) || !videos.length) return false;
  const curIdx = videos.findIndex((item) => item.id === state.currentVideoId);
  if (curIdx < 0 || curIdx >= videos.length - 1) return false;

  // Find the next playable segment (skip completely empty segments safely)
  let targetV = null;
  for (let i = curIdx + 1; i < videos.length; i++) {
    const cand = videos[i];
    if (!cand) continue;
    if (getActiveVideoUrl(cand) || getEffectiveShots(cand).length > 0) {
      targetV = cand;
      break;
    }
  }
  if (!targetV) return false;

  selectSegment(targetV.id);
  try {
    $("segmentBar")?.querySelector(".seg-pill.active")?.scrollIntoView({
      behavior: "smooth",
      inline: "nearest",
      block: "nearest",
    });
  } catch {}

  const hasVideo = Boolean(getActiveVideoUrl(targetV));
  if (state.stageMode === "video" && hasVideo) {
    const vid = $("mainVideo");
    if (vid) {
      vid.currentTime = 0;
      vid.playbackRate = Math.max(0.5, Number(state.playbackRate) || 1.0);
      vid.play().catch(() => {});
      syncBgmPlay(0);
      setPlayBtnState(true);
    }
  } else {
    if (state.stageMode !== "reel") setStageMode("reel");
    state.reelShotIdx = 0;
    startReelPlayback();
  }
  showToast(`⏭️ 自动连播：${targetV.title}`);
  return true;
}

function togglePlay() {
  const v = getCurrentVideo();
  if (!v) return;
  if (state.stageMode === "video" && getActiveVideoUrl(v)) {
    const vid = $("mainVideo");
    if (vid.paused) {
      vid.play();
      syncBgmPlay(vid.currentTime || 0);
      setPlayBtnState(true);
    } else {
      vid.pause();
      pauseBgm();
      setPlayBtnState(false);
    }
  } else {
    if (state.stageMode === "storyboard") setStageMode("reel");
    if (state.reelPlaying) stopReelPlayback();
    else startReelPlayback();
  }
}

function setTtsOverflowUi(mode, text = "", shotIdx = -1) {
  const badge = $("hudTtsOverflowBadge");
  const ph = $("tlPlayhead");
  if (badge) {
    if (!mode) {
      badge.classList.add("hidden");
      badge.classList.remove("is-loading");
      badge.textContent = "";
    } else {
      badge.textContent = text;
      badge.classList.remove("hidden");
      badge.classList.toggle("is-loading", mode === "loading");
    }
  }
  if (ph) ph.classList.toggle("is-overflow", mode === "overflow");
  document.querySelectorAll(".dlg-block.is-overflow").forEach((el) => el.classList.remove("is-overflow"));
  if (mode === "overflow" && shotIdx >= 0) {
    document.querySelector(`.dlg-block[data-sidx="${shotIdx}"]`)?.classList.add("is-overflow");
  }
}

function clearTtsOverflowUi() {
  setTtsOverflowUi(null);
}

function startReelPlayback() {
  const v = getCurrentVideo();
  const shots = getEffectiveShots(v);
  if (!shots.length) return;
  if (state.reelRaf) cancelAnimationFrame(state.reelRaf);
  state.reelRaf = null;
  state.reelPlaying = true;
  const playSeq = ++state.reelPlaySeq;
  setPlayBtnState(true);
  let bgmStarted = false;

  const runShot = async (idx) => {
    if (!state.reelPlaying || playSeq !== state.reelPlaySeq) return;
    const s = shots[idx];
    if (!s) {
      stopReelPlayback();
      state.reelShotIdx = 0;
      renderReelActiveShot(v, 0, 0, { skipRemember: true });
      return;
    }
    state.reelShotIdx = idx;
    clearTtsOverflowUi();
    renderReelActiveShot(v, idx, 0);
    prefetchUpcomingShotsTts(shots, idx + 1, 2);

    const ttsReq = $("reelTtsChk")?.checked ? buildTtsRequestForShot(s) : null;
    const needFetch = Boolean(ttsReq && state.ttsAvailable && !state.ttsUrlCache[ttsCacheKey(ttsReq)]);
    if (needFetch) setTtsOverflowUi("loading", "⏳ 配音生成中…");

    if (!ttsReq) stopTtsAudio();
    const ttsHandle = ttsReq ? await speakShotDialogue(s) : { played: false, done: Promise.resolve(), getDurationSec: () => 0 };
    if (!state.reelPlaying || playSeq !== state.reelPlaySeq) return;
    if (needFetch) clearTtsOverflowUi();

    let ttsActive = Boolean(ttsHandle?.played);
    let ttsDone = !ttsActive;
    let ttsEndedAt = 0;
    if (ttsActive && ttsHandle.done) {
      ttsHandle.done.then(() => {
        if (!ttsDone) {
          ttsDone = true;
          ttsEndedAt = performance.now();
        }
      });
    }

    state.reelShotStartedAt = performance.now();
    if (!bgmStarted) {
      bgmStarted = true;
      syncBgmPlay(s.startSec || 0);
    }

    const tick = (now) => {
      if (!state.reelPlaying || playSeq !== state.reelPlaySeq) return;
      const rate = Math.max(0.5, Number(state.playbackRate) || 1.0);
      const nominalSec = Number(s.duration) || 2.5;
      const durMs = Math.max(350, (nominalSec * 1000) / rate);
      const elapsedMs = now - state.reelShotStartedAt;
      const ratio = elapsedMs / durMs;
      const hasImg = !$("reelSliceImg").classList.contains("hidden");

      // Guard against browser edge-case where audio ended/stopped without firing onended
      if (ttsActive && !ttsDone && ttsHandle.engine === "edge-tts" && ttsHandle.audio) {
        if (ttsHandle.audio.ended || (ttsHandle.audio.paused && elapsedMs > 300)) {
          ttsDone = true;
          ttsEndedAt = now;
        }
      }

      if (ratio < 1) {
        updateReelPlaybackFrame(v, s, ratio, hasImg);
        state.reelRaf = requestAnimationFrame(tick);
        return;
      }

      // Nominal shot duration reached: if TTS is still reading, hold shot without cutting off audio
      if (ttsActive && !ttsDone) {
        updateReelPlaybackFrame(v, s, 1, hasImg);
        const overSec = Math.max(0.1, ((elapsedMs - durMs) * rate) / 1000);
        const audioDur = ttsHandle.getDurationSec?.() || 0;
        const detail = audioDur > 0 ? `配音 ${audioDur.toFixed(1)}s / 镜 ${nominalSec.toFixed(1)}s` : `镜 ${nominalSec.toFixed(1)}s`;
        setTtsOverflowUi("overflow", `⚠️ 台词超时 +${overSec.toFixed(1)}s（${detail}）`, idx);
        state.reelRaf = requestAnimationFrame(tick);
        return;
      }

      // Brief natural breath only when TTS overflowed past nominal duration
      const overflowed = ttsActive && ttsEndedAt > state.reelShotStartedAt + durMs - 80;
      const breathMs = overflowed ? Math.round(160 / rate) : 0;
      if (overflowed && now - ttsEndedAt < breathMs) {
        updateReelPlaybackFrame(v, s, 1, hasImg);
        state.reelRaf = requestAnimationFrame(tick);
        return;
      }

      clearTtsOverflowUi();
      if (idx < shots.length - 1) {
        runShot(idx + 1);
      } else {
        if (shouldAutoAdvanceSegment()) {
          if (advanceToNextSegmentAndPlay("reel")) return;
          stopReelPlayback();
          state.reelShotIdx = 0;
          renderReelActiveShot(v, 0, 0, { skipRemember: true });
          showToast("🎬 本集所有段落已连播完毕");
          return;
        }
        stopReelPlayback();
        state.reelShotIdx = 0;
        renderReelActiveShot(v, 0, 0, { skipRemember: true });
      }
    };
    state.reelRaf = requestAnimationFrame(tick);
  };

  runShot(state.reelShotIdx);
}

function stopReelPlayback() {
  state.reelPlaying = false;
  state.reelPlaySeq++;
  if (state.reelRaf) cancelAnimationFrame(state.reelRaf);
  state.reelRaf = null;
  setPlayBtnState(false);
  clearTtsOverflowUi();
  if ($("reelSliceImg")) {
    $("reelSliceImg").style.transform = "none";
    $("reelSliceImg").style.filter = "none";
  }
  stopTtsAudio();
  pauseBgm();
}

function getVoiceCastMap() {
  if (!state.draft) return {};
  if (!state.draft.voiceCast) state.draft.voiceCast = {};
  return state.draft.voiceCast;
}

function stopTtsAudio() {
  state.ttsPlaySeq++;
  if (state.ttsFallbackTimer) {
    clearTimeout(state.ttsFallbackTimer);
    state.ttsFallbackTimer = null;
  }
  const el = $("ttsAudio");
  if (el) {
    el.onended = null;
    el.onerror = null;
    el.onloadedmetadata = null;
    try { el.pause(); el.currentTime = 0; } catch {}
  }
  try { window.speechSynthesis?.cancel(); } catch {}
  const resolveDone = state.ttsResolveDone;
  state.ttsResolveDone = null;
  if (typeof resolveDone === "function") resolveDone();
}

function buildTtsRequestForShot(shot, overrideText = null, overrideSpeaker = null, overrideTone = null) {
  const raw = overrideText != null ? overrideText : (shot?.isSilent ? "" : shot?.dialogue || "");
  if (!raw || raw === "无对白") return null;
  const parts = parseDialogueParts(raw);
  const speaker = overrideSpeaker != null ? overrideSpeaker : parts.speaker;
  const rawBody = (overrideText != null && !parts.body ? String(overrideText).trim() : parts.body).trim();
  // Never speak stage directions / pace / bracket notes aloud in TTS
  const body = rawBody
    .replace(/[（(][^（）()]*[）)]/g, "")
    .replace(/【[^】]*】/g, "")
    .replace(/^[“"「『]+|[”"」』]+$/g, "")
    .trim();
  const tone = overrideTone != null ? overrideTone : parts.tone;
  if (!body) return null;
  const cast = getVoiceCastMap()[speaker] || {};
  return {
    shotNo: shot?.shotNo || 0,
    speaker,
    text: body,
    tone,
    voiceOverride: cast.voice || "",
    rateOverride: cast.rate || "",
    pitchOverride: cast.pitch || "",
  };
}

function ttsCacheKey(req) {
  return `${req.speaker}|${req.voiceOverride}|${req.rateOverride}|${req.pitchOverride}|${req.tone}|${req.text}`;
}

function getOrSynthesizeTtsUrl(req) {
  if (!req || !state.ttsAvailable) return Promise.resolve(null);
  const key = ttsCacheKey(req);
  if (state.ttsUrlCache[key]) return Promise.resolve(state.ttsUrlCache[key]);
  if (state.ttsPendingMap[key]) return state.ttsPendingMap[key];
  const p = reviewApi
    .synthesizeTts(req)
    .then((res) => {
      if (res?.ok && res.url) {
        state.ttsUrlCache[key] = res.url;
        return res.url;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      delete state.ttsPendingMap[key];
    });
  state.ttsPendingMap[key] = p;
  return p;
}

function prefetchUpcomingShotsTts(shots, fromIdx, count = 2) {
  if (!state.ttsAvailable || !$("reelTtsChk")?.checked || !Array.isArray(shots)) return;
  for (let i = fromIdx; i < Math.min(shots.length, fromIdx + count); i++) {
    const req = buildTtsRequestForShot(shots[i]);
    if (req && !state.ttsUrlCache[ttsCacheKey(req)]) getOrSynthesizeTtsUrl(req);
  }
  // Pre-warm opening shots of the next segment so auto-continue has zero audio gap
  if (fromIdx + count >= shots.length && shouldAutoAdvanceSegment()) {
    const nextV = getNextSegmentVideo();
    if (nextV) {
      const nextShots = getEffectiveShots(nextV);
      for (let j = 0; j < Math.min(nextShots.length, 3); j++) {
        const req = buildTtsRequestForShot(nextShots[j]);
        if (req && !state.ttsUrlCache[ttsCacheKey(req)]) getOrSynthesizeTtsUrl(req);
      }
    }
  }
}

async function prefetchCurrentSegmentTts(silent = false) {
  const v = getCurrentVideo();
  if (!v || !state.ttsAvailable) return;
  const shots = getEffectiveShots(v);
  const lines = shots
    .map((s) => buildTtsRequestForShot(s))
    .filter((r) => r && !state.ttsUrlCache[ttsCacheKey(r)]);
  if (!lines.length) {
    if (!silent) showToast("🎭 本段所有角色拟真配音已缓存就绪！");
    return;
  }
  if (!silent) {
    $("ttsPrefetchStatus").textContent = `⚡ 正在为本段 ${lines.length} 句台词生成多角色拟真配音…`;
    showToast(`⚡ 正在预生成本段 ${lines.length} 句多角色配音…`);
  }
  try {
    const res = await reviewApi.prefetchSegmentTts(lines);
    if (res.ok && res.results) {
      lines.forEach((req) => {
        const out = res.results[String(req.shotNo)];
        if (out?.url) state.ttsUrlCache[ttsCacheKey(req)] = out.url;
      });
      if (!silent) {
        $("ttsPrefetchStatus").textContent = `✅ 已完成本段 ${lines.length} 句配音缓存，按空格播放零延迟！`;
        showToast("✅ 本段多角色拟真配音全部预生成完成！");
      }
    }
  } catch {}
}

async function speakShotDialogue(shot, customText = null, customSpeaker = null, customTone = null) {
  const noop = { played: false, engine: "none", audio: null, getDurationSec: () => 0, done: Promise.resolve() };
  if (!$("reelTtsChk").checked) return noop;
  stopTtsAudio();
  const seq = state.ttsPlaySeq;
  const req = buildTtsRequestForShot(shot, customText, customSpeaker, customTone);
  if (!req) return noop;

  const rate = Math.min(2.5, Math.max(0.5, Number(state.playbackRate) || 1.0));

  // Prefer high-quality multi-role neural edge-tts audio!
  if (state.ttsAvailable) {
    const url = await getOrSynthesizeTtsUrl(req);
    if (seq !== state.ttsPlaySeq) return { ...noop, cancelled: true };
    if (url) {
      const audio = $("ttsAudio");
      let resolved = false;
      let resolveDone;
      const done = new Promise((r) => {
        resolveDone = () => {
          if (resolved) return;
          resolved = true;
          if (state.ttsResolveDone === resolveDone) state.ttsResolveDone = null;
          r();
        };
      });
      state.ttsResolveDone = resolveDone;
      audio.src = url;
      audio.volume = 1.0;
      audio.playbackRate = rate;
      audio.onended = resolveDone;
      audio.onerror = resolveDone;
      try {
        await audio.play();
      } catch {
        resolveDone();
        return noop;
      }
      if (seq !== state.ttsPlaySeq) {
        resolveDone();
        return { ...noop, cancelled: true };
      }
      return {
        played: true,
        engine: "edge-tts",
        audio,
        getDurationSec: () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0),
        done,
      };
    }
  }

  // Fallback to browser Web Speech API only if offline / unavailable
  if (!window.speechSynthesis) return noop;
  let resolved = false;
  let resolveDone;
  const done = new Promise((r) => {
    resolveDone = () => {
      if (resolved) return;
      resolved = true;
      if (state.ttsFallbackTimer) {
        clearTimeout(state.ttsFallbackTimer);
        state.ttsFallbackTimer = null;
      }
      if (state.ttsResolveDone === resolveDone) state.ttsResolveDone = null;
      r();
    };
  });
  state.ttsResolveDone = resolveDone;
  const utter = new SpeechSynthesisUtterance(req.text);
  utter.lang = "zh-CN";
  utter.rate = Math.min(2.5, Math.max(0.5, 1.05 * rate));
  utter.onend = resolveDone;
  utter.onerror = resolveDone;
  state.ttsFallbackTimer = setTimeout(resolveDone, Math.max(12000, req.text.length * 900));
  window.speechSynthesis.speak(utter);
  return {
    played: true,
    engine: "webspeech",
    audio: null,
    getDurationSec: () => 0,
    done,
  };
}

function openVoiceCastModal() {
  const badge = $("ttsEngineBadge");
  badge.textContent = state.ttsAvailable ? "edge-tts 已就绪 ✓" : "离线回退模式";
  badge.style.color = state.ttsAvailable ? "#6ee7b7" : "#fde68a";

  // Collect all unique speakers across current episode with a sample line
  const speakerSamples = new Map();
  for (const v of getDocVideos()) {
    for (const s of v.shots || []) {
      if (s.isSilent || !s.dialogue || s.dialogue === "无对白") continue;
      const p = parseDialogueParts(s.dialogue);
      const sp = p.speaker || "旁白/默认";
      if (!speakerSamples.has(sp)) speakerSamples.set(sp, { body: p.body, tone: p.tone });
    }
  }
  const castMap = getVoiceCastMap();
  const listEl = $("voiceCastList");
  const voiceOpts = (selected) =>
    `<option value="">✨ 自动智能选角</option>` +
    (state.ttsVoices || [])
      .map((v) => `<option value="${escapeHtml(v.id)}" ${v.id === selected ? "selected" : ""}>${escapeHtml(v.label)}</option>`)
      .join("");
  const rateOpts = (selected) =>
    ["", "-12%", "-6%", "+0%", "+4%", "+10%", "+16%", "+22%"]
      .map((r) => `<option value="${r}" ${r === (selected || "") ? "selected" : ""}>${r ? `语速 ${r}` : "语速 自动"}</option>`)
      .join("");
  const pitchOpts = (selected) =>
    [
      { v: "", l: "音高 自动" },
      { v: "-8Hz", l: "低沉 -8Hz" },
      { v: "-4Hz", l: "偏低 -4Hz" },
      { v: "+0Hz", l: "原声 0Hz" },
      { v: "+4Hz", l: "清亮 +4Hz" },
      { v: "+8Hz", l: "偏高 +8Hz" },
      { v: "+12Hz", l: "童声 +12Hz" },
    ]
      .map((p) => `<option value="${p.v}" ${p.v === (selected || "") ? "selected" : ""}>${p.l}</option>`)
      .join("");

  if (!speakerSamples.size) {
    listEl.innerHTML = `<div class="muted-note">当前分集暂未检测到带说话人的台词</div>`;
  } else {
    listEl.innerHTML = [...speakerSamples.entries()]
      .map(([sp, sample]) => {
        const cfg = castMap[sp] || {};
        return `<div class="voice-cast-row" data-sp="${escapeHtml(sp)}">
          <div>
            <div class="vc-role-name">🎭 ${escapeHtml(sp)}</div>
            <div class="vc-sample">“${escapeHtml(sample.body)}”</div>
          </div>
          <select class="select select-xs vc-voice-sel">${voiceOpts(cfg.voice || "")}</select>
          <select class="select select-xs vc-rate-sel">${rateOpts(cfg.rate || "")}</select>
          <select class="select select-xs vc-pitch-sel">${pitchOpts(cfg.pitch || "")}</select>
          <button class="btn btn-xs btn-accent vc-test-btn">▶ 试听</button>
        </div>`;
      })
      .join("");

    listEl.querySelectorAll(".voice-cast-row").forEach((row) => {
      const sp = row.dataset.sp;
      const sample = speakerSamples.get(sp);
      const vSel = row.querySelector(".vc-voice-sel");
      const rSel = row.querySelector(".vc-rate-sel");
      const pSel = row.querySelector(".vc-pitch-sel");
      const saveRole = () => {
        const map = getVoiceCastMap();
        map[sp] = { voice: vSel.value, rate: rSel.value, pitch: pSel.value };
        scheduleSave();
        // Immediately pre-warm current segment with the newly chosen voice for real-time playback!
        if (state.ttsAvailable) prefetchCurrentSegmentTts(true);
      };
      vSel.onchange = saveRole;
      rSel.onchange = saveRole;
      pSel.onchange = saveRole;
      row.querySelector(".vc-test-btn").onclick = async (e) => {
        const btn = e.currentTarget;
        btn.textContent = "…";
        const prev = $("reelTtsChk").checked;
        $("reelTtsChk").checked = true;
        await speakShotDialogue(null, sample.body, sp, sample.tone);
        $("reelTtsChk").checked = prev;
        btn.textContent = "▶ 试听";
      };
    });
  }
  $("voiceCastModal").classList.remove("hidden");
}

// ==========================================================================
// Left Collapsible Drawer (🎭 Sandwich Action / 📜 Script / 🎞️ Shots)
// ==========================================================================
function setLeftDrawerTab(tab) {
  state.leftDrawerTab = tab;
  document.querySelectorAll(".drawer-tab").forEach((b) => b.classList.toggle("active", b.dataset.ltab === tab));
  $("actionSandwichList").classList.toggle("hidden", tab !== "action");
  $("drawerScriptView").classList.toggle("hidden", tab !== "script");
  $("drawerShotsView").classList.toggle("hidden", tab !== "shots");
}

function renderLeftDrawer(v) {
  renderActionSandwich(v, state.reelShotIdx);
  renderScriptHtmlInto($("drawerScriptView"), v);
  renderShotsHtmlInto($("drawerShotsView"), v);
}

function getSegmentShotChangeMap(v) {
  const map = new Map(); // shotNo -> { status: "proposed"|"auto_applied"|"approved"|"reverted", annId }
  if (!v) return map;
  const segAnns = (state.draft?.annotations || []).filter((a) => a.videoId === v.id && a.aiResponse);
  const rank = { reverted: 1, approved: 2, auto_applied: 3, proposed: 4 };
  for (const a of segAnns) {
    const st =
      a.aiResponse?.status === "approved"
        ? a.aiResponse?.autoApplied
          ? "auto_applied"
          : "approved"
        : a.aiResponse?.status === "proposed"
        ? "proposed"
        : a.aiResponse?.status === "reverted"
        ? "reverted"
        : "";
    if (!st) continue;
    const touched = new Set();
    if (Array.isArray(a.aiResponse.multiShotChanges) && a.aiResponse.multiShotChanges.length) {
      a.aiResponse.multiShotChanges.forEach((m) => { if (m?.shotNo) touched.add(Number(m.shotNo)); });
    } else if (Array.isArray(a.shotNos) && a.shotNos.length) {
      a.shotNos.forEach((n) => touched.add(Number(n)));
    } else if (a.shotNo) {
      touched.add(Number(a.shotNo));
    }
    for (const sNo of touched) {
      const prev = map.get(sNo);
      if (!prev || (rank[st] || 0) >= (rank[prev.status] || 0)) {
        map.set(sNo, { status: st, annId: a.id });
      }
    }
  }
  return map;
}

function renderActionSandwich(v, activeIdx) {
  const box = $("actionSandwichList");
  const shots = getEffectiveShots(v);
  if (!shots.length) {
    box.innerHTML = `<div class="muted-note">本段暂无分镜动作数据</div>`;
    return;
  }
  const segSt = getSegState(v.id);
  const lockedSet = new Set((segSt.lockedShots || []).map(Number));
  const changeMap = getSegmentShotChangeMap(v);
  const indices = [];
  if (activeIdx > 0) indices.push({ idx: activeIdx - 1, role: "↑ 上一镜衔接", cls: "faded" });
  indices.push({ idx: activeIdx, role: "▶ 当前镜角色动作与调度", cls: "current" });
  if (activeIdx < shots.length - 1) indices.push({ idx: activeIdx + 1, role: "↓ 下一镜预告", cls: "faded" });

  box.innerHTML = indices
    .map(({ idx, role, cls }) => {
      const s = shots[idx];
      const isLocked = lockedSet.has(Number(s.shotNo));
      const ch = changeMap.get(Number(s.shotNo));
      const chCls = ch
        ? ch.status === "auto_applied"
          ? "action-card-auto-applied"
          : ch.status === "approved"
          ? "action-card-approved"
          : ch.status === "reverted"
          ? "action-card-reverted"
          : "action-card-proposed"
        : "";
      const chTag = ch
        ? ch.status === "auto_applied"
          ? `<button type="button" class="shot-changed-pill auto-applied is-clickable" data-open-cmp="${escapeHtml(ch.annId)}" title="AI 已自动落实并同步，没问题无需操作；点此查看原/新版对比或一键回滚">⚡ AI已修·可回滚</button>`
          : ch.status === "approved"
          ? `<button type="button" class="shot-changed-pill approved is-clickable" data-open-cmp="${escapeHtml(ch.annId)}" title="此镜已拍板落盘，点此回看原/新版对比">✓ 已改</button>`
          : ch.status === "reverted"
          ? `<button type="button" class="shot-changed-pill reverted is-clickable" data-open-cmp="${escapeHtml(ch.annId)}" title="此镜已标为不变（保留改前原版），点此可回看对比或重拍">不变</button>`
          : `<button type="button" class="shot-changed-pill proposed is-clickable" data-open-cmp="${escapeHtml(ch.annId)}" title="点此直接打开原/新版对比，判断 OK 拍板或保持不变">✨ AI待验</button>`
        : "";
      const vfxInfo = classifyVfx(s.vfx);
      const vfxBadgeHtml = vfxInfo.has
        ? `<span class="vfx-mini-badge ${vfxInfo.cls}" title="${escapeHtml(vfxInfo.fullText)}">${vfxInfo.icon} ${vfxInfo.typeLabel}</span>`
        : `<span class="vfx-mini-badge no-vfx" title="本镜无特效">无特效</span>`;
      const extraDetails = [
        hasRealFeedback(s.reaction) ? `💥 反应：${escapeHtml(s.reaction)}` : "",
        hasRealFeedback(s.env) ? `🌿 环境：${escapeHtml(s.env)}` : "",
      ].filter(Boolean);
      const vfxLineHtml = cls === "current" && vfxInfo.has
        ? `<div class="action-vfx-line ${vfxInfo.cls}" title="点击展开/收起完整特效与反馈">${vfxInfo.icon} ${escapeHtml(vfxInfo.plainBody)}${
            extraDetails.length ? `<div class="action-vfx-extra">${extraDetails.join("<br>")}</div>` : ""
          }</div>`
        : "";
      return `<div class="action-card ${cls} ${chCls}" data-jump-idx="${idx}">
        <div class="action-card-hd">
          <span class="action-shot-tag">镜 ${s.shotNo} · ${s.duration}s ${vfxBadgeHtml}${chTag}</span>
          <span class="action-role-label">${role}</span>
        </div>
        <div class="action-text">${escapeHtml(s.action || s.title || "（无动作描写）")}</div>
        ${vfxLineHtml}
        ${s.sfx ? `<div class="action-sfx">🔊 ${escapeHtml(s.sfx)}</div>` : ""}
        ${
          cls === "current"
            ? `<div class="action-card-ft">
                ${ch?.status === "proposed" ? `<button type="button" class="btn btn-xs btn-warning act-verify-btn" data-open-cmp="${escapeHtml(ch.annId)}" title="打开原/新版对比，直接判断 OK 拍板或退回">✨ 验收对比</button><button type="button" class="btn btn-xs btn-ghost act-keep-btn" data-keep-orig="${escapeHtml(ch.annId)}" title="不采纳 AI 改法，此镜保持原版不变">不变</button>` : ""}
                ${ch?.status === "auto_applied" ? `<button type="button" class="btn btn-xs btn-accent act-verify-btn" data-open-cmp="${escapeHtml(ch.annId)}" title="查看 AI 自动修改的原/新版对比">⚡ 对比改前/后</button><button type="button" class="btn btn-xs btn-ghost act-keep-btn" data-keep-orig="${escapeHtml(ch.annId)}" title="不满意此镜自动修改，一键回滚恢复改前原版">↩ 回滚原版</button>` : ""}
                <button class="btn btn-xs btn-ghost act-edit-btn" data-shot="${s.shotNo}">✎ 改这镜动作</button>
                <button class="btn btn-xs btn-ghost act-vfx-btn" data-shot="${s.shotNo}" data-has-vfx="${vfxInfo.has ? "1" : "0"}" title="快速口述给本镜${vfxInfo.has ? "修改" : "添加"}特效">${vfxInfo.has ? "✨ 改特效" : "+ 加特效"}</button>
                <button class="btn btn-xs ${isLocked ? "btn-success" : "btn-ghost"} act-lock-btn" data-shot="${s.shotNo}">
                  ${isLocked ? "🔒 已锁镜保留" : "🔓 锁镜别动"}
                </button>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  box.querySelectorAll(".action-card").forEach((card) => {
    card.onclick = (e) => {
      const keepBtn = e.target.closest("[data-keep-orig]");
      if (keepBtn) {
        e.stopPropagation();
        window.keepAnnotationUnchanged?.(keepBtn.dataset.keepOrig);
        return;
      }
      const cmpBtn = e.target.closest("[data-open-cmp]");
      if (cmpBtn) {
        e.stopPropagation();
        openCompareModal(cmpBtn.dataset.openCmp);
        return;
      }
      if (e.target.closest("button, .action-vfx-line")) return;
      jumpToShotIndex(Number(card.dataset.jumpIdx));
    };
  });
  box.querySelectorAll(".action-vfx-line").forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      el.classList.toggle("is-expanded");
    };
  });
  box.querySelectorAll(".act-edit-btn").forEach((btn) => {
    btn.onclick = () => {
      const shotNo = Number(btn.dataset.shot);
      const s = shots.find((x) => x.shotNo === shotNo);
      selectTrack("分镜");
      $("annShotSelect").value = String(shotNo);
      $("annNoteInput").value = `镜${shotNo}动作调整：原动作「${(s?.action || "").slice(0, 42)}…」→ 改为：`;
      $("annNoteInput").focus();
      if (!state.rightPanelOpen) {
        state.rightPanelOpen = true;
        applyPanelVisibility();
      }
    };
  });
  box.querySelectorAll(".act-vfx-btn").forEach((btn) => {
    btn.onclick = () => focusVfxDictation(Number(btn.dataset.shot), btn.dataset.hasVfx === "1");
  });
  box.querySelectorAll(".act-lock-btn").forEach((btn) => {
    btn.onclick = () => toggleShotLock(Number(btn.dataset.shot));
  });
}

function toggleShotLock(shotNo) {
  const v = getCurrentVideo();
  if (!v) return;
  const segSt = getSegState(v.id);
  const idx = segSt.lockedShots.indexOf(shotNo);
  if (idx >= 0) {
    segSt.lockedShots.splice(idx, 1);
    showToast(`已解锁 镜${shotNo}`);
  } else {
    segSt.lockedShots.push(shotNo);
    showToast(`🔒 已绿标锁定 镜${shotNo}（AI 改稿时严禁改动此镜）`);
  }
  scheduleSave();
  renderActionSandwich(v, state.reelShotIdx);
  renderTimelineShots(v);
}

function getEpisodeOverviewForDoc(docVideos) {
  for (const x of docVideos || []) {
    if (x?.scriptOverview) return x.scriptOverview;
  }
  return null;
}

function matchCharInText(charName, text) {
  if (!charName || !text) return false;
  const base = String(charName).replace(/[（(][^）)]*[）)]/g, "").trim();
  if (!base) return false;
  return String(text).includes(base);
}

function getBaseCharName(charName) {
  return String(charName || "").replace(/[（(][^）)]*[）)]/g, "").trim();
}

function findCharExtraInfo(charObj) {
  const baseNm = getBaseCharName(charObj?.name);
  const assets = state.drama?.allAssets || [];
  const matchedAsset =
    assets.find((a) => baseNm && getBaseCharName(a.name) === baseNm) ||
    assets.find((a) => baseNm && String(a.name || "").includes(baseNm)) ||
    null;

  const rawMission = String(charObj?.mission || "").trim();
  const steps = rawMission
    ? rawMission
        .split(/\s*→\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return {
    baseNm,
    imageUrl: matchedAsset?.imageUrl || null,
    appearance: charObj?.appearance || matchedAsset?.description || "",
    steps,
  };
}

function buildCharFocusBoxHtml(charObj, docVids, opts = {}) {
  if (!charObj) return "";
  const { inModal = false, showOnlyToggle = false } = opts;
  const extra = findCharExtraInfo(charObj);
  const segNums = Array.isArray(charObj.segNums) ? charObj.segNums : [];
  const missionHtml = extra.steps.length
    ? `<div style="margin-top:2px;padding-left:4px;display:flex;flex-direction:column;gap:2px;color:#f3f4f6;">
        ${extra.steps.map((st) => `<div>${escapeHtml(st)}</div>`).join("")}
      </div>`
    : charObj.mission
    ? `<div>${escapeHtml(charObj.mission)}</div>`
    : "";

  return `<div class="sb-char-focus-box" data-char-focus-root="1">
    <div class="sb-char-focus-avatar" ${!inModal ? `data-cf-open-modal="1" title="点击放大查看完整角色档案与大图"` : ""}>
      ${extra.imageUrl ? `<img src="${escapeHtml(extra.imageUrl)}" alt="${escapeHtml(charObj.name)}" />` : `<span>${escapeHtml((extra.baseNm || "?").slice(0, 2))}</span>`}
    </div>
    <div class="sb-char-focus-main">
      <div class="sb-char-focus-hd">
        <span class="sb-char-name" style="font-size:15px;">${escapeHtml(charObj.name)}</span>
        <span class="sb-char-role">${escapeHtml(charObj.role || "出场角色")}</span>
        <div class="sb-char-focus-actions">
          ${
            showOnlyToggle && !inModal
              ? `<button type="button" class="btn btn-xs ${state.sbCharOnlyMode ? "btn-primary" : "btn-ghost"}" data-cf-only-toggle="1" title="只显示该角色出场的段落，隐藏其余段落">${state.sbCharOnlyMode ? "✓ 仅看TA的段" : "仅看TA的段"}</button>`
              : ""
          }
          ${!inModal ? `<button type="button" class="btn btn-xs btn-ghost" data-cf-open-modal="1" title="在居中大框里完整查看">↗ 弹窗看</button>` : ""}
          <button type="button" class="btn btn-xs btn-ghost" data-cf-close="1" title="${inModal ? "关闭弹窗" : "收起角色档案并取消高亮"}">✕</button>
        </div>
      </div>
      ${extra.appearance ? `<div><span class="muted-xs">🎭 是什么样的：</span>${escapeHtml(extra.appearance)}</div>` : ""}
      ${charObj.relation ? `<div><span class="muted-xs">🔗 干什么 / 关系：</span>${escapeHtml(charObj.relation)}</div>` : ""}
      ${missionHtml ? `<div><span class="muted-xs">🎯 本集做了哪些事：</span>${missionHtml}</div>` : ""}
      ${charObj.outcome ? `<div><span class="muted-xs">🏁 结局状态：</span>${escapeHtml(charObj.outcome)}</div>` : ""}
      ${
        segNums.length
          ? `<div class="sb-char-segs" style="margin-top:4px;align-items:center;">
              <span class="muted-xs">🎬 点击跳看戏份：</span>
              ${segNums.map((sn) => `<button type="button" class="sb-seg-jump" data-cf-jump-seg="${sn}">第${String(sn).padStart(2, "0")}段</button>`).join("")}
            </div>`
          : ""
      }
    </div>
  </div>`;
}

function bindCharFocusEvents(rootEl, charObj, docVids, { inModal = false, onClose = null } = {}) {
  if (!rootEl || !charObj) return;
  rootEl.querySelectorAll("[data-cf-only-toggle]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      state.sbCharOnlyMode = !state.sbCharOnlyMode;
      renderScriptBoardPage();
    };
  });
  rootEl.querySelectorAll("[data-cf-open-modal]").forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      openCharDossierModal(charObj, docVids);
    };
  });
  rootEl.querySelectorAll("[data-cf-close]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      if (onClose) onClose();
      else {
        state.sbFilterChar = "";
        state.sbCharOnlyMode = false;
        renderScriptBoardPage();
      }
    };
  });
  rootEl.querySelectorAll("[data-cf-jump-seg]").forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      const targetSeg = Number(el.dataset.cfJumpSeg);
      const hitV = (docVids || []).find((x) => Number(x.segNum) === targetSeg);
      if (!hitV) return;
      if (inModal && onClose) onClose();
      selectSegment(hitV.id);
      if (state.sbViewMode === "script" && state.sbScriptScope === "full") {
        const card = document.querySelector(`[data-full-card="${CSS.escape(hitV.id)}"]`);
        if (card) {
          card.scrollIntoView({ behavior: "smooth", block: "start" });
          card.classList.add("flash-focus");
          setTimeout(() => card.classList.remove("flash-focus"), 1400);
          return;
        }
      }
      renderScriptBoardPage();
    };
  });
}

function openCharDossierModal(charObj, docVids) {
  document.getElementById("sbCharDossierModal")?.remove();
  const backdrop = document.createElement("div");
  backdrop.id = "sbCharDossierModal";
  backdrop.className = "sb-char-modal-backdrop";
  backdrop.innerHTML = `<div class="sb-char-modal-card">${buildCharFocusBoxHtml(charObj, docVids, { inModal: true })}</div>`;
  document.body.appendChild(backdrop);
  const close = () => {
    backdrop.remove();
    document.removeEventListener("keydown", onEsc);
  };
  const onEsc = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onEsc);
  backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
  bindCharFocusEvents(backdrop, charObj, docVids, { inModal: true, onClose: close });
}

function renderScriptHtmlInto(container, v, opts = {}) {
  const { showQuickStrip = true, filterChar = "" } = opts;
  const heading = v?.script?.heading || "";
  const body = v?.script?.text || v?.scriptText || "";
  const ov = v?.scriptOverview || getEpisodeOverviewForDoc(getDocVideos());
  const segOutline = ov?.outlineRows?.find((r) => Number(r.segNum) === Number(v?.segNum)) || null;
  const segChars = (ov?.characters || []).filter(
    (c) =>
      (Array.isArray(c.segNums) && c.segNums.includes(Number(v?.segNum))) ||
      matchCharInText(c.name, v?.outerMeta?.characters || "") ||
      matchCharInText(c.name, body)
  );
  const segSt = v ? getSegState(v.id) : null;

  const quickStripHtml = showQuickStrip && (segOutline || segChars.length || segSt?.scriptUpdatedAhead)
    ? `<div class="sb-quick-strip">
        ${segOutline ? `<span><strong>📍 本段节拍：</strong>${escapeHtml(segOutline.summary)}</span>` : ""}
        ${
          segChars.length
            ? `<span style="display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;"><strong>👥 出场：</strong>${segChars
                .map(
                  (c) =>
                    `<span class="sb-char-pill ${filterChar === c.name ? "active" : ""}" data-sb-char="${escapeHtml(c.name)}" title="${escapeHtml(`${c.role}｜${c.relation}\n本集任务：${c.mission}`)}">${escapeHtml(c.name)}</span>`
                )
                .join("")}</span>`
            : ""
        }
        ${
          segSt?.scriptUpdatedAhead
            ? `<button type="button" class="btn btn-xs btn-warn-ghost" data-clear-script-ahead="1" title="上游剧本已更新，点击确认已核对分镜后清除提醒">⚠️ 剧本已改·待核对分镜 ✕</button>`
            : ""
        }
      </div>`
    : "";

  if (!heading && !body.trim()) {
    // 永不空白兜底：若尚无正文剧本，自动展示该段大纲节拍与出场人物任务卡
    const fallbackHtml = segOutline || segChars.length
      ? `${quickStripHtml}
        <div class="sb-ov-card" style="margin-top:6px;">
          <div class="sb-ov-title"><span>📋 本段大纲兜底（尚未补写正文剧本）</span></div>
          ${segOutline ? `<div style="font-size:12.5px;color:#e5e7eb;line-height:1.65;"><strong>场景：</strong>${escapeHtml(segOutline.scene || "—")}<br><strong>核心事件：</strong>${escapeHtml(segOutline.summary)}<br><strong>衔接下段：</strong>${escapeHtml(segOutline.hook || "—")}</div>` : ""}
          <div class="muted-xs" style="margin-top:8px;">提示：可在上方点「✏️ 整段编辑」直接补写剧本，或在右侧让 AI 先补全本集剧本正文。</div>
        </div>`
      : `<div class="muted-note">未匹配到本段剧本，可在「🗂️ 媒体页」上传剧本 .md</div>`;
    container.innerHTML = fallbackHtml;
    return;
  }
  const paragraphs = body.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean);
  const parts = [];
  if (quickStripHtml) parts.push(quickStripHtml);
  const activeCharObj = filterChar ? (ov?.characters || []).find((c) => c.name === filterChar) : null;
  if (activeCharObj) {
    parts.push(buildCharFocusBoxHtml(activeCharObj, getDocVideos(), { inModal: false, showOnlyToggle: false }));
  }
  if (heading) parts.push(`<div class="script-heading">${escapeHtml(heading.replace(/^#+\s*/, ""))}</div>`);
  paragraphs.forEach((p, idx) => {
    const isDlg = /[「“"].+[」”"]/.test(p) || /^[^：:]{1,14}[（(][^）)]+[）)][：:]/.test(p);
    const hlCls = filterChar && matchCharInText(filterChar, p) ? " is-char-hl" : "";
    if (isDlg) {
      parts.push(`<div class="script-dialogue-box${hlCls}" data-pidx="${idx}" data-dlg="${escapeHtml(p)}" title="单击：锁定本段并带入右侧导演聊天框｜双击：直接原地修改并同步保存">${escapeHtml(p)}</div>`);
    } else {
      parts.push(`<div class="script-line${hlCls}" data-pidx="${idx}" title="双击直接原地修改本段文字并同步保存">${escapeHtml(p)}</div>`);
    }
  });
  container.innerHTML = parts.join("");

  if (activeCharObj) {
    const fRoot = container.querySelector("[data-char-focus-root]");
    if (fRoot) bindCharFocusEvents(fRoot, activeCharObj, getDocVideos(), { inModal: false });
  }

  container.querySelectorAll("[data-sb-char]").forEach((el) => {
    el.onclick = () => {
      const nm = el.dataset.sbChar || "";
      state.sbFilterChar = state.sbFilterChar === nm ? "" : nm;
      renderScriptBoardPage();
    };
  });
  container.querySelectorAll("[data-clear-script-ahead]").forEach((btn) => {
    btn.onclick = () => {
      if (segSt) {
        segSt.scriptUpdatedAhead = false;
        scheduleSave();
        renderScriptBoardPage();
        showToast("✓ 已清除上游剧本变动提醒");
      }
    };
  });

  const openInlineParaEdit = (el) => {
    const pIdx = Number(el.dataset.pidx);
    if (el.querySelector("textarea")) return;
    const origVal = paragraphs[pIdx] || "";
    const ta = document.createElement("textarea");
    ta.className = "sb-inline-edit";
    ta.rows = Math.max(2, Math.ceil(origVal.length / 26));
    ta.value = origVal;
    const oldHtml = el.innerHTML;
    el.innerHTML = "";
    el.appendChild(ta);
    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;justify-content:flex-end;gap:6px;margin-top:5px;";
    bar.innerHTML = `<span class="muted-xs" style="margin-right:auto;">Enter 保存同步 · Esc 取消</span><button class="btn btn-xs btn-ghost inline-cancel">取消</button><button class="btn btn-xs btn-primary inline-save">✓ 保存</button>`;
    el.appendChild(bar);
    ta.focus();
    ta.select();

    const cancel = () => { el.innerHTML = oldHtml; };
    const commit = async () => {
      const nextVal = ta.value.trim();
      if (!nextVal || nextVal === origVal) return cancel();
      const nextParas = [...paragraphs];
      nextParas[pIdx] = nextVal;
      await saveSegmentScriptText(v, body, nextParas.join("\n\n"));
    };
    bar.querySelector(".inline-cancel").onclick = (ev) => { ev.stopPropagation(); cancel(); };
    bar.querySelector(".inline-save").onclick = (ev) => { ev.stopPropagation(); commit(); };
    ta.onclick = (ev) => ev.stopPropagation();
    ta.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") { ev.stopPropagation(); cancel(); }
      else if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); ev.stopPropagation(); commit(); }
    });
  };

  container.querySelectorAll(".script-dialogue-box").forEach((el) => {
    let clickTimer = null;
    el.onclick = () => {
      if (el.querySelector("textarea")) return;
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        const dcInp = document.getElementById("dcInput");
        if (dcInp) {
          if (v && v.id !== state.currentVideoId) selectSegment(v.id);
          const pre = dcInp.value.trim();
          const quote = `关于「${el.dataset.dlg.slice(0, 48)}」：`;
          dcInp.value = pre ? `${pre}\n${quote}` : quote;
          dcInp.focus();
          showToast("已锁定本段并带入台词至右侧导演聊天框（双击可直接原地改字）");
        } else {
          selectTrack("剧本");
          state.selectedScope = "rewrite_script_first";
          syncScopeButtons();
          state.pendingDialogue = el.dataset.dlg;
          renderPendingAttach();
          $("annNoteInput")?.focus();
          showToast("已带入台词至右侧「① 剧本改进」（双击可直接修改原文）");
        }
      }, 210);
    };
    el.ondblclick = (e) => {
      e.stopPropagation();
      clearTimeout(clickTimer);
      openInlineParaEdit(el);
    };
  });
  container.querySelectorAll(".script-line").forEach((el) => {
    el.ondblclick = (e) => {
      e.stopPropagation();
      openInlineParaEdit(el);
    };
  });
}

async function saveSegmentScriptText(v, oldText, newText) {
  if (!v) return false;
  const res = await reviewApi.updateSegmentScript({
    dramaId: state.currentDramaId,
    scriptFileName: v.scriptFileName,
    docName: v.docName,
    segNum: v.segNum,
    oldText,
    newText,
  });
  if (!res.ok) {
    showToast(res.error || "保存剧本失败");
    return false;
  }
  if (!v.script) v.script = { heading: v.title, text: "" };
  v.script.text = res.newText;
  if (res.syncedQuotes > 0) {
    // Reload shots cleanly so storyboard + T1 dialogue track pick up synced quotes
    const fresh = await reviewApi.loadDrama(state.currentDramaId);
    const freshV = (fresh.drama?.videos || []).find((x) => x.id === v.id);
    if (freshV) v.shots = freshV.shots;
  } else if ((v.shots || []).length > 0) {
    // 风险2防护：改动了非引号动作/剧情时，给下游分镜亮黄灯提示核对同步
    const segSt = getSegState(v.id);
    segSt.scriptUpdatedAhead = true;
    scheduleSave();
  }
  setScriptFullEditMode(false);
  renderCurrentSegment();
  renderActivePageContent();
  showToast(
    res.syncedQuotes > 0
      ? `✅ 剧本已保存，并自动同步了 ${res.syncedQuotes} 句台词到分镜文档与 T1 台词轨！`
      : "✅ 剧本已直接保存写回 02_拆段大纲（支持 🕒 版本回滚）"
  );
  return true;
}

function setScriptFullEditMode(editing) {
  const v = getCurrentVideo();
  $("sbScriptContent").classList.toggle("hidden", editing);
  $("sbScriptEditorWrap").classList.toggle("hidden", !editing);
  $("sbEditScriptBtn").classList.toggle("hidden", editing);
  $("sbSaveScriptBtn").classList.toggle("hidden", !editing);
  $("sbCancelScriptBtn").classList.toggle("hidden", !editing);
  if (editing && v) {
    $("sbScriptEditorHeading").textContent = v.script?.heading || v.title;
    $("sbScriptTextarea").value = v.script?.text || "";
    setTimeout(() => $("sbScriptTextarea").focus(), 30);
  }
}

function renderShotsHtmlInto(container, v) {
  const shots = getEffectiveShots(v);
  if (!shots.length) {
    container.innerHTML = `<div class="muted-note">本段暂无逐镜分镜卡</div>`;
    return;
  }
  const segSt = getSegState(v.id);
  const lockedSet = new Set((segSt.lockedShots || []).map(Number));
  container.innerHTML = shots
    .map((s, idx) => {
      const isLocked = lockedSet.has(Number(s.shotNo));
      const vfxInfo = classifyVfx(s.vfx);
      const vfxMini = vfxInfo.has
        ? `<span class="vfx-mini-badge ${vfxInfo.cls}" title="${escapeHtml(vfxInfo.fullText)}">${vfxInfo.icon} ${vfxInfo.typeLabel}</span>`
        : `<span class="vfx-mini-badge no-vfx">无特效</span>`;
      const extraDetails = [
        hasRealFeedback(s.reaction) ? `💥 反应：${escapeHtml(s.reaction)}` : "",
        hasRealFeedback(s.env) ? `🌿 环境：${escapeHtml(s.env)}` : "",
      ].filter(Boolean);
      return `<div class="shot-card ${idx === state.reelShotIdx ? "current" : ""}" data-shot="${s.shotNo}" data-idx="${idx}">
        <div class="shot-card-hd">
          <span class="shot-card-title">[镜头${s.shotNo}] ${escapeHtml(s.title)} ${vfxMini}</span>
          <div class="hd-actions">
            <span class="muted-xs">${s.duration}s (${fmtSec(s.startSec)}-${fmtSec(s.endSec)})</span>
            <button class="btn btn-xs btn-ghost sc-edit-btn" data-shot="${s.shotNo}" title="直接编辑本镜运镜/动作/特效/反馈/音效/台词">✏️</button>
            <button class="btn btn-xs ${isLocked ? "btn-success" : "btn-ghost"} sc-lock-btn" data-shot="${s.shotNo}">${isLocked ? "🔒" : "🔓"}</button>
            <button class="btn btn-xs btn-ghost sc-mark-btn" data-shot="${s.shotNo}">+ 标分镜</button>
          </div>
        </div>
        ${s.camera ? `<div class="shot-card-cam">运镜：${escapeHtml(s.camera)}</div>` : ""}
        <div class="shot-card-act">${escapeHtml(s.action || "")}</div>
        ${
          vfxInfo.has
            ? `<div class="action-vfx-line ${vfxInfo.cls}" title="点击展开/收起完整特效与反馈">${vfxInfo.icon} ${escapeHtml(vfxInfo.plainBody)}${
                extraDetails.length ? `<div class="action-vfx-extra">${extraDetails.join("<br>")}</div>` : ""
              }</div>`
            : ""
        }
        ${s.sfx ? `<div class="shot-card-sfx">🔊 ${escapeHtml(s.sfx)}</div>` : ""}
      </div>`;
    })
    .join("");
  container.querySelectorAll(".shot-card").forEach((card) => {
    card.onclick = (e) => {
      if (e.target.closest("button, input, textarea, .shot-inline-form, .action-vfx-line")) return;
      jumpToShotIndex(Number(card.dataset.idx));
    };
  });
  container.querySelectorAll(".action-vfx-line").forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      el.classList.toggle("is-expanded");
    };
  });
  container.querySelectorAll(".sc-edit-btn").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const card = btn.closest(".shot-card");
      if (card.querySelector(".shot-inline-form")) {
        card.querySelector(".shot-inline-form").remove();
        return;
      }
      const shotNo = Number(btn.dataset.shot);
      const s = shots.find((x) => Number(x.shotNo) === shotNo);
      if (!s) return;
      const form = document.createElement("div");
      form.className = "shot-inline-form";
      form.innerHTML = `
        <label>运镜<input class="sif-cam" value="${escapeHtml(s.camera || "")}" /></label>
        <label>画面与动作<textarea class="sif-act" rows="3">${escapeHtml(s.action || "")}</textarea></label>
        <label>✨ 特效与碰撞<textarea class="sif-vfx" rows="2" placeholder="无特效与碰撞（或填写具体特效/搞笑特效设计）">${escapeHtml(s.vfx || "无特效与碰撞")}</textarea></label>
        <label>💥 受击反馈与对手反应<input class="sif-react" value="${escapeHtml(s.reaction || "无")}" /></label>
        <label>🌿 环境反馈<input class="sif-env" value="${escapeHtml(s.env || "")}" /></label>
        <label>🔊 音效<input class="sif-sfx" value="${escapeHtml(s.sfx || "")}" /></label>
        <label>💬 台词<input class="sif-dlg" value="${escapeHtml(s.dialogue || "无对白")}" /></label>
        <div style="display:flex;justify-content:flex-end;gap:6px;">
          <button class="btn btn-xs btn-ghost sif-cancel">取消</button>
          <button class="btn btn-xs btn-primary sif-save">✓ 保存回写分镜</button>
        </div>
      `;
      card.appendChild(form);
      form.querySelector(".sif-cancel").onclick = () => form.remove();
      form.querySelector(".sif-save").onclick = async () => {
        const camera = form.querySelector(".sif-cam").value;
        const action = form.querySelector(".sif-act").value;
        const vfx = form.querySelector(".sif-vfx").value;
        const reaction = form.querySelector(".sif-react").value;
        const env = form.querySelector(".sif-env").value;
        const sfx = form.querySelector(".sif-sfx").value;
        const dialogue = form.querySelector(".sif-dlg").value;
        const r = await reviewApi.updateShotFields({
          dramaId: state.currentDramaId,
          docName: v.docName,
          segNum: v.segNum,
          shotNo,
          camera,
          action,
          vfx,
          reaction,
          env,
          sfx,
          dialogue,
        });
        if (!r.ok) return showToast(r.error || "保存分镜失败");
        const rawShot = (v.shots || []).find((x) => Number(x.shotNo) === shotNo);
        if (rawShot) {
          rawShot.camera = camera.trim();
          rawShot.action = action.trim();
          rawShot.vfx = vfx.trim() || "无特效与碰撞";
          rawShot.reaction = reaction.trim() || "无";
          rawShot.env = env.trim();
          rawShot.sfx = sfx.trim();
          rawShot.dialogue = dialogue.trim() || "无对白";
          rawShot.isSilent = rawShot.dialogue === "无对白";
        }
        renderSegmentBar();
        renderCurrentSegment();
        renderActivePageContent();
        showToast(`✅ 镜${shotNo}已保存并同步到精审页与 03_分镜成品！`);
      };
    };
  });
  container.querySelectorAll(".sc-mark-btn").forEach((btn) => {
    btn.onclick = () => {
      selectTrack("分镜");
      $("annShotSelect").value = btn.dataset.shot;
      $("annNoteInput").focus();
    };
  });
  container.querySelectorAll(".sc-lock-btn").forEach((btn) => {
    btn.onclick = () => toggleShotLock(Number(btn.dataset.shot));
  });
}

function jumpToShotIndex(idx) {
  const v = getCurrentVideo();
  if (!v) return;
  const shots = getEffectiveShots(v);
  if (!shots.length) return;
  const clamped = Math.max(0, Math.min(idx, shots.length - 1));
  state.reelShotIdx = clamped;
  rememberShotProgress(v.id, clamped, { forceNavSave: true });
  if (state.stageMode === "video" && getActiveVideoUrl(v)) {
    $("mainVideo").currentTime = shots[clamped].startSec;
    syncTimeUi(shots[clamped].startSec);
  } else {
    stopReelPlayback();
    renderReelActiveShot(v, clamped, 0);
  }
  window.DirectorChat?.onShotChanged?.(shots[clamped]?.shotNo);
}

// ==========================================================================
// 3-Color Semantic Drawover Canvas (Normalized 0..1 Coordinates!)
// ==========================================================================
function setDrawTool(tool) {
  state.drawTool = tool;
  if (tool !== "off" && state.symbolEditMode) {
    state.symbolEditMode = false;
    $("editSymbolsBtn")?.classList.remove("btn-accent");
    $("editSymbolsBtn")?.classList.add("btn-ghost");
    $("storyboardSymbolSvg")?.classList.remove("editable");
  }
  document.querySelectorAll(".pen-btn[data-tool]").forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
  $("drawCanvas").classList.toggle("active", tool !== "off");
}

function resizeDrawCanvas() {
  const c = $("drawCanvas");
  const wrap = $("leftDropZone");
  if (!c || !wrap) return;
  const rect = wrap.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  c.width = Math.round(rect.width);
  c.height = Math.round(rect.height);
  redrawCanvas();
}

function strokeStyleForTool(tool) {
  if (tool === "arrow-yellow") return { color: "#fbbf24", width: 3.2 };
  if (tool === "box-green") return { color: "#34d399", width: 3.0 };
  return { color: "#f87171", width: 3.2 };
}

function redrawCanvas(ctxOverride = null, wOverride = null, hOverride = null, strokesOverride = null) {
  const c = $("drawCanvas");
  const ctx = ctxOverride || c.getContext("2d");
  const w = wOverride || c.width;
  const h = hOverride || c.height;
  const list = strokesOverride || state.drawStrokes;
  if (!ctxOverride) ctx.clearRect(0, 0, w, h);

  for (const st of list) {
    const { color, width } = strokeStyleForTool(st.tool);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (st.tool === "pen-red" && st.points?.length) {
      ctx.beginPath();
      st.points.forEach((pt, i) => {
        const px = pt.x * w;
        const py = pt.y * h;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    } else if (st.tool === "arrow-yellow") {
      const x1 = st.x1 * w, y1 = st.y1 * h, x2 = st.x2 * w, y2 = st.y2 * h;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = 13;
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(ang - Math.PI / 6), y2 - head * Math.sin(ang - Math.PI / 6));
      ctx.lineTo(x2 - head * Math.cos(ang + Math.PI / 6), y2 - head * Math.sin(ang + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    } else if (st.tool === "box-green") {
      const x1 = st.x1 * w, y1 = st.y1 * h, x2 = st.x2 * w, y2 = st.y2 * h;
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    }
  }
}

function clearDrawCanvas() {
  state.drawStrokes = [];
  redrawCanvas();
}

async function compositeCurrentFrameWithStrokes() {
  const v = getCurrentVideo();
  if (!v) return null;
  const wrap = $("leftDropZone");
  const rect = wrap.getBoundingClientRect();
  const out = document.createElement("canvas");
  out.width = Math.max(640, Math.round(rect.width * 1.5));
  out.height = Math.max(360, Math.round(rect.height * 1.5));
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#08090c";
  ctx.fillRect(0, 0, out.width, out.height);

  // Draw active visual source (video / reel slice / board)
  let sourceEl = null;
  if (state.stageMode === "video" && !$("mainVideo").classList.contains("hidden")) sourceEl = $("mainVideo");
  else if (state.stageMode === "storyboard" && !$("boardImg").classList.contains("hidden")) sourceEl = $("boardImg");
  else if (!$("reelSliceImg").classList.contains("hidden")) sourceEl = $("reelSliceImg");

  if (sourceEl) {
    const sw = sourceEl.videoWidth || sourceEl.naturalWidth || 16;
    const sh = sourceEl.videoHeight || sourceEl.naturalHeight || 9;
    const scale = Math.min(out.width / sw, out.height / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    try {
      ctx.drawImage(sourceEl, (out.width - dw) / 2, (out.height - dh) / 2, dw, dh);
    } catch {}
  } else {
    // Draw text fallback card
    const shots = getEffectiveShots(v);
    const s = shots[state.reelShotIdx];
    ctx.fillStyle = "#e5e7eb";
    ctx.font = "bold 24px sans-serif";
    ctx.fillText(s ? `镜${s.shotNo} · ${s.title}` : v.title, 40, 80);
    ctx.fillStyle = "#9ca3af";
    ctx.font = "18px sans-serif";
    ctx.fillText(s?.camera || "", 40, 120);
  }

  // Burn normalized 3-color strokes
  if (state.drawStrokes.length) {
    redrawCanvas(ctx, out.width, out.height, state.drawStrokes);
  }

  const dataUrl = out.toDataURL("image/png");
  const saved = await reviewApi.saveFrame({ dramaId: state.currentDramaId, videoId: v.id, dataUrl, kind: "mark" });
  return saved.ok ? saved.frame : null;
}

// ==========================================================================
// DaVinci Multi-Track Aligned Timeline (M + V1 + A1 + A2)
// ==========================================================================
function renderTimeline(v) {
  $("tlTracksInner").style.width = `${Math.round(state.tlZoom * 100)}%`;
  renderTimelineDialogue(v);
  renderTimelineShots(v);
  renderTimelineMarkers(v);
  renderBgmBeats(v);
  updatePlayheadPosition(state.currentTimeSec, getEffectiveTotalDuration(v));
}

function parseDialogueParts(raw) {
  const txt = String(raw || "").trim();
  if (!txt || txt === "无对白") return { speaker: "", body: "", tone: "" };
  let rest = txt;
  const toneParts = [];
  // Strip ALL trailing parenthetical metadata, e.g. （语速：一本正经冷幽默）（画外旁白）
  while (true) {
    const toneM = rest.match(/[（(]([^（）()]+)[）)]\s*$/);
    if (!toneM) break;
    const cleaned = toneM[1]
      .replace(/^语速[：:]\s*[\d.]+字\/秒[，,、\s]*/g, "")
      .replace(/^语速[：:]\s*/g, "")
      .trim();
    if (cleaned) toneParts.unshift(cleaned);
    rest = rest.slice(0, toneM.index).trim();
  }
  let speaker = "";
  const spM = rest.match(/^([^：:“"「『]{1,24})[：:]\s*(.*)$/);
  if (spM) {
    let spRaw = spM[1].trim();
    const spToneM = spRaw.match(/^([^（(]+?)\s*[（(]([^（）()]+)[）)]\s*$/);
    if (spToneM) {
      spRaw = spToneM[1].trim();
      const spTone = spToneM[2].trim();
      if (spTone) toneParts.unshift(spTone);
    }
    speaker = spRaw;
    rest = spM[2].trim();
  }
  const body = rest.replace(/^[“"「『]/, "").replace(/[”"」』]$/, "").trim();
  return { speaker, body, tone: toneParts.join("，") };
}

function composeDialogueString(speaker, body, tone, duration) {
  const cleanBody = String(body || "").trim();
  if (!cleanBody) return "无对白";
  const charCount = cleanBody.replace(/[\s，。！？、；：…—,.!?;:'"“”「」()（）]/g, "").length;
  const cps = duration > 0 ? (charCount / duration).toFixed(1) : "0.0";
  const sp = String(speaker || "").trim();
  const tn = String(tone || "").trim();
  const meta = tn ? `（语速：${cps}字/秒，${tn}）` : `（语速：${cps}字/秒）`;
  return `${sp ? `${sp}：` : ""}“${cleanBody}”${meta}`;
}

function renderTimelineDialogue(v) {
  const layer = $("dialogueBlocksLayer");
  const shots = getEffectiveShots(v);
  const total = getEffectiveTotalDuration(v) || 1;
  layer.innerHTML = shots
    .map((s, idx) => {
      const pct = (s.duration / total) * 100;
      const isSilent = s.isSilent || !s.dialogue || s.dialogue === "无对白";
      const parts = parseDialogueParts(s.dialogue);
      const charCount = parts.body.replace(/[\s，。！？、；：…—,.!?;:'"“”「」()（）]/g, "").length;
      const cps = s.duration > 0 ? charCount / s.duration : 0;
      const label = isSilent ? `—` : `${parts.speaker ? `${parts.speaker}：` : ""}${parts.body}`;
      return `<div class="dlg-block ${isSilent ? "silent" : "has-dlg"} ${idx === state.reelShotIdx ? "active" : ""}" style="width:${pct.toFixed(3)}%" data-sidx="${idx}" data-shot="${s.shotNo}" title="${escapeHtml(isSilent ? `镜${s.shotNo} 无对白（双击可补加台词）` : `双击直接修改台词：${s.dialogue}`)}">
        <span class="dlg-block-txt">${escapeHtml(label)}</span>
        ${!isSilent ? `<span class="dlg-cps-pill ${cps > 5.05 ? "fast" : ""}" title="语速 ${cps.toFixed(1)} 字/秒">${cps.toFixed(1)}字/s</span>` : ""}
      </div>`;
    })
    .join("");

  layer.querySelectorAll(".dlg-block").forEach((el) => {
    el.onclick = () => jumpToShotIndex(Number(el.dataset.sidx));
    el.ondblclick = (e) => {
      e.stopPropagation();
      openDialogueEditor(Number(el.dataset.sidx));
    };
  });
}

let editingDialogueShotIdx = null;

function openDialogueEditor(shotIdx) {
  const v = getCurrentVideo();
  if (!v) return;
  const shots = getEffectiveShots(v);
  const s = shots[shotIdx];
  if (!s) return;
  editingDialogueShotIdx = shotIdx;
  jumpToShotIndex(shotIdx);
  const parts = parseDialogueParts(s.dialogue);
  $("dlgEditTitle").textContent = `✏️ 剪映式台词编辑 · ${v.title} · 镜${s.shotNo} (${s.duration}s)`;
  $("dlgSpeakerInput").value = parts.speaker;
  $("dlgToneInput").value = parts.tone;
  $("dlgBodyInput").value = parts.body;
  updateDlgSpeedPreview();
  $("dialogueEditModal").classList.remove("hidden");
  setTimeout(() => $("dlgBodyInput").focus(), 40);
}

function updateDlgSpeedPreview() {
  const v = getCurrentVideo();
  const s = v ? getEffectiveShots(v)[editingDialogueShotIdx] : null;
  const dur = s?.duration || 2.5;
  const body = $("dlgBodyInput").value.trim();
  const chars = body.replace(/[\s，。！？、；：…—,.!?;:'"“”「」()（）]/g, "").length;
  const cps = dur > 0 ? chars / dur : 0;
  const el = $("dlgSpeedPreview");
  el.textContent = `共 ${chars} 字 / ${dur}s = ${cps.toFixed(1)} 字/秒${cps > 5.05 ? " ⚠️ 偏快，建议精简或拉长镜头" : " ✅ 语速舒适"}`;
  el.style.color = cps > 5.05 ? "#fca5a5" : "#6ee7b7";
}

async function saveEditedDialogue() {
  const v = getCurrentVideo();
  if (!v || editingDialogueShotIdx == null) return;
  const shots = getEffectiveShots(v);
  const s = shots[editingDialogueShotIdx];
  if (!s) return;

  const oldDialogue = s.dialogue || "无对白";
  const newDialogue = composeDialogueString($("dlgSpeakerInput").value, $("dlgBodyInput").value, $("dlgToneInput").value, s.duration);
  const res = await reviewApi.updateShotDialogue({
    dramaId: state.currentDramaId,
    docName: v.docName,
    segNum: v.segNum,
    shotNo: s.shotNo,
    oldDialogue,
    newDialogue,
  });
  if (!res.ok) return showToast("台词保存失败");

  // Update in-memory shot & script immediately for 0-latency 5-way sync
  const rawShot = (v.shots || []).find((x) => Number(x.shotNo) === Number(s.shotNo));
  if (rawShot) {
    rawShot.dialogue = newDialogue;
    rawShot.isSilent = newDialogue === "无对白";
  }
  const oldQ = parseDialogueParts(oldDialogue).body;
  const newQ = parseDialogueParts(newDialogue).body;
  if (oldQ && newQ && v.script?.text && v.script.text.includes(oldQ)) {
    v.script.text = v.script.text.replace(oldQ, newQ);
  }

  $("dialogueEditModal").classList.add("hidden");
  renderCurrentSegment();
  renderActivePageContent();
  const msg = res.scriptUpdated
    ? "✅ 已同步更新：屏内字幕 + 分镜文档 + 剧本原文！"
    : res.scriptNote || (res.storyboardUpdated ? "✅ 已同步更新：屏内字幕 + 分镜文档！" : "✅ 已更新台词");
  showToast(msg);
}

function renderTimelineShots(v) {
  const layer = $("shotBlocksLayer");
  const shots = getEffectiveShots(v);
  const total = getEffectiveTotalDuration(v) || 1;
  const segSt = getSegState(v.id);
  const lockedSet = new Set((segSt.lockedShots || []).map(Number));
  const changeMap = getSegmentShotChangeMap(v);
  const segAnnsForRef = (state.draft?.annotations || []).filter((a) => a.videoId === v.id && a.attachedRef);
  const refByShotNo = new Map();
  for (const a of segAnnsForRef) {
    const nos = Array.isArray(a.shotNos) && a.shotNos.length ? a.shotNos : a.shotNo ? [a.shotNo] : [];
    for (const n of nos) {
      if (!refByShotNo.has(Number(n))) refByShotNo.set(Number(n), a.attachedRef);
    }
  }

  layer.innerHTML = shots
    .map((s, idx) => {
      const pct = (s.duration / total) * 100;
      const { url: thumbUrl, isAi } = getShotVisualUrl(v, idx, s);
      const isLocked = lockedSet.has(Number(s.shotNo));
      const hasAiOv = Boolean(s.aiOverride?.imageUrl);
      const ch = changeMap.get(Number(s.shotNo));
      const chCls = ch
        ? ch.status === "auto_applied"
          ? "shot-ai-auto-applied"
          : ch.status === "approved"
          ? "shot-ai-approved"
          : ch.status === "reverted"
          ? "shot-ai-reverted"
          : "shot-ai-proposed"
        : "";
      const chChip = ch
        ? ch.status === "auto_applied"
          ? `<button type="button" class="shot-changed-pill auto-applied is-clickable" data-open-cmp="${escapeHtml(ch.annId)}" title="AI 已自动落实并同步（没问题不用管，点此可对比或一键回滚改前原版）">⚡AI已修</button>`
          : ch.status === "approved"
          ? `<button type="button" class="shot-changed-pill approved is-clickable" data-open-cmp="${escapeHtml(ch.annId)}" title="此镜已按 AI 方案拍板落盘，点此回看原/新版对比">✓已改</button>`
          : ch.status === "reverted"
          ? `<button type="button" class="shot-changed-pill reverted is-clickable" data-open-cmp="${escapeHtml(ch.annId)}" title="此镜已标为不变（保留改前原版），点此可回看对比或重拍">不变</button>`
          : `<button type="button" class="shot-changed-pill proposed is-clickable" data-open-cmp="${escapeHtml(ch.annId)}" title="点此直接打开原/新版对比，判断 OK 拍板或保持不变">✨待验</button>`
        : "";
      const attachedRef = refByShotNo.get(Number(s.shotNo)) || null;
      const refShort = attachedRef
        ? `${(attachedRef.borrows?.[0] || "参考").replace(/^[^\s]+\s*/, "").slice(0, 4)}`
        : "";
      const vfxInfo = classifyVfx(s.vfx);
      const vfxChip = vfxInfo.has
        ? `<span class="shot-vfx-chip ${vfxInfo.cls}" title="${vfxInfo.icon} ${vfxInfo.typeLabel}：${escapeHtml(vfxInfo.plainBody)}">${vfxInfo.miniTag}</span>`
        : "";
      const vfxTip = vfxInfo.has ? ` · ${vfxInfo.icon}${vfxInfo.typeLabel}：${vfxInfo.plainBody}` : " · ○无特效";
      const reactTip = hasRealFeedback(s.reaction) ? ` · 💥反馈：${s.reaction}` : "";
      const hl = getShotHighlight(v, s.shotNo);
      const hlMeta = hl ? (HL_META[hl.type] || HL_META.hype) : null;
      const hlCls = hl ? `has-hl-${hl.type}` : "";
      const hlBadge = hlMeta
        ? `<span class="shot-hl-icon" title="${hlMeta.icon} ${hlMeta.label}：${escapeHtml(hl.reason || "")}${hl.auditNote ? `（${hl.auditStatus === "warn" ? "⚠️" : "✅"}${escapeHtml(hl.auditNote)}）` : ""}">${hlMeta.icon}</span>`
        : "";
      const hlTip = hlMeta ? ` · ${hlMeta.icon}${hlMeta.label}：${hl.reason || ""}` : "";
      return `<div class="shot-block ${thumbUrl ? "has-thumb" : ""} ${idx === state.reelShotIdx ? "active" : ""} ${isLocked ? "locked" : ""} ${hlCls} ${vfxInfo.has ? `has-vfx ${vfxInfo.cls}` : ""} ${chCls}" style="width:${pct.toFixed(3)}%" data-sidx="${idx}" data-shotno="${s.shotNo}" title="镜${s.shotNo} ${escapeHtml(s.title)} (${s.duration}s)${escapeHtml(hlTip)}${escapeHtml(vfxTip)}${escapeHtml(reactTip)}${ch ? (ch.status === "approved" ? " · ✓已按AI方案改写" : ch.status === "reverted" ? " · ↩已回滚恢复改前原版" : " · ✨AI已出待验收新方案") : ""}${attachedRef ? ` · 已挂参考：${escapeHtml(attachedRef.title)}` : ""}">
        ${thumbUrl ? `<img class="shot-block-bg" src="${escapeHtml(thumbUrl)}" alt="" />` : ""}
        <div class="shot-block-top">
          <span>镜${s.shotNo}${hlBadge}${isLocked ? ` ${svgIc("lock")}` : ""}${vfxChip}${chChip}${attachedRef ? `<span class="shot-ref-badge" title="已挂参考：${escapeHtml(attachedRef.title)}">📌${escapeHtml(refShort)}</span>` : ""}</span>
          <span>
            ${hasAiOv ? `<span class="shot-ai-chip">${isAi ? "AI新" : "有新图"}</span> ` : ""}
            <span class="${s.durModified ? "shot-dur-mod" : ""}">${s.duration}s</span>
          </span>
        </div>
        <div class="shot-block-title">${escapeHtml(s.title)}</div>
        <div class="shot-nudge-bar">
          ${ch?.status === "proposed" ? `<button type="button" class="nudge-btn is-verify-btn" data-open-cmp="${escapeHtml(ch.annId)}" title="点此打开原/新版对比，判断 OK 拍板或退回">验收</button><button type="button" class="nudge-btn is-keep-btn" data-keep-orig="${escapeHtml(ch.annId)}" title="放弃 AI 改法，此镜保持原版不变（不再算待验）">不变</button>` : ""}
          ${ch?.status === "auto_applied" ? `<button type="button" class="nudge-btn is-keep-btn" data-keep-orig="${escapeHtml(ch.annId)}" title="不满意此镜 AI 自动修改，1 秒回滚恢复改前原版">↩回滚</button>` : ""}
          ${ch?.status === "approved" ? `<button type="button" class="nudge-btn is-keep-btn" data-keep-orig="${escapeHtml(ch.annId)}" title="撤销拍板并恢复改前原版（标为不变）">不变</button>` : ""}
          <button class="nudge-btn" data-nudge="-0.5" data-shot="${s.shotNo}" title="缩短 0.5 秒">-0.5s</button>
          <button class="nudge-btn" data-nudge="0.5" data-shot="${s.shotNo}" title="拉长 0.5 秒">+0.5s</button>
        </div>
        <div class="shot-resize-handle" data-shot="${s.shotNo}" title="左右拖动直接拉长或缩短这一镜秒数"></div>
      </div>`;
    })
    .join("");

  layer.querySelectorAll(".shot-block").forEach((el) => {
    el.onclick = (e) => {
      if (e.target.closest(".shot-resize-handle")) return;
      const keepBtn = e.target.closest("[data-keep-orig]");
      if (keepBtn) {
        e.stopPropagation();
        window.keepAnnotationUnchanged?.(keepBtn.dataset.keepOrig);
        return;
      }
      const cmpBtn = e.target.closest("[data-open-cmp]");
      if (cmpBtn) {
        e.stopPropagation();
        jumpToShotIndex(Number(el.dataset.sidx));
        openCompareModal(cmpBtn.dataset.openCmp);
        return;
      }
      const nudgeBtn = e.target.closest(".nudge-btn");
      if (nudgeBtn) {
        e.stopPropagation();
        nudgeShotDuration(Number(nudgeBtn.dataset.shot), Number(nudgeBtn.dataset.nudge));
        return;
      }
      jumpToShotIndex(Number(el.dataset.sidx));
    };
  });

  // DaVinci edge-drag resize for each shot block
  layer.querySelectorAll(".shot-resize-handle").forEach((handle) => {
    handle.onmousedown = (e) => {
      e.stopPropagation();
      e.preventDefault();
      const shotNo = Number(handle.dataset.shot);
      const blockEl = handle.closest(".shot-block");
      const startX = e.clientX;
      const trackWidth = Math.max(120, layer.getBoundingClientRect().width);
      const curTotal = getEffectiveTotalDuration(v) || 15;
      const segSt = getSegState(v.id);
      const origShot = (v.shots || []).find((x) => Number(x.shotNo) === shotNo);
      const startDur = Number(segSt.shotDurationOverrides?.[String(shotNo)] ?? origShot?.duration ?? 2.5);
      blockEl?.classList.add("resizing");
      let lastDur = startDur;
      const onMove = (mv) => {
        const dx = mv.clientX - startX;
        const deltaSec = (dx / trackWidth) * curTotal;
        const snapped = Math.max(0.5, Math.round((startDur + deltaSec) * 2) / 2);
        if (snapped !== lastDur) {
          lastDur = snapped;
          segSt.shotDurationOverrides[String(shotNo)] = snapped;
          const durSpan = blockEl?.querySelector(".shot-block-top span:last-child span:last-child");
          if (durSpan) durSpan.textContent = `${snapped}s`;
          updateSegmentHudBadges(v);
        }
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        blockEl?.classList.remove("resizing");
        if (lastDur !== startDur) {
          scheduleSave();
          renderSegmentBar();
          renderTimeline(v);
          updateSegmentHudBadges(v);
          renderReelActiveShot(v, state.reelShotIdx, 0);
          showToast(`⏱️ 已拖动调整 镜${shotNo} 时长：${startDur}s → ${lastDur}s`);
        }
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    };
  });

  // Patch keep overlay
  if (segSt.patch?.enabled) {
    const keepPct = Math.min(100, (Number(segSt.patch.cutSec || 0) / total) * 100);
    $("patchKeepOverlay").style.width = `${keepPct}%`;
    $("patchKeepOverlay").classList.remove("hidden");
  } else {
    $("patchKeepOverlay").classList.add("hidden");
  }
}

function nudgeShotDuration(shotNo, delta) {
  const v = getCurrentVideo();
  if (!v) return;
  const segSt = getSegState(v.id);
  const orig = (v.shots || []).find((s) => Number(s.shotNo) === shotNo)?.duration || 2.5;
  const cur = segSt.shotDurationOverrides[String(shotNo)] ?? orig;
  const next = Math.max(0.5, Number((Number(cur) + delta).toFixed(1)));
  segSt.shotDurationOverrides[String(shotNo)] = next;
  scheduleSave();
  renderSegmentBar();
  renderTimeline(v);
  updateSegmentHudBadges(v);
  renderReelActiveShot(v, state.reelShotIdx, 0);
  showToast(`⏱️ 镜${shotNo} 试调时长：${orig}s → ${next}s（导出会自动告知 AI）`);
}

function renderTimelineMarkers(v) {
  const box = $("trackMarkers");
  const total = getEffectiveTotalDuration(v) || 1;
  const anns = (state.draft?.annotations || []).filter((a) => a.videoId === v.id);
  box.innerHTML = anns
    .map((a) => {
      const sec = Number(a.timeSec || 0);
      const leftPct = Math.min(98, Math.max(2, (sec / total) * 100));
      const hasAi = Boolean(a.aiResponse);
      return `<button class="tl-flag trk-${escapeHtml(a.track)} ${hasAi ? "has-ai" : ""}" style="left:${leftPct.toFixed(2)}%" data-annid="${escapeHtml(a.id)}" title="${escapeHtml(`[${a.track}] ${a.shotNo ? `镜${a.shotNo} ` : ""}${a.note || ""}`)}">
        <span>${hasAi ? "🤖" : "🚩"}</span>
        <span>${a.shotNo ? `镜${a.shotNo}` : a.track}</span>
      </button>`;
    })
    .join("");
  box.querySelectorAll(".tl-flag").forEach((btn) => {
    btn.onclick = () => openCompareModal(btn.dataset.annid);
  });
}

// ==========================================================================
// Optional BGM Track (Strictly hidden until user adds music!)
// ==========================================================================
function renderBgmUi(v) {
  const segSt = getSegState(v.id);
  const bgm = segSt.bgm || {};
  const hasBgm = Boolean(bgm.url);

  $("bgmIdleWrap").classList.toggle("hidden", hasBgm);
  $("bgmActiveControls").classList.toggle("hidden", !hasBgm);
  $("tlHdrA2").classList.toggle("hidden", !hasBgm);
  $("trackA2").classList.toggle("hidden", !hasBgm);

  const audio = $("bgmAudio");
  if (hasBgm) {
    $("bgmNameLabel").textContent = `🎵 ${bgm.name || "已载入配乐"}`;
    $("bgmOffsetInput").value = bgm.offsetSec || 0;
    $("bgmVolInput").value = bgm.volume ?? 0.35;
    audio.volume = Number(bgm.volume ?? 0.35);
    if (audio.dataset.loadedUrl !== bgm.url) {
      audio.src = bgm.url;
      audio.dataset.loadedUrl = bgm.url;
      drawBgmWaveform(bgm.url);
    }
    renderBgmBeats(v);
  } else {
    audio.pause();
    audio.removeAttribute("src");
    audio.dataset.loadedUrl = "";
    $("tlBeatGuides").innerHTML = "";
    $("bgmBeatsLayer").innerHTML = "";
  }
}

function syncBgmPlay(segSec) {
  const v = getCurrentVideo();
  if (!v) return;
  const bgm = getSegState(v.id).bgm;
  if (!bgm?.url) return;
  const audio = $("bgmAudio");
  audio.volume = Number(bgm.volume ?? 0.35);
  try {
    audio.currentTime = Math.max(0, Number(bgm.offsetSec || 0) + segSec);
    audio.play().catch(() => {});
  } catch {}
}

function pauseBgm() {
  try { $("bgmAudio").pause(); } catch {}
}

function renderBgmBeats(v) {
  const bgm = getSegState(v.id).bgm;
  const beats = bgm?.beats || [];
  const total = getEffectiveTotalDuration(v) || 1;
  $("bgmBeatsLayer").innerHTML = beats
    .map((b, i) => `<div class="beat-dot" style="left:${Math.min(100, (b / total) * 100).toFixed(2)}%" data-bidx="${i}" title="拍点 ${fmtSec(b)}（点击删除）"></div>`)
    .join("");
  $("tlBeatGuides").innerHTML = bgm?.url
    ? beats.map((b) => `<div class="beat-guide-line" style="left:${Math.min(100, (b / total) * 100).toFixed(2)}%"></div>`).join("")
    : "";
  $("bgmBeatsLayer").querySelectorAll(".beat-dot").forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      bgm.beats.splice(Number(el.dataset.bidx), 1);
      scheduleSave();
      renderBgmBeats(v);
    };
  });
}

function tapBeatNow() {
  const v = getCurrentVideo();
  if (!v) return;
  const bgm = getSegState(v.id).bgm;
  if (!bgm?.url) return;
  const sec = Number(state.currentTimeSec.toFixed(2));
  bgm.beats.push(sec);
  bgm.beats.sort((a, b) => a - b);
  scheduleSave();
  renderBgmBeats(v);
  showToast(`🥁 已打拍：${fmtSec(sec)}`);
}

async function drawWaveformToCanvas(url, canvasEl, color, offsetSec = 0, windowSec = 0) {
  if (!url || !canvasEl) return;
  try {
    const resp = await fetch(url);
    const buf = await resp.arrayBuffer();
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const decoded = await ac.decodeAudioData(buf);
    const data = decoded.getChannelData(0);
    const sr = decoded.sampleRate;
    const startIdx = Math.min(data.length - 1, Math.floor(offsetSec * sr));
    const endIdx = windowSec > 0 ? Math.min(data.length, startIdx + Math.floor(windowSec * sr)) : data.length;
    const len = Math.max(1, endIdx - startIdx);

    const rect = canvasEl.parentElement.getBoundingClientRect();
    canvasEl.width = Math.max(400, Math.round(rect.width));
    canvasEl.height = Math.max(28, Math.round(rect.height));
    const ctx = canvasEl.getContext("2d");
    ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);
    ctx.fillStyle = color;
    const step = Math.max(1, Math.floor(len / canvasEl.width));
    const mid = canvasEl.height / 2;
    for (let x = 0; x < canvasEl.width; x++) {
      let max = 0;
      const base = startIdx + x * step;
      for (let j = 0; j < step && base + j < endIdx; j++) {
        const val = Math.abs(data[base + j]);
        if (val > max) max = val;
      }
      const h = Math.max(2, max * canvasEl.height * 0.9);
      ctx.fillRect(x, mid - h / 2, 1, h);
    }
    ac.close();
  } catch {}
}

function drawVideoWaveform(url) {
  drawWaveformToCanvas(url, $("waveformCanvas"), "#5b8def");
}

function drawBgmWaveform(url) {
  const v = getCurrentVideo();
  if (!v) return;
  const bgm = getSegState(v.id).bgm;
  drawWaveformToCanvas(url, $("bgmWaveformCanvas"), "#eab308", Number(bgm.offsetSec || 0), getEffectiveTotalDuration(v));
}

function redrawTimelineWaveforms() {
  const v = getCurrentVideo();
  if (!v) return;
  const url = getActiveVideoUrl(v);
  if (url && state.stageMode === "video") drawVideoWaveform(url);
  const bgm = getSegState(v.id).bgm;
  if (bgm?.url) drawBgmWaveform(bgm.url);
}

async function autoDetectBgmBeats() {
  const v = getCurrentVideo();
  if (!v) return;
  const bgm = getSegState(v.id).bgm;
  if (!bgm?.url) return;
  showToast("✨ 正在分析音频重鼓点…");
  try {
    const resp = await fetch(bgm.url);
    const buf = await resp.arrayBuffer();
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const decoded = await ac.decodeAudioData(buf);
    const data = decoded.getChannelData(0);
    const sr = decoded.sampleRate;
    const offset = Number(bgm.offsetSec || 0);
    const total = getEffectiveTotalDuration(v);
    const win = Math.floor(sr * 0.12);
    const energies = [];
    for (let t = 0; t < total; t += 0.12) {
      const start = Math.floor((offset + t) * sr);
      if (start >= data.length) break;
      let sum = 0;
      for (let i = 0; i < win && start + i < data.length; i++) sum += data[start + i] * data[start + i];
      energies.push({ t, e: Math.sqrt(sum / win) });
    }
    const avg = energies.reduce((a, b) => a + b.e, 0) / Math.max(1, energies.length);
    const beats = [];
    for (let i = 1; i < energies.length - 1; i++) {
      if (energies[i].e > avg * 1.45 && energies[i].e >= energies[i - 1].e && energies[i].e >= energies[i + 1].e) {
        if (!beats.length || energies[i].t - beats[beats.length - 1] >= 1.1) {
          beats.push(Number(energies[i].t.toFixed(2)));
        }
      }
    }
    bgm.beats = beats;
    scheduleSave();
    renderBgmBeats(v);
    ac.close();
    showToast(`✨ 已标出 ${beats.length} 个强鼓点`);
  } catch {
    showToast("音频分析失败，可播放时按 B 键手动打拍");
  }
}

// ==========================================================================
// Patch (锁前重后) & Seam (±3s)
// ==========================================================================
function renderPatchUi(v) {
  const patch = getSegState(v.id).patch || {};
  $("patchPanel").classList.toggle("hidden", !patch.enabled);
  if (!patch.enabled) return;
  const total = getEffectiveTotalDuration(v) || 20;
  const keep = Math.min(total, Number(patch.cutSec || 0));
  const rem = Math.max(0, total - keep);
  $("patchKeepLabel").textContent = fmtSec(keep);
  $("patchSavePct").textContent = `${Math.round((keep / total) * 100)}%`;
  $("patchRemSec").textContent = rem.toFixed(1);
  const warn = $("patchWarning");
  if (rem < 4) {
    warn.textContent = "⚠️ 剩余不足 4 秒，建议往前移切点或直接重做本段";
    warn.classList.remove("hidden");
  } else {
    warn.classList.add("hidden");
  }
  document.querySelectorAll('input[name="patchMode"]').forEach((r) => (r.checked = r.value === (patch.mode || "tail")));
}

function stopSeamPlayback() {
  state.seamLoop = null;
  $("seamBadge").classList.add("hidden");
}

function startSeamPlayback(direction) {
  const videos = getDocVideos();
  const idx = videos.findIndex((x) => x.id === state.currentVideoId);
  const currV = videos[idx];
  const otherV = direction === "prev" ? videos[idx - 1] : videos[idx + 1];
  if (!currV || !otherV) return showToast(direction === "prev" ? "已是第一段" : "已是最后一段");
  const urlA = getActiveVideoUrl(direction === "prev" ? otherV : currV);
  const urlB = getActiveVideoUrl(direction === "prev" ? currV : otherV);
  if (!urlA || !urlB) return showToast("相邻两段都需要有视频才能看接缝");
  setStageMode("video");
  state.seamLoop = { phase: "a", urlA, urlB };
  $("seamBadge").classList.remove("hidden");
  const vid = $("mainVideo");
  vid.src = urlA;
  vid.dataset.loadedUrl = urlA;
  vid.onloadedmetadata = () => {
    vid.currentTime = Math.max(0, (vid.duration || 4) - 3);
    vid.play();
    vid.onloadedmetadata = null;
  };
}

// ==========================================================================
// Full-Height Right Panel (导演阐述 + 真分轨标签化改进清单)
// ==========================================================================
function selectTrack(track) {
  state.selectedTrack = track;
  state.filterAllTracks = false;
  $("filterAllTrackBtn").classList.remove("active");
  document.querySelectorAll(".track-tab").forEach((b) => b.classList.toggle("active", b.dataset.track === track));
  // Default sensible script scope per track
  if (track === "剧本") state.selectedScope = "rewrite_script_first";
  else if (track === "分镜") state.selectedScope = "storyboard_only";
  syncScopeButtons();
  state.selectedQuickTags.clear();
  renderQuickTags();
  const v = getCurrentVideo();
  if (v) renderAnnotationsList(v);
}

function syncScopeButtons() {
  document.querySelectorAll(".scope-btn").forEach((b) => b.classList.toggle("active", b.dataset.scope === state.selectedScope));
}

function renderQuickTags() {
  const wsTags = getActiveWorkspaceConfig()?.quickTags || {};
  const trackAlias = { 资产底图: "资产", 纯重抽: "重抽" };
  const presets = wsTags[state.selectedTrack] || wsTags[trackAlias[state.selectedTrack]] || QUICK_TAGS[state.selectedTrack] || [];
  const customs = getCustomTags();
  const box = $("quickTagsBox");
  box.innerHTML =
    presets
      .map((t) => `<button class="qtag ${state.selectedQuickTags.has(t) ? "active" : ""}" data-tag="${escapeHtml(t)}">${escapeHtml(t)}</button>`)
      .join("") +
    customs
      .map((t) => `<button class="qtag ${state.selectedQuickTags.has(t) ? "active" : ""}" data-tag="${escapeHtml(t)}">⭐ ${escapeHtml(t)}</button>`)
      .join("") +
    `<button class="qtag qtag-lock" id="quickLockShotTag">🔒 这镜完美别动</button>` +
    `<button class="qtag qtag-add" id="addCustomTagBtn">＋ 自定义标签</button>`;

  box.querySelectorAll(".qtag[data-tag]").forEach((btn) => {
    btn.onclick = () => {
      const t = btn.dataset.tag;
      if (state.selectedQuickTags.has(t)) state.selectedQuickTags.delete(t);
      else state.selectedQuickTags.add(t);
      btn.classList.toggle("active");
    };
  });
  $("quickLockShotTag").onclick = () => {
    const shotNo = Number($("annShotSelect").value) || getEffectiveShots(getCurrentVideo())[state.reelShotIdx]?.shotNo;
    if (shotNo) toggleShotLock(shotNo);
  };
  $("addCustomTagBtn").onclick = async () => {
    const name = await window.uiPrompt("输入你的常用导演标签（永久记住，如：不够纯欲 / 留呼吸感）：");
    if (!name || !name.trim()) return;
    const clean = name.trim().slice(0, 16);
    const list = getCustomTags();
    if (!list.includes(clean)) {
      list.push(clean);
      scheduleSave();
    }
    state.selectedQuickTags.add(clean);
    renderQuickTags();
  };
}

function renderPendingAttach() {
  const bar = $("pendingAttachBar");
  const parts = [];
  if (state.pendingFrame) parts.push(`<img src="${escapeHtml(state.pendingFrame.url)}" alt="" /><span>已附三色涂鸦图</span>`);
  if (state.pendingDialogue) parts.push(`<span>📜 “${escapeHtml(state.pendingDialogue.slice(0, 26))}…”</span>`);
  if (state.pendingAssetName) parts.push(`<span>🎨 资产「${escapeHtml(state.pendingAssetName)}」</span>`);
  if (!parts.length) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
  } else {
    bar.classList.remove("hidden");
    bar.innerHTML = parts.join(" · ") + ` <button class="btn btn-xs btn-ghost" id="clearPendingBtn">✕</button>`;
    $("clearPendingBtn").onclick = () => {
      state.pendingFrame = null;
      state.pendingDialogue = null;
      state.pendingAssetName = null;
      renderPendingAttach();
    };
  }
}

function renderRightPanel(v) {
  renderQuickTags();
  syncScopeButtons();
  renderPendingAttach();
  renderAnnotationsList(v);
}

function renderAnnotationsList(v) {
  window.DirectorChat?.render?.();
  const allSegAnns = (state.draft?.annotations || []).filter((a) => a.videoId === v.id);
  $("segAnnAllCnt").textContent = String(allSegAnns.length);
  $("cntScript").textContent = String(allSegAnns.filter((a) => a.track === "剧本").length);
  $("cntShot").textContent = String(allSegAnns.filter((a) => a.track === "分镜").length);
  $("cntAsset").textContent = String(allSegAnns.filter((a) => a.track === "资产底图").length);
  $("cntReroll").textContent = String(allSegAnns.filter((a) => a.track === "纯重抽").length);

  const visible = state.filterAllTracks ? allSegAnns : allSegAnns.filter((a) => a.track === state.selectedTrack);
  const listEl = $("annList");
  if (!visible.length) {
    listEl.innerHTML = `<div class="muted-note" style="text-align:center;padding:24px 10px;">
      ${state.filterAllTracks ? "本段暂无改进点。" : `本段「${escapeHtml(state.selectedTrack)}」轨暂无改进点。`}<br>
      可在画面上用三色画笔圈画 → 点标签 → 写一句话加入；点任意卡片可打开「👈 左 / 👉 右」对比！
    </div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((a) => {
      const st = getAnnDisplayStatus(a);
      const scopeDot =
        a.scriptScope === "rewrite_script_first"
          ? "dot-red"
          : a.scriptScope === "allow_micro_script"
          ? "dot-yellow"
          : "dot-green";
      const scopeClean = (SCOPE_LABELS[a.scriptScope] || "仅改分镜·不动剧本").replace(/^[🟢🟡🔴]\s*/, "");
      return `<div class="ann-card" data-annid="${escapeHtml(a.id)}">
        <div class="ann-card-top">
          <div class="ann-card-meta">
            <span class="trk-dot ${escapeHtml(a.track)}">${escapeHtml(a.track)}</span>
            <span>${a.shotNo ? `镜${a.shotNo}` : "整段"} · ${escapeHtml(a.timeLabel || "00:00.0")}</span>
            ${a.p0 ? `<span class="ann-chip-mini ann-chip-p0">P0</span>` : ""}
            ${a.wantPreviewImage ? `<span class="ann-chip-mini ann-chip-img" title="请求生成单镜新图">单镜图</span>` : ""}
          </div>
          <span class="status-pill ${st.cls}">
            ${st.spinning ? `<span class="spinner-dot"></span>` : ""}
            ${st.label}
          </span>
        </div>
        ${a.tags?.length ? `<div class="ann-tags-line">${a.tags.map((t) => `<span class="ann-mini-tag">${escapeHtml(t)}</span>`).join("")}</div>` : ""}
        <div class="ann-note">${escapeHtml(a.note || "（见涂鸦标注图）")}</div>
        ${a.frameUrl ? `<img class="ann-thumb" src="${escapeHtml(a.frameUrl)}" alt="涂鸦帧" />` : ""}
        <div class="ann-card-ft">
          <span class="ann-scope-pill"><span class="color-dot ${scopeDot}"></span>${escapeHtml(scopeClean)}</span>
          <div class="hd-actions">
            ${a.aiResponse && a.aiResponse.status !== "approved" ? `<button class="btn btn-xs btn-success quick-approve-ann-btn" data-approveid="${escapeHtml(a.id)}" title="一键拍板并自动落盘写入 03_分镜成品">✅ 拍板落盘</button>` : ""}
            <span class="ann-cmp-link"><svg class="ic ic-xs"><use href="#ic-compare"/></svg>左/右对比</span>
            <button class="btn btn-xs btn-ghost del-ann-btn" data-delid="${escapeHtml(a.id)}" title="删除">✕</button>
          </div>
        </div>
      </div>`;
    })
    .join("");

  listEl.querySelectorAll(".ann-card").forEach((card) => {
    card.onclick = (e) => {
      if (e.target.closest(".del-ann-btn, .quick-approve-ann-btn")) return;
      openCompareModal(card.dataset.annid);
    };
  });
  listEl.querySelectorAll(".quick-approve-ann-btn").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      approveAnnotationAndSync(btn.dataset.approveid);
    };
  });
  listEl.querySelectorAll(".del-ann-btn").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      state.draft.annotations = state.draft.annotations.filter((x) => x.id !== btn.dataset.delid);
      scheduleSave();
      renderAnnotationsList(v);
      renderTimelineMarkers(v);
      renderSegmentBar();
      updateGlobalCounts();
    };
  });
}

function getAnnEngineTag(a) {
  if (!a) return "cli";
  if (a.aiEngine === "zhipu") return "zhipu";
  if (a.aiEngine === "cli") return "cli";
  const eng = String(a.aiResponse?.engine || "");
  if (eng.startsWith("fast_") || eng.includes("glm") || eng.includes("zhipu")) return "zhipu";
  if (a.track === "⚡秒改快车道" || (Array.isArray(a.tags) && a.tags.includes("⚡秒改快车道"))) return "zhipu";
  return "cli";
}

function getAnnDisplayStatus(a) {
  const eng = getAnnEngineTag(a);
  const engPrefix = eng === "zhipu" ? "⚡ 智谱" : "🧠 CLI";
  if (a.aiResponse?.status === "approved" && a.aiResponse?.autoApplied) return { cls: "auto-applied", label: `${engPrefix}已自动修·可回滚`, spinning: false, engine: eng };
  if (a.aiResponse?.status === "approved") return { cls: "approved", label: `✅ ${eng === "zhipu" ? "智谱" : "CLI"}已拍板`, spinning: false, engine: eng };
  if (a.aiResponse?.status === "reverted") return { cls: "reverted", label: "不变", spinning: false, engine: eng };
  if (a.aiResponse?.status === "rejected") return { cls: "rejected", label: "✏️ 退回纠偏", spinning: false, engine: eng };
  if (a.aiResponse) return { cls: "proposed", label: `${engPrefix}已出方案`, spinning: false, engine: eng };
  if (a.aiStatus === "processing") {
    // Auto-heal zombie "processing" cards older than 2 minutes (e.g. page refreshed or server restarted mid-request)
    const createdMs = a.createdAt ? Date.parse(a.createdAt) : 0;
    if (createdMs && Date.now() - createdMs > 120000 && eng === "zhipu") {
      a.aiStatus = "pending";
      a.aiEngine = "cli";
      return { cls: "pending", label: "⚪ 超时已复位·可重发", spinning: false, engine: "cli" };
    }
    return { cls: "processing", label: `${engPrefix}处理中`, spinning: true, engine: eng };
  }
  return { cls: "pending", label: "⚪ 待发CLI", spinning: false, engine: "cli" };
}

async function addAnnotation() {
  const v = getCurrentVideo();
  if (!v) return;
  const note = $("annNoteInput").value.trim();
  const tags = [...state.selectedQuickTags];

  // Auto-capture 3-color drawover strokes & clear canvas cleanly!
  let frame = state.pendingFrame;
  let savedStrokes = state.drawStrokes.length ? JSON.parse(JSON.stringify(state.drawStrokes)) : [];
  if (!frame && state.drawStrokes.length) {
    frame = await compositeCurrentFrameWithStrokes();
    clearDrawCanvas();
  }

  if (!note && !tags.length && !frame) {
    showToast("请先点个标签、画一笔，或写一句改进意见");
    return;
  }

  const shotNo = $("annShotSelect").value ? Number($("annShotSelect").value) : null;
  const effShot = getEffectiveShots(v).find((s) => s.shotNo === shotNo) || getEffectiveShots(v)[state.reelShotIdx];

  const ann = {
    id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    videoId: v.id,
    track: state.selectedTrack,
    scriptScope: state.selectedScope,
    shotNo: shotNo || effShot?.shotNo || null,
    timeSec: Number(state.currentTimeSec.toFixed(2)),
    timeLabel: fmtSec(state.currentTimeSec),
    p0: $("p0Chk").checked,
    wantPreviewImage: $("wantImgChk").checked,
    saveToTaste: $("tasteChk").checked,
    mode: state.stageMode,
    tags,
    note,
    targetDialogue: state.pendingDialogue || effShot?.dialogue || null,
    assetName: state.pendingAssetName || null,
    frameUrl: frame?.url || null,
    frameAbsPath: frame?.absPath || null,
    strokes: savedStrokes,
    origSnapshot: effShot
      ? {
          duration: effShot.duration,
          camera: effShot.camera,
          action: effShot.action,
          vfx: effShot.vfx || "无特效与碰撞",
          reaction: effShot.reaction || "",
          env: effShot.env || "",
          sfx: effShot.sfx || "",
          dialogue: effShot.dialogue,
        }
      : null,
    aiStatus: "pending",
    aiResponse: null,
    createdAt: new Date().toISOString(),
  };

  state.draft.annotations.unshift(ann);
  $("annNoteInput").value = "";
  $("p0Chk").checked = false;
  $("wantImgChk").checked = false;
  $("tasteChk").checked = false;
  state.selectedQuickTags.clear();
  state.pendingFrame = null;
  state.pendingDialogue = null;
  state.pendingAssetName = null;
  scheduleSave();
  renderRightPanel(v);
  renderTimelineMarkers(v);
  renderSegmentBar();
  updateGlobalCounts();
  showToast("✅ 已记录改进点（画布已自动存档并清空）");
}

// ==========================================================================
// 👈 Left Button vs 👉 Right Button Visual Comparison Modal
// ==========================================================================
function openCompareModal(annId) {
  const ann = (state.draft?.annotations || []).find((a) => a.id === annId);
  if (!ann) return;
  state.activeCompareAnnId = annId;

  // Also jump main monitor behind modal & restore strokes for spatial context
  const v = (state.drama?.videos || []).find((x) => x.id === ann.videoId);
  if (v && v.id === state.currentVideoId && ann.shotNo) {
    const idx = getEffectiveShots(v).findIndex((s) => s.shotNo === ann.shotNo);
    if (idx >= 0) jumpToShotIndex(idx);
    if (ann.strokes?.length) {
      state.drawStrokes = JSON.parse(JSON.stringify(ann.strokes));
      redrawCanvas();
    }
  }

  // Auto-open right if AI response already exists, else left
  state.compareMode = ann.aiResponse ? "both" : "left";
  renderCompareModal();
  $("compareAnnModal").classList.remove("hidden");

  // v2.4.9: 大改方案（重写剧本 / 插新段 / 多镜联动）首次打开时直接进入审片式快播，不用先读一大坨文字
  const view0 = getActiveVariantView(ann);
  const isBigChange = Boolean(
    view0 &&
      (view0.scriptRewrite?.fullScriptMarkdown ||
        view0.scriptRewrite?.scriptSections?.length ||
        view0.replaceSegments?.segments?.length ||
        view0.insertSegment?.shots?.length ||
        view0.shotOps?.length ||
        view0.multiShotChanges?.length)
  );
  if (isBigChange && !ann.aiResponse?._quickScreened) {
    ann.aiResponse._quickScreened = true;
    setTimeout(() => openQuickScreeningForAnn(ann), 120);
  }
}

function openQuickScreeningForAnn(ann) {
  if (!ann?.aiResponse || !window.QuickScreening) return false;
  const baseV = (state.drama?.videos || []).find((x) => x.id === ann.videoId) || getCurrentVideo();
  const ctx = {
    baseShots: baseV ? getEffectiveShots(baseV) : [],
    targetShotNo: ann.shotNo || null,
    segLabel: baseV?.title || "改后片段",
  };
  const ai = ann.aiResponse;
  const vars = Array.isArray(ai.variants) && ai.variants.length >= 2 ? ai.variants : null;
  const variants = vars
    ? vars.map((_, i) => {
        const view = getActiveVariantView(ann, i);
        const pack = window.QuickScreening.beatsFromProposal(view, ctx);
        return { label: view._variantLabel, ...pack };
      })
    : [{ label: "", ...window.QuickScreening.beatsFromProposal(getActiveVariantView(ann), ctx) }];
  const startIdx = vars ? Number(ai.selectedVariantIdx ?? ai.recommendedIdx ?? 0) || 0 : 0;
  return window.QuickScreening.open({
    title: `${ann.targetLabel || baseV?.title || "AI 改后方案"}`,
    variants,
    startIdx,
    onApprove: (idx) => {
      if (vars) {
        ai.selectedVariantIdx = idx;
        scheduleSave();
        renderCompareModal();
      }
      approveAnnotationAndSync(ann.id);
    },
    onReject: () => {
      $("compareAnnModal").classList.remove("hidden");
      $("cmpRejectBtn").click();
    },
  });
}

function getActiveVariantView(ann, overrideIdx = null) {
  const ai = ann?.aiResponse || null;
  if (!ai) return null;
  const vars = Array.isArray(ai.variants) && ai.variants.length >= 2 ? ai.variants : null;
  if (!vars) return ai;
  const rawIdx = overrideIdx != null ? overrideIdx : ai.selectedVariantIdx ?? ai.recommendedIdx ?? 0;
  const idx = Math.max(0, Math.min(vars.length - 1, Number(rawIdx) || 0));
  const vr = vars[idx];
  return {
    ...ai,
    ...vr,
    _variantIdx: idx,
    _variantLabel: vr.label || `方案${String.fromCharCode(65 + idx)}`,
    _variantsCount: vars.length,
    understoodIntent: ai.understoodIntent || vr.understoodIntent || "",
    visualDiagnosis: ai.visualDiagnosis || vr.visualDiagnosis || "",
    contextAudit: ai.contextAudit || vr.contextAudit || null,
    qualityWarnings: ai.qualityWarnings || [],
    continuityCheck: vr.continuityCheck || ai.continuityCheck || null,
    splitShot: vr.splitShot || null,
    shotOps: Array.isArray(vr.shotOps) && vr.shotOps.length ? vr.shotOps : null,
    insertSegment: vr.insertSegment || null,
    replaceSegments: vr.replaceSegments || null,
    deleteSegment: vr.deleteSegment || null,
    scriptRewrite: vr.scriptRewrite || null,
    autoJudgment: vr.autoJudgment || ai.autoJudgment || null,
    multiShotChanges: Array.isArray(vr.multiShotChanges) ? vr.multiShotChanges : [],
    proposedChanges: vr.proposedChanges || {},
    beforeAfter: vr.beforeAfter || {},
    neighborPatch: vr.neighborPatch || null,
    scriptPatch: vr.scriptPatch || null,
  };
}

function renderCompareModal() {
  const ann = (state.draft?.annotations || []).find((a) => a.id === state.activeCompareAnnId);
  if (!ann) return;
  const baseV = (state.drama?.videos || []).find((x) => x.id === ann.videoId);
  const activeJudgeSegNum = Number(getActiveVariantView(ann)?.autoJudgment?.targetSegNum || 0);
  const v =
    (activeJudgeSegNum ? (getDocVideos() || []).find((x) => Number(x.segNum) === activeJudgeSegNum) : null) || baseV;
  const st = getAnnDisplayStatus(ann);
  const ai = ann.aiResponse;
  const variants = Array.isArray(ai?.variants) && ai.variants.length >= 2 ? ai.variants : null;
  if (state.compareMode === "ab_pk" && !variants) state.compareMode = "both";

  const ajTarget = getActiveVariantView(ann)?.autoJudgment?.detectedTarget;
  $("cmpModalTitle").textContent = ajTarget
    ? `✨ ${ajTarget} [${ann.track}]`
    : `${v ? v.title : ""} · ${ann.shotNo ? `镜${ann.shotNo}` : ann.scopeMode === "auto" ? "智能直说" : "整段"} [${ann.track}]`;
  const pill = $("cmpModalStatusPill");
  pill.className = `status-pill ${st.cls}`;
  pill.innerHTML = `${st.spinning ? `<span class="spinner-dot"></span>` : ""}${st.label}`;

  $("cmpLeftBtn").classList.toggle("active", state.compareMode === "left");
  $("cmpRightBtn").classList.toggle("active", state.compareMode === "right");
  $("cmpRightBtn").classList.toggle("right-ready", Boolean(ann.aiResponse));
  $("cmpBothBtn").classList.toggle("active", state.compareMode === "both");
  if ($("cmpAbPkBtn")) {
    $("cmpAbPkBtn").classList.toggle("hidden", !variants);
    $("cmpAbPkBtn").classList.toggle("active", state.compareMode === "ab_pk");
  }

  const body = $("cmpModalBody");
  body.classList.toggle("side-by-side", state.compareMode === "both" || state.compareMode === "ab_pk");

  const orig = ann.origSnapshot || {};
  const leftHtml = `<div class="cmp-pane">
    <div class="cmp-pane-title">
      <span>👈 我的讲述（改前现场）</span>
      <span class="muted-xs">${SCOPE_LABELS[ann.scriptScope] || "🟢 仅改分镜"}</span>
    </div>
    <div class="cmp-preview-box">
      ${
        ann.frameUrl
          ? `<img src="${escapeHtml(ann.frameUrl)}" alt="导演三色涂鸦标注图" />`
          : ann.attachedRef?.kind === "video" && ann.attachedRef?.localVideoUrl
          ? `<video src="${escapeHtml(ann.attachedRef.localVideoUrl)}" controls playsinline style="width:100%;max-height:220px;border-radius:6px;background:#000;"></video>`
          : `<div class="empty-sub">未附涂鸦截帧（原时长 ${orig.duration || "?"}s · ${escapeHtml(orig.camera || "")}）</div>`
      }
    </div>
    <div class="cmp-info-card">
      <div class="cmp-info-lbl">🏷️ 我打的标签 & 导演原话</div>
      ${ann.tags?.length ? `<div class="ann-tags-line">${ann.tags.map((t) => `<span class="ann-mini-tag">${escapeHtml(t)}</span>`).join("")}</div>` : ""}
      <div class="cmp-info-txt">${escapeHtml(ann.note || "（见画面三色涂鸦标注）")}</div>
    </div>
    <div class="cmp-info-card">
      <div class="cmp-info-lbl">📋 改前原镜参数</div>
      <div class="cmp-info-txt">
        <strong>运镜：</strong>${escapeHtml(orig.camera || "—")}<br>
        <strong>动作：</strong>${escapeHtml(orig.action || "—")}<br>
        <strong>特效：</strong>${
          (() => {
            const ov = classifyVfx(orig.vfx);
            return ov.has
              ? `<span class="vfx-mini-badge ${ov.cls}">${ov.icon} ${ov.typeLabel}</span> ${escapeHtml(ov.plainBody)}`
              : `<span class="vfx-mini-badge no-vfx">○ 无特效</span>`;
          })()
        }<br>
        ${hasRealFeedback(orig.reaction) ? `<strong>反馈：</strong>${escapeHtml(orig.reaction)}<br>` : ""}
        ${orig.sfx ? `<strong>音效：</strong>${escapeHtml(orig.sfx)}<br>` : ""}
        <strong>台词：</strong>${escapeHtml(orig.dialogue || "无对白")}
      </div>
    </div>
  </div>`;

  let rightHtml = "";
  let pkLeftHtml = "";
  let pkRightHtml = "";
  if (!ai) {
    const isSpinning = ann.aiStatus === "processing";
    rightHtml = `<div class="cmp-pane">
      <div class="cmp-pane-title"><span>👉 AI 的理解与处理方案（改后）</span></div>
      <div class="cmp-waiting-box">
        ${isSpinning ? `<div class="big-spinner"></div>` : `<div style="font-size:28px;">🤖</div>`}
        <div style="font-size:13px;color:#e5e7eb;font-weight:600;">
          ${isSpinning ? "AI 正在读取你的涂鸦与镜头节奏…" : "尚未提交给 AI 处理"}
        </div>
        <div class="muted-xs" style="max-width:340px;line-height:1.6;">
          ${
            isSpinning
              ? escapeHtml(state.aiStatus?.stage || "已打包就绪，在 Antigravity 发送指令后此处会自动停止转动并呈现改后可视化对比。")
              : "点击顶部「🚀 提交 AI 处理」把审片包交给我，分析完后这里会自动亮起我的理解、读图核验、新旧对照及新分镜预览图。"
          }
        </div>
      </div>
    </div>`;
  } else {
    const fmtD = (d) => (d == null || d === "" ? "" : String(d).endsWith("s") ? String(d) : `${d}s`);
    const renderDiffRow = (lbl, oldVal, newVal, keepLabel = "保持") => {
      const o = String(oldVal ?? "—");
      const n = newVal == null || newVal === "" ? "" : String(newVal);
      const isUnchanged = !n || n === "保持" || n === "未改动" || n === "（一字未动）" || n.trim() === o.trim();
      return `<div class="diff-lbl">${lbl}</div>` +
        `<div class="${isUnchanged ? "diff-same" : "diff-old"}">${escapeHtml(o)}</div>` +
        `<div class="${isUnchanged ? "diff-keep" : "diff-new"}">${escapeHtml(isUnchanged ? (n || keepLabel) : n)}</div>`;
    };

    const buildPlanPaneHtml = (view, opts = {}) => {
      const { showVariantBar = false, pkSlotIdx = null } = opts;
      const pc = view.proposedChanges || {};
      const rawBa = view.beforeAfter || {};
      const ba = {
        duration: rawBa.duration || (pc.duration != null ? [fmtD(orig.duration ?? "?"), fmtD(pc.duration)] : null),
        camera: rawBa.camera || (pc.camera ? [orig.camera || "—", pc.camera] : null),
        action: rawBa.action || (pc.action ? [orig.action || "—", pc.action] : null),
        vfx: rawBa.vfx || (pc.vfx ? [orig.vfx || "无特效与碰撞", pc.vfx] : null),
        reaction: rawBa.reaction || (pc.reaction ? [orig.reaction || "无", pc.reaction] : null),
        env: rawBa.env || (pc.env ? [orig.env || "—", pc.env] : null),
        sfx: rawBa.sfx || (pc.sfx ? [orig.sfx || "—", pc.sfx] : null),
        dialogue: rawBa.dialogue || (pc.dialogue ? [orig.dialogue || "无", pc.dialogue] : null),
      };
      const renderVfxInlineBadge = (vfxVal) => {
        const vi = classifyVfx(vfxVal);
        return vi.has
          ? `<span class="vfx-mini-badge ${vi.cls}">${vi.icon} ${vi.typeLabel}</span> <span style="color:#e9d5ff;">${escapeHtml(vi.plainBody)}</span>`
          : `<span class="vfx-mini-badge no-vfx">○ 无特效</span>`;
      };
      const intentTxt = view.understoodIntent || view.echoUnderstanding || view.summary || "—";
      const realizeTxt = view.howToRealize || [view.rootCause, pc.scriptDiff].filter(Boolean).join("；") || "—";
      const diagTxt = view.visualDiagnosis || view.imageCheck || "";
      const avoidedTxt = view.avoided || view.preserved || "";
      const scopeTxt =
        view.scriptImpact === "none"
          ? "✅ 剧本一字未动（严格遵守仅改分镜）"
          : view.scriptImpact === "micro"
          ? "🟡 已微调台词配合镜头节奏（见下方对照）"
          : "🔴 已同步上游改写剧本与分镜";

      const curSelIdx = Math.max(0, Math.min((variants?.length || 1) - 1, Number(ai.selectedVariantIdx ?? ai.recommendedIdx ?? 0)));
      const variantSwitcherHtml =
        showVariantBar && variants
          ? `<div style="margin-bottom:10px;padding:8px 10px;border-radius:8px;background:rgba(139,92,246,0.12);border:1px solid rgba(139,92,246,0.35);">
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                ${variants
                  .map((vr, idx) => {
                    const active = idx === curSelIdx;
                    const badge = idx === 0 ? "🅰️" : idx === 1 ? "🅱️" : "🅲";
                    const recTag = vr.recommended || Number(ai.recommendedIdx) === idx ? " ★推荐" : "";
                    return `<button type="button" class="btn btn-xs ${active ? "btn-primary" : "btn-ghost"}" data-pick-variant="${idx}" style="${active ? "box-shadow:0 0 0 1px rgba(255,255,255,0.25);" : ""}">${badge} ${escapeHtml(vr.label || `方案${idx + 1}`)}${recTag}</button>`;
                  })
                  .join("")}
              </div>
              <div style="font-size:11.5px;color:#e9d5ff;margin-top:6px;line-height:1.5;">
                ${variants.map((vr, idx) => `<strong>${idx === 0 ? "🅰️" : "🅱️"}${escapeHtml(vr.label || `方案${idx + 1}`)}</strong>：${escapeHtml(vr.diffSummary || "独立满血方案")}`).join("<br>")}
              </div>
            </div>`
          : "";

      const isThisPkSelected = pkSlotIdx != null && pkSlotIdx === curSelIdx;
      const paneTitleHtml =
        pkSlotIdx != null
          ? `<div class="cmp-pane-title" style="${isThisPkSelected ? "color:#6ee7b7;" : ""}">
              <span>${pkSlotIdx === 0 ? "🅰️" : "🅱️"} ${escapeHtml(view._variantLabel || `方案${pkSlotIdx + 1}`)}${view.recommended ? " ★AI推荐" : ""}</span>
              <button type="button" class="btn btn-xs ${isThisPkSelected ? "btn-success" : "btn-ghost"}" data-pick-variant="${pkSlotIdx}">${isThisPkSelected ? "✓ 当前已选中" : "选中此版"}</button>
            </div>`
          : `<div class="cmp-pane-title">
              <span>👉 ${variants ? `AI 方案二选一（当前：${escapeHtml(view._variantLabel)}）` : "AI 的理解与处理方案（改后）"}</span>
              <span class="muted-xs">${ai.isDemo ? "示例预览" : "实时回执"}</span>
            </div>`;

      return `<div class="cmp-pane" style="${isThisPkSelected ? "outline:1.5px solid rgba(16,185,129,0.55);border-radius:10px;" : ""}">
        ${paneTitleHtml}
        ${variantSwitcherHtml}
        <div class="cmp-preview-box">
          ${
            view.previewImageUrl
              ? `<img src="${escapeHtml(view.previewImageUrl)}" alt="AI 改后分镜图" /><div class="reel-ai-badge">✨ AI 改后单镜分镜图</div>`
              : view.scriptRewrite && (view.scriptRewrite.fullScriptMarkdown || view.scriptRewrite.scriptSections?.length)
              ? (() => {
                  const sr = view.scriptRewrite;
                  const aff = Array.isArray(sr.affectedSegNums) && sr.affectedSegNums.length
                    ? sr.affectedSegNums.map((n) => `第${String(n).padStart(2, "0")}段`).join("、")
                    : "整集";
                  return `<div style="padding:14px;text-align:left;width:100%;">
                    <div style="color:#6ee7b7;font-weight:700;margin-bottom:6px;text-align:center;">📜 上游剧本重构提案（影响较大 · 先审剧本再重排分镜）</div>
                    <div style="font-size:11.5px;color:#cbd5e1;margin-bottom:6px;text-align:center;">受影响范围：${escapeHtml(aff)}</div>
                    ${sr.summary ? `<div style="padding:7px 9px;border-radius:6px;background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.38);font-size:11.5px;color:#d1fae5;margin-bottom:6px;">${escapeHtml(sr.summary)}</div>` : ""}
                    <div class="muted-xs" style="text-align:center;">拍板后将先写入「02_拆段大纲」并自动跳转至「② 剧本分镜」，待剧本确认后再重排受影响分镜</div>
                  </div>`;
                })()
              : view.replaceSegments?.segments?.length
              ? (() => {
                  const rs = view.replaceSegments;
                  const fromN = String(Number(rs.replaceFromSegNum || 1)).padStart(2, "0");
                  const toN = String(Number(rs.replaceToSegNum || rs.replaceFromSegNum || 1)).padStart(2, "0");
                  const totalSec = rs.segments.reduce(
                    (acc, seg) => acc + (seg.shots || []).reduce((a, s) => a + (Number(s.duration) || 0), 0),
                    0
                  );
                  const segCards = rs.segments
                    .map((seg, idx) => {
                      const sNo = String(Number(rs.replaceFromSegNum || 1) + idx).padStart(2, "0");
                      const sDur = (seg.shots || []).reduce((a, s) => a + (Number(s.duration) || 0), 0);
                      return `<div style="padding:5px 7px;border-radius:5px;background:rgba(139,92,246,0.12);border:1px solid rgba(139,92,246,0.34);font-size:11px;margin-bottom:4px;">
                        <div style="color:#d8b4fe;font-weight:600;">🟣 新第${sNo}段 · ${escapeHtml(seg.title || `重排段${idx + 1}`)}（${sDur.toFixed(1)}s · ${(seg.shots || []).length}镜）</div>
                        <div style="color:#cbd5e1;margin-top:1px;">场景：${escapeHtml(seg.scene || "—")}</div>
                      </div>`;
                    })
                    .join("");
                  return `<div style="padding:12px 14px;text-align:left;width:100%;">
                    <div style="color:#c4b5fd;font-weight:700;margin-bottom:4px;text-align:center;">🟣 多段联动重排：原第${fromN}~${toN}段 → ${rs.segments.length}段新版分镜（共 ${totalSec.toFixed(1)}s）</div>
                    ${rs.summary ? `<div style="font-size:11.5px;color:#e2e8f0;margin-bottom:6px;text-align:center;">${escapeHtml(rs.summary)}</div>` : ""}
                    <div style="max-height:170px;overflow-y:auto;margin-bottom:6px;padding-right:2px;">${segCards}</div>
                    <div class="muted-xs" style="text-align:center;">拍板后一次双轨写入分镜与剧本，未改动段自动锁死顺延，无需退回剧本页</div>
                  </div>`;
                })()
              : view.insertSegment?.shots?.length
              ? (() => {
                  const iseg = view.insertSegment;
                  const segSum = iseg.shots.reduce((a, x) => a + (Number(x.duration) || 0), 0);
                  const insPos = String(Number(iseg.insertAtSegNum || 1)).padStart(2, "0");
                  const shotPreviewHtml = iseg.shots
                    .map(
                      (s, idx) => `<div style="padding:5px 7px;border-radius:5px;background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.28);font-size:11px;margin-bottom:4px;">
                        <div style="color:#6ee7b7;font-weight:600;">🟢 镜${idx + 1}（${Number(s.duration || 3.0).toFixed(1)}s）· ${escapeHtml(s.title || "")}</div>
                        <div style="color:#cbd5e1;margin-top:1px;">${escapeHtml(s.camera || "")}${s.dialogue && s.dialogue !== "无对白" ? ` ｜ ${escapeHtml(String(s.dialogue).slice(0, 56))}` : ""}</div>
                      </div>`
                    )
                    .join("");
                  return `<div style="padding:12px 14px;text-align:left;width:100%;">
                    <div style="color:#c4b5fd;font-weight:700;margin-bottom:4px;text-align:center;">🟣 插入独立新段：新第${insPos}段 · ${escapeHtml(iseg.title || "新段")}（${segSum.toFixed(1)}s · 共 ${iseg.shots.length} 镜）</div>
                    <div style="font-size:11.5px;color:#cbd5e1;margin-bottom:6px;text-align:center;">场景：${escapeHtml(iseg.scene || "—")} ｜ 人物：${escapeHtml(iseg.characters || "—")}</div>
                    <div style="max-height:170px;overflow-y:auto;margin-bottom:6px;padding-right:2px;">${shotPreviewHtml}</div>
                    ${iseg.bridgePlan?.foreshadowing ? `<div style="padding:6px 8px;border-radius:6px;background:rgba(139,92,246,0.16);border:1px solid rgba(139,92,246,0.38);font-size:11px;color:#e9d5ff;margin-bottom:5px;">🔗 伏笔与接缝：${escapeHtml(iseg.bridgePlan.foreshadowing)}</div>` : ""}
                    <div class="muted-xs" style="text-align:center;">拍板后自动双轨写入「02_拆段大纲」与「03_分镜成品」，旧图随原段自动顺延不串位，并自动跳转至新第${insPos}段</div>
                  </div>`;
                })()
              : view.deleteSegment?.targetSegNum
              ? `<div style="padding:16px;text-align:center;">
                  <div style="color:#fca5a5;font-weight:700;margin-bottom:6px;">🔴 删段方案：删除第${String(view.deleteSegment.targetSegNum).padStart(2, "0")}段</div>
                  <div style="color:#e5e7eb;font-size:12px;margin-bottom:6px;">${escapeHtml(view.deleteSegment.reason || "精简冗余段落，后续段号自动前移顺延")}</div>
                  ${view.deleteSegment.bridgeNote ? `<div class="muted-xs">🔗 删后衔接：${escapeHtml(view.deleteSegment.bridgeNote)}</div>` : ""}
                </div>`
              : Array.isArray(view.shotOps) && view.shotOps.length
              ? `<div style="padding:12px;text-align:left;width:100%;">
                  <div style="color:#93c5fd;font-weight:700;margin-bottom:6px;text-align:center;">🎯 段内原子镜操作（共 ${view.shotOps.length} 步 · 自动重排防串图）</div>
                  <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:center;">
                    ${view.shotOps
                      .map((op) => {
                        if (op.op === "insert") {
                          return `<span style="padding:3px 8px;border-radius:5px;background:rgba(16,185,129,0.18);border:1px solid rgba(16,185,129,0.5);color:#6ee7b7;font-size:11.5px;">🟢 +新增镜（镜${op.anchorShotNo || 1}${op.position === "before" ? "前" : "后"} · ${Number(op.shot?.duration || 2.5).toFixed(1)}s）</span>`;
                        }
                        if (op.op === "delete") {
                          return `<span style="padding:3px 8px;border-radius:5px;background:rgba(239,68,68,0.18);border:1px solid rgba(239,68,68,0.5);color:#fca5a5;font-size:11.5px;">🔴 -删镜${op.shotNo}</span>`;
                        }
                        if (op.op === "split") {
                          return `<span style="padding:3px 8px;border-radius:5px;background:rgba(245,158,11,0.18);border:1px solid rgba(245,158,11,0.5);color:#fde68a;font-size:11.5px;">🟡 ✂️拆镜${op.shotNo}→${op.shots?.length || 2}镜</span>`;
                        }
                        return `<span style="padding:3px 8px;border-radius:5px;background:rgba(59,130,246,0.18);border:1px solid rgba(59,130,246,0.5);color:#93c5fd;font-size:11.5px;">🔵 ~改镜${op.shotNo}</span>`;
                      })
                      .join("")}
                  </div>
                </div>`
              : view.splitShot?.shots?.length >= 2
              ? (() => {
                  const sp = view.splitShot;
                  const spSum = sp.shots.reduce((a, x) => a + (Number(x.duration) || 0), 0);
                  return `<div style="padding:14px;text-align:left;">
                    <div style="color:#fbbf24;font-weight:700;margin-bottom:6px;text-align:center;">✂️ 拆镜方案：原镜${sp.targetShotNo} → 拆为 ${sp.shots.length} 镜（合 ${spSum.toFixed(1)}s）</div>
                    ${sp.shots
                      .map(
                        (s, idx) => `<div style="margin-bottom:6px;padding:6px 8px;border-radius:6px;background:rgba(255,255,255,0.05);font-size:12px;">
                          <div style="color:#6ee7b7;font-weight:600;">新镜${sp.targetShotNo + idx}（${Number(s.duration || 2.2).toFixed(1)}s）· ${escapeHtml(s.camera || "")}</div>
                          <div style="color:#e5e7eb;margin-top:2px;">${escapeHtml(s.dialogue || "（无对白）")}</div>
                        </div>`
                      )
                      .join("")}
                    <div class="muted-xs" style="text-align:center;margin-top:4px;">点左下「🎧 邻镜连播」可串联试听当前选中版本</div>
                  </div>`;
                })()
              : `<div style="padding:16px;text-align:center;">
                  <div style="color:#6ee7b7;font-weight:600;margin-bottom:6px;">🎬 改后运镜：${escapeHtml(ba.camera?.[1] || orig.camera || "")}</div>
                  <div style="margin-bottom:6px;font-size:12px;">${renderVfxInlineBadge(ba.vfx?.[1] || orig.vfx || "")}</div>
                  <div style="color:#e5e7eb;font-size:13px;margin-bottom:8px;">${escapeHtml(ba.dialogue?.[1] || orig.dialogue || "（无对白）")}</div>
                  <div class="muted-xs">目标时长：${escapeHtml(ba.duration?.[1] || `${orig.duration || 2.5}s`)} · 可点左下「▶ 试播改后节奏」或「🎧 邻镜连播」直接听当前版</div>
                </div>`
          }
        </div>
        ${
          view.autoJudgment && (view.autoJudgment.chosenAction || view.autoJudgment.detectedTarget || view.autoJudgment.rippleCheck)
            ? `<div class="cmp-info-card" style="background:rgba(245,158,11,0.13);border:1.5px solid rgba(245,158,11,0.52);">
                <div class="cmp-info-lbl" style="color:#fde68a;font-size:12.5px;">🤖 我的自动判断（先亮判断书，你点拍板才真正落盘）</div>
                <div class="cmp-info-txt" style="line-height:1.6;">
                  ${view.autoJudgment.detectedTarget ? `<strong>🎯 自动定位：</strong>${escapeHtml(view.autoJudgment.detectedTarget)}<br>` : ""}
                  ${view.autoJudgment.chosenAction ? `<strong>🧭 采用策略：</strong><span style="color:#6ee7b7;font-weight:600;">${escapeHtml(view.autoJudgment.chosenAction)}</span><br>` : ""}
                  ${view.autoJudgment.reason ? `<strong>💡 判断理由：</strong>${escapeHtml(view.autoJudgment.reason)}<br>` : ""}
                  ${view.autoJudgment.rippleCheck ? `<strong>🔗 前后衔接自检：</strong>${escapeHtml(view.autoJudgment.rippleCheck)}` : ""}
                </div>
              </div>`
            : ""
        }
        ${
          Array.isArray(view.qualityWarnings) && view.qualityWarnings.length && pkSlotIdx !== 1
            ? `<div class="cmp-info-card" style="background:rgba(245,158,11,0.14);border:1px solid rgba(245,158,11,0.45);">
                <div class="cmp-info-lbl" style="color:#fcd34d;">⚠️ 自动防偷懒质检提醒（${view.qualityWarnings.length} 项）</div>
                <div class="cmp-info-txt">${view.qualityWarnings.map((w) => `• ${escapeHtml(w)}`).join("<br>")}</div>
              </div>`
            : ""
        }
        ${
          pkSlotIdx == null
            ? `<div class="cmp-info-card">
                <div class="cmp-info-lbl">🎯 我理解的戏眼（为什么这样改）</div>
                <div class="cmp-info-txt">${escapeHtml(intentTxt)}</div>
              </div>`
            : `<div class="cmp-info-card">
                <div class="cmp-info-lbl">💡 本版核心亮点</div>
                <div class="cmp-info-txt">${escapeHtml(view.diffSummary || realizeTxt)}</div>
              </div>`
        }
        ${
          view.contextAudit || view.pacingBudget
            ? `<div class="cmp-info-card" style="background:rgba(59,130,246,0.1);border:1px solid rgba(59,130,246,0.35);">
                <div class="cmp-info-lbl" style="color:#93c5fd;">🧭 ${pkSlotIdx == null ? "上下文举证与物理时长账单" : "本版物理时长账单"}</div>
                <div class="cmp-info-txt">
                  ${pkSlotIdx == null && view.contextAudit?.prevShotEnd ? `⬅️ 前镜尾帧：${escapeHtml(view.contextAudit.prevShotEnd)}<br>` : ""}
                  ${pkSlotIdx == null && view.contextAudit?.nextShotStart ? `➡️ 后镜首帧：${escapeHtml(view.contextAudit.nextShotStart)}<br>` : ""}
                  ${pkSlotIdx == null && view.contextAudit?.stateAnchor ? `🎭 状态锚点：${escapeHtml(view.contextAudit.stateAnchor)}<br>` : ""}
                  ${view.pacingBudget ? `⏱️ 耗时账单：${escapeHtml(view.pacingBudget)}` : ""}
                </div>
              </div>`
            : ""
        }
        ${
          diagTxt && pkSlotIdx == null
            ? `<div class="cmp-info-card">
                <div class="cmp-info-lbl">👀 读图 / 看片点名核验</div>
                <div class="cmp-info-txt">${escapeHtml(diagTxt)}</div>
              </div>`
            : ""
        }
        <div class="cmp-info-card">
          <div class="cmp-info-lbl">🎬 视听实现与节奏方案 ｜ 🚫 刻意保留/避开</div>
          <div class="cmp-info-txt">${escapeHtml(realizeTxt)}${avoidedTxt ? `<br><span style="color:#fcd34d;">🚫 避开/保留：${escapeHtml(avoidedTxt)}</span>` : ""}</div>
        </div>
        ${
          view.continuityCheck && pkSlotIdx == null
            ? (() => {
                const cc = view.continuityCheck;
                const isRipple = cc.status === "ripple_adapt";
                const isConflict = cc.status === "conflict";
                const bg = isConflict
                  ? "rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.45);"
                  : isRipple
                  ? "rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.45);"
                  : "rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.4);";
                const title = isConflict
                  ? "🔴 跨段连戏预警：存在未消解的时空/场景冲突"
                  : isRipple
                  ? "🟡 跨段联动已适配：已按导演新意修改，并附带邻段过渡补丁"
                  : "🟢 跨段连戏体检通过：入口/出口严丝合缝，零瞬移穿帮";
                const np = view.neighborPatch;
                return `<div class="cmp-info-card" style="background:${bg}">
                  <div class="cmp-info-lbl">${title}</div>
                  <div class="cmp-info-txt">
                    ${cc.entryNote ? `⬅️ 入口接上段：${escapeHtml(cc.entryNote)}<br>` : ""}
                    ${cc.exitNote ? `➡️ 出口接下段：${escapeHtml(cc.exitNote)}` : ""}
                    ${cc.rippleWarning ? `<br><span style="color:#fcd34d;">⚠️ ${escapeHtml(cc.rippleWarning)}</span>` : ""}
                    ${
                      np?.shotNo && (np.camera || np.action || np.dialogue)
                        ? `<div style="margin-top:6px;padding:6px 8px;border-radius:5px;background:rgba(0,0,0,0.22);">
                            <strong>🔗 附带邻段过渡补丁（拍板将自动一并写入 ${escapeHtml(np.targetSegTitle || `第${np.targetSegNum}段`)} · 镜${np.shotNo}）：</strong><br>
                            ${np.reason ? `原因：${escapeHtml(np.reason)}<br>` : ""}
                            ${np.camera ? `运镜：${escapeHtml(np.camera)}<br>` : ""}
                            ${np.action ? `动作：${escapeHtml(np.action)}` : ""}
                          </div>`
                        : ""
                    }
                  </div>
                </div>`;
              })()
            : ""
        }
        <div class="cmp-info-card">
          <div class="cmp-info-lbl">⚖️ 改前 vs 改后透明对照（${scopeTxt}）</div>
          ${
            view.scriptRewrite && (view.scriptRewrite.fullScriptMarkdown || view.scriptRewrite.scriptSections?.length)
              ? (() => {
                  const sr = view.scriptRewrite;
                  const previewBody = sr.fullScriptMarkdown
                    ? sr.fullScriptMarkdown
                    : (sr.scriptSections || []).map((sec) => `${sec.heading || `### 第${sec.segNum}段`}\n${sec.body || ""}`).join("\n\n---\n\n");
                  return `<div style="margin-bottom:8px;padding:7px 9px;border-radius:6px;background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.4);font-size:11.5px;color:#d1fae5;">
                    📜 <strong>上游剧本重构稿（先定剧本，不往旧分镜硬焊补丁）</strong>
                  </div>
                  <div style="max-height:360px;overflow-y:auto;padding:8px 10px;border-radius:6px;background:rgba(255,255,255,0.04);border:1px solid var(--border);font-size:11.5px;color:#e5e7eb;white-space:pre-wrap;line-height:1.6;">${escapeHtml(previewBody)}</div>`;
                })()
              : view.replaceSegments?.segments?.length
              ? (() => {
                  const rs = view.replaceSegments;
                  const fromN = String(Number(rs.replaceFromSegNum || 1)).padStart(2, "0");
                  const toN = String(Number(rs.replaceToSegNum || rs.replaceFromSegNum || 1)).padStart(2, "0");
                  return (
                    `<div style="margin-bottom:8px;padding:7px 9px;border-radius:6px;background:rgba(139,92,246,0.14);border:1px solid rgba(139,92,246,0.42);font-size:11.5px;color:#e9d5ff;">
                      🟣 <strong>多段联动重排（原第${fromN}~${toN}段 → 新 ${rs.segments.length} 段完整分镜）</strong>：其余未改动段一字不动自动顺延，同步更新 <code>03_分镜成品</code>、<code>02_拆段大纲</code> 与台词审校单。
                    </div>` +
                    rs.segments
                      .map((seg, sIdx) => {
                        const sNo = String(Number(rs.replaceFromSegNum || 1) + sIdx).padStart(2, "0");
                        const sDur = (seg.shots || []).reduce((a, x) => a + (Number(x.duration) || 0), 0);
                        return (
                          `<div style="margin:8px 0 4px;font-weight:700;color:#d8b4fe;font-size:12px;">🟣 新第${sNo}段 · ${escapeHtml(seg.title || "")}（${sDur.toFixed(1)}s · ${(seg.shots || []).length}镜）</div>` +
                          (seg.shots || [])
                            .map(
                              (s, idx) => `<div style="margin-bottom:5px;padding:6px 8px;border-radius:6px;background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.3);font-size:11.5px;">
                                <div style="color:#6ee7b7;font-weight:600;">🟢 镜${idx + 1}（${Number(s.duration || 3.0).toFixed(1)}s）· ${escapeHtml(s.title || "")} ｜ ${escapeHtml(s.camera || "")}</div>
                                <div style="color:#e5e7eb;margin-top:2px;">动作：${escapeHtml(s.action || "")}</div>
                                <div style="margin-top:2px;">特效：${renderVfxInlineBadge(s.vfx)}</div>
                                ${hasRealFeedback(s.reaction) ? `<div style="color:#fdba74;margin-top:2px;">反馈：${escapeHtml(s.reaction)}</div>` : ""}
                                <div style="color:#cbd5e1;margin-top:2px;">台词：${escapeHtml(s.dialogue || "无对白")}</div>
                              </div>`
                            )
                            .join("")
                        );
                      })
                      .join("")
                  );
                })()
              : view.insertSegment?.shots?.length
              ? (() => {
                  const iseg = view.insertSegment;
                  const insPos = String(Number(iseg.insertAtSegNum || 1)).padStart(2, "0");
                  const hasMoyuwan = (getDocVideos() || []).some((seg) => (seg.moyuwanVideos || []).length > 0);
                  return `<div style="margin-bottom:8px;padding:7px 9px;border-radius:6px;background:rgba(139,92,246,0.14);border:1px solid rgba(139,92,246,0.42);font-size:11.5px;color:#e9d5ff;">
                    🟣 <strong>整集插新段（新第${insPos}段 · ${escapeHtml(iseg.title || "新段")}）</strong>：原第${insPos}段及后续段号将自动 +1 顺延，同步更新 <code>02_拆段大纲</code> 与 <code>03_分镜成品</code>。
                    ${hasMoyuwan ? `<br><span style="color:#fcd34d;">⚠️ 提示：本集已关联墨鱼丸云端视频槽位，插段后本地文件与草稿会完美顺延，建议剧本定稿后再统一推送墨鱼丸。</span>` : ""}
                  </div>` +
                    (iseg.scriptText
                      ? `<div style="margin-bottom:8px;padding:7px 9px;border-radius:6px;background:rgba(255,255,255,0.04);border:1px solid var(--border);font-size:11.5px;color:#e5e7eb;white-space:pre-wrap;"><strong>📜 新段剧本：</strong>\n${escapeHtml(iseg.scriptText)}</div>`
                      : "") +
                    iseg.shots
                      .map(
                        (s, idx) => `<div style="margin-bottom:6px;padding:6px 8px;border-radius:6px;background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.3);font-size:11.5px;">
                          <div style="color:#6ee7b7;font-weight:600;">🟢 新段·镜${idx + 1}（${Number(s.duration || 3.0).toFixed(1)}s）· ${escapeHtml(s.title || "")} ｜ ${escapeHtml(s.camera || "")}</div>
                          <div style="color:#e5e7eb;margin-top:2px;">动作：${escapeHtml(s.action || "")}</div>
                          <div style="margin-top:2px;">特效：${renderVfxInlineBadge(s.vfx)}</div>
                          ${hasRealFeedback(s.reaction) ? `<div style="color:#fdba74;margin-top:2px;">反馈：${escapeHtml(s.reaction)}</div>` : ""}
                          <div style="color:#cbd5e1;margin-top:2px;">台词：${escapeHtml(s.dialogue || "无对白")}</div>
                        </div>`
                      )
                      .join("");
                })()
              : view.deleteSegment?.targetSegNum
              ? `<div style="padding:8px 10px;border-radius:6px;background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.45);font-size:12px;color:#fecaca;">
                  🔴 <strong>删除第${String(view.deleteSegment.targetSegNum).padStart(2, "0")}段</strong>：${escapeHtml(view.deleteSegment.reason || "删除该段并自动前移后续段号")}
                  ${view.deleteSegment.bridgeNote ? `<br>🔗 删后接缝说明：${escapeHtml(view.deleteSegment.bridgeNote)}` : ""}
                </div>`
              : Array.isArray(view.shotOps) && view.shotOps.length
              ? view.shotOps
                  .map((op) => {
                    if (op.op === "insert") {
                      const sList = Array.isArray(op.shots) && op.shots.length ? op.shots : op.shot ? [op.shot] : [];
                      return sList
                        .map(
                          (ns) => `<div style="margin-bottom:8px;padding:7px 9px;border-radius:6px;background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.42);">
                            <div style="font-size:11.5px;font-weight:700;color:#6ee7b7;margin-bottom:4px;">🟢 + 新增镜（插在 镜${op.anchorShotNo || 1}${op.position === "before" ? " 之前" : " 之后"} · ${Number(ns.duration || 2.5).toFixed(1)}s）· ${escapeHtml(ns.title || "新增镜头")}</div>
                            <div style="font-size:11.5px;color:#e5e7eb;line-height:1.5;">
                              <strong>运镜：</strong>${escapeHtml(ns.camera || "—")}<br>
                              <strong>动作：</strong>${escapeHtml(ns.action || "—")}<br>
                              <strong>特效：</strong>${renderVfxInlineBadge(ns.vfx)}<br>
                              ${hasRealFeedback(ns.reaction) ? `<strong>反馈：</strong>${escapeHtml(ns.reaction)}<br>` : ""}
                              <strong>台词：</strong>${escapeHtml(ns.dialogue || "无对白")}
                            </div>
                          </div>`
                        )
                        .join("");
                    }
                    if (op.op === "delete") {
                      const sOrig = (v?.shots || []).find((x) => Number(x.shotNo) === Number(op.shotNo)) || {};
                      return `<div style="margin-bottom:8px;padding:7px 9px;border-radius:6px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.45);">
                        <div style="font-size:11.5px;font-weight:700;color:#fca5a5;margin-bottom:3px;">🔴 - 删除 镜${op.shotNo}（原 ${sOrig.duration || "?"}s）</div>
                        <div style="font-size:11.5px;color:#fecaca;">${escapeHtml(op.reason || "删除冗余镜头，后续镜号自动前移顺延")}</div>
                      </div>`;
                    }
                    if (op.op === "split" && Array.isArray(op.shots)) {
                      return `<div style="margin-bottom:8px;padding:7px 9px;border-radius:6px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.42);">
                        <div style="font-size:11.5px;font-weight:700;color:#fde68a;margin-bottom:4px;">🟡 ✂️ 拆镜：原镜${op.shotNo} → 拆为 ${op.shots.length} 镜</div>
                        ${op.shots
                          .map(
                            (ns, si) => `<div style="font-size:11.5px;color:#e5e7eb;margin-top:4px;"><strong>[${si + 1}] ${Number(ns.duration || 2.2).toFixed(1)}s · ${escapeHtml(ns.camera || "")}</strong>：${escapeHtml(ns.action || "")} ｜ ${renderVfxInlineBadge(ns.vfx)} ｜ 台词：${escapeHtml(ns.dialogue || "无对白")}</div>`
                          )
                          .join("")}
                      </div>`;
                    }
                    const sOrig = (v?.shots || []).find((x) => Number(x.shotNo) === Number(op.shotNo)) || {};
                    return `<div style="margin-bottom:8px;padding:7px 9px;border-radius:6px;background:rgba(59,130,246,0.08);border:1px solid rgba(59,130,246,0.35);">
                      <div style="font-size:11.5px;font-weight:700;color:#93c5fd;margin-bottom:4px;">🔵 ~ 修改 镜${op.shotNo}</div>
                      <div class="diff-table">
                        ${renderDiffRow("时长", `${sOrig.duration ?? "?"}s`, op.duration != null ? fmtD(op.duration) : "", "保持")}
                        ${renderDiffRow("运镜", sOrig.camera || "—", op.camera, "保持")}
                        ${renderDiffRow("动作", sOrig.action || "—", op.action, "保持")}
                        ${renderDiffRow("✨特效", sOrig.vfx || "无特效与碰撞", op.vfx, "保持")}
                        ${op.reaction || hasRealFeedback(sOrig.reaction) ? renderDiffRow("💥反馈", sOrig.reaction || "无", op.reaction, "保持") : ""}
                        ${op.sfx ? renderDiffRow("🔊音效", sOrig.sfx || "—", op.sfx, "保持") : ""}
                        ${renderDiffRow("台词", sOrig.dialogue || "无", op.dialogue, "未改动")}
                      </div>
                    </div>`;
                  })
                  .join("")
              : view.splitShot?.shots?.length >= 2
              ? (() => {
                  const sp = view.splitShot;
                  const delta = sp.shots.length - 1;
                  return `<div style="margin-bottom:8px;padding:6px 8px;border-radius:6px;background:rgba(251,191,36,0.1);border:1px solid rgba(251,191,36,0.35);font-size:11.5px;color:#fde68a;">
                    ✂️ 拆镜说明：${escapeHtml(sp.reason || `原镜${sp.targetShotNo}拆为${sp.shots.length}镜`)}（拍板落盘时将自动顺延原镜${sp.targetShotNo + 1}及后续镜号 +${delta}，同步平移分镜图与批注索引，绝不串图）
                  </div>` +
                    sp.shots
                      .map((s, idx) => `<div style="margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid var(--border);">
                        <div style="font-size:11.5px;font-weight:600;color:#6ee7b7;margin-bottom:4px;">✂️ 新镜${sp.targetShotNo + idx} · ${escapeHtml(s.title || `拆镜${idx + 1}`)}（${Number(s.duration || 2.2).toFixed(1)}s）</div>
                        <div class="diff-table">
                          ${renderDiffRow("时长", idx === 0 ? `${orig.duration || "?"}s` : "（新增拆镜）", fmtD(s.duration), "保持")}
                          ${renderDiffRow("运镜", idx === 0 ? orig.camera || "—" : "—", s.camera, "保持")}
                          ${renderDiffRow("动作", idx === 0 ? orig.action || "—" : "—", s.action, "保持")}
                          ${renderDiffRow("✨特效", idx === 0 ? orig.vfx || "无特效与碰撞" : "—", s.vfx || "无特效与碰撞", "无特效与碰撞")}
                          ${s.reaction ? renderDiffRow("💥反馈", idx === 0 ? orig.reaction || "无" : "—", s.reaction, "无") : ""}
                          ${renderDiffRow("台词", idx === 0 ? orig.dialogue || "无" : "—", s.dialogue, "无对白")}
                        </div>
                      </div>`)
                      .join("");
                })()
              : Array.isArray(view.multiShotChanges) && view.multiShotChanges.length
              ? view.multiShotChanges
                  .map((ms) => {
                    const sOrig = (v?.shots || []).find((x) => Number(x.shotNo) === Number(ms.shotNo)) || {};
                    return `<div style="margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid var(--border);">
                      <div style="font-size:11.5px;font-weight:600;color:var(--accent-text);margin-bottom:4px;">🎞️ 联动修改 · 镜${ms.shotNo}</div>
                      <div class="diff-table">
                        ${renderDiffRow("时长", `${ms.origDuration ?? sOrig.duration ?? "?"}s`, ms.duration != null ? fmtD(ms.duration) : "", "保持")}
                        ${renderDiffRow("运镜", ms.origCamera || sOrig.camera || "—", ms.camera, "保持")}
                        ${renderDiffRow("动作", ms.origAction || sOrig.action || "—", ms.action, "保持")}
                        ${renderDiffRow("✨特效", ms.origVfx || sOrig.vfx || "无特效与碰撞", ms.vfx, "保持")}
                        ${ms.reaction || hasRealFeedback(sOrig.reaction) ? renderDiffRow("💥反馈", sOrig.reaction || "无", ms.reaction, "保持") : ""}
                        ${ms.sfx ? renderDiffRow("🔊音效", sOrig.sfx || "—", ms.sfx, "保持") : ""}
                        ${renderDiffRow("台词", ms.origDialogue || sOrig.dialogue || "无", ms.dialogue, "未改动")}
                      </div>
                    </div>`;
                  })
                  .join("")
              : `<div class="diff-table">
                  ${renderDiffRow("时长", ba.duration?.[0] || `${orig.duration || "?"}s`, ba.duration?.[1], "保持")}
                  ${renderDiffRow("运镜", ba.camera?.[0] || orig.camera || "—", ba.camera?.[1], "保持")}
                  ${renderDiffRow("动作", ba.action?.[0] || orig.action || "—", ba.action?.[1], "保持")}
                  ${renderDiffRow("✨特效", ba.vfx?.[0] || orig.vfx || "无特效与碰撞", ba.vfx?.[1], "保持")}
                  ${ba.reaction?.[1] || hasRealFeedback(orig.reaction) ? renderDiffRow("💥反馈", ba.reaction?.[0] || orig.reaction || "无", ba.reaction?.[1], "保持") : ""}
                  ${ba.env?.[1] ? renderDiffRow("🌿环境", ba.env?.[0] || orig.env || "—", ba.env?.[1], "保持") : ""}
                  ${ba.sfx?.[1] ? renderDiffRow("🔊音效", ba.sfx?.[0] || orig.sfx || "—", ba.sfx?.[1], "保持") : ""}
                  ${renderDiffRow("台词", ba.dialogue?.[0] || orig.dialogue || "无", ba.dialogue?.[1], "未改动")}
                </div>`
          }
          ${
            view.scriptPatch?.needed && view.scriptPatch?.after
              ? `<div style="margin-top:8px;padding:7px 9px;border-radius:6px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.35);">
                  <div style="font-size:11.5px;font-weight:600;color:#fcd34d;margin-bottom:4px;">📜 上游剧本同步微调（拍板时自动同步写入 ${escapeHtml(view.scriptPatch.scriptFileName || "02_拆段大纲")}）</div>
                  <div style="font-size:11.5px;color:#e5e7eb;white-space:pre-wrap;">${escapeHtml(view.scriptPatch.after)}</div>
                </div>`
              : ""
          }
        </div>
      </div>`;
    };

    const activeView = getActiveVariantView(ann);
    rightHtml = buildPlanPaneHtml(activeView, { showVariantBar: Boolean(variants) });
    if (variants) {
      pkLeftHtml = buildPlanPaneHtml(getActiveVariantView(ann, 0), { pkSlotIdx: 0 });
      pkRightHtml = buildPlanPaneHtml(getActiveVariantView(ann, 1), { pkSlotIdx: 1 });
    }
  }

  if (state.compareMode === "left") body.innerHTML = leftHtml;
  else if (state.compareMode === "right") body.innerHTML = rightHtml;
  else if (state.compareMode === "ab_pk" && variants) body.innerHTML = pkLeftHtml + pkRightHtml;
  else body.innerHTML = leftHtml + rightHtml;

  // Bind A/B variant picker pills inside compare modal
  body.querySelectorAll("[data-pick-variant]").forEach((btn) => {
    btn.onclick = () => {
      if (!ann.aiResponse) return;
      ann.aiResponse.selectedVariantIdx = Number(btn.dataset.pickVariant) || 0;
      scheduleSave();
      renderCompareModal();
    };
  });

  // Dynamically label Approve / Keep-Unchanged buttons
  const isApproved = ai?.status === "approved";
  const isAutoApplied = isApproved && Boolean(ai?.autoApplied);
  const isReverted = ai?.status === "reverted";
  const undoBtn = $("cmpUndoApproveBtn");
  const rejBtn = $("cmpRejectBtn");
  const appBtn = $("cmpApproveBtn");
  if (undoBtn) {
    const showKeepOrUndo = Boolean(ai) && !isReverted;
    undoBtn.classList.toggle("hidden", !showKeepOrUndo);
    undoBtn.disabled = false;
    undoBtn.textContent = isAutoApplied
      ? "↩ 不满意 · 改回原版"
      : isApproved
      ? ai?.dismissedAsMerged
        ? "↩ 撤销已合并"
        : "↩ 撤销·改回不变"
      : "保持不变";
    undoBtn.title = isAutoApplied
      ? "不满意 AI 自动修改：1 秒将本镜恢复为改前原版并同步磁盘与墨鱼丸"
      : isApproved
      ? "撤销本次拍板，把本镜分镜与台词恢复为改前原版，并标为「不变」"
      : "放弃 AI 改法，保持原版不变（不再算待验）";
  }
  if (rejBtn) {
    rejBtn.classList.toggle("hidden", isApproved);
  }
  if (appBtn) {
    const activeView = getActiveVariantView(ann);
    const switchedApprovedVariant =
      isApproved &&
      Boolean(variants) &&
      Number(ann.aiResponse?.selectedVariantIdx ?? 0) !== Number(ann.aiResponse?.approvedVariantIdx ?? 0);
    if (isAutoApplied && !switchedApprovedVariant) {
      appBtn.disabled = false;
      appBtn.innerHTML = `<svg class="ic ic-xs"><use href="#ic-check"/></svg> 确认满意（转绿）`;
    } else if (isApproved && !switchedApprovedVariant) {
      appBtn.disabled = true;
      appBtn.innerHTML = `<svg class="ic ic-xs"><use href="#ic-check"/></svg> 已拍板定稿`;
    } else {
      appBtn.disabled = false;
      const lbl = variants && activeView?._variantLabel
        ? `${switchedApprovedVariant || isReverted ? "改拍" : "拍板"}【${activeView._variantLabel}】`
        : isReverted
        ? "重新拍板定稿"
        : "懂了，拍板定稿";
      appBtn.innerHTML = `<svg class="ic ic-xs"><use href="#ic-check"/></svg> ${escapeHtml(lbl)}`;
    }
  }

  $("cmpAdoptImgBtn").classList.toggle("hidden", !(ai?.previewImageUrl && ann.shotNo));
  $("cmpDemoBtn").classList.toggle("hidden", Boolean(ai));
  $("cmpRejectNoteInput").classList.add("hidden");
  $("cmpRejectNoteInput").value = "";
}

function previewDemoRightButton() {
  const ann = (state.draft?.annotations || []).find((a) => a.id === state.activeCompareAnnId);
  if (!ann) return;
  const orig = ann.origSnapshot || {};
  ann.aiResponse = {
    status: "proposed",
    isDemo: true,
    understoodIntent: `（示例演示）理解你希望强化镜${ann.shotNo || 1}的情绪张力与韩剧克制呼吸感，不抢节奏、把戏眼落在眼神微表情上。`,
    visualDiagnosis: ann.frameUrl ? "（示例）已核验你画的三色标注：红笔标出了重点问题区，绿框保留区域原样锁定。" : "（示例）已结合本镜文本与时间线节奏参数完成诊断。",
    howToRealize: `将本镜时长微调为 ${(Number(orig.duration || 2.5) + 0.8).toFixed(1)}s，景别改用 85mm 缓慢推近眼部特写，开口前留 0.8s 呼吸停顿，切点对齐附近节拍。`,
    avoided: "绝不压黑画面、不做碎剪 MV、严格保留你锁定的其他镜头。",
    scriptImpact: ann.scriptScope === "storyboard_only" ? "none" : "micro",
    beforeAfter: {
      duration: [`${orig.duration || 2.5}s`, `${(Number(orig.duration || 2.5) + 0.8).toFixed(1)}s`],
      camera: [orig.camera || "原运镜", "85mm 柔和侧近景极缓慢推进 ⇒ 焦点锁定眼神微光"],
      action: [orig.action || "原动作", `${(orig.action || "").slice(0, 36)}（新增：开口前 0.8s 克制停顿与眼神微抬）`],
      dialogue: [orig.dialogue || "无对白", ann.scriptScope === "storyboard_only" ? "（一字未动）" : orig.dialogue || "无对白"],
    },
  };
  state.compareMode = "both";
  renderCompareModal();
  showToast("👀 这是右按钮可视化样式示例（不会污染正式回执，关闭后可删或等待真实 AI 回写）");
}

function playAfterRhythmFromModal() {
  const ann = (state.draft?.annotations || []).find((a) => a.id === state.activeCompareAnnId);
  const v = getCurrentVideo();
  if (!ann || !v) return;
  // v2.4.9: 统一走审片式快播（剧本重写 / 新段 / 多镜 / 单镜前后连播全支持，A/B 一键切换）
  if (openQuickScreeningForAnn(ann)) return;
  const ai = getActiveVariantView(ann);
  if (ai?.splitShot?.shots?.length >= 2) {
    playNeighborSequenceFromModal(true);
    return;
  }
  const durStr = ai?.beforeAfter?.duration?.[1] || "";
  const dur = parseFloat(durStr) || Number(ai?.proposedChanges?.duration) || ann.origSnapshot?.duration || 2.8;
  const dlg = ai?.beforeAfter?.dialogue?.[1] || ai?.proposedChanges?.dialogue;
  const shots = getEffectiveShots(v);
  const s = shots.find((x) => x.shotNo === ann.shotNo) || shots[state.reelShotIdx];
  const vTag = ai?._variantLabel ? `【${ai._variantLabel}】` : "";
  showToast(`▶ 试播${vTag}（${dur.toFixed(1)}s）…`);
  if (s) {
    const prevTts = $("reelTtsChk").checked;
    $("reelTtsChk").checked = true;
    speakShotDialogue(s, dlg && !dlg.includes("未动") ? dlg : s.dialogue);
    syncBgmPlay(s.startSec || 0);
    clearTimeout(state.compareDemoTimer);
    state.compareDemoTimer = setTimeout(() => {
      pauseBgm();
      $("reelTtsChk").checked = prevTts;
    }, dur * 1000);
  }
}

function playNeighborSequenceFromModal(onlySplit = false) {
  const ann = (state.draft?.annotations || []).find((a) => a.id === state.activeCompareAnnId);
  const v = getCurrentVideo();
  if (!ann || !v) return;
  const ai = getActiveVariantView(ann) || {};
  const shots = getEffectiveShots(v) || [];
  const targetNo = Number(ai?.splitShot?.targetShotNo || ann.shotNo || shots[state.reelShotIdx]?.shotNo || 1);
  const idx = shots.findIndex((x) => Number(x.shotNo) === targetNo);
  const prevS = !onlySplit && idx > 0 ? shots[idx - 1] : null;
  const nextS = !onlySplit && idx >= 0 && idx < shots.length - 1 ? shots[idx + 1] : null;
  const curS = shots[idx] || shots[state.reelShotIdx] || { shotNo: targetNo, duration: 3.0, dialogue: "无对白", startSec: 0 };

  const queue = [];
  if (prevS) queue.push({ label: `前镜·镜${prevS.shotNo}`, shot: prevS, duration: Number(prevS.duration) || 2.5, dialogue: prevS.dialogue });
  if (ai?.splitShot?.shots?.length >= 2) {
    ai.splitShot.shots.forEach((sp, i) => {
      queue.push({
        label: `新镜${targetNo + i}`,
        shot: { ...curS, shotNo: targetNo + i, dialogue: sp.dialogue || "无对白" },
        duration: Number(sp.duration) || 2.2,
        dialogue: sp.dialogue || "无对白",
      });
    });
  } else {
    const dur = parseFloat(ai?.beforeAfter?.duration?.[1] || "") || Number(curS.duration) || 2.8;
    const dlg = ai?.beforeAfter?.dialogue?.[1];
    queue.push({
      label: `改后·镜${targetNo}`,
      shot: curS,
      duration: dur,
      dialogue: dlg && !dlg.includes("未动") ? dlg : curS.dialogue,
    });
  }
  if (nextS) queue.push({ label: `后镜·镜${nextS.shotNo}`, shot: nextS, duration: Number(nextS.duration) || 2.5, dialogue: nextS.dialogue });

  clearTimeout(state.compareDemoTimer);
  const demoSeq = ++state.compareDemoSeq;
  const prevTts = $("reelTtsChk").checked;
  $("reelTtsChk").checked = true;
  if (prevS || curS) syncBgmPlay((prevS || curS).startSec || 0);

  const waitMs = (ms) =>
    new Promise((resolve) => {
      state.compareDemoTimer = setTimeout(resolve, ms);
    });

  let step = 0;
  const playNext = async () => {
    if (demoSeq !== state.compareDemoSeq) return;
    if (step >= queue.length) {
      pauseBgm();
      $("reelTtsChk").checked = prevTts;
      showToast("🎧 邻镜连播试听完成");
      return;
    }
    const item = queue[step++];
    // Prefetch next item in queue so transitions stay gapless
    const nextItem = queue[step];
    if (nextItem && state.ttsAvailable) {
      const nextReq = buildTtsRequestForShot(nextItem.shot, nextItem.dialogue);
      if (nextReq && !state.ttsUrlCache[ttsCacheKey(nextReq)]) getOrSynthesizeTtsUrl(nextReq);
    }
    const isSilent = !item.dialogue || /^(无|无对白|（无对白）|\(无对白\))$/.test(String(item.dialogue).trim());
    const rate = Math.max(0.5, Number(state.playbackRate) || 1.0);
    const nominalMs = Math.max(800, (item.duration * 1000) / rate);
    showToast(`🎧 ${item.label}（${item.duration.toFixed(1)}s）${isSilent ? " · 无对白留白" : ""}`);
    if (isSilent) {
      await waitMs(nominalMs);
    } else {
      const handle = await speakShotDialogue(item.shot, item.dialogue);
      if (demoSeq !== state.compareDemoSeq) return;
      const startedAt = performance.now();
      await Promise.all([waitMs(nominalMs), handle.done]);
      if (demoSeq !== state.compareDemoSeq) return;
      const elapsed = performance.now() - startedAt;
      if (handle.played && elapsed > nominalMs + 120) {
        const overSec = (((elapsed - nominalMs) * rate) / 1000).toFixed(1);
        showToast(`⚠️ ${item.label} 台词超标称时长 +${overSec}s（已读完）`);
        await waitMs(Math.round(160 / rate));
      }
    }
    if (demoSeq === state.compareDemoSeq) playNext();
  };
  playNext();
}

function queueSegmentRhythmReview() {
  const v = getCurrentVideo();
  if (!v || !state.draft) return showToast("请先选择一个段落");
  const shots = getEffectiveShots(v) || [];
  const total = Number(getEffectiveTotalDuration(v) || 0);
  const shotBrief = shots.map((s) => `镜${s.shotNo}(${Number(s.duration).toFixed(1)}s${s.isSilent ? ",无对白" : ""})`).join(" + ");
  const over45 = total > 45;
  const note = over45
    ? `【整段节奏终审＋超长切段建议】当前「${v.title}」共 ${shots.length} 镜、自然总长 ${total.toFixed(1)}s（${shotBrief}），已超过 45s 弹性上限。请以院线剪辑导演视角：1）先审视每镜戏剧重音与情绪留白（严禁机械平均！）；2）给出建议在哪个自然气口切一刀分为两段，以及每镜最终整数收口秒数。`
    : `【整段节奏终审】当前「${v.title}」共 ${shots.length} 镜、自然总长 ${total.toFixed(1)}s（${shotBrief}）。本段所有镜头的戏已定稿，请以院线剪辑导演视角统审整段快慢节奏、情绪重音与呼吸留白——严禁机械平均！请明确指出哪镜是高光/悬疑留白绝不能压、哪镜可微调收紧，并用 multiShotChanges 给出最终整数秒节奏方案与每镜理由。`;
  const ann = {
    id: `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    videoId: v.id,
    shotNo: null,
    shotNos: [],
    targetLabel: `🎬 ${v.title} · 整段节奏终审`,
    track: "导演口述",
    wantTwoVariants: true,
    timeSec: 0,
    timeLabel: `00:00.0`,
    note,
    createdAt: new Date().toISOString(),
    aiStatus: "pending",
  };
  state.draft.annotations = state.draft.annotations || [];
  state.draft.annotations.push(ann);
  scheduleSave();
  if (!state.rightPanelOpen) {
    state.rightPanelOpen = true;
    applyPanelVisibility();
  }
  renderAll();
  window.directorChatPanel?.render?.();
  showToast(`🎬 已生成「${v.title}」节奏终审指令，点右侧「🚀 让 AI 开始改」即可执行`);
}

// ==========================================================================
// AI Live Status Polling (Spinning Progress -> Auto Light-up Right Button!)
// ==========================================================================
async function checkAiStatusOnce(opts = {}) {
  if (!state.currentDramaId) return;
  try {
    let nextStatus = opts?.pushedStatus || null;
    if (!nextStatus) {
      const res = await reviewApi.getAiStatus(state.currentDramaId);
      if (!res.ok) return;
      nextStatus = res.status || { state: "idle" };
    }
    const prev = state.aiStatus?.state;
    const prevUpdated = state.aiStatus?.updatedAt || "";
    state.aiStatus = nextStatus;
    renderAiLivePill();
    const isBusy = (s) => s === "queued" || s === "processing" || s === "running";
    const doneKey = `${state.currentDramaId}:${opts?.pushedDraftRev || state.aiStatus.updatedAt || ""}`;
    const alreadyHandled = doneKey && state._lastHandledAiDoneKey === doneKey;
    if (isBusy(state.aiStatus.state)) {
      startAiPolling();
    } else if (
      !alreadyHandled &&
      state.aiStatus.state === "done" &&
      (opts?.forceReload || isBusy(prev) || (state.aiStatus.updatedAt && state.aiStatus.updatedAt !== prevUpdated))
    ) {
      state._lastHandledAiDoneKey = doneKey;
      stopAiPolling();
      if (state.saveTimer) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      // Auto reload draft to pick up newly pushed aiResponse & multiShotChanges!
      const fresh = await reviewApi.loadDrama(state.currentDramaId);
      if (fresh.drama) state.drama = fresh.drama;
      state.draft = fresh.draft;
      renderAll();
      if (!$("compareAnnModal").classList.contains("hidden")) renderCompareModal();
      const targetIds = new Set(state.aiStatus?.targetAnnIds || []);
      const allAnns = state.draft?.annotations || [];
      const firstHit =
        allAnns.find((a) => targetIds.has(a.id) && a.aiResponse?.status === "proposed") ||
        [...allAnns].reverse().find((a) => a.aiResponse?.status === "proposed");
      const hitVid = firstHit ? (state.drama?.videos || []).find((x) => x.id === firstHit.videoId) : null;
      if (firstHit) {
        showToast(`🤖 AI 已回填「${hitVid?.title || "本集"}」新方案！`, {
          label: "👉 立刻跳去看方案",
          durationMs: 11000,
          onClick: () => {
            if (state.activePage !== "edit") switchPage("edit");
            if (!state.rightPanelOpen) {
              state.rightPanelOpen = true;
              applyPanelVisibility();
            }
            if (firstHit.videoId && firstHit.videoId !== state.currentVideoId) {
              selectSegment(firstHit.videoId);
            }
            if (firstHit.shotNo) {
              const curV = getCurrentVideo();
              const idx = (getEffectiveShots(curV) || []).findIndex((x) => Number(x.shotNo) === Number(firstHit.shotNo));
              if (idx >= 0) jumpToShotIndex(idx);
            }
          },
        });
      } else {
        showToast("🤖 AI 已回填方案到右侧聊天窗！可直接点「🔀 原/新版对比」或「✅ 拍板」");
      }
    }
  } catch {}
}

function renderAiLivePill() {
  const pill = $("aiLivePill");
  const st = state.aiStatus?.state || "idle";
  if (st === "idle") {
    pill.classList.add("hidden");
    return;
  }
  pill.classList.remove("hidden");
  pill.classList.toggle("done", st === "done");
  const convTitle = state.aiStatus?.conversationTitle || "";
  const shortWin = convTitle ? convTitle.replace(/^✂️精审\s*·\s*/, "").slice(0, 22) : "";
  const winTag = shortWin ? `[${shortWin}] ` : "";
  pill.title = convTitle
    ? `当前处理窗口：${convTitle}\nID: ${state.aiStatus?.conversationId || ""}\n点击唤起 Antigravity 查看此专窗`
    : "点击查看当前 AI 处理状态";
  $("aiLiveText").textContent =
    st === "done"
      ? `✅ ${winTag}AI 已回填方案（点右侧对比）`
      : `${winTag}${state.aiStatus.stage || "AI 处理中…"}`;
}

function startAiPolling() {
  if (state.aiPollTimer) return;
  state.aiPollTimer = setInterval(checkAiStatusOnce, 2500);
}

function stopAiPolling() {
  if (state.aiPollTimer) clearInterval(state.aiPollTimer);
  state.aiPollTimer = null;
}

async function submitToAiAndExport(opts = {}) {
  if (!state.currentDramaId) return;
  const autoDispatch = opts?.autoDispatch !== false;
  if (window.DirectorChat?.flushPendingDraft) {
    await window.DirectorChat.flushPendingDraft();
  }
  await reviewApi.saveDraft(state.currentDramaId, state.draft);
  const res = await reviewApi.exportPack(state.currentDramaId, state.currentDocName, true, autoDispatch);
  if (!res.ok) return showToast(res.error || "提交失败");
  // Reload draft so processing badges show immediately
  const fresh = await reviewApi.loadDrama(state.currentDramaId);
  state.draft = fresh.draft;
  state.aiStatus = res.aiStatus || { state: "queued", stage: "已提交，等待 Antigravity 接手…" };
  renderAll();
  renderAiLivePill();
  startAiPolling();

  $("exportPromptInput").value = res.triggerPrompt;
  $("exportMdPreview").textContent = res.markdownPreview;

  if (res.dispatched) {
    showToast(
      `🚀 已内嵌切片直发专窗「${res.conversationTitle || "精审专窗"}」！你可直接切去下一段继续看，改完会弹窗一键带你回来`,
      { durationMs: 5500 }
    );
    return;
  }

  $("exportModal").classList.remove("hidden");
  try {
    await navigator.clipboard.writeText(res.triggerPrompt);
    showToast(
      autoDispatch && res.dispatchError
        ? `⚠️ 直连暂不可用（${res.dispatchError}），已自动复制指令，切回对话 Cmd+V 即可`
        : "📋 已打包并复制指令！切回对话 Cmd+V 发送即可"
    );
  } catch {}
}

async function runEpisodePostAudit() {
  if (!state.currentDramaId) return showToast("请先选择剧目与分集");
  const btn = $("episodePostAuditBtn");
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = "<span>发单中…</span>";
  }
  try {
    if (window.DirectorChat?.flushPendingDraft) {
      await window.DirectorChat.flushPendingDraft();
    }
    await reviewApi.saveDraft(state.currentDramaId, state.draft);
    const res = await reviewApi.episodePostAudit(state.currentDramaId, state.currentDocName, true);
    if (!res.ok) return showToast(res.error || "发起整集总检失败");

    state.aiStatus = res.aiStatus || { state: "running", stage: "✅ 整集改后总检已发起…" };
    renderSegmentBar();
    renderAiLivePill();
    startAiPolling();

    $("exportPromptInput").value = res.triggerPrompt || "";
    $("exportMdPreview").textContent = res.markdownPreview || "";

    const cliHint = res.cliSummary ? `${res.cliSummary}` : "";
    const preHint = res.preScanCount > 0 ? `预扫 ${res.preScanCount} 项预警` : "预扫 0 异常";
    const summaryParen = `（${[cliHint, preHint].filter(Boolean).join(" · ")}）`;
    if (res.dispatched) {
      showToast(
        `✅ 已直发专窗「${res.conversationTitle || "整集总检"}」审查+可选升级${summaryParen}！结果将自动回写为 🔴必改 / ✨可选升级 待验卡`,
        { durationMs: 7000 }
      );
      return;
    }

    $("exportModal").classList.remove("hidden");
    try {
      await navigator.clipboard.writeText(res.triggerPrompt || "");
      showToast(
        res.dispatchError
          ? `⚠️ 直连暂不可用（${res.dispatchError}），总检指令已复制${summaryParen}，切回对话 Cmd+V 即可`
          : `📋 整集总检包已打包并复制指令${summaryParen}！切回对话 Cmd+V 发送即可`
      );
    } catch {}
  } finally {
    if (btn) {
      btn.disabled = false;
    }
    renderEpisodeAuditChrome();
  }
}

// ==========================================================================
// Other DaVinci Rooms: Media / Script&Board / Compare / Deliver
// ==========================================================================
async function renderMediaPage() {
  const v = getCurrentVideo();
  $("mediaSegLabel").textContent = v ? `绑定目标：${v.title}` : "未选段";

  // Moyuwan storyboard pool
  const pool = state.drama?.moyuwanStoryboardPool || [];
  $("mediaMoyuwanBoardsGrid").innerHTML = pool.length
    ? pool
        .map(
          (b, i) => `<div class="board-pool-card" data-pidx="${i}">
            <img src="${escapeHtml(b.url)}" alt="" />
            <div class="board-pool-cap">
              <span>分镜图 #${i + 1}</span>
              <span class="btn btn-xs btn-accent">绑到本段</span>
            </div>
          </div>`
        )
        .join("")
    : `<div class="muted-note">未扫描到墨鱼丸分镜图，可从左侧上传</div>`;
  $("mediaMoyuwanBoardsGrid").querySelectorAll(".board-pool-card").forEach((c) => {
    c.onclick = () => bindMoyuwanPoolBoard(pool[Number(c.dataset.pidx)]);
  });

  // Assets wall
  const assets = v?.boundAssets || [];
  $("mediaAssetCount").textContent = `${assets.length} 项`;
  $("mediaAssetsGrid").innerHTML = assets.length
    ? assets
        .map(
          (a, i) => `<div class="asset-wall-card" data-aidx="${i}">
            ${a.imageUrl ? `<img src="${escapeHtml(a.imageUrl)}" alt="" />` : `<div style="height:86px;display:flex;align-items:center;justify-content:center;color:#687082;">无图</div>`}
            <div class="asset-wall-name">${escapeHtml(a.name)}</div>
          </div>`
        )
        .join("")
    : `<div class="muted-note">本段暂无绑定资产</div>`;
  $("mediaAssetsGrid").querySelectorAll(".asset-wall-card").forEach((c) => {
    c.onclick = () => openAssetLightbox(assets[Number(c.dataset.aidx)]);
  });

  await refreshRecentFilesInto($("mediaRecentList"), state.recentFilter);
}

async function refreshRecentFilesInto(container, filter = "all") {
  const res = await reviewApi.listRecentFiles();
  state.recentItems = res.items || [];
  const filtered = filter === "all" ? state.recentItems : state.recentItems.filter((x) => x.kind === filter);
  if (!filtered.length) {
    container.innerHTML = `<div class="muted-note">下载/桌面暂无匹配文件</div>`;
    return;
  }
  container.innerHTML = filtered
    .map((item) => {
      const icon = item.kind === "video" ? "🎬" : item.kind === "audio" ? "🎵" : "🖼️";
      const mb = (item.bytes / 1024 / 1024).toFixed(1);
      return `<div class="recent-item">
        <div class="recent-info">
          <div class="recent-name">${icon} ${escapeHtml(item.name)}</div>
          <div class="recent-meta">${item.sourceDir} · ${mb}MB</div>
        </div>
        <div class="recent-actions">
          ${item.kind === "video" ? `<button class="btn btn-xs btn-accent r-imp" data-tk="${item.token}" data-tgt="video">→ 成片</button><button class="btn btn-xs btn-ghost r-imp" data-tk="${item.token}" data-tgt="reference">→ 参考</button>` : ""}
          ${item.kind === "image" ? `<button class="btn btn-xs btn-accent r-imp" data-tk="${item.token}" data-tgt="storyboard">→ 分镜图</button><button class="btn btn-xs btn-ghost r-imp" data-tk="${item.token}" data-tgt="reference">→ 参考</button>` : ""}
          ${item.kind === "audio" ? `<button class="btn btn-xs btn-accent r-imp" data-tk="${item.token}" data-tgt="audio">→ 放音乐</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
  container.querySelectorAll(".r-imp").forEach((btn) => {
    btn.onclick = () => importRecentToken(btn.dataset.tk, btn.dataset.tgt);
  });
}

async function importRecentToken(token, target) {
  const v = getCurrentVideo();
  if (!v) return;
  const res = await reviewApi.importRecent({ token, target, dramaId: state.currentDramaId, videoId: v.id });
  if (!res.ok) return showToast(res.error || "导入失败");
  const segSt = getSegState(v.id);
  if (target === "video") {
    segSt.uploadedVideos.unshift(res.file);
    segSt.selectedVideoUrl = res.file.url;
    state.stageMode = "video";
  } else if (target === "storyboard") {
    segSt.storyboardImages.unshift(res.file);
    state.stageMode = "reel";
  } else if (target === "reference") {
    state.draft.referenceLibrary.unshift(res.ref);
    segSt.activeRefId = res.ref.id;
  } else if (target === "audio") {
    segSt.bgm = { ...segSt.bgm, ...res.audio, beats: segSt.bgm?.beats || [] };
  }
  scheduleSave();
  renderCurrentSegment();
  renderSegmentBar();
  $("recentFilesModal").classList.add("hidden");
  showToast("✅ 导入成功");
}

function bindMoyuwanPoolBoard(boardObj) {
  const v = getCurrentVideo();
  if (!v || !boardObj) return;
  const segSt = getSegState(v.id);
  segSt.storyboardImages = [{ id: boardObj.id, name: boardObj.name || "墨鱼丸分镜图", url: boardObj.url, absPath: boardObj.absPath }];
  state.stageMode = "reel";
  scheduleSave();
  $("moyuwanBoardsModal").classList.add("hidden");
  switchPage("edit");
  renderCurrentSegment();
  showToast("✅ 已绑定分镜图并自动切镜为动态分镜稿！");
}

function renderEpisodeOverviewPane(v) {
  const pane = $("sbOverviewPane");
  if (!pane) return;
  const docVids = getDocVideos();
  const ov = v?.scriptOverview || getEpisodeOverviewForDoc(docVids);
  if (!ov) {
    pane.innerHTML = `<div class="sb-ov-card"><div class="muted-note">本集尚未生成「大纲与人物任务清单」（可在 02_拆段大纲/ 补齐后自动呈现）。</div></div>`;
    return;
  }
  const filterChar = state.sbFilterChar || "";
  const chars = ov.characters || [];
  const rows = ov.outlineRows || [];
  const hitSegSet = new Set();
  if (filterChar) {
    const cObj = chars.find((c) => c.name === filterChar);
    if (cObj?.segNums?.length) cObj.segNums.forEach((n) => hitSegSet.add(Number(n)));
    docVids.forEach((dv) => {
      if (matchCharInText(filterChar, dv.script?.text || "") || matchCharInText(filterChar, dv.outerMeta?.characters || "")) {
        hitSegSet.add(Number(dv.segNum));
      }
    });
  }

  pane.innerHTML = `
    <div class="sb-ov-card">
      <div class="sb-ov-title">
        <span>📋 ${escapeHtml(ov.title || v?.docName || "本集剧情总纲")}</span>
        <span class="muted-xs">${escapeHtml([ov.novelRange, ov.scale].filter(Boolean).join(" ｜ "))}</span>
      </div>
      ${
        ov.oneLiner || ov.openingHook || ov.endingHook
          ? `<div class="sb-ov-hero">
              ${ov.oneLiner ? `<div class="sb-ov-hero-item"><strong>🎯 一句话主线</strong>${escapeHtml(ov.oneLiner)}</div>` : ""}
              ${ov.openingHook ? `<div class="sb-ov-hero-item"><strong>🔥 开篇钩子</strong>${escapeHtml(ov.openingHook)}</div>` : ""}
              ${ov.endingHook ? `<div class="sb-ov-hero-item"><strong>🪝 集尾大钩子</strong>${escapeHtml(ov.endingHook)}</div>` : ""}
            </div>`
          : ""
      }
      <div class="sb-ov-outline-list">
        ${
          rows.length
            ? rows
                .map((r) => {
                  const isCur = Number(v?.segNum) === Number(r.segNum);
                  const isHit = filterChar && hitSegSet.has(Number(r.segNum));
                  return `<div class="sb-ov-row ${isCur ? "is-active" : ""} ${isHit ? "is-char-hit" : ""}" data-ov-jump-seg="${r.segNum}" title="点击直接跳进第${String(r.segNum).padStart(2, "0")}段剧本">
                    <div><strong style="color:#93c5fd;">第${String(r.segNum).padStart(2, "0")}段</strong> <span class="muted-xs">${escapeHtml(r.duration)}</span></div>
                    <div class="muted-xs" style="color:#cbd5e1;">${escapeHtml(r.scene)}</div>
                    <div style="color:#e5e7eb;line-height:1.5;">${escapeHtml(r.summary)}${r.hook ? `<div class="muted-xs" style="margin-top:2px;">↳ 衔接：${escapeHtml(r.hook)}</div>` : ""}</div>
                    <button type="button" class="btn btn-xs btn-ghost">看剧本 →</button>
                  </div>`;
                })
                .join("")
            : `<div class="muted-note">暂无逐段节拍表</div>`
        }
      </div>
    </div>

    <div class="sb-ov-card">
      <div class="sb-ov-title">
        <span>👥 本集人物与任务清单（谁是谁 / 什么关系 / 本集要做什么事）</span>
        <span class="muted-xs">点击任意角色，可高亮其出场段落与全集戏份</span>
      </div>
      ${
        chars.length
          ? `<div class="sb-char-strip">
              <span class="sb-char-pill ${!filterChar ? "active" : ""}" data-ov-char="">全部角色 (${chars.length})</span>
              ${chars.map((c) => `<span class="sb-char-pill ${filterChar === c.name ? "active" : ""}" data-ov-char="${escapeHtml(c.name)}">${escapeHtml(c.name)}</span>`).join("")}
            </div>
            <div class="sb-char-grid">
              ${chars
                .map((c) => {
                  const active = filterChar === c.name;
                  return `<div class="sb-char-card ${active ? "active" : ""}">
                    <div class="sb-char-card-hd">
                      <span class="sb-char-name">${escapeHtml(c.name)}</span>
                      <span class="sb-char-role">${escapeHtml(c.role || "出场角色")}</span>
                    </div>
                    ${c.relation ? `<div><span class="muted-xs">🔗 关系：</span>${escapeHtml(c.relation)}</div>` : ""}
                    ${c.mission ? `<div><span class="muted-xs">🎯 本集要做什么：</span>${escapeHtml(c.mission)}</div>` : ""}
                    ${c.outcome ? `<div><span class="muted-xs">🏁 本集变化/结局：</span>${escapeHtml(c.outcome)}</div>` : ""}
                    <div class="sb-char-segs">
                      ${(c.segNums || []).map((sn) => `<button type="button" class="sb-seg-jump" data-ov-jump-seg="${sn}">第${String(sn).padStart(2, "0")}段</button>`).join("")}
                      <button type="button" class="btn btn-xs btn-ghost" style="margin-left:auto;" data-ov-follow-char="${escapeHtml(c.name)}">🔍 高亮TA的全集戏份</button>
                    </div>
                  </div>`;
                })
                .join("")}
            </div>`
          : `<div class="muted-note">暂未解析到本集人物任务清单</div>`
      }
    </div>
  `;

  pane.querySelectorAll("[data-ov-char]").forEach((el) => {
    el.onclick = () => {
      state.sbFilterChar = el.dataset.ovChar || "";
      renderEpisodeOverviewPane(v);
    };
  });
  pane.querySelectorAll("[data-ov-follow-char]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      state.sbFilterChar = btn.dataset.ovFollowChar || "";
      state.sbViewMode = "script";
      state.sbScriptScope = "full";
      renderScriptBoardPage();
      showToast(`🔍 已按「${state.sbFilterChar}」视角高亮全集戏份`);
    };
  });
  pane.querySelectorAll("[data-ov-jump-seg]").forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      const targetSegNum = Number(el.dataset.ovJumpSeg);
      const hitV = docVids.find((x) => Number(x.segNum) === targetSegNum);
      if (hitV) {
        selectSegment(hitV.id);
        state.sbViewMode = "script";
        state.sbScriptScope = "seg";
        renderScriptBoardPage();
      }
    };
  });
}

function renderFullEpisodeScriptInto(container, activeV) {
  const docVids = getDocVideos();
  const ov = activeV?.scriptOverview || getEpisodeOverviewForDoc(docVids);
  const chars = ov?.characters || [];
  const filterChar = state.sbFilterChar || "";

  const charBarHtml = chars.length
    ? `<div class="sb-char-strip" style="position:sticky;top:0;z-index:2;background:var(--bg-panel,#111827);padding:6px 0 8px;border-bottom:1px solid var(--border);margin-bottom:12px;">
        <span class="muted-xs">👥 角色视角高亮：</span>
        <span class="sb-char-pill ${!filterChar ? "active" : ""}" data-full-char="">全部角色</span>
        ${chars.map((c) => `<span class="sb-char-pill ${filterChar === c.name ? "active" : ""}" data-full-char="${escapeHtml(c.name)}" title="${escapeHtml(c.mission || c.role)}">${escapeHtml(c.name)}</span>`).join("")}
      </div>`
    : "";

  const activeCharObj = filterChar ? chars.find((c) => c.name === filterChar) : null;
  const charFocusHtml = activeCharObj
    ? buildCharFocusBoxHtml(activeCharObj, docVids, { inModal: false, showOnlyToggle: true })
    : "";

  const cardsHtml = docVids
    .map((dv) => {
      const segOutline = ov?.outlineRows?.find((r) => Number(r.segNum) === Number(dv.segNum)) || null;
      const body = dv.script?.text || "";
      const hasChar =
        !filterChar ||
        matchCharInText(filterChar, body) ||
        matchCharInText(filterChar, dv.outerMeta?.characters || "") ||
        Boolean(chars.find((c) => c.name === filterChar && (c.segNums || []).includes(Number(dv.segNum))));
      if (filterChar && state.sbCharOnlyMode && !hasChar) return "";
      const isCur = activeV && dv.id === activeV.id;
      const segSt = getSegState(dv.id);
      const paragraphs = body.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean);
      const bodyHtml = paragraphs.length
        ? paragraphs
            .map((p) => {
              const isDlg = /[「“"].+[」”"]/.test(p) || /^[^：:]{1,14}[（(][^）)]+[）)][：:]/.test(p);
              const hlCls = filterChar && matchCharInText(filterChar, p) ? " is-char-hl" : "";
              return isDlg
                ? `<div class="script-dialogue-box${hlCls}" data-full-seg-id="${escapeHtml(dv.id)}" data-dlg="${escapeHtml(p)}" title="点击锁定本段并带入台词至右侧导演聊天框">${escapeHtml(p)}</div>`
                : `<div class="script-line${hlCls}">${escapeHtml(p)}</div>`;
            })
            .join("")
        : `<div class="muted-xs">${escapeHtml(segOutline?.summary || "本段暂无正文剧本")}</div>`;
      return `<div class="sb-full-seg-card ${isCur ? "is-current" : ""} ${!hasChar ? "is-dimmed" : ""}" data-full-card="${escapeHtml(dv.id)}">
        <div class="sb-full-seg-hd">
          <div>
            <strong style="color:#93c5fd;">${escapeHtml(dv.script?.heading || dv.title)}</strong>
            <span class="muted-xs" style="margin-left:6px;">${dv.duration || 0}s · ${(dv.shots || []).length}镜${segOutline?.scene ? ` ｜ ${escapeHtml(segOutline.scene)}` : ""}</span>
            ${segSt?.scriptUpdatedAhead ? `<span class="dc-safe-badge" style="margin-left:6px;background:rgba(245,158,11,0.2);color:#fcd34d;">⚠️ 剧本已改</span>` : ""}
          </div>
          <div style="display:flex;gap:5px;">
            <button type="button" class="btn btn-xs btn-ghost" data-full-talk="${escapeHtml(dv.id)}">🎤 改这段</button>
            <button type="button" class="btn btn-xs btn-ghost" data-full-edit="${escapeHtml(dv.id)}">✏️ 编辑</button>
          </div>
        </div>
        <div class="sb-full-seg-body">${bodyHtml}</div>
      </div>`;
    })
    .join("");

  container.innerHTML = charBarHtml + charFocusHtml + cardsHtml;

  if (activeCharObj) {
    const fRoot = container.querySelector("[data-char-focus-root]");
    if (fRoot) bindCharFocusEvents(fRoot, activeCharObj, docVids, { inModal: false });
  }
  container.querySelectorAll("[data-full-char]").forEach((el) => {
    el.onclick = () => {
      const next = el.dataset.fullChar || "";
      state.sbFilterChar = state.sbFilterChar === next ? "" : next;
      if (!state.sbFilterChar) state.sbCharOnlyMode = false;
      renderFullEpisodeScriptInto(container, activeV);
    };
  });
  container.querySelectorAll("[data-full-talk]").forEach((btn) => {
    btn.onclick = () => {
      selectSegment(btn.dataset.fullTalk);
      const dcInp = document.getElementById("dcInput");
      if (dcInp) {
        dcInp.focus();
        showToast(`🎤 已锁定「${getCurrentVideo()?.title || "本段"}」，直接口述或打字提意见`);
      }
    };
  });
  container.querySelectorAll("[data-full-edit]").forEach((btn) => {
    btn.onclick = () => {
      selectSegment(btn.dataset.fullEdit);
      state.sbScriptScope = "seg";
      renderScriptBoardPage();
      setScriptFullEditMode(true);
    };
  });
  container.querySelectorAll("[data-full-seg-id]").forEach((el) => {
    el.onclick = () => {
      selectSegment(el.dataset.fullSegId);
      const dcInp = document.getElementById("dcInput");
      if (dcInp) {
        const q = `关于「${(el.dataset.dlg || "").slice(0, 48)}」：`;
        dcInp.value = dcInp.value.trim() ? `${dcInp.value.trim()}\n${q}` : q;
        dcInp.focus();
        showToast(`已锁定「${getCurrentVideo()?.title || "本段"}」并带入该句台词至右侧聊天框`);
      }
    };
  });
}

function renderScriptBoardPage() {
  const v = getCurrentVideo();
  if (!v) return;
  setScriptFullEditMode(false);
  document.querySelectorAll("[data-sbview]").forEach((x) => x.classList.toggle("active", x.dataset.sbview === state.sbViewMode));
  const scopeWrap = $("sbScopeToggleWrap");
  if (scopeWrap) {
    scopeWrap.classList.toggle("hidden", state.sbViewMode !== "script");
    scopeWrap.querySelectorAll("[data-sbscope]").forEach((b) => b.classList.toggle("active", b.dataset.sbscope === state.sbScriptScope));
  }

  // 本集剧本定稿闸门按钮状态（v2.5 方案 C：已有分镜时弱化为“分镜直审模式”静默胶囊，不阻断导演）
  const lockBtn = $("sbEpisodeLockBtn");
  if (lockBtn && state.draft) {
    const docKey = v.docName || "__default__";
    const isLocked = Boolean(state.draft.episodeScriptLocked?.[docKey]);
    if (!v.isScriptOnly) {
      lockBtn.textContent = isLocked ? "🟢 分镜直审 · 已定稿" : "🟢 分镜直审模式";
      lockBtn.className = "btn btn-xs btn-ghost";
      lockBtn.title = "v2.5 分镜直审模式：改分镜自动反向同步剧本，无需再手动定稿剧本";
    } else {
      lockBtn.textContent = isLocked ? "🟢 剧本已定稿（可放行分镜）" : "🟡 剧本审定中 · 点此定稿";
      lockBtn.className = `btn btn-xs ${isLocked ? "btn-success" : "btn-warn-ghost"}`;
    }
  }

  if (v.isScriptOnly && state.sbViewMode === "shots") {
    state.sbViewMode = "script";
  }
  $("sbMetaInfo").textContent = v.isScriptOnly
    ? `${v.title} · 📝 纯剧本直审模式（尚未拆分镜） · 剧本：${v.scriptFileName || "未匹配"}`
    : `${v.title} · 剧本：${v.scriptFileName || "未匹配"} · 共 ${(v.shots || []).length} 镜`;
  const isOverview = state.sbViewMode === "overview";
  $("sbOverviewPane")?.classList.toggle("hidden", !isOverview);
  $("sbColumns")?.classList.toggle("hidden", isOverview);

  if (isOverview) {
    renderEpisodeOverviewPane(v);
    return;
  }

  const isFullScript = state.sbViewMode === "script" && state.sbScriptScope === "full";
  if (isFullScript) {
    renderFullEpisodeScriptInto($("sbScriptContent"), v);
  } else {
    renderScriptHtmlInto($("sbScriptContent"), v, { showQuickStrip: true, filterChar: state.sbFilterChar || "" });
  }
  $("sbEditScriptBtn")?.classList.toggle("hidden", isFullScript);
  renderShotsHtmlInto($("sbShotsContent"), v);
  const cols = $("sbColumns");
  cols.classList.toggle("only-script", state.sbViewMode === "script");
  cols.classList.toggle("only-shots", state.sbViewMode === "shots");
  $("sbScriptPane").classList.toggle("hidden", state.sbViewMode === "shots");
  $("sbShotsPane").classList.toggle("hidden", state.sbViewMode === "script");
}

function renderComparePage() {
  const v = getCurrentVideo();
  if (!v) return;
  const segSt = getSegState(v.id);
  $("cmpOurLabel").textContent = v.title;
  $("compareVisionSync").value = segSt.directorVision || "";

  // Left: our media
  const activeUrl = getActiveVideoUrl(v);
  const slice = getShotVisualUrl(v, state.reelShotIdx, getEffectiveShots(v)[state.reelShotIdx]).url;
  if (activeUrl) {
    $("cmpOurVideo").src = activeUrl;
    $("cmpOurVideo").classList.remove("hidden");
    $("cmpOurImg").classList.add("hidden");
    $("cmpOurEmpty").classList.add("hidden");
  } else if (slice) {
    $("cmpOurImg").src = slice;
    $("cmpOurImg").classList.remove("hidden");
    $("cmpOurVideo").classList.add("hidden");
    $("cmpOurEmpty").classList.add("hidden");
  } else {
    $("cmpOurVideo").classList.add("hidden");
    $("cmpOurImg").classList.add("hidden");
    $("cmpOurEmpty").classList.remove("hidden");
  }

  // Right: reference select & display
  const refs = state.draft.referenceLibrary || [];
  const opts = `<option value="">— 选择参考片 (${refs.length}) —</option>` + refs.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`).join("");
  $("quickRefSelect").innerHTML = opts;
  $("quickRefSelect").value = segSt.activeRefId || "";
  const refObj = refs.find((r) => r.id === segSt.activeRefId);
  if (refObj) {
    $("rightEmptyHint").classList.add("hidden");
    if (refObj.kind === "image") {
      $("refVideo").classList.add("hidden");
      $("refImg").src = refObj.url;
      $("refImg").classList.remove("hidden");
    } else {
      $("refImg").classList.add("hidden");
      $("refVideo").src = refObj.url;
      $("refVideo").classList.remove("hidden");
    }
  } else {
    $("refVideo").classList.add("hidden");
    $("refImg").classList.add("hidden");
    $("rightEmptyHint").classList.remove("hidden");
  }
  $("refInInput").value = segSt.refIn ?? 0;
  $("refOutInput").value = segSt.refOut ?? 15;
  document.querySelectorAll(".dim-chk").forEach((c) => {
    c.checked = (segSt.extractDims || []).includes(c.value);
  });
}

function syncDualRefViewer() {
  const v = getCurrentVideo();
  if (!v) return;
  const segSt = getSegState(v.id);
  const refs = state.draft.referenceLibrary || [];
  $("dualRefSelect").innerHTML = `<option value="">参考片 (${refs.length})</option>` + refs.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`).join("");
  $("dualRefSelect").value = segSt.activeRefId || "";
  const refObj = refs.find((r) => r.id === segSt.activeRefId);
  if (refObj) {
    $("dualRefEmpty").classList.add("hidden");
    if (refObj.kind === "image") {
      $("dualRefVideo").classList.add("hidden");
      $("dualRefImg").src = refObj.url;
      $("dualRefImg").classList.remove("hidden");
    } else {
      $("dualRefImg").classList.add("hidden");
      $("dualRefVideo").src = refObj.url;
      $("dualRefVideo").classList.remove("hidden");
    }
  } else {
    $("dualRefVideo").classList.add("hidden");
    $("dualRefImg").classList.add("hidden");
    $("dualRefEmpty").classList.remove("hidden");
  }
}

function renderDeliverPage() {
  const videos = getDocVideos();
  const anns = state.draft?.annotations || [];
  $("deliverSummaryStats").innerHTML = [
    { n: anns.filter((a) => a.track === "剧本").length, l: "① 剧本改进" },
    { n: anns.filter((a) => a.track === "分镜").length, l: "② 分镜设计" },
    { n: anns.filter((a) => a.track === "资产底图").length, l: "③ 资产底图" },
    { n: anns.filter((a) => a.aiResponse?.status === "approved").length, l: "✅ 已拍板" },
  ]
    .map((x) => `<div class="stat-box"><div class="stat-num">${x.n}</div><div class="stat-lbl">${x.l}</div></div>`)
    .join("");

  $("fullSegCards").innerHTML = videos
    .map((v, idx) => {
      const segSt = getSegState(v.id);
      const cnt = anns.filter((a) => a.videoId === v.id).length;
      return `<div class="full-seg-card ${idx === state.fullPlayIdx ? "active" : ""}" data-fidx="${idx}">
        <div style="font-weight:600;margin-bottom:3px;">${STATUS_ICON[segSt.status] || "⚪"} ${escapeHtml(v.title)}</div>
        <div class="muted-xs">${v.duration}s · ${cnt} 条批注</div>
      </div>`;
    })
    .join("");
  $("fullSegCards").querySelectorAll(".full-seg-card").forEach((c) => {
    c.onclick = () => playFullEpisodeFrom(Number(c.dataset.fidx));
  });

  $("deliverAllAnnList").innerHTML = anns.length
    ? anns
        .map((a) => {
          const v = (state.drama?.videos || []).find((x) => x.id === a.videoId);
          const st = getAnnDisplayStatus(a);
          return `<div class="ann-card" data-annid="${escapeHtml(a.id)}">
            <div class="ann-card-top">
              <div class="ann-card-meta"><span class="trk-dot ${escapeHtml(a.track)}">${escapeHtml(a.track)}</span> <strong>${escapeHtml(v?.title || "")}</strong> ${a.shotNo ? `· 镜${a.shotNo}` : ""}</div>
              <span class="status-pill ${st.cls}">${st.label}</span>
            </div>
            <div class="ann-note">${escapeHtml(a.note || "（见涂鸦图）")}</div>
          </div>`;
        })
        .join("")
    : `<div class="muted-note">整集暂无改进点记录</div>`;
  $("deliverAllAnnList").querySelectorAll(".ann-card").forEach((c) => {
    c.onclick = () => openCompareModal(c.dataset.annid);
  });
}

function playFullEpisodeFrom(startIdx) {
  const videos = getDocVideos();
  if (!videos.length) return;
  clearTimeout(state.fullTimer);
  state.fullPlayIdx = Math.max(0, Math.min(startIdx, videos.length - 1));
  renderDeliverPage();
  const v = videos[state.fullPlayIdx];
  const url = getActiveVideoUrl(v);
  const fv = $("fullVideo");
  const fb = $("fullBoardImg");
  $("fullEmptyHint").classList.add("hidden");
  $("fullSubOverlay").textContent = `${v.title}（${v.duration}s）`;
  $("fullSubOverlay").classList.remove("hidden");

  if (url) {
    fb.classList.add("hidden");
    fv.classList.remove("hidden");
    fv.src = url;
    fv.onended = () => {
      if (state.fullPlayIdx < videos.length - 1) playFullEpisodeFrom(state.fullPlayIdx + 1);
    };
    fv.play().catch(() => {});
  } else {
    fv.pause();
    fv.classList.add("hidden");
    const board = getSegState(v.id).storyboardImages?.[0];
    if (board) {
      fb.src = board.url;
      fb.classList.remove("hidden");
    } else {
      fb.classList.add("hidden");
      $("fullEmptyHint").classList.remove("hidden");
    }
    state.fullTimer = setTimeout(() => {
      if (state.fullPlayIdx < videos.length - 1) playFullEpisodeFrom(state.fullPlayIdx + 1);
    }, Math.min(6000, Math.max(2500, (v.duration || 4) * 200)));
  }
}

// ==========================================================================
// Versions & Rollback, Lightbox, Taste, Splitters, Speech
// ==========================================================================
async function openVersionsModal() {
  const res = await reviewApi.listVersions(state.currentDramaId);
  if (res.toolVersion) $("toolVersionBadge").textContent = res.toolVersion;
  $("toolVersionsList").innerHTML = (res.toolVersions || [])
    .map(
      (v) => `<div class="ver-item">
        <div>
          <div style="font-weight:600;">${escapeHtml(v.version)} ${v.version === res.toolVersion ? `<span class="badge">当前</span>` : ""}</div>
          <div class="muted-xs">${escapeHtml(v.note || "")} · ${new Date(v.createdAt).toLocaleString("zh-CN", { hour12: false })}</div>
        </div>
        ${v.version !== res.toolVersion ? `<button class="btn btn-xs btn-warn-ghost rb-tool-btn" data-ver="${escapeHtml(v.version)}">回滚</button>` : ""}
      </div>`
    )
    .join("");
  $("toolVersionsList").querySelectorAll(".rb-tool-btn").forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`确定将审片台回滚到 ${b.dataset.ver}？（自动先做安全备份，绝不删素材）`)) return;
      const r = await reviewApi.rollbackTool(b.dataset.ver);
      if (r.ok) {
        showToast(`✅ 已回滚至 ${b.dataset.ver}，即将刷新页面…`);
        setTimeout(() => location.reload(), 800);
      }
    };
  });

  $("contentSnapshotsList").innerHTML = (res.contentSnapshots || []).length
    ? res.contentSnapshots
        .map(
          (s) => `<div class="ver-item">
            <div>
              <div style="font-weight:600;">${escapeHtml(s.label)}（${s.annotationCount} 条批注）</div>
              <div class="muted-xs">${escapeHtml(s.note || "")} · ${new Date(s.createdAt).toLocaleString("zh-CN", { hour12: false })}</div>
            </div>
            <button class="btn btn-xs btn-warn-ghost rb-cnt-btn" data-sid="${escapeHtml(s.id)}">回滚</button>
          </div>`
        )
        .join("")
    : `<div class="muted-note">暂无剧目内容快照，点右上角或导出时自动生成</div>`;
  $("contentSnapshotsList").querySelectorAll(".rb-cnt-btn").forEach((b) => {
    b.onclick = async () => {
      if (!confirm("确定恢复该内容快照？（自动先备份当前状态）")) return;
      const r = await reviewApi.rollbackContent(state.currentDramaId, b.dataset.sid);
      if (r.ok) {
        await loadSelectedDrama(state.currentDramaId);
        $("versionsModal").classList.add("hidden");
        showToast(`✅ 已恢复 ${r.restoredLabel}`);
      }
    };
  });
  $("versionsModal").classList.remove("hidden");
}

function openAssetLightbox(asset) {
  state.lightboxAsset = asset;
  $("lightboxTitle").textContent = `${asset.name} (${asset.type || "资产"})`;
  $("lightboxImg").src = asset.imageUrl || "";
  $("assetLightbox").classList.remove("hidden");
}

async function openTasteModal() {
  const data = await reviewApi.loadTaste();
  $("tasteScriptPre").textContent = data.scriptTaste || "（空）";
  $("tasteStoryboardPre").textContent = data.storyboardTaste || "（空）";
  $("tasteModal").classList.remove("hidden");
}

function initSplitters() {
  const bindDrag = (splitterEl, onMove) => {
    if (!splitterEl) return;
    splitterEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      splitterEl.classList.add("dragging");
      const move = (ev) => onMove(ev);
      const up = () => {
        splitterEl.classList.remove("dragging");
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        resizeDrawCanvas();
        redrawTimelineWaveforms();
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
  };
  bindDrag($("splitLeftCenter"), (ev) => {
    const w = Math.max(170, Math.min(440, ev.clientX));
    $("editLeftDrawer").style.width = `${w}px`;
  });
  bindDrag($("splitCenterRight"), (ev) => {
    const w = Math.max(250, Math.min(540, window.innerWidth - ev.clientX));
    $("directorRightPanel").style.width = `${w}px`;
  });
  bindDrag($("splitEditVertical"), (ev) => {
    const hostRect = $("pageEdit").getBoundingClientRect();
    const tlH = Math.max(135, Math.min(460, hostRect.bottom - ev.clientY));
    $("editTimelineArea").style.flex = `0 0 ${tlH}px`;
  });
}

let recognition = null;
function initSpeechRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  recognition = new SR();
  recognition.lang = "zh-CN";
  recognition.interimResults = false;
}
function startSpeechInto(textareaEl, triggerBtn) {
  if (!recognition) return showToast("当前浏览器不支持原生语音识别");
  triggerBtn.textContent = "🔴";
  recognition.onresult = (e) => {
    const txt = e.results?.[0]?.[0]?.transcript || "";
    textareaEl.value = (textareaEl.value ? textareaEl.value + " " : "") + txt;
    textareaEl.dispatchEvent(new Event("input"));
  };
  recognition.onend = () => (triggerBtn.textContent = "🎙️");
  recognition.start();
}

// ==========================================================================
// Bind All Events & Keyboard Shortcuts
// ==========================================================================
function bindGlobalEvents() {
  // Drama & Doc switch (auto-sync workspace with selected drama so user NEVER has to switch twice!)
  $("dramaSelect").onchange = () => {
    const nextDramaId = $("dramaSelect").value;
    if (!nextDramaId) return;
    if (window.__IS_MOYUWAN_EMBED__ && window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "myw:switch-dock-drama", dramaId: nextDramaId }, "*");
      return;
    }
    const matchedWs = (window.__WORKSPACES__ || []).find((w) => w.moyuwanDramaId === nextDramaId);
    if (matchedWs && matchedWs.id !== (window.__WS_INFO__?.id || ACTIVE_WORKSPACE_ID)) {
      const q = new URLSearchParams(window.location.search);
      q.set("ws", matchedWs.id);
      q.set("dramaId", nextDramaId);
      q.delete("doc");
      window.location.href = `/?${q.toString()}`;
      return;
    }
    loadSelectedDrama(nextDramaId);
  };
  $("docSelect").onchange = () => {
    switchEpisodeDoc($("docSelect").value);
  };

  // Theme Switcher (Cinema Dark <-> Moyuwan Light)
  $("themeToggleBtn").onclick = () => {
    const isLight = document.body.classList.contains("theme-light");
    applyTheme(isLight ? "dark" : "light");
    showToast(isLight ? "已切换至「影院深灰」专业调色主题" : "已切换至「墨鱼丸简白」融合主题");
  };

  // Bottom 5 DaVinci Page Tabs
  document.querySelectorAll(".dock-tab").forEach((b) => {
    b.onclick = () => switchPage(b.dataset.page);
  });

  // Top Panel Toggles & Pop-out Focus Mode
  $("toggleLeftBtn").onclick = () => { state.leftDrawerOpen = !state.leftDrawerOpen; applyPanelVisibility(); };
  $("toggleRightBtn").onclick = () => { state.rightPanelOpen = !state.rightPanelOpen; applyPanelVisibility(); };
  $("toggleDualBtn").onclick = () => { state.dualViewerOpen = !state.dualViewerOpen; applyPanelVisibility(); };
  $("popoutFocusBtn").onclick = () => togglePopoutFocus(true);
  $("popoutCloseBtn").onclick = () => togglePopoutFocus(false);
  $("popoutToggleLeftBtn").onclick = () => { state.leftDrawerOpen = !state.leftDrawerOpen; applyPanelVisibility(); };
  $("popoutToggleRightBtn").onclick = () => { state.rightPanelOpen = !state.rightPanelOpen; applyPanelVisibility(); };
  $("popoutToggleDualBtn").onclick = () => { state.dualViewerOpen = !state.dualViewerOpen; applyPanelVisibility(); };
  $("dualRefCloseBtn").onclick = () => { state.dualViewerOpen = false; applyPanelVisibility(); };

  // Left Drawer Tabs
  document.querySelectorAll(".drawer-tab").forEach((b) => {
    b.onclick = () => setLeftDrawerTab(b.dataset.ltab);
  });

  // Stage mode & Version View
  $("stageReelTab").onclick = () => setStageMode("reel");
  $("stageBoardTab").onclick = () => setStageMode("storyboard");
  $("stageVideoTab").onclick = () => setStageMode("video");
  $("verOrigBtn").onclick = () => setVersionView("orig");
  $("verAiBtn").onclick = () => setVersionView("ai");

  $("segStatusSelect").onchange = () => {
    const v = getCurrentVideo();
    if (!v) return;
    getSegState(v.id).status = $("segStatusSelect").value;
    scheduleSave();
    renderSegmentBar();
  };
  $("videoSourceSelect").onchange = () => {
    const v = getCurrentVideo();
    if (!v) return;
    getSegState(v.id).selectedVideoUrl = $("videoSourceSelect").value;
    scheduleSave();
    renderStageView(v);
  };

  // Transport controls
  $("playPauseBtn").onclick = togglePlay;
  $("stepBackBtn").onclick = () => {
    if (state.stageMode === "video" && getActiveVideoUrl(getCurrentVideo())) {
      const vid = $("mainVideo");
      vid.currentTime = Math.max(0, vid.currentTime - 0.1);
    } else {
      jumpToShotIndex(state.reelShotIdx - 1);
    }
  };
  $("stepFwdBtn").onclick = () => {
    if (state.stageMode === "video" && getActiveVideoUrl(getCurrentVideo())) {
      const vid = $("mainVideo");
      vid.currentTime = Math.min(vid.duration || 999, vid.currentTime + 0.1);
    } else {
      jumpToShotIndex(state.reelShotIdx + 1);
    }
  };
  const applyPlaybackRate = (next, { persist = true } = {}) => {
    const r = Math.min(3.0, Math.max(0.5, Number(next) || DEFAULT_PLAYBACK_RATE));
    state.playbackRate = r;
    if (persist) savePlaybackRate(r);
    const vid = $("mainVideo");
    if (vid) vid.playbackRate = r;
    const tts = $("ttsAudio");
    if (tts) tts.playbackRate = Math.min(2.5, Math.max(0.5, r));
    if ($("speedBtn")) $("speedBtn").textContent = formatPlaybackRate(r);
    const sel = $("defaultSpeedSelect");
    if (sel) {
      const valStr = String(r);
      if (![...sel.options].some((o) => Number(o.value) === r)) {
        const opt = document.createElement("option");
        opt.value = valStr;
        opt.textContent = formatPlaybackRate(r);
        sel.appendChild(opt);
      }
      const matchOpt = [...sel.options].find((o) => Number(o.value) === r);
      if (matchOpt) sel.value = matchOpt.value;
    }
  };
  applyPlaybackRate(state.playbackRate, { persist: false });
  $("speedBtn").onclick = () => {
    const rates = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];
    const cur = Number(state.playbackRate) || DEFAULT_PLAYBACK_RATE;
    const idx = rates.findIndex((x) => Math.abs(x - cur) < 0.01);
    const next = rates[(idx + 1) % rates.length];
    applyPlaybackRate(next);
    showToast(`⏩ 默认播放倍速：${formatPlaybackRate(next)}（已记住，下次沿用）`);
  };
  if ($("defaultSpeedSelect")) {
    $("defaultSpeedSelect").onchange = (ev) => {
      const next = Number(ev.target.value);
      applyPlaybackRate(next);
      showToast(`⏩ 默认播放倍速已设为 ${formatPlaybackRate(next)}（已记住，下次沿用）`);
    };
  }
  document.querySelectorAll(".seg-status-btn").forEach((btn) => {
    btn.onclick = async () => {
      const v = getCurrentVideo();
      if (!v) return;
      const reviewStatus = btn.dataset.status || "editing";
      const locked = reviewStatus === "approved";
      const segSt = getSegState(v.id);
      segSt.reviewStatus = reviewStatus;
      segSt.locked = locked;
      segSt.upstreamChanged = false;
      const docVideos = getDocVideos();
      const curIdx = docVideos.findIndex((x) => x.id === v.id);
      const nextV = curIdx >= 0 && curIdx + 1 < docVideos.length ? docVideos[curIdx + 1] : null;
      const hasEdits = Boolean((state.draft?.annotations || []).some((a) => a.videoId === v.id) || segSt.directorVision);
      const markNextRipple = Boolean(locked && nextV && hasEdits);
      if (markNextRipple) {
        const nextSt = getSegState(nextV.id);
        nextSt.upstreamChanged = true;
        nextSt.upstreamSourceTitle = v.title;
      }
      document.querySelectorAll(".seg-status-btn").forEach((b) => b.classList.toggle("active", b.dataset.status === reviewStatus));
      renderSegmentBar();
      try {
        await fetch("/api/segment-status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dramaId: state.currentDramaId,
            videoId: v.id,
            segTitle: v.title,
            reviewStatus,
            locked,
            nextVideoId: nextV?.id || "",
            markNextRipple,
          }),
        });
      } catch {}
      showToast(
        locked
          ? markNextRipple
            ? `✅ ${v.title} 已通过锁定，已给紧邻的「${nextV.title}」标黄灯提醒核对衔接`
            : `✅ ${v.title} 已标记通过并锁定`
          : reviewStatus === "redo"
            ? `🔁 ${v.title} 已标记为重做`
            : `✏️ ${v.title} 切换为修改中`
      );
    };
  });
  const visionApplyBtn = $("visionApplyBtn");
  if (visionApplyBtn) {
    visionApplyBtn.onclick = () => {
      const vision = ($("directorVisionInput")?.value || "").trim();
      if (!vision) {
        showToast("请先在总纲框里写一句整体修改方向");
        $("directorVisionInput")?.focus();
        return;
      }
      if ($("annNoteInput")) $("annNoteInput").value = `【按本段总纲微调】${vision}`;
      $("addAnnBtn")?.click();
    };
  }
  $("showSubtitleChk").onchange = () => {
    const v = getCurrentVideo();
    if (v) renderInScreenSubtitle(getEffectiveShots(v)[state.reelShotIdx]);
  };
  document.addEventListener("click", (e) => {
    const pop = $("vfxDetailPopover");
    if (!pop || pop.classList.contains("hidden")) return;
    if (!e.target.closest("#vfxDetailPopover, #hudVfxBadge")) pop.classList.add("hidden");
  });
  if ($("hlCloseBtn")) $("hlCloseBtn").onclick = () => $("highlightsModal")?.classList.add("hidden");
  if ($("hlRescanBtn")) $("hlRescanBtn").onclick = () => runZhipuHighlightsAnalysis();
  if ($("highlightsModal")) {
    $("highlightsModal").onclick = (e) => {
      if (e.target === $("highlightsModal")) $("highlightsModal").classList.add("hidden");
    };
  }
  $("showSymbolsChk").onchange = () => {
    const v = getCurrentVideo();
    if (v) renderReelActiveShot(v, state.reelShotIdx, 0);
  };
  $("enableMotionChk").onchange = () => {
    if (!$("enableMotionChk").checked && $("reelSliceImg")) {
      $("reelSliceImg").style.transform = "none";
      $("reelSliceImg").style.filter = "none";
    }
  };
  $("editSymbolsBtn").onclick = () => {
    state.symbolEditMode = !state.symbolEditMode;
    if (state.symbolEditMode) {
      setDrawTool("off");
      $("showSymbolsChk").checked = true;
      stopReelPlayback();
      showToast("✏️ 已进入调框模式：直接用鼠标拖动画面上的青框/橙箭头（松手自动保存）");
    }
    $("editSymbolsBtn").classList.toggle("btn-accent", state.symbolEditMode);
    $("editSymbolsBtn").classList.toggle("btn-ghost", !state.symbolEditMode);
    const v = getCurrentVideo();
    if (v) renderReelActiveShot(v, state.reelShotIdx, 0);
  };

  // Interactive SVG Symbol Dragging (box move / box resize / rack A&B / arrow start&end)
  const symSvg = $("storyboardSymbolSvg");
  const svgPt = (ev) => {
    const r = symSvg.getBoundingClientRect();
    const scale = Math.min(r.width / 1600, r.height / 900);
    const ox = (r.width - 1600 * scale) / 2;
    const oy = (r.height - 900 * scale) / 2;
    return {
      x: Math.round(Math.max(20, Math.min(1580, (ev.clientX - r.left - ox) / Math.max(0.01, scale)))),
      y: Math.round(Math.max(20, Math.min(880, (ev.clientY - r.top - oy) / Math.max(0.01, scale)))),
    };
  };
  symSvg.addEventListener("mousedown", (e) => {
    if (!state.symbolEditMode) return;
    const el = e.target.closest("[data-drag]");
    if (!el) return;
    e.preventDefault();
    const ctx = ensureEditableSymbolsForCurrentShot();
    if (!ctx) return;
    const p = svgPt(e);
    state.symbolDrag = {
      kind: el.dataset.drag,
      aidx: Number(el.dataset.aidx || 0),
      startPt: p,
      origBox: ctx.symbols.targetBox ? { ...ctx.symbols.targetBox } : null,
      ctx,
    };
  });
  window.addEventListener("mousemove", (e) => {
    if (!state.symbolDrag) return;
    const d = state.symbolDrag;
    const p = svgPt(e);
    const sym = d.ctx.symbols;
    sym.userEdited = true;
    if (d.kind === "box-move" && sym.targetBox && d.origBox) {
      const dx = p.x - d.startPt.x;
      const dy = p.y - d.startPt.y;
      sym.targetBox.x = Math.max(20, Math.min(1580 - sym.targetBox.w, d.origBox.x + dx));
      sym.targetBox.y = Math.max(20, Math.min(880 - sym.targetBox.h, d.origBox.y + dy));
    } else if (d.kind === "box-resize" && sym.targetBox) {
      sym.targetBox.w = Math.max(160, Math.min(1560 - sym.targetBox.x, p.x - sym.targetBox.x));
      sym.targetBox.h = Math.max(110, Math.min(860 - sym.targetBox.y, p.y - sym.targetBox.y));
    } else if (d.kind === "rack-a" && sym.rackFocus) {
      sym.rackFocus.ax = p.x;
      sym.rackFocus.ay = p.y;
    } else if (d.kind === "rack-b" && sym.rackFocus) {
      sym.rackFocus.bx = p.x;
      sym.rackFocus.by = p.y;
    } else if (d.kind === "arr-start" && sym.arrows?.[d.aidx]) {
      sym.arrows[d.aidx].x1 = p.x;
      sym.arrows[d.aidx].y1 = p.y;
      delete sym.arrows[d.aidx].cx;
      delete sym.arrows[d.aidx].cy;
    } else if (d.kind === "arr-end" && sym.arrows?.[d.aidx]) {
      sym.arrows[d.aidx].x2 = p.x;
      sym.arrows[d.aidx].y2 = p.y;
      delete sym.arrows[d.aidx].cx;
      delete sym.arrows[d.aidx].cy;
    }
    renderStoryboardSymbols({ ...d.ctx.s, aiOverride: { ...(d.ctx.s.aiOverride || {}), symbols: sym } }, true);
  });
  window.addEventListener("mouseup", () => {
    if (!state.symbolDrag) return;
    state.symbolDrag = null;
    scheduleSave();
    showToast("📐 已保存微调后的分镜符号坐标（导出会自动告知 AI）");
  });
  $("seamPrevBtn").onclick = () => startSeamPlayback("prev");
  $("seamNextBtn").onclick = () => startSeamPlayback("next");

  // Video element events
  const vid = $("mainVideo");
  vid.ontimeupdate = () => {
    if (state.seamLoop) {
      if (state.seamLoop.phase === "a" && vid.currentTime >= (vid.duration || 0) - 0.08) {
        state.seamLoop.phase = "b";
        vid.src = state.seamLoop.urlB;
        vid.dataset.loadedUrl = state.seamLoop.urlB;
        vid.play();
      } else if (state.seamLoop.phase === "b" && vid.currentTime >= 3.0) {
        state.seamLoop.phase = "a";
        vid.src = state.seamLoop.urlA;
        vid.dataset.loadedUrl = state.seamLoop.urlA;
        vid.onloadedmetadata = () => {
          vid.currentTime = Math.max(0, (vid.duration || 4) - 3);
          vid.play();
          vid.onloadedmetadata = null;
        };
      }
      return;
    }
    syncTimeUi(vid.currentTime || 0);
  };
  vid.onended = () => {
    if (shouldAutoAdvanceSegment()) {
      if (advanceToNextSegmentAndPlay("video")) return;
      setPlayBtnState(false);
      pauseBgm();
      showToast("🎬 本集所有段落已连播完毕");
      return;
    }
    setPlayBtnState(false);
    pauseBgm();
  };

  // 3-Color Semantic Drawover Canvas Events (Auto-pause on stroke!)
  document.querySelectorAll(".pen-btn[data-tool]").forEach((b) => {
    b.onclick = () => setDrawTool(b.dataset.tool);
  });
  $("undoDrawBtn").onclick = () => { state.drawStrokes.pop(); redrawCanvas(); };
  $("clearDrawBtn").onclick = clearDrawCanvas;

  const canvas = $("drawCanvas");
  const normPos = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) / Math.max(1, r.width), y: (e.clientY - r.top) / Math.max(1, r.height) };
  };
  canvas.addEventListener("mousedown", (e) => {
    if (state.drawTool === "off") return;
    // Auto-pause playback the moment director puts pen down!
    if (state.reelPlaying) stopReelPlayback();
    if (!$("mainVideo").paused) { $("mainVideo").pause(); pauseBgm(); setPlayBtnState(false); }
    state.isDrawing = true;
    const p = normPos(e);
    state.drawStart = p;
    if (state.drawTool === "pen-red") state.currentPenPoints = [p];
  });
  canvas.addEventListener("mousemove", (e) => {
    if (!state.isDrawing) return;
    const p = normPos(e);
    if (state.drawTool === "pen-red") {
      state.currentPenPoints.push(p);
      redrawCanvas();
      redrawCanvas(canvas.getContext("2d"), canvas.width, canvas.height, [{ tool: "pen-red", points: state.currentPenPoints }]);
    } else {
      redrawCanvas();
      redrawCanvas(canvas.getContext("2d"), canvas.width, canvas.height, [
        { tool: state.drawTool, x1: state.drawStart.x, y1: state.drawStart.y, x2: p.x, y2: p.y },
      ]);
    }
  });
  window.addEventListener("mouseup", (e) => {
    if (!state.isDrawing) return;
    state.isDrawing = false;
    const p = normPos(e);
    if (state.drawTool === "pen-red") {
      state.drawStrokes.push({ tool: "pen-red", points: state.currentPenPoints });
    } else {
      state.drawStrokes.push({ tool: state.drawTool, x1: state.drawStart.x, y1: state.drawStart.y, x2: p.x, y2: p.y });
    }
    redrawCanvas();
  });

  // Positive bookmark
  $("positiveBtn").onclick = async () => {
    const v = getCurrentVideo();
    if (!v) return;
    const frame = await compositeCurrentFrameWithStrokes();
    const note = await window.uiPrompt("这条高光画面好在哪里？（写入正例品味库）", "光影通透、构图与情绪极佳");
    if (note === null) return;
    state.draft.positives.unshift({
      id: `pos_${Date.now()}`,
      videoId: v.id,
      shotNo: getEffectiveShots(v)[state.reelShotIdx]?.shotNo || null,
      timeLabel: fmtSec(state.currentTimeSec),
      note: note.trim(),
      frameUrl: frame?.url || null,
      frameAbsPath: frame?.absPath || null,
    });
    scheduleSave();
    showToast("👍 已收藏进黄金正例库！");
  };

  // Timeline Zoom & Grid Layout
  $("tlZoomRange").oninput = () => {
    state.tlZoom = Number($("tlZoomRange").value);
    $("tlZoomVal").textContent = `${state.tlZoom.toFixed(1)}x`;
    const v = getCurrentVideo();
    if (v) {
      renderTimeline(v);
      redrawTimelineWaveforms();
    }
  };
  $("gridLayoutSelect").onchange = () => {
    const v = getCurrentVideo();
    if (v) renderStageView(v);
  };

  // DaVinci-style Smooth Scrubbing, Hover-Scrub, Quick Flag (M), I/O Range & AI Frame Generation (v1.9.2)
  state.tlScrubbing = false;
  state.tlHoverScrub = false;
  state.tlRange = { inSec: null, outSec: null };
  state.frameGenPending = null;
  state.frameGenPollTimer = null;

  function seekTimelineByClientX(clientX, targetEl) {
    const v = getCurrentVideo();
    if (!v || !targetEl) return;
    const rect = targetEl.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(1, rect.width)));
    const total = getEffectiveTotalDuration(v) || 1;
    const sec = ratio * total;
    if (state.stageMode === "video" && getActiveVideoUrl(v)) {
      $("mainVideo").currentTime = sec;
      syncTimeUi(sec);
    } else {
      const shots = getEffectiveShots(v);
      let idx = shots.findIndex((s) => sec >= s.startSec && sec < s.endSec);
      if (idx < 0) idx = Math.max(0, shots.length - 1);
      const s = shots[idx];
      if (!s) return;
      const prog = s.duration > 0 ? Math.min(1, Math.max(0, (sec - s.startSec) / s.duration)) : 0;
      if (idx !== state.reelShotIdx) {
        renderReelActiveShot(v, idx, prog);
      } else {
        updateReelPlaybackFrame(v, s, prog, Boolean(getShotVisualUrl(v, idx, s).url));
      }
    }
  }

  function renderTlRangeOverlay() {
    const v = getCurrentVideo();
    const ov = $("tlRangeOverlay");
    const rd = $("tlRangeReadout");
    const clr = $("tlClearRangeBtn");
    if (!v || !ov) return;
    const total = getEffectiveTotalDuration(v) || 1;
    const { inSec, outSec } = state.tlRange;
    if (inSec == null && outSec == null) {
      ov.classList.add("hidden");
      rd?.classList.add("hidden");
      clr?.classList.add("hidden");
      return;
    }
    const a = inSec != null ? inSec : 0;
    const b = outSec != null ? outSec : total;
    const lo = Math.max(0, Math.min(a, b));
    const hi = Math.min(total, Math.max(a, b));
    ov.style.left = `${((lo / total) * 100).toFixed(2)}%`;
    ov.style.width = `${Math.max(1, ((hi - lo) / total) * 100).toFixed(2)}%`;
    ov.classList.remove("hidden");
    if (rd) {
      rd.textContent = `区间 ${fmtSec(lo)}–${fmtSec(hi)}`;
      rd.classList.remove("hidden");
    }
    clr?.classList.remove("hidden");
  }

  async function dropQuickTimelineFlag() {
    const v = getCurrentVideo();
    if (!v || !state.draft) return;
    const shots = getEffectiveShots(v);
    const curShot = shots[state.reelShotIdx] || shots[0];
    const sec = Number((state.currentTimeSec || 0).toFixed(1));
    const note = await window.uiPrompt(`在 ${fmtSec(sec)}（镜${curShot?.shotNo || 1}）插旗打标，写一句备注（留空默认「待审标记」）：`, "");
    if (note === null) return;
    const ann = {
      id: `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      videoId: v.id,
      track: state.activeTrack || "分镜",
      scope: "仅改分镜",
      shotNo: curShot ? Number(curShot.shotNo) : null,
      timeSec: sec,
      timeLabel: fmtSec(sec),
      note: note.trim() || "待审标记",
      tags: [],
      p0: false,
      needSingleImage: false,
      saveTaste: false,
      createdAt: new Date().toISOString(),
    };
    state.draft.annotations = state.draft.annotations || [];
    state.draft.annotations.unshift(ann);
    scheduleSave();
    renderTimelineMarkers(v);
    if (typeof renderAnnotations === "function") renderAnnotations(v);
    showToast(`🚩 已在 ${fmtSec(sec)}（镜${ann.shotNo || 1}）打标：${ann.note}`);
  }

  window.requestVisualFrames = async function requestVisualFrames(mode = "hd_per_shot_plus_grid") {
    const v = getCurrentVideo();
    if (!v || !state.currentDramaId) {
      showToast("请先选择要生成画面的段落");
      return;
    }
    $("aiGenFramesMenu")?.classList.add("hidden");
    const shots = getEffectiveShots(v);
    const curShot = shots[state.reelShotIdx] || shots[0];
    const shotHashes = {};
    for (const s of shots) shotHashes[String(s.shotNo)] = computeShotHash(s);
    const segStNow = getSegState(v.id);
    let targetShots = shots;
    if ((mode === "single_shot" || mode === "zhipu_single" || mode === "gemini_single") && curShot) {
      targetShots = [curShot];
    } else if (mode === "stale_only" || mode === "zhipu_stale" || mode === "gemini_stale") {
      targetShots = shots.filter((s) => {
        const key = String(s.shotNo);
        const explicitlyInvalid = Boolean(segStNow?.invalidatedShots?.[key]);
        const hasImg = Boolean(segStNow?.shotImages?.[key]);
        const savedH = segStNow?.shotImageHashes?.[key];
        return explicitlyInvalid || !hasImg || (savedH && savedH !== shotHashes[key]);
      });
      if (!targetShots.length) {
        showToast("✅ 本段所有镜头画面均已最新，无需补绘！");
        return;
      }
    }
    const wsCfg = getActiveWorkspaceConfig();
    let payload;
    if (mode === "gemini_board_episode") {
      const docVideos = getDocVideos();
      const tasks = [];
      for (const dv of docVideos) {
        const dSegSt = getSegState(dv.id);
        const hasBoard = Boolean(dSegSt?.storyboardImages?.[0]?.url);
        if (hasBoard) continue;
        const dShots = getEffectiveShots(dv);
        if (!dShots.length) continue;
        const dHashes = {};
        for (const ds of dShots) dHashes[String(ds.shotNo)] = computeShotHash(ds);
        tasks.push({
          videoId: dv.id,
          segTitle: dv.title || "",
          shotHashes: dHashes,
          shots: dShots.map((s) => ({
            shotNo: s.shotNo,
            duration: s.duration,
            title: s.title,
            camera: s.camera,
            action: s.action,
            dialogue: s.dialogue,
          })),
        });
      }
      if (!tasks.length) {
        showToast("✅ 本集所有片段都已有完整分镜整图，无需重复生成！");
        return;
      }
      payload = {
        dramaId: state.currentDramaId,
        docName: v.docName || "",
        videoId: v.id,
        segTitle: `整集完整分镜图（${tasks.length}/${docVideos.length}段）`,
        mode,
        styleHint: wsCfg?.styleHint || "",
        tasks,
        shots: tasks[0].shots,
        force: true,
      };
    } else if (mode === "zhipu_episode" || mode === "gemini_episode" || mode === "gemini_highlights") {
      const docVideos = getDocVideos();
      const hlOnly = mode === "gemini_highlights";
      const hlKeySet = hlOnly
        ? new Set(getMergedEpisodeHighlights().map((x) => `${Number(x.segNum)}:${Number(x.shotNo)}`))
        : null;
      if (hlOnly && (!hlKeySet || hlKeySet.size === 0)) {
        showToast("尚未标记本集重点镜头，正在打开智谱重点梳理…");
        openHighlightsModal(true);
        return;
      }
      const tasks = [];
      let totalTargetShots = 0;
      for (const dv of docVideos) {
        const dShots = getEffectiveShots(dv);
        const dHashes = {};
        const dSegSt = getSegState(dv.id);
        const missingOrStale = [];
        for (const ds of dShots) {
          const h = computeShotHash(ds);
          const k = String(ds.shotNo);
          dHashes[k] = h;
          if (hlOnly && !hlKeySet.has(`${Number(dv.segNum)}:${Number(ds.shotNo)}`)) continue;
          const hasImg = Boolean(dSegSt?.shotImages?.[k]);
          const savedH = dSegSt?.shotImageHashes?.[k];
          if (!hasImg || (savedH && savedH !== h)) missingOrStale.push(ds);
        }
        if (missingOrStale.length) {
          totalTargetShots += missingOrStale.length;
          tasks.push({
            videoId: dv.id,
            segTitle: dv.title || "",
            shotHashes: dHashes,
            shots: missingOrStale.map((s) => ({
              shotNo: s.shotNo,
              duration: s.duration,
              title: s.title,
              camera: s.camera,
              action: s.action,
              dialogue: s.dialogue,
            })),
          });
        }
      }
      if (!tasks.length) {
        showToast(hlOnly ? "✅ 本集所有重点镜头（打戏/高燃/名场面）画面均已齐全！" : "✅ 本集所有段落的镜头画面均已最新，无需重画！");
        return;
      }
      payload = {
        dramaId: state.currentDramaId,
        docName: v.docName || "",
        videoId: v.id,
        segTitle: hlOnly ? `🔥 本集重点（${tasks.length}段 / ${totalTargetShots}镜）` : `整集（${tasks.length}段 / ${totalTargetShots}镜）`,
        mode,
        styleHint: wsCfg?.styleHint || "",
        tasks,
        shots: tasks[0].shots,
        force: true,
      };
    } else {
      payload = {
        dramaId: state.currentDramaId,
        docName: v.docName || "",
        videoId: v.id,
        segTitle: v.title || "",
        mode,
        targetShotNo: mode === "single_shot" || mode === "zhipu_single" || mode === "gemini_single" ? Number(curShot?.shotNo || 1) : null,
        styleHint: wsCfg?.styleHint || "",
        shotHashes,
        shots: targetShots.map((s) => ({
          shotNo: s.shotNo,
          duration: s.duration,
          title: s.title,
          camera: s.camera,
          action: s.action,
          dialogue: s.dialogue,
        })),
      };
    }
    try {
      const res = await fetch("/api/request-visual-frames", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).then((r) => r.json());
      if (!res.ok) throw new Error(res.error || "请求失败");
      if (res.quota) renderGeminiQuotaPill(res.quota);
      state.frameGenPending = res.request;
      const gq = res.geminiQueue;
      const initProg = gq
        ? {
            completedCount: gq.completedCount,
            totalCount: gq.totalCount,
            failedCount: gq.failedCount,
            currentSegTitle: gq.currentSegTitle,
            activeShotKeys: gq.activeShotKeys || [],
          }
        : {
            completedCount: 0,
            totalCount: res.request?.totalCount || payload.shots?.length || 0,
            failedCount: 0,
            currentSegTitle: res.request?.currentSegTitle || payload.segTitle,
          };
      state.frameGenProgress = initProg;
      updateFrameGenPill(res.request, initProg);
      renderReelActiveShot(v, state.reelShotIdx, 0);
      if (res.deduped) {
        showToast(`⏳ ${res.message || "所选镜头已在排队生成中，未重复提交"}`);
      } else if (res.queued && gq) {
        showToast(`🕒 已排入后台队列 +${res.addedCount || 0} 镜！（共 ${gq.pendingCount} 镜待完成，可继续切去别处提交）`);
      } else {
        const isGeminiEng = String(res.engine || "").startsWith("gemini_");
        const modeName =
          mode === "gemini_highlights"
            ? `Gemini 1K 仅生重点镜（${payload.segTitle}）`
            : mode === "gemini_board"
              ? `Gemini 完整分镜整图（1张不动）`
            : mode === "gemini_board_episode"
              ? `Gemini 整集完整分镜整图（${payload.tasks?.length || 0}段 · 每段1张）`
            : mode === "gemini_episode"
              ? `Gemini 1K 整集生图（${payload.segTitle}）`
            : mode === "gemini_fast"
              ? `Gemini 1K 逐镜（${targetShots.length} 镜）`
              : mode === "gemini_stale"
                ? `Gemini 1K 仅补绘 ${targetShots.length} 个过期/缺失镜`
                : mode === "gemini_single"
                  ? `Gemini 1K 重画第 ${curShot?.shotNo || 1} 镜`
                  : mode === "zhipu_episode"
                    ? `智谱整集批量生图（${payload.segTitle}）`
                    : mode === "zhipu_fast"
                      ? `智谱极速逐镜（${targetShots.length} 镜）`
                      : mode === "zhipu_stale"
                        ? `智谱仅补绘 ${targetShots.length} 个过期/缺失镜`
                        : mode === "zhipu_single"
                          ? `智谱极速重画第 ${curShot?.shotNo || 1} 镜`
                          : mode === "single_shot"
                            ? `当前第 ${curShot?.shotNo || 1} 镜高清大图`
                            : mode === "stale_only"
                              ? `仅补绘 ${targetShots.length} 个过期/缺失镜`
                              : mode === "fast_grid"
                                ? "快速多格分镜整图"
                                : "逐镜独立高清大图（1镜1张，不拼格）";
        showToast(
          isGeminiEng || res.engine === "zhipu_cogview3_flash"
            ? `🚀 已启动「${modeName}」！顶部进度胶囊与额度胶囊实时更新。`
            : res.dispatched
              ? `🎨 已自动直连唤醒 Antigravity 生成「${modeName}」！顶部进度胶囊实时可见。`
              : `🎨 已写入「${modeName}」生图请求。`
        );
      }
      startFrameGenPoll();
    } catch (err) {
      showToast(`请求生图失败：${err.message}`);
    }
  };

  function updateFrameGenPill(req, prog) {
    const pill = $("frameGenPill");
    const txt = $("frameGenPillText");
    const cancelBtn = $("frameGenCancelBtn");
    if (!pill || !txt) return;
    if (!req) {
      pill.style.display = "none";
      pill.classList.add("hidden");
      return;
    }
    const doneCnt = prog?.completedCount ?? req.completedCount ?? req.shotCount ?? 0;
    const totalCnt = prog?.totalCount ?? req.totalCount ?? (req.shots || []).length ?? 0;
    const failCnt = prog?.failedCount ?? req.failedCount ?? 0;
    const segTag = prog?.currentSegTitle || req.currentSegTitle || req.segTitle || "";
    pill.classList.remove("hidden");
    pill.style.display = "inline-flex";
    if (req.state === "running" || req.state === "requested") {
      pill.style.background = "rgba(251,191,36,0.16)";
      pill.style.borderColor = "rgba(251,191,36,0.45)";
      pill.style.color = "#fde68a";
      txt.textContent = `⚡ 生图中 ${doneCnt}/${totalCnt} 镜${segTag ? ` · ${segTag}` : ""}${failCnt ? ` (重试/失败${failCnt})` : ""}`;
      if (cancelBtn) {
        cancelBtn.title = "中止后续队列（已出图全部保留）";
        cancelBtn.onclick = async () => {
          await fetch("/api/cancel-visual-frames", { method: "POST" }).catch(() => {});
          showToast("🛑 已中止后续生图队列，已生成的画面已全部保留");
        };
      }
    } else if (req.state === "done" || req.state === "cancelled") {
      const hasFail = failCnt > 0;
      pill.style.background = hasFail ? "rgba(249,115,22,0.18)" : "rgba(34,197,94,0.16)";
      pill.style.borderColor = hasFail ? "rgba(249,115,22,0.5)" : "rgba(34,197,94,0.45)";
      pill.style.color = hasFail ? "#fdba74" : "#86efac";
      txt.textContent =
        req.state === "cancelled"
          ? `🛑 已停止 · 保留 ${doneCnt}/${totalCnt} 镜`
          : hasFail
            ? `⚠️ 完成 ${doneCnt}/${totalCnt} 镜（${failCnt} 镜失败，可点补绘）`
            : `✅ 生图完成 ${doneCnt}/${totalCnt} 镜`;
      if (cancelBtn) {
        cancelBtn.title = "关闭提示";
        cancelBtn.onclick = () => updateFrameGenPill(null, null);
      }
    }
  }

  function startFrameGenPoll() {
    if (state.frameGenPollTimer) clearInterval(state.frameGenPollTimer);
    state.frameGenPollTimer = setInterval(async () => {
      try {
        const res = await fetch("/api/visual-frames-status").then((r) => r.json());
        if (res?.geminiQuota) renderGeminiQuotaPill(res.geminiQuota);
        const req = res?.request;
        if (!req) return;
        updateFrameGenPill(req, res.progress);
        if (res.progress && state.frameGenPending && req.id === state.frameGenPending.id) {
          const prevCnt = state.frameGenProgress?.completedCount || 0;
          const prevTotal = state.frameGenProgress?.totalCount || 0;
          state.frameGenProgress = res.progress;
          if (res.progress.completedCount !== prevCnt || res.progress.totalCount !== prevTotal) {
            // 原地刷新草稿与当前镜头画面（绝不跳转用户正在看的段落/镜号）
            try {
              const dr = await reviewApi.loadDrama(state.currentDramaId);
              if (dr?.draft) state.draft = dr.draft;
            } catch {}
            const vCur = getCurrentVideo();
            if (vCur) {
              await prepareReelSlices(vCur);
              renderReelActiveShot(vCur, state.reelShotIdx, 0);
              renderTimeline(vCur);
            }
          }
        }
        if (state.frameGenPending && (req.state === "done" || req.state === "cancelled") && req.id === state.frameGenPending.id) {
          clearInterval(state.frameGenPollTimer);
          state.frameGenPollTimer = null;
          state.frameGenPending = null;
          state.frameGenProgress = null;
          try {
            const dr = await reviewApi.loadDrama(state.currentDramaId);
            if (dr?.draft) state.draft = dr.draft;
          } catch {}
          const vCur = getCurrentVideo();
          if (vCur) {
            await prepareReelSlices(vCur);
            renderReelActiveShot(vCur, state.reelShotIdx, 0);
            renderTimeline(vCur);
          }
          const doneCnt = res.progress?.completedCount ?? req.shotCount ?? 0;
          const failCnt = res.progress?.failedCount ?? req.failedCount ?? 0;
          showToast(
            req.state === "cancelled"
              ? `🛑 生图已停止，已保留 ${doneCnt} 镜画面`
              : failCnt > 0
                ? `⚠️ 生图完成：成功 ${doneCnt} 镜，失败 ${failCnt} 镜（可点「Gemini 1K 仅补绘」补齐）`
                : `✅ 全部 ${doneCnt} 镜画面已原地回填完成！`
          );
        }
      } catch {}
    }, 2000);
  }
  // === Gemini 图片 API 额度胶囊与弹窗（仅图片模型，严禁视频） ===
  function renderGeminiQuotaPill(q) {
    const pill = $("geminiQuotaPill");
    if (!pill || !q) return;
    state.geminiQuota = q;
    const spent = Number(q.spentUsd || 0);
    const budget = Number(q.budgetUsd || 100);
    const cap = Number(q.hardCapUsd || 95);
    const pct = Number(q.pct || 0);
    const count = Number(q.imageCount || 0);
    pill.textContent = `🍌 $${spent.toFixed(2)}/$${budget.toFixed(0)} · ${count}张`;
    if (spent >= cap) {
      pill.style.borderColor = "rgba(239,68,68,0.65)";
      pill.style.background = "rgba(239,68,68,0.18)";
      pill.style.color = "#fca5a5";
    } else if (pct >= Number(q.warnPct || 80)) {
      pill.style.borderColor = "rgba(251,146,60,0.65)";
      pill.style.background = "rgba(251,146,60,0.18)";
      pill.style.color = "#fdba74";
    } else {
      pill.style.borderColor = "rgba(250,204,21,0.38)";
      pill.style.background = "rgba(250,204,21,0.1)";
      pill.style.color = "#fde047";
    }
  }

  function renderGeminiQuotaModal(q) {
    if (!q) return;
    const spent = Number(q.spentUsd || 0);
    const budget = Number(q.budgetUsd || 100);
    const cap = Number(q.hardCapUsd || 95);
    const pct = Math.max(0, Math.min(100, Number(q.pct || 0)));
    $("gqMonthLabel").textContent = `本月消耗估算（${q.month || ""}）`;
    $("gqSpentText").textContent = `$${spent.toFixed(4)} / $${budget.toFixed(2)}`;
    const bar = $("gqProgressBar");
    if (bar) {
      bar.style.width = `${pct}%`;
      bar.style.background = spent >= cap ? "#ef4444" : pct >= Number(q.warnPct || 80) ? "#f97316" : "#22c55e";
    }
    const meta = $("gqMetaLine");
    if (meta) {
      meta.innerHTML =
        `<span>已出图 <b>${q.imageCount || 0}</b> 张 · 占预算 <b>${Number(q.pct || 0).toFixed(2)}%</b></span>` +
        `<span>剩余预算 <b>$${Number(q.remainingUsd || 0).toFixed(2)}</b> · 距硬上限 <b>$${Number(q.remainingCapUsd || 0).toFixed(2)}</b></span>`;
    }
    if ($("gqModelSelect") && q.defaultModel) $("gqModelSelect").value = q.defaultModel;
    if ($("gqBudgetInput")) $("gqBudgetInput").value = budget;
    if ($("gqCapInput")) $("gqCapInput").value = cap;
    if ($("gqAdjustInput")) $("gqAdjustInput").value = "";
    const list = $("gqRecentList");
    if (list) {
      const modelLines = Object.entries(q.byModel || {})
        .map(([m, st]) => `<div>• <b>${m}</b>：${st.count} 张 · $${Number(st.usd || 0).toFixed(4)}</div>`)
        .join("");
      const recLines = (q.recent || [])
        .map((e) => {
          const ts = String(e.timestamp || "").slice(5, 16).replace("T", " ");
          if (e.kind === "adjust") return `<div style="color:#93c5fd;">[${ts}] 对账校准 ${Number(e.cost_usd || 0) >= 0 ? "+" : ""}$${Number(e.cost_usd || 0).toFixed(4)} · ${e.note || ""}</div>`;
          return `<div>[${ts}] ${e.model || ""} ${e.size || "1K"} refs=${e.num_inputs || 0} · <b>$${Number(e.cost_usd || 0).toFixed(4)}</b> · ${e.prompt_preview || ""}</div>`;
        })
        .join("");
      list.innerHTML = (modelLines ? modelLines + `<div style="height:1px;background:rgba(255,255,255,0.08);margin:4px 0;"></div>` : "") + (recLines || `<div class="muted-xs">本月暂无调用记录</div>`);
    }
  }

  async function refreshGeminiQuota(openModal = false) {
    try {
      const r = await fetch("/api/gemini-quota").then((x) => x.json());
      if (r?.ok && r.quota) {
        renderGeminiQuotaPill(r.quota);
        if (openModal) {
          renderGeminiQuotaModal(r.quota);
          $("geminiQuotaModal")?.classList.remove("hidden");
        }
      }
    } catch {}
  }

  $("geminiQuotaPill")?.addEventListener("click", (e) => {
    e.stopPropagation();
    $("aiGenFramesMenu")?.classList.add("hidden");
    refreshGeminiQuota(true);
  });
  $("gqSaveBtn")?.addEventListener("click", async () => {
    const body = {
      defaultModel: $("gqModelSelect")?.value || "gemini-nano-banana-2.1",
      monthlyBudgetUsd: Number($("gqBudgetInput")?.value || 100),
      hardCapUsd: Number($("gqCapInput")?.value || 95),
    };
    const adjRaw = String($("gqAdjustInput")?.value || "").trim();
    if (adjRaw !== "" && Number.isFinite(Number(adjRaw))) {
      body.adjustSpentUsd = Number(adjRaw);
      body.note = "审片台与 AI Studio 账单对账";
    }
    try {
      const r = await fetch("/api/gemini-quota", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then((x) => x.json());
      if (!r.ok) throw new Error(r.error || "保存失败");
      renderGeminiQuotaPill(r.quota);
      renderGeminiQuotaModal(r.quota);
      showToast("✅ Gemini 图片额度设置已保存（仅图片模型，严禁视频）");
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  });

  // 页面打开时自动续接正在跑的后台生图进度胶囊 + 加载 Gemini 额度胶囊
  fetch("/api/visual-frames-status")
    .then((r) => r.json())
    .then((res) => {
      if (res?.geminiQuota) renderGeminiQuotaPill(res.geminiQuota);
      else refreshGeminiQuota(false);
      if (res?.request && (res.request.state === "running" || res.request.state === "requested")) {
        state.frameGenPending = res.request;
        updateFrameGenPill(res.request, res.progress);
        startFrameGenPoll();
      }
    })
    .catch(() => {});

  const tlInner = $("tlTracksInner");
  if (tlInner) {
    tlInner.addEventListener("mousedown", (e) => {
      if (e.target.closest(".tl-flag, .beat-dot, .nudge-btn, .shot-resize-handle")) return;
      state.tlScrubbing = true;
      stopReelPlayback();
      seekTimelineByClientX(e.clientX, tlInner);
    });
    tlInner.addEventListener("mousemove", (e) => {
      if (state.tlScrubbing) {
        seekTimelineByClientX(e.clientX, tlInner);
      } else if (state.tlHoverScrub && !e.target.closest(".tl-flag, .beat-dot, .nudge-btn, .shot-resize-handle")) {
        seekTimelineByClientX(e.clientX, tlInner);
      }
    });
    window.addEventListener("mouseup", () => { state.tlScrubbing = false; });
  }

  $("tlHoverScrubChk")?.addEventListener("change", (e) => {
    state.tlHoverScrub = Boolean(e.target.checked);
    showToast(state.tlHoverScrub ? "⚡ 已开启时间线悬停快扫：鼠标划过即可实时预演" : "已关闭悬停快扫（按住拖动依然可用）");
  });
  $("tlQuickFlagBtn")?.addEventListener("click", dropQuickTimelineFlag);
  $("tlMarkInBtn")?.addEventListener("click", () => {
    state.tlRange.inSec = Number((state.currentTimeSec || 0).toFixed(1));
    renderTlRangeOverlay();
    window.DirectorChat?.onIoRangeUpdated?.();
    showToast(`已设起点 I：${fmtSec(state.tlRange.inSec)}`);
  });
  $("tlMarkOutBtn")?.addEventListener("click", () => {
    state.tlRange.outSec = Number((state.currentTimeSec || 0).toFixed(1));
    renderTlRangeOverlay();
    window.DirectorChat?.onIoRangeUpdated?.();
    showToast(`已设终点 O：${fmtSec(state.tlRange.outSec)}`);
  });
  $("tlClearRangeBtn")?.addEventListener("click", () => {
    state.tlRange = { inSec: null, outSec: null };
    renderTlRangeOverlay();
    window.DirectorChat?.onIoRangeUpdated?.();
  });

  $("aiGenFramesMenuBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    $("aiGenFramesMenu")?.classList.toggle("hidden");
  });
  $("quickUploadVideoTopBtn")?.addEventListener("click", () => $("videoFileInput")?.click());
  $("emptyUploadVideoBtn")?.addEventListener("click", () => $("videoFileInput")?.click());
  $("emptyPickRecentVideoBtn")?.addEventListener("click", async () => {
    await refreshRecentFilesInto($("recentModalList"), "video");
    $("recentFilesModal")?.classList.remove("hidden");
  });
  document.querySelectorAll(".ai-gen-opt").forEach((btn) => {
    btn.addEventListener("click", () => window.requestVisualFrames(btn.dataset.mode));
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".ai-gen-wrap")) $("aiGenFramesMenu")?.classList.add("hidden");
  });

  // BGM Optional Controls
  $("bgmFileInput").onchange = (e) => handleAudioUpload(e.target.files?.[0]);
  $("bgmFileInputMedia").onchange = (e) => handleAudioUpload(e.target.files?.[0]);
  $("bgmPickRecentBtn").onclick = async () => {
    await refreshRecentFilesInto($("recentModalList"), "audio");
    $("recentFilesModal").classList.remove("hidden");
  };
  $("bgmOffsetInput").onchange = () => {
    const v = getCurrentVideo();
    if (!v) return;
    const bgm = getSegState(v.id).bgm;
    bgm.offsetSec = Math.max(0, Number($("bgmOffsetInput").value) || 0);
    scheduleSave();
    if (bgm.url) drawBgmWaveform(bgm.url);
  };
  $("bgmVolInput").oninput = () => {
    const v = getCurrentVideo();
    if (!v) return;
    const vol = Number($("bgmVolInput").value);
    getSegState(v.id).bgm.volume = vol;
    $("bgmAudio").volume = vol;
    scheduleSave();
  };
  $("bgmTapBeatBtn").onclick = tapBeatNow;
  $("bgmAutoBeatBtn").onclick = autoDetectBgmBeats;
  $("bgmClearBeatsBtn").onclick = () => {
    const v = getCurrentVideo();
    if (!v) return;
    getSegState(v.id).bgm.beats = [];
    scheduleSave();
    renderBgmBeats(v);
  };
  $("bgmRemoveBtn").onclick = () => {
    const v = getCurrentVideo();
    if (!v) return;
    getSegState(v.id).bgm = { url: null, name: "", absPath: null, offsetSec: 0, volume: 0.35, beats: [] };
    scheduleSave();
    renderBgmUi(v);
    showToast("已移除音乐并隐藏音乐轨");
  };

  // Patch (锁前重后)
  $("patchToggleBtn").onclick = () => {
    const v = getCurrentVideo();
    if (!v) return;
    const p = getSegState(v.id).patch;
    p.enabled = !p.enabled;
    if (p.enabled && !p.cutSec) p.cutSec = Number(state.currentTimeSec.toFixed(1));
    scheduleSave();
    renderPatchUi(v);
    renderTimelineShots(v);
  };
  $("patchSetNowBtn").onclick = async () => {
    const v = getCurrentVideo();
    if (!v) return;
    const p = getSegState(v.id).patch;
    p.cutSec = Number(state.currentTimeSec.toFixed(1));
    const frame = await compositeCurrentFrameWithStrokes();
    if (frame) p.tailFramePath = frame.absPath;
    scheduleSave();
    renderPatchUi(v);
    renderTimelineShots(v);
    showToast(`✂️ 已锁定 00:00.0 ~ ${fmtSec(p.cutSec)} 并截取尾帧`);
  };
  $("patchCancelBtn").onclick = () => {
    const v = getCurrentVideo();
    if (!v) return;
    getSegState(v.id).patch.enabled = false;
    scheduleSave();
    renderPatchUi(v);
    renderTimelineShots(v);
  };
  document.querySelectorAll('input[name="patchMode"]').forEach((r) => {
    r.onchange = () => {
      const v = getCurrentVideo();
      if (!v) return;
      getSegState(v.id).patch.mode = r.value;
      scheduleSave();
    };
  });

  // Right Panel: Vision + Track Tabs + Scope + Composer
  const syncVision = (val) => {
    const v = getCurrentVideo();
    if (!v) return;
    getSegState(v.id).directorVision = val;
    $("directorVisionInput").value = val;
    $("compareVisionSync").value = val;
    scheduleSave();
  };
  $("directorVisionInput").oninput = () => syncVision($("directorVisionInput").value);
  $("compareVisionSync").oninput = () => syncVision($("compareVisionSync").value);
  $("visionExpandBtn").onclick = () => $("visionBox").classList.toggle("expanded");
  $("visionSpeechBtn").onclick = () => startSpeechInto($("directorVisionInput"), $("visionSpeechBtn"));
  $("annSpeechBtn").onclick = () => startSpeechInto($("annNoteInput"), $("annSpeechBtn"));

  document.querySelectorAll(".track-tab").forEach((b) => {
    b.onclick = () => selectTrack(b.dataset.track);
  });
  $("filterAllTrackBtn").onclick = () => {
    state.filterAllTracks = !state.filterAllTracks;
    $("filterAllTrackBtn").classList.toggle("active", state.filterAllTracks);
    const v = getCurrentVideo();
    if (v) renderAnnotationsList(v);
  };
  document.querySelectorAll(".scope-btn").forEach((b) => {
    b.onclick = () => { state.selectedScope = b.dataset.scope; syncScopeButtons(); };
  });
  $("addAnnBtn").onclick = addAnnotation;

  // Script/Storyboard Full Page
  document.querySelectorAll("[data-sbview]").forEach((b) => {
    b.onclick = () => {
      state.sbViewMode = b.dataset.sbview;
      document.querySelectorAll("[data-sbview]").forEach((x) => x.classList.toggle("active", x.dataset.sbview === state.sbViewMode));
      renderScriptBoardPage();
    };
  });
  document.querySelectorAll("[data-sbscope]").forEach((b) => {
    b.onclick = () => {
      state.sbScriptScope = b.dataset.sbscope;
      renderScriptBoardPage();
    };
  });
  if ($("sbQuickScreenBtn")) {
    // v2.4.9: 本集整集快播（优先读剧本表演流；没有剧本时按分镜镜头播）
    $("sbQuickScreenBtn").onclick = () => {
      if (!window.QuickScreening) return;
      const vids = getDocVideos();
      if (!vids.length) return showToast("当前没有可快播的段落");
      const scriptMd = vids
        .filter((v) => v.script?.text)
        .map((v) => `### ${v.script.heading || v.title}\n${v.script.text}`)
        .join("\n\n");
      let beats = scriptMd ? window.QuickScreening.beatsFromScript(scriptMd) : [];
      let label = "剧本表演流";
      if (!beats.length) {
        beats = vids.flatMap((v) => window.QuickScreening.beatsFromShots(getEffectiveShots(v), v.title, v.segNum));
        label = "分镜镜头";
      }
      window.QuickScreening.open({ title: `${state.currentDocName || "本集"} · ${label}`, variants: [{ label: "", beats }] });
    };
  }
  if ($("sbEpisodeLockBtn")) {
    $("sbEpisodeLockBtn").onclick = () => {
      const v = getCurrentVideo();
      if (!v || !state.draft) return;
      const docKey = v.docName || "__default__";
      state.draft.episodeScriptLocked = state.draft.episodeScriptLocked || {};
      const next = !state.draft.episodeScriptLocked[docKey];
      state.draft.episodeScriptLocked[docKey] = next;
      scheduleSave();
      renderScriptBoardPage();
      if (next) {
        // v2.4.8: 定稿即交棒总控 AI 进入 Stage 2 分镜
        fetch("/api/gate/script-lock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ docName: docKey }),
        })
          .then((r) => r.json())
          .then((d) =>
            showToast(
              d?.controllerListening
                ? `🟢 「${docKey}」剧本已定稿，已交棒总控 AI 开始写分镜，落盘后自动刷新`
                : `🟢 「${docKey}」剧本已定稿（总控 AI 未在线，回到 AI 对话说一句「继续」即可接上）`
            )
          )
          .catch(() => showToast(`🟢 「${docKey}」已标记剧本定稿`));
        return;
      }
      showToast(`🟡 已解除「${docKey}」剧本定稿状态，可继续精修剧本`);
    };
  }
  $("sbQuickScriptAnnBtn").onclick = () => {
    selectTrack("剧本");
    $("annNoteInput").focus();
  };
  $("sbEditScriptBtn").onclick = () => setScriptFullEditMode(true);
  $("sbCancelScriptBtn").onclick = () => setScriptFullEditMode(false);
  $("sbSaveScriptBtn").onclick = async () => {
    const v = getCurrentVideo();
    if (!v) return;
    await saveSegmentScriptText(v, v.script?.text || "", $("sbScriptTextarea").value);
  };
  $("sbScriptTextarea").addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      $("sbSaveScriptBtn").click();
    } else if (e.key === "Escape") {
      setScriptFullEditMode(false);
    }
  });

  // Uploads & Media Page
  $("mediaRefreshRecentBtn").onclick = () => refreshRecentFilesInto($("mediaRecentList"), state.recentFilter);
  document.querySelectorAll(".filter-chip[data-rfilter]").forEach((b) => {
    b.onclick = () => {
      state.recentFilter = b.dataset.rfilter;
      document.querySelectorAll(".filter-chip[data-rfilter]").forEach((x) => x.classList.toggle("active", x.dataset.rfilter === state.recentFilter));
      refreshRecentFilesInto($("mediaRecentList"), state.recentFilter);
    };
  });
  $("localVideoInput").onchange = async (e) => {
    const f = e.target.files?.[0];
    const v = getCurrentVideo();
    if (!f || !v) return;
    const res = await reviewApi.uploadVideo(state.currentDramaId, v.id, f);
    if (res.ok) {
      const segSt = getSegState(v.id);
      segSt.uploadedVideos.unshift(res.file);
      segSt.selectedVideoUrl = res.file.url;
      state.stageMode = "video";
      scheduleSave();
      renderCurrentSegment();
      renderSegmentBar();
      showToast("✅ 已导入本段成片视频");
    }
  };
  $("batchVideoInput").onchange = async (e) => {
    const files = [...(e.target.files || [])];
    const videos = getDocVideos();
    let matched = 0;
    for (const f of files) {
      const m = f.name.match(/(?:第|seg|ep|_|-|^)\s*0*(\d{1,2})/i);
      const target = m ? videos[Number(m[1]) - 1] : null;
      if (!target) continue;
      const res = await reviewApi.uploadVideo(state.currentDramaId, target.id, f);
      if (res.ok) {
        const segSt = getSegState(target.id);
        segSt.uploadedVideos.unshift(res.file);
        segSt.selectedVideoUrl = res.file.url;
        matched++;
      }
    }
    scheduleSave();
    renderAll();
    showToast(`📂 批量匹配导入完成：${matched} / ${files.length} 段`);
  };
  $("storyboardInput").onchange = async (e) => {
    const files = [...(e.target.files || [])];
    const v = getCurrentVideo();
    if (!files.length || !v) return;
    const segSt = getSegState(v.id);
    for (const f of files) {
      const res = await reviewApi.uploadStoryboard(state.currentDramaId, v.id, f);
      if (res.ok) segSt.storyboardImages.push(res.file);
    }
    state.stageMode = "reel";
    scheduleSave();
    renderCurrentSegment();
    showToast(`✅ 已导入 ${files.length} 张分镜图`);
  };
  $("refFileInput").onchange = (e) => handleRefUpload(e.target.files?.[0]);
  $("refFileInputMedia").onchange = (e) => handleRefUpload(e.target.files?.[0]);

  // Drag-and-drop on Main Viewer & Compare Reference Viewer
  const wireDrop = (el, onFile) => {
    el.addEventListener("dragover", (e) => e.preventDefault());
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      const f = e.dataTransfer?.files?.[0];
      if (f) onFile(f);
    });
  };
  wireDrop($("leftDropZone"), async (f) => {
    const v = getCurrentVideo();
    if (!v) return;
    if (f.type.startsWith("video/")) {
      const res = await reviewApi.uploadVideo(state.currentDramaId, v.id, f);
      if (res.ok) {
        const segSt = getSegState(v.id);
        segSt.uploadedVideos.unshift(res.file);
        segSt.selectedVideoUrl = res.file.url;
        state.stageMode = "video";
        scheduleSave();
        renderCurrentSegment();
        showToast("✅ 已拖入成片视频");
      }
    } else if (f.type.startsWith("image/")) {
      const res = await reviewApi.uploadStoryboard(state.currentDramaId, v.id, f);
      if (res.ok) {
        getSegState(v.id).storyboardImages.unshift(res.file);
        state.stageMode = "reel";
        scheduleSave();
        renderCurrentSegment();
        showToast("✅ 已拖入分镜图并切镜");
      }
    } else if (f.type.startsWith("audio/")) {
      handleAudioUpload(f);
    }
  });
  wireDrop($("rightDropZone"), handleRefUpload);

  // Cmd+V Clipboard Image Paste
  window.addEventListener("paste", async (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const imgItem = items.find((i) => i.type.startsWith("image/"));
    if (!imgItem) return;
    const f = imgItem.getAsFile();
    const v = getCurrentVideo();
    if (!f || !v) return;
    const res = await reviewApi.uploadStoryboard(state.currentDramaId, v.id, f);
    if (res.ok) {
      getSegState(v.id).storyboardImages.unshift(res.file);
      state.stageMode = "reel";
      scheduleSave();
      renderCurrentSegment();
      showToast("📋 已粘贴截图为当前段分镜图！");
    }
  });

  // Compare Page Controls
  $("quickRefSelect").onchange = () => {
    const v = getCurrentVideo();
    if (!v) return;
    getSegState(v.id).activeRefId = $("quickRefSelect").value || null;
    scheduleSave();
    renderComparePage();
    if (state.dualViewerOpen) syncDualRefViewer();
  };
  $("dualRefSelect").onchange = () => {
    const v = getCurrentVideo();
    if (!v) return;
    getSegState(v.id).activeRefId = $("dualRefSelect").value || null;
    scheduleSave();
    syncDualRefViewer();
  };
  $("dualRefPlayBtn").onclick = () => {
    const rv = $("dualRefVideo");
    if (rv.paused) rv.play(); else rv.pause();
  };
  $("refPlayBtn").onclick = () => {
    const rv = $("refVideo");
    if (rv.paused) {
      rv.currentTime = Number($("refInInput").value || 0);
      rv.play();
      $("refPlayBtn").textContent = "⏸ 暂停参考";
    } else {
      rv.pause();
      $("refPlayBtn").textContent = "▶ 播放参考";
    }
  };
  $("refVideo").ontimeupdate = () => {
    const rv = $("refVideo");
    $("refTimeReadout").textContent = fmtSec(rv.currentTime);
    const out = Number($("refOutInput").value || 0);
    if ($("refLoopChk").checked && out > 0 && rv.currentTime >= out) {
      rv.currentTime = Number($("refInInput").value || 0);
    }
  };
  $("refSetInBtn").onclick = () => {
    $("refInInput").value = Number($("refVideo").currentTime || 0).toFixed(1);
    saveRefRange();
  };
  $("refSetOutBtn").onclick = () => {
    $("refOutInput").value = Number($("refVideo").currentTime || 15).toFixed(1);
    saveRefRange();
  };
  $("refInInput").onchange = saveRefRange;
  $("refOutInput").onchange = saveRefRange;
  $("trimRefBtn").onclick = async () => {
    const v = getCurrentVideo();
    if (!v) return;
    const segSt = getSegState(v.id);
    if (!segSt.activeRefId) return showToast("请先上传或选择参考视频");
    showToast("✂️ 正在用 ffmpeg 截取精华小段…");
    const r = await reviewApi.trimReference(segSt.activeRefId, Number($("refInInput").value || 0), Number($("refOutInput").value || 15));
    if (r.ok) {
      segSt.trimmedRefPath = r.clip.absPath;
      scheduleSave();
      showToast("✅ 参考片精华段截取完成！");
    } else {
      showToast(r.error || "裁剪失败");
    }
  };
  $("cmpPlayBothBtn").onclick = () => {
    const ov = $("cmpOurVideo"), rv = $("refVideo");
    if (!ov.classList.contains("hidden")) ov.play().catch(() => {});
    if (!rv.classList.contains("hidden")) { rv.currentTime = Number($("refInInput").value || 0); rv.play().catch(() => {}); }
  };
  document.querySelectorAll(".dim-chk").forEach((c) => {
    c.onchange = () => {
      const v = getCurrentVideo();
      if (!v) return;
      getSegState(v.id).extractDims = [...document.querySelectorAll(".dim-chk:checked")].map((x) => x.value);
      scheduleSave();
    };
  });

  // Deliver Page
  $("fullPlayBtn").onclick = () => playFullEpisodeFrom(0);
  $("fullPauseBtn").onclick = () => { $("fullVideo").pause(); clearTimeout(state.fullTimer); };
  $("deliverTasteBtn").onclick = openTasteModal;
  $("deliverVersionBtn").onclick = openVersionsModal;
  $("deliverExportBtn").onclick = submitToAiAndExport;

  // Modals & Topbar Actions
  $("moyuwanBoardsBtn").onclick = () => {
    const pool = state.drama?.moyuwanStoryboardPool || [];
    $("moyuwanBoardsList").innerHTML = pool.length
      ? pool
          .map(
            (b, i) => `<div class="board-pool-card" data-pidx="${i}">
              <img src="${escapeHtml(b.url)}" alt="" />
              <div class="board-pool-cap"><span>分镜图 #${i + 1}</span><span class="btn btn-xs btn-accent">选用并切镜</span></div>
            </div>`
          )
          .join("")
      : `<div class="muted-note">未扫描到墨鱼丸分镜图</div>`;
    $("moyuwanBoardsList").querySelectorAll(".board-pool-card").forEach((c) => {
      c.onclick = () => bindMoyuwanPoolBoard(pool[Number(c.dataset.pidx)]);
    });
    $("moyuwanBoardsModal").classList.remove("hidden");
  };
  $("uploadDocBtn").onclick = () => $("uploadDocModal").classList.remove("hidden");
  $("uploadScriptFileInput").onchange = (e) => handleDocUpload("script", e.target.files?.[0]);
  $("uploadStoryboardFileInput").onchange = (e) => handleDocUpload("storyboard", e.target.files?.[0]);
  $("versionsBtn").onclick = openVersionsModal;
  $("saveToolSnapBtn").onclick = async () => {
    const ver = await window.uiPrompt("输入新版本号（例如 v2.1.2）：", $("toolVersionBadge").textContent);
    if (!ver) return;
    const note = await window.uiPrompt("版本说明：", "手动保存稳定版本");
    const r = await reviewApi.createToolSnapshot(ver.trim(), note || "");
    if (r.ok) { showToast(`✅ 已存工具版本 ${ver}`); openVersionsModal(); }
  };
  $("saveContentSnapBtn").onclick = async () => {
    const note = await window.uiPrompt("内容快照备注：", "手动保存剧本与分镜快照");
    if (note === null) return;
    const r = await reviewApi.createContentSnapshot(state.currentDramaId, state.currentDocName, note);
    if (r.ok) { showToast(`✅ 已存 ${r.snapshot.label}`); openVersionsModal(); }
  };
  if ($("pushMoyuwanStagingBtn")) {
    $("pushMoyuwanStagingBtn").onclick = () => window.pushCurrentWorkspaceToMoyuwanStaging?.();
  }
  $("refreshMoyuwanBtn").onclick = async () => {
    await loadSelectedDrama(state.currentDramaId, {
      preferDocName: state.currentDocName,
      preferVideoId: state.currentVideoId,
      preferShotIdx: state.reelShotIdx,
      preserveStageMode: true,
    });
    await checkAiStatusOnce();
    await refreshMoyuwanSyncStatus?.();
    showToast("🔄 已同步墨鱼丸最新媒体与 AI 回执");
  };
  if ($("episodePostAuditBtn")) {
    $("episodePostAuditBtn").onclick = () => runEpisodePostAudit();
  }
  $("submitAiBtn").onclick = submitToAiAndExport;
  $("aiLivePill").onclick = async () => {
    await checkAiStatusOnce();
    const title = state.aiStatus?.conversationTitle || "";
    if (title) {
      fetch("/api/open-antigravity", { method: "POST" }).catch(() => {});
      showToast(`🪟 正在唤起 Antigravity，请看左侧专窗「${title}」`);
    } else {
      showToast(state.aiStatus?.stage || "当前空闲");
    }
  };
  $("copyPromptBtn").onclick = async () => {
    await navigator.clipboard.writeText($("exportPromptInput").value);
    showToast("📋 指令已复制！");
  };
  $("lightboxMarkAssetBtn").onclick = () => {
    if (!state.lightboxAsset) return;
    $("assetLightbox").classList.add("hidden");
    switchPage("edit");
    selectTrack("资产底图");
    state.pendingAssetName = state.lightboxAsset.name;
    renderPendingAttach();
    $("annNoteInput").focus();
  };

  // 👈/👉 Compare Modal Controls
  $("cmpLeftBtn").onclick = () => { state.compareMode = "left"; renderCompareModal(); };
  $("cmpRightBtn").onclick = () => { state.compareMode = "right"; renderCompareModal(); };
  $("cmpBothBtn").onclick = () => { state.compareMode = "both"; renderCompareModal(); };
  if ($("cmpAbPkBtn")) $("cmpAbPkBtn").onclick = () => { state.compareMode = "ab_pk"; renderCompareModal(); };
  $("cmpDemoBtn").onclick = previewDemoRightButton;
  $("cmpPlayAfterBtn").onclick = playAfterRhythmFromModal;
  if ($("cmpPlayNeighborBtn")) $("cmpPlayNeighborBtn").onclick = () => playNeighborSequenceFromModal(false);
  if ($("tlRhythmReviewBtn")) $("tlRhythmReviewBtn").onclick = queueSegmentRhythmReview;
  $("cmpAdoptImgBtn").onclick = () => {
    const ann = (state.draft?.annotations || []).find((a) => a.id === state.activeCompareAnnId);
    const v = getCurrentVideo();
    if (!ann?.aiResponse?.previewImageUrl || !v || !ann.shotNo) return;
    const segSt = getSegState(v.id);
    if (!segSt.aiShotOverrides[String(ann.shotNo)]) segSt.aiShotOverrides[String(ann.shotNo)] = {};
    segSt.aiShotOverrides[String(ann.shotNo)].adoptedImageUrl = ann.aiResponse.previewImageUrl;
    scheduleSave();
    renderCurrentSegment();
    showToast(`✅ 已将 AI 新图正式嵌入时间线 镜${ann.shotNo}！`);
  };
  async function approveAnnotationAndSync(annId, opts = {}) {
    const { silent = false, skipValidate = false } = opts || {};
    const ann = (state.draft?.annotations || []).find((a) => a.id === annId);
    if (!ann) return false;
    // 若已由 AI 总检自动落盘，点击「确认满意（转绿）」仅转正式绿标不重复覆写磁盘
    if (ann.aiResponse?.status === "approved" && ann.aiResponse?.autoApplied) {
      delete ann.aiResponse.autoApplied;
      ann.aiResponse.confirmedByDirectorAt = new Date().toISOString();
      if (!silent) {
        scheduleSave();
        renderAll();
        window.DirectorChat?.render?.();
        $("compareAnnModal")?.classList.add("hidden");
        showToast("✅ 已确认满意（该镜已转为绿色已拍板状态）");
      }
      return true;
    }
    if (!ann.aiResponse) ann.aiResponse = { status: "approved", understoodIntent: "导演直接拍板确认" };
    else ann.aiResponse.status = "approved";
    delete ann.aiResponse.isDemo;
    ann.aiStatus = "done";

    let syncedShots = [];
    const baseV = (state.drama?.videos || []).find((x) => x.id === ann.videoId) || getCurrentVideo();
    const activePlan = getActiveVariantView(ann) || ann.aiResponse || {};
    // 若导演在「✨直说」模式下提到了其他段落，按 AI 自动定位的 autoJudgment.targetSegNum 精准落盘到对应段！
    const judgedSegNum = Number(activePlan?.autoJudgment?.targetSegNum || 0);
    const v =
      (judgedSegNum ? (getDocVideos() || []).find((x) => Number(x.segNum) === judgedSegNum) : null) || baseV;
    const multiList = Array.isArray(activePlan?.multiShotChanges) ? activePlan.multiShotChanges : [];

    const invalidateOldShotImage = (segObj, shotNoNum) => {
      if (!segObj || !shotNoNum) return;
      const segSt = getSegState(segObj.id);
      const k = String(shotNoNum);
      if (segSt.shotImages && segSt.shotImages[k]) delete segSt.shotImages[k];
      if (segSt.shotImageHashes && segSt.shotImageHashes[k]) delete segSt.shotImageHashes[k];
      if (segSt.aiShotOverrides?.[k]?.adoptedImageUrl) delete segSt.aiShotOverrides[k].adoptedImageUrl;
      segSt.invalidatedShots = segSt.invalidatedShots || {};
      segSt.invalidatedShots[k] = { at: new Date().toISOString(), reason: "已按AI方案拍板改写，旧图已撤下待重画" };
    };

    // v2.5.0 ⓪-A: 🟣 多段联动重排（方案 C 核心：一步替换受影响连续段 → N 段完整新版分镜 + 自动双轨同步剧本/台词单 + 顺延未改动段）
    const repSegsSpec = activePlan?.replaceSegments;
    if (Array.isArray(repSegsSpec?.segments) && repSegsSpec.segments.length && !ann.aiResponse?.segOpAppliedAt) {
      try {
        const rr = await reviewApi.replaceSegments({
          dramaId: state.currentDramaId,
          docName: v?.docName || state.currentDocName,
          annId: ann.id,
          replaceFromSegNum: Number(repSegsSpec.replaceFromSegNum || 1),
          replaceToSegNum: Number(repSegsSpec.replaceToSegNum || repSegsSpec.replaceFromSegNum || 1),
          segments: repSegsSpec.segments,
          bridgePlan: repSegsSpec.bridgePlan || null,
          fullScriptMarkdown: repSegsSpec.fullScriptMarkdown || "",
        });
        if (rr?.ok) {
          const fresh = await reviewApi.loadDrama(state.currentDramaId);
          if (fresh?.drama) state.drama = fresh.drama;
          if (fresh?.draft) state.draft = fresh.draft;
          if (rr.firstNewVideoId && (state.drama?.videos || []).some((x) => x.id === rr.firstNewVideoId)) {
            state.currentVideoId = rr.firstNewVideoId;
          }
          $("compareAnnModal")?.classList.add("hidden");
          state.sbViewMode = "shots";
          renderAll();
          window.DirectorChat?.render?.();
          const warnCnt = rr.validation?.warnings?.length || 0;
          showToast(
            rr.alreadyApplied
              ? "✅ 该多段重排方案此前已落盘"
              : `🟣 已一步重排为 ${rr.newSegNums?.length || repSegsSpec.segments.length} 段新版分镜（全集现共 ${rr.totalSegments} 段，未改动段自动顺延，剧本与台词单已同步${warnCnt ? ` · 提示${warnCnt}项` : " · 质检全绿"}）`
          );
          return;
        } else {
          showToast(`多段重排落盘失败：${rr?.error || "未知错误"}`);
          return;
        }
      } catch (err) {
        showToast(`多段重排落盘异常：${err?.message || err}`);
        return;
      }
    }

    // v2.4.6 ⓪-B: 整集剧本大重构兜底 → 落盘后服务端已自动派活后台重排受影响分镜，不再停机干等
    const scriptRewriteSpec = activePlan?.scriptRewrite;
    if (
      scriptRewriteSpec &&
      (scriptRewriteSpec.fullScriptMarkdown || scriptRewriteSpec.scriptSections?.length) &&
      !ann.aiResponse?.scriptRewriteAppliedAt
    ) {
      try {
        const sr = await reviewApi.applyScriptRewrite({
          dramaId: state.currentDramaId,
          docName: v?.docName || state.currentDocName,
          annId: ann.id,
          scriptRewrite: scriptRewriteSpec,
        });
        if (sr?.ok) {
          const fresh = await reviewApi.loadDrama(state.currentDramaId);
          if (fresh?.drama) state.drama = fresh.drama;
          if (fresh?.draft) state.draft = fresh.draft;
          $("compareAnnModal")?.classList.add("hidden");
          renderAll();
          window.DirectorChat?.render?.();
          showToast(
            sr.alreadyApplied
              ? "✅ 该重构方案此前已落盘"
              : sr.autoRebuildDispatched
              ? `🚀 已落盘并自动派活后台重排受影响分镜，完成后将自动热刷新！`
              : `📜 新版剧本已写入「${sr.scriptFileName || "02_拆段大纲"}」（请触发重排受影响段分镜）`
          );
          return;
        } else {
          showToast(`剧本重构落盘失败：${sr?.error || "未知错误"}`);
          return;
        }
      } catch (err) {
        showToast(`剧本重构落盘异常：${err?.message || err}`);
        return;
      }
    }

    // v2.4.4 ①: 整集插新段（加楔子 / 插中间过渡段 / 追加集尾）双轨落盘 + 自动跳转至新段
    const insSegSpec = activePlan?.insertSegment;
    if (insSegSpec?.shots?.length && !ann.aiResponse?.segOpAppliedAt) {
      try {
        const ir = await reviewApi.insertSegment({
          dramaId: state.currentDramaId,
          docName: v?.docName || state.currentDocName,
          annId: ann.id,
          insertAtSegNum: Number(insSegSpec.insertAtSegNum || ann.insertAtSegNum || 1),
          segment: insSegSpec,
          bridgePlan: insSegSpec.bridgePlan || null,
        });
        if (ir?.ok) {
          const fresh = await reviewApi.loadDrama(state.currentDramaId);
          if (fresh?.drama) state.drama = fresh.drama;
          if (fresh?.draft) state.draft = fresh.draft;
          if (ir.insertedVideoId && (state.drama?.videos || []).some((x) => x.id === ir.insertedVideoId)) {
            state.currentVideoId = ir.insertedVideoId;
          } else {
            const matchedNew = (getDocVideos() || []).find((x) => Number(x.segNum) === Number(ir.insertedSegNum));
            if (matchedNew) state.currentVideoId = matchedNew.id;
          }
          $("compareAnnModal")?.classList.add("hidden");
          renderAll();
          window.DirectorChat?.render?.();
          const warnTxt = ir.moyuwanWarning ? "（提示：本集已连墨鱼丸槽位，建议剧本定稿后统一重推）" : "";
          showToast(
            ir.alreadyApplied
              ? "✅ 该插段方案此前已落盘，无需重复插入"
              : `🟣 已插入并跳转至新第${String(ir.insertedSegNum).padStart(2, "0")}段（现共 ${ir.totalSegments} 段，旧图已顺延不串位！）${warnTxt}`
          );
          return;
        } else {
          showToast(`插段落盘失败：${ir?.error || "未知错误"}`);
          return;
        }
      } catch (err) {
        showToast(`插段落盘异常：${err?.message || err}`);
        return;
      }
    }

    // v2.4.4 ②: 整集删除指定段双轨落盘
    const delSegSpec = activePlan?.deleteSegment;
    if (delSegSpec?.targetSegNum && !ann.aiResponse?.segOpAppliedAt) {
      try {
        const dr = await reviewApi.deleteSegment({
          dramaId: state.currentDramaId,
          docName: v?.docName || state.currentDocName,
          annId: ann.id,
          targetSegNum: Number(delSegSpec.targetSegNum),
        });
        if (dr?.ok) {
          const fresh = await reviewApi.loadDrama(state.currentDramaId);
          if (fresh?.drama) state.drama = fresh.drama;
          if (fresh?.draft) state.draft = fresh.draft;
          $("compareAnnModal")?.classList.add("hidden");
          renderAll();
          window.DirectorChat?.render?.();
          showToast(
            dr.alreadyApplied
              ? "✅ 该删段方案此前已落盘"
              : `🔴 已删除第${String(dr.deletedSegNum).padStart(2, "0")}段并自动前移后续段号（现共 ${dr.totalSegments} 段）`
          );
          return;
        } else {
          showToast(`删段落盘失败：${dr?.error || "未知错误"}`);
          return;
        }
      } catch (err) {
        showToast(`删段落盘异常：${err?.message || err}`);
        return;
      }
    }

    // v2.4.4 ③: 段内统一原子镜操作（insert / delete / split / update）+ 5 处 draft 索引精准平移
    const opsList = Array.isArray(activePlan?.shotOps) && activePlan.shotOps.length ? activePlan.shotOps : null;
    if (v && opsList && !ann.aiResponse?.opsAppliedAt) {
      try {
        const or = await reviewApi.applyShotOps({
          dramaId: state.currentDramaId,
          docName: v.docName,
          segNum: v.segNum,
          videoId: v.id,
          annId: ann.id,
          ops: opsList,
        });
        if (or?.ok) {
          const fresh = await reviewApi.loadDrama(state.currentDramaId);
          if (fresh?.drama) state.drama = fresh.drama;
          if (fresh?.draft) state.draft = fresh.draft;
          $("compareAnnModal")?.classList.add("hidden");
          renderAll();
          window.DirectorChat?.render?.();
          const so = or.summaryOps || {};
          const parts = [];
          if (so.inserted) parts.push(`+${so.inserted}镜`);
          if (so.deleted) parts.push(`-${so.deleted}镜`);
          if (so.split) parts.push(`拆${so.split}镜`);
          if (so.updated) parts.push(`改${so.updated}镜`);
          showToast(
            or.alreadyApplied
              ? "✅ 该镜操作此前已落盘，无需重复执行"
              : `🎯 镜操作已落盘（${parts.join(" / ") || "已更新"} · 现全段 ${or.totalDuration ?? "?"}s · 共 ${or.shotCount ?? "?"} 镜，图号与批注索引已安全对齐！）`
          );
          return;
        } else {
          showToast(`镜操作落盘失败：${or?.error || "未知错误"}`);
          return;
        }
      } catch (err) {
        showToast(`镜操作落盘异常：${err?.message || err}`);
        return;
      }
    }

    const splitSpec = activePlan?.splitShot;
    if (v && splitSpec?.shots?.length >= 2 && !ann.aiResponse?.splitAppliedAt) {
      try {
        const sr = await reviewApi.splitShot({
          dramaId: state.currentDramaId,
          docName: v.docName,
          segNum: v.segNum,
          videoId: v.id,
          annId: ann.id,
          shotNo: Number(splitSpec.targetShotNo || ann.shotNo || 1),
          newShots: splitSpec.shots,
        });
        if (sr?.ok) {
          const fresh = await reviewApi.loadDrama(state.currentDramaId);
          if (fresh?.drama) state.drama = fresh.drama;
          if (fresh?.draft) state.draft = fresh.draft;
          $("compareAnnModal")?.classList.add("hidden");
          renderAll();
          window.directorChatPanel?.render?.();
          const nosTxt = (sr.newShotNos || []).map((n) => `镜${n}`).join(" + ");
          showToast(
            sr.alreadyApplied
              ? "✅ 该拆镜方案此前已落盘，无需重复拆分"
              : `✂️ 已拆镜落盘${activePlan?._variantLabel ? `【${activePlan._variantLabel}】` : ""}：原镜${splitSpec.targetShotNo} → ${nosTxt}（现全段 ${sr.totalDuration ?? "?"}s · 共 ${sr.shotCount ?? "?"} 镜，后续镜号与旧图索引已自动顺延！）`
          );
          return;
        } else {
          showToast(`拆镜落盘失败：${sr?.error || "未知错误"}`);
          return;
        }
      } catch (err) {
        showToast(`拆镜落盘异常：${err?.message || err}`);
        return;
      }
    }

    const preBackup = ann._preApproveBackup || {
      savedAt: new Date().toISOString(),
      videoId: v?.id || ann.videoId || "",
      docName: v?.docName || state.currentDocName || "",
      segNum: v?.segNum || null,
      shots: [],
      scriptPatch: null,
    };
    const recordShotBeforeMutate = (segObj, shotNoNum) => {
      if (!segObj || !shotNoNum) return;
      if (preBackup.shots.some((x) => x.videoId === segObj.id && Number(x.shotNo) === Number(shotNoNum))) return;
      const rawShot = (segObj.shots || []).find((x) => Number(x.shotNo) === Number(shotNoNum));
      if (!rawShot) return;
      const segSt = getSegState(segObj.id);
      const k = String(shotNoNum);
      const hasDurOv = Boolean(segSt.shotDurationOverrides && Object.prototype.hasOwnProperty.call(segSt.shotDurationOverrides, k));
      preBackup.shots.push({
        videoId: segObj.id,
        docName: segObj.docName || state.currentDocName || "",
        segNum: segObj.segNum,
        shotNo: Number(shotNoNum),
        duration: rawShot.duration,
        camera: rawShot.camera || "",
        action: rawShot.action || "",
        vfx: rawShot.vfx || "",
        reaction: rawShot.reaction || "",
        env: rawShot.env || "",
        sfx: rawShot.sfx || "",
        dialogue: rawShot.dialogue || "无对白",
        hadDurationOverride: hasDurOv,
        prevDurationOverride: hasDurOv ? segSt.shotDurationOverrides[k] : undefined,
        prevShotImage: segSt.shotImages?.[k] ? { ...segSt.shotImages[k] } : null,
        prevShotImageHash: segSt.shotImageHashes?.[k] || null,
      });
    };

    if (v && multiList.length) {
      for (const ms of multiList) {
        const sNo = Number(ms.shotNo);
        if (!sNo) continue;
        const rawShot = (v.shots || []).find((x) => Number(x.shotNo) === sNo);
        if (!ms.camera && !ms.action && !ms.vfx && !ms.reaction && !ms.env && !ms.sfx && !ms.dialogue && ms.duration == null) continue;
        recordShotBeforeMutate(v, sNo);
        const visualChanged = Boolean(
          (ms.camera && ms.camera.trim() !== String(rawShot?.camera || "").trim()) ||
          (ms.action && ms.action.trim() !== String(rawShot?.action || "").trim()) ||
          (ms.vfx && ms.vfx.trim() !== String(rawShot?.vfx || "").trim())
        );
        try {
          const r = await reviewApi.updateShotFields({
            dramaId: state.currentDramaId,
            docName: v.docName,
            segNum: v.segNum,
            shotNo: sNo,
            duration: ms.duration != null && Number(ms.duration) > 0 ? Number(ms.duration) : undefined,
            camera: ms.camera || rawShot?.camera || "",
            action: ms.action || rawShot?.action || "",
            vfx: ms.vfx || undefined,
            reaction: ms.reaction || undefined,
            env: ms.env || undefined,
            sfx: ms.sfx || rawShot?.sfx || "",
            dialogue: ms.dialogue || rawShot?.dialogue || "无对白",
          });
          if (r?.ok) {
            syncedShots.push(sNo);
            if (r.totalDuration != null) v.duration = Number(r.totalDuration);
            if (rawShot) {
              if (ms.duration != null && Number(ms.duration) > 0) rawShot.duration = Number(ms.duration);
              if (ms.camera) rawShot.camera = ms.camera.trim();
              if (ms.action) rawShot.action = ms.action.trim();
              if (ms.vfx) rawShot.vfx = ms.vfx.trim();
              if (ms.reaction) rawShot.reaction = ms.reaction.trim();
              if (ms.env) rawShot.env = ms.env.trim();
              if (ms.sfx) rawShot.sfx = ms.sfx.trim();
              if (ms.dialogue) {
                rawShot.dialogue = ms.dialogue.trim() || "无对白";
                rawShot.isSilent = rawShot.dialogue === "无对白";
              }
            }
            if (visualChanged) invalidateOldShotImage(v, sNo);
          }
          if (ms.duration != null && Number(ms.duration) > 0) {
            const segSt = getSegState(v.id);
            segSt.shotDurationOverrides = segSt.shotDurationOverrides || {};
            segSt.shotDurationOverrides[String(sNo)] = Number(ms.duration);
          }
        } catch {}
      }
    } else {
      const pc = activePlan?.proposedChanges || {};
      const ba = activePlan?.beforeAfter || {};
      const newDur = pc.duration != null ? Number(pc.duration) : Array.isArray(ba.duration) ? parseFloat(ba.duration[1]) : NaN;
      const newCam = pc.camera || (Array.isArray(ba.camera) ? ba.camera[1] : "");
      const newAct = pc.action || (Array.isArray(ba.action) ? ba.action[1] : "");
      const newVfx = pc.vfx || (Array.isArray(ba.vfx) ? ba.vfx[1] : "");
      const newReact = pc.reaction || (Array.isArray(ba.reaction) ? ba.reaction[1] : "");
      const newEnv = pc.env || (Array.isArray(ba.env) ? ba.env[1] : "");
      const newSfx = pc.sfx || (Array.isArray(ba.sfx) ? ba.sfx[1] : "");
      const newDlg = pc.dialogue || (Array.isArray(ba.dialogue) ? ba.dialogue[1] : "");
      const targetSingleShotNo = Number(pc.shotNo || activePlan?.autoJudgment?.targetShotNo || ann.shotNo || 0);

      if (v && targetSingleShotNo && (newCam || newAct || newVfx || newReact || newEnv || newSfx || newDlg || (!Number.isNaN(newDur) && newDur > 0))) {
        const rawShot = (v.shots || []).find((x) => Number(x.shotNo) === targetSingleShotNo);
        recordShotBeforeMutate(v, targetSingleShotNo);
        const visualChanged = Boolean(
          (newCam && newCam.trim() !== String(rawShot?.camera || "").trim()) ||
          (newAct && newAct.trim() !== String(rawShot?.action || "").trim()) ||
          (newVfx && newVfx.trim() !== String(rawShot?.vfx || "").trim())
        );
        try {
          const r = await reviewApi.updateShotFields({
            dramaId: state.currentDramaId,
            docName: v.docName,
            segNum: v.segNum,
            shotNo: targetSingleShotNo,
            duration: !Number.isNaN(newDur) && newDur > 0 ? newDur : undefined,
            camera: newCam || rawShot?.camera || "",
            action: newAct || rawShot?.action || "",
            vfx: newVfx || undefined,
            reaction: newReact || undefined,
            env: newEnv || undefined,
            sfx: newSfx || rawShot?.sfx || "",
            dialogue: newDlg || rawShot?.dialogue || "无对白",
          });
          if (r?.ok) {
            syncedShots.push(targetSingleShotNo);
            if (r.totalDuration != null) v.duration = Number(r.totalDuration);
            if (rawShot) {
              if (!Number.isNaN(newDur) && newDur > 0) rawShot.duration = newDur;
              if (newCam) rawShot.camera = newCam.trim();
              if (newAct) rawShot.action = newAct.trim();
              if (newVfx) rawShot.vfx = newVfx.trim();
              if (newReact) rawShot.reaction = newReact.trim();
              if (newEnv) rawShot.env = newEnv.trim();
              if (newSfx) rawShot.sfx = newSfx.trim();
              if (newDlg) {
                rawShot.dialogue = newDlg.trim() || "无对白";
                rawShot.isSilent = rawShot.dialogue === "无对白";
              }
            }
            if (visualChanged && !ann.aiResponse?.previewImageUrl) {
              invalidateOldShotImage(v, targetSingleShotNo);
            }
          }
          if (!Number.isNaN(newDur) && newDur > 0) {
            const segSt = getSegState(v.id);
            segSt.shotDurationOverrides = segSt.shotDurationOverrides || {};
            segSt.shotDurationOverrides[String(targetSingleShotNo)] = newDur;
          }
        } catch {}
      }
    }

    // 若包含上游剧本微调补丁，顺手同步落盘到 02_拆段大纲/
    let scriptSynced = false;
    const sp = activePlan?.scriptPatch || ann.aiResponse?.scriptPatch;
    if (sp?.needed && sp?.after && sp?.scriptFileName) {
      try {
        const sr = await fetch("/api/update-segment-script", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dramaId: state.currentDramaId,
            docName: v?.docName || state.currentDocName,
            scriptFileName: sp.scriptFileName,
            segNum: sp.segNum || v?.segNum || 1,
            oldText: sp.before || "",
            newText: sp.after,
          }),
        }).then((r) => r.json());
        if (sr?.ok) {
          scriptSynced = true;
          if (!preBackup.scriptPatch && sp.before) {
            preBackup.scriptPatch = {
              scriptFileName: sp.scriptFileName,
              segNum: sp.segNum || v?.segNum || 1,
              before: sp.before,
              after: sp.after,
            };
          }
        }
      } catch {}
    }

    // 若包含按导演新意自动生成的邻段过渡补丁（neighborPatch），拍板时严审范围：只允许自动写入本集相邻段（当前段±1），绝不跨集误写本集已有段落！
    let neighborSynced = false;
    let crossEpisodeSaved = false;
    const np = activePlan?.neighborPatch || ann.aiResponse?.neighborPatch;
    if (np && np.needed !== false && np.shotNo && (np.camera || np.action || np.dialogue)) {
      const curSegNum = Number(v?.segNum || 0);
      const targetSegNum = Number(np.targetSegNum || 0);
      const docVidsAll = getDocVideos();
      const targetSegObj = targetSegNum > 0 ? docVidsAll.find((x) => Number(x.segNum) === targetSegNum) : null;
      const isSafeAdjacentSameEp = Boolean(curSegNum > 0 && targetSegObj && Math.abs(targetSegNum - curSegNum) === 1);
      if (isSafeAdjacentSameEp) {
        recordShotBeforeMutate(targetSegObj, Number(np.shotNo));
        try {
          const nr = await reviewApi.updateShotFields({
            dramaId: state.currentDramaId,
            docName: v?.docName || state.currentDocName,
            segNum: targetSegNum,
            shotNo: Number(np.shotNo),
            camera: np.camera || "",
            action: np.action || "",
            vfx: np.vfx || undefined,
            sfx: np.sfx || "",
            dialogue: np.dialogue || "无对白",
          });
          if (nr?.ok) neighborSynced = true;
        } catch {}
      } else if (v) {
        const curSegSt = getSegState(v.id);
        curSegSt.crossEpisodeHandoff = {
          targetSegNum,
          targetSegTitle: np.targetSegTitle || "",
          shotNo: Number(np.shotNo),
          camera: np.camera || "",
          action: np.action || "",
          dialogue: np.dialogue || "",
          reason: np.reason || "跨集或非相邻段衔接补丁（已防呆拦截，未误写本集其他段）",
          savedAt: new Date().toISOString(),
        };
        crossEpisodeSaved = true;
      }
    }

    // 若本次修改涉及本段尾镜或跨段联动，给紧邻下一段标 ⚠️ 黄灯提醒核对衔接
    if (v && syncedShots.length) {
      const docVids = getDocVideos();
      const idx = docVids.findIndex((x) => x.id === v.id);
      const lastShotNo = (v.shots || []).length ? Number(v.shots[v.shots.length - 1].shotNo) : 0;
      const touchedBoundary = syncedShots.includes(lastShotNo) || ann.aiResponse?.continuityCheck?.status === "ripple_adapt";
      if (touchedBoundary && idx >= 0 && idx < docVids.length - 1) {
        const nextSegSt = getSegState(docVids[idx + 1].id);
        nextSegSt.upstreamChanged = true;
        nextSegSt.upstreamSourceTitle = v.title;
      }
    }

    const diskSynced = syncedShots.length > 0;
    if (diskSynced && v) {
      const curSegSt = getSegState(v.id);
      curSegSt.needsMoyuwanSync = true;
      curSegSt.lastApprovedAt = new Date().toISOString();
    }
    if (neighborSynced && np?.targetSegNum) {
      const nbVid = getDocVideos().find((x) => Number(x.segNum) === Number(np.targetSegNum));
      if (nbVid) {
        const nbSt = getSegState(nbVid.id);
        nbSt.needsMoyuwanSync = true;
      }
    }
    let qaNote = "";
    if (!skipValidate && diskSynced && (v?.docName || state.currentDocName)) {
      try {
        const qa = await fetch("/api/validate-storyboard", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ docName: v?.docName || state.currentDocName }),
        }).then((r) => r.json());
        if (qa?.ok && !qa.skipped) {
          qaNote = qa.errors > 0 ? `｜⚠️本地质检 ${qa.errors}错/${qa.warnings}警` : `｜✅1秒质检通过(${qa.warnings}警)`;
        }
      } catch {}
    }

    if (v && ann.shotNo && ann.aiResponse?.previewImageUrl) {
      const segSt = getSegState(v.id);
      if (!segSt.aiShotOverrides[String(ann.shotNo)]) segSt.aiShotOverrides[String(ann.shotNo)] = {};
      segSt.aiShotOverrides[String(ann.shotNo)].adoptedImageUrl = ann.aiResponse.previewImageUrl;
      segSt.shotImages = segSt.shotImages || {};
      segSt.shotImages[String(ann.shotNo)] = {
        url: ann.aiResponse.previewImageUrl,
        absPath: ann.aiResponse.previewImageAbsPath || "",
        name: `镜${ann.shotNo} 拍板定稿图`,
      };
    }

    if (preBackup.shots.length || preBackup.scriptPatch) {
      ann._preApproveBackup = preBackup;
    }
    ann.aiResponse.approvedVariantIdx = Number(ann.aiResponse.selectedVariantIdx ?? 0);

    if (!silent) {
      scheduleSave();
      renderAll();
      $("compareAnnModal")?.classList.add("hidden");
      showToast(
        diskSynced
          ? `✅ ${syncedShots.map((n) => `镜${n}`).join("+")} 已落盘${neighborSynced ? "+同步邻段过渡" : ""}${crossEpisodeSaved ? "+跨集交接已记(防误写本集)" : ""}${scriptSynced ? "+同步剧本" : ""}${qaNote}`
          : "✅ 已拍板定稿！"
      );
    }
    return true;
  }

  async function batchApproveAnnotations(annIds = null, opts = {}) {
    const sourceLabel = opts?.sourceLabel || "一键落盘";
    const docVids = getDocVideos() || [];
    const docVidSet = new Set(docVids.map((x) => x.id));
    const allAnns = state.draft?.annotations || [];
    const targets = Array.isArray(annIds)
      ? annIds
          .map((id) => allAnns.find((a) => a.id === id))
          .filter((a) => a && a.aiResponse && a.aiResponse.status !== "approved")
      : allAnns.filter((a) => docVidSet.has(a.videoId) && a.aiResponse && a.aiResponse.status === "proposed");

    if (!targets.length) {
      showToast("当前没有 ✨待验 方案需要落盘");
      return { ok: true, count: 0 };
    }

    // 先自动打一个整集版本快照，确保随时可一键回滚
    try {
      await reviewApi.createContentSnapshot(
        state.currentDramaId,
        state.currentDocName,
        `${sourceLabel}前自动快照（${targets.length}条）`
      );
    } catch {}

    let okCount = 0;
    for (const ann of targets) {
      try {
        const res = await approveAnnotationAndSync(ann.id, { silent: true, skipValidate: true });
        if (res !== false) okCount++;
      } catch {}
    }

    let qaNote = "";
    if (okCount > 0 && state.currentDocName) {
      try {
        const qa = await fetch("/api/validate-storyboard", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ docName: state.currentDocName }),
        }).then((r) => r.json());
        if (qa?.ok && !qa.skipped) {
          qaNote = qa.errors > 0 ? `｜⚠️本地质检 ${qa.errors}错/${qa.warnings}警` : `｜✅质检通过(${qa.warnings}警)`;
        }
      } catch {}
    }

    try {
      await reviewApi.saveDraft(state.currentDramaId, state.draft);
    } catch {
      scheduleSave();
    }
    $("compareAnnModal")?.classList.add("hidden");
    renderAll();
    window.DirectorChat?.render?.();
    showToast(
      `✅ ${sourceLabel}完成（${okCount}/${targets.length} 条已写入正式分镜${qaNote} · 已自动存版本快照，随时可点单条「撤销」或「版本」回滚）`,
      { durationMs: 5500 }
    );
    return { ok: true, count: okCount, total: targets.length };
  }
  async function undoApprovedAnnotation(annId) {
    const ann = (state.draft?.annotations || []).find((a) => a.id === annId);
    if (!ann || !ann.aiResponse) return;
    if (ann.aiResponse.status !== "approved") {
      showToast("当前还未拍板，无需撤销");
      return;
    }

    // 1) 「已合并关闭」未改写磁盘，直接退回待验
    if (ann.aiResponse.dismissedAsMerged) {
      delete ann.aiResponse.dismissedAsMerged;
      ann.aiResponse.status = "proposed";
      ann.aiStatus = "done";
      scheduleSave();
      renderAll();
      window.DirectorChat?.render?.();
      if (state.activeCompareAnnId === annId && !$("compareAnnModal")?.classList.contains("hidden")) {
        renderCompareModal();
      }
      showToast("↩️ 已撤销「已合并」，状态回到「✨待验」");
      return;
    }

    // 2) 拆镜 / 增删段 / 整集剧本大重构改变了镜号或段号，直接引导至「🕒 版本」快照一键还原
    if (
      ann.aiResponse.splitAppliedAt ||
      ann.aiResponse.opsAppliedAt ||
      ann.aiResponse.segOpAppliedAt ||
      ann.aiResponse.scriptRewriteAppliedAt
    ) {
      $("compareAnnModal")?.classList.add("hidden");
      openVersionsModal();
      showToast("🕒 该条为拆镜/增删段结构改动，已打开「版本历史」，点对应快照「回滚」即可一键还原");
      return;
    }

    // 3) 收集改前原版镜头快照（优先 _preApproveBackup，兼容此前已拍板镜头的 origSnapshot）
    const backup = ann._preApproveBackup || null;
    let restoreList = Array.isArray(backup?.shots) && backup.shots.length ? backup.shots : [];
    if (!restoreList.length && ann.origSnapshot) {
      const baseV = (state.drama?.videos || []).find((x) => x.id === ann.videoId) || getCurrentVideo();
      const activePlan = getActiveVariantView(ann) || ann.aiResponse || {};
      const judgedSegNum = Number(activePlan?.autoJudgment?.targetSegNum || 0);
      const targetV = (judgedSegNum ? (getDocVideos() || []).find((x) => Number(x.segNum) === judgedSegNum) : null) || baseV;
      const targetShotNo = Number(activePlan?.proposedChanges?.shotNo || activePlan?.autoJudgment?.targetShotNo || ann.shotNo || 0);
      const orig = ann.origSnapshot || {};
      const hasOrigData = Boolean(orig.camera || orig.action || orig.dialogue || (orig.duration != null && Number(orig.duration) > 0));
      if (targetV && targetShotNo && hasOrigData) {
        restoreList = [
          {
            videoId: targetV.id,
            docName: targetV.docName || state.currentDocName || "",
            segNum: targetV.segNum,
            shotNo: targetShotNo,
            duration: orig.duration,
            camera: orig.camera || "",
            action: orig.action || "",
            vfx: orig.vfx,
            reaction: orig.reaction,
            env: orig.env,
            sfx: orig.sfx || "",
            dialogue: orig.dialogue || "无对白",
          },
        ];
      }
    }

    if (!restoreList.length) {
      $("compareAnnModal")?.classList.add("hidden");
      openVersionsModal();
      showToast("🕒 未找到本镜改前备份，已打开「版本历史」供一键回滚");
      return;
    }

    const undoBtn = $("cmpUndoApproveBtn");
    if (undoBtn) {
      undoBtn.disabled = true;
      undoBtn.textContent = "⏳ 正在恢复改前原版…";
    }

    const restoredShots = [];
    let scriptReverted = false;
    try {
      for (const it of restoreList) {
        const r = await reviewApi.updateShotFields({
          dramaId: state.currentDramaId,
          docName: it.docName,
          segNum: it.segNum,
          shotNo: it.shotNo,
          duration: it.duration != null && Number(it.duration) > 0 ? Number(it.duration) : undefined,
          camera: it.camera,
          action: it.action,
          vfx: typeof it.vfx === "string" ? it.vfx : undefined,
          reaction: typeof it.reaction === "string" ? it.reaction : undefined,
          env: typeof it.env === "string" ? it.env : undefined,
          sfx: it.sfx,
          dialogue: it.dialogue || "无对白",
        });
        if (r?.ok) {
          restoredShots.push(Number(it.shotNo));
          const segObj =
            (state.drama?.videos || []).find((x) => x.id === it.videoId) ||
            (getDocVideos() || []).find((x) => Number(x.segNum) === Number(it.segNum));
          if (segObj) {
            if (r.totalDuration != null) segObj.duration = Number(r.totalDuration);
            const rawShot = (segObj.shots || []).find((x) => Number(x.shotNo) === Number(it.shotNo));
            if (rawShot) {
              if (it.duration != null && Number(it.duration) > 0) rawShot.duration = Number(it.duration);
              if (typeof it.camera === "string") rawShot.camera = it.camera.trim();
              if (typeof it.action === "string") rawShot.action = it.action.trim();
              if (typeof it.vfx === "string") rawShot.vfx = it.vfx.trim();
              if (typeof it.reaction === "string") rawShot.reaction = it.reaction.trim();
              if (typeof it.env === "string") rawShot.env = it.env.trim();
              if (typeof it.sfx === "string") rawShot.sfx = it.sfx.trim();
              if (typeof it.dialogue === "string") {
                rawShot.dialogue = it.dialogue.trim() || "无对白";
                rawShot.isSilent = rawShot.dialogue === "无对白";
              }
            }
            const segSt = getSegState(segObj.id);
            const k = String(it.shotNo);
            if (segSt.shotDurationOverrides) {
              if (it.hadDurationOverride) segSt.shotDurationOverrides[k] = it.prevDurationOverride;
              else delete segSt.shotDurationOverrides[k];
            }
            if (it.prevShotImage) {
              segSt.shotImages = segSt.shotImages || {};
              segSt.shotImages[k] = it.prevShotImage;
              if (it.prevShotImageHash) {
                segSt.shotImageHashes = segSt.shotImageHashes || {};
                segSt.shotImageHashes[k] = it.prevShotImageHash;
              }
              if (segSt.invalidatedShots?.[k]) delete segSt.invalidatedShots[k];
            }
          }
        }
      }

      if (backup?.scriptPatch?.scriptFileName && backup.scriptPatch.before && backup.scriptPatch.after) {
        try {
          const sr = await fetch("/api/update-segment-script", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              dramaId: state.currentDramaId,
              docName: backup.docName || state.currentDocName,
              scriptFileName: backup.scriptPatch.scriptFileName,
              segNum: backup.scriptPatch.segNum || 1,
              oldText: backup.scriptPatch.after,
              newText: backup.scriptPatch.before,
            }),
          }).then((res) => res.json());
          if (sr?.ok) scriptReverted = true;
        } catch {}
      }

      if (!restoredShots.length) {
        showToast("撤销失败：未匹配到可恢复的镜头区块，可点右上角「🕒 版本」回滚");
        if (undoBtn) {
          undoBtn.disabled = false;
          undoBtn.textContent = "↩ 撤销拍板·恢复改前";
        }
        return;
      }

      ann.aiResponse.status = "reverted";
      ann.aiResponse.revertedAt = new Date().toISOString();
      delete ann.aiResponse.autoApplied;
      delete ann.aiResponse.approvedVariantIdx;
      delete ann._preApproveBackup;
      scheduleSave();
      renderAll();
      window.DirectorChat?.render?.();
      setTimeout(() => window.refreshMoyuwanSyncStatus?.(), 1500);
      if (state.activeCompareAnnId === annId && !$("compareAnnModal")?.classList.contains("hidden")) {
        renderCompareModal();
      }
      showToast(
        `📌 已回滚原版：${restoredShots.map((n) => `镜${n}`).join("+")} 已恢复改前原版${scriptReverted ? "+还原剧本" : ""}并同步磁盘`
      );
    } catch (err) {
      showToast(`撤销拍板异常：${err?.message || err}`);
      if (undoBtn) {
        undoBtn.disabled = false;
        undoBtn.textContent = "↩ 撤销·改回不变";
      }
    }
  }
  async function keepAnnotationUnchanged(annId) {
    const ann = (state.draft?.annotations || []).find((a) => a.id === annId);
    if (!ann || !ann.aiResponse) return;
    if (ann.aiResponse.status === "approved") {
      return undoApprovedAnnotation(annId);
    }
    ann.aiResponse.status = "reverted";
    ann.aiResponse.revertedAt = new Date().toISOString();
    ann.aiStatus = "done";
    scheduleSave();
    renderAll();
    window.DirectorChat?.render?.();
    if (state.activeCompareAnnId === annId && !$("compareAnnModal")?.classList.contains("hidden")) {
      $("compareAnnModal")?.classList.add("hidden");
    }
    const lbl = ann.shotNo ? `镜${ann.shotNo}` : "该条";
    showToast(`📌 ${lbl} 已标为「不变」（保留原版，不再算待验；随时可点它重新拍板）`);
  }
  window.approveAnnotationAndSync = approveAnnotationAndSync;
  window.batchApproveAnnotations = batchApproveAnnotations;
  window.undoApprovedAnnotation = undoApprovedAnnotation;
  window.keepAnnotationUnchanged = keepAnnotationUnchanged;
  $("cmpApproveBtn").onclick = () => approveAnnotationAndSync(state.activeCompareAnnId);
  if ($("cmpUndoApproveBtn")) {
    $("cmpUndoApproveBtn").onclick = () => keepAnnotationUnchanged(state.activeCompareAnnId);
  }
  $("cmpRejectBtn").onclick = () => {
    const inp = $("cmpRejectNoteInput");
    if (inp.classList.contains("hidden")) {
      inp.classList.remove("hidden");
      inp.focus();
      return;
    }
    const corr = inp.value.trim();
    const ann = (state.draft?.annotations || []).find((a) => a.id === state.activeCompareAnnId);
    if (!ann) return;
    if (!ann.aiResponse) ann.aiResponse = {};
    ann.aiResponse.status = "rejected";
    ann.aiStatus = "pending";
    if (corr) ann.note = `${ann.note || ""}\n[导演纠偏] ${corr}`.trim();
    scheduleSave();
    renderAll();
    $("compareAnnModal").classList.add("hidden");
    showToast("✏️ 已退回并附带纠偏意见，可重新提交 AI");
  };

  // CapCut-style T1 Dialogue Editor events
  $("dlgBodyInput").oninput = updateDlgSpeedPreview;
  $("dlgSaveBtn").onclick = saveEditedDialogue;
  $("dlgClearSilentBtn").onclick = () => {
    $("dlgSpeakerInput").value = "";
    $("dlgToneInput").value = "";
    $("dlgBodyInput").value = "";
    updateDlgSpeedPreview();
    saveEditedDialogue();
  };
  $("dlgTestTtsBtn").onclick = async () => {
    const body = $("dlgBodyInput").value.trim();
    if (!body) return showToast("当前为空白无对白");
    const prev = $("reelTtsChk").checked;
    $("reelTtsChk").checked = true;
    await speakShotDialogue(null, body, $("dlgSpeakerInput").value.trim(), $("dlgToneInput").value.trim());
    $("reelTtsChk").checked = prev;
  };
  $("voiceCastBtn").onclick = openVoiceCastModal;
  $("prefetchSegTtsBtn").onclick = () => prefetchCurrentSegmentTts(false);
  $("reelTtsChk").onchange = () => {
    if ($("reelTtsChk").checked) prefetchCurrentSegmentTts(true);
    else stopTtsAudio();
  };
  if ($("autoNextSegChk")) {
    $("autoNextSegChk").onchange = () => {
      state.autoNextSeg = Boolean($("autoNextSegChk").checked);
      try { localStorage.setItem(AUTO_NEXT_SEG_STORAGE_KEY, state.autoNextSeg ? "1" : "0"); } catch {}
      showToast(state.autoNextSeg ? "⏭️ 已开启整集连播：播完当前段自动接播下一段" : "已关闭整集连播：仅播当前段");
    };
  }
  $("dlgBodyInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      saveEditedDialogue();
    }
  });

  // Close all modals
  document.querySelectorAll(".modal-close").forEach((b) => {
    b.onclick = () => b.closest(".modal").classList.add("hidden");
  });
  document.querySelectorAll(".modal").forEach((m) => {
    m.addEventListener("click", (e) => { if (e.target === m) m.classList.add("hidden"); });
  });

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.code === "Escape") {
      const openModal = document.querySelector(".modal:not(.hidden)");
      if (openModal) openModal.classList.add("hidden");
      else if (state.popoutOpen) togglePopoutFocus(false);
    } else if (e.code === "Space" && state.activePage === "edit") {
      e.preventDefault();
      togglePlay();
    } else if (e.code === "ArrowLeft" && state.activePage === "edit") {
      jumpToShotIndex(state.reelShotIdx - 1);
    } else if (e.code === "ArrowRight" && state.activePage === "edit") {
      jumpToShotIndex(state.reelShotIdx + 1);
    } else if (e.key.toLowerCase() === "b" && state.activePage === "edit") {
      tapBeatNow();
    } else if (e.key.toLowerCase() === "r" && state.activePage === "edit") {
      state.dualViewerOpen = !state.dualViewerOpen;
      applyPanelVisibility();
    } else if (e.key.toLowerCase() === "t" && state.activePage === "edit") {
      $("showSubtitleChk").checked = !$("showSubtitleChk").checked;
      $("showSubtitleChk").dispatchEvent(new Event("change"));
    } else if (e.key.toLowerCase() === "d" && state.activePage === "edit") {
      setDrawTool(state.drawTool === "off" ? "pen-red" : "off");
    } else if (e.key.toLowerCase() === "m" && state.activePage === "edit") {
      e.preventDefault();
      $("tlQuickFlagBtn")?.click();
    } else if (e.key.toLowerCase() === "i" && state.activePage === "edit") {
      e.preventDefault();
      $("tlMarkInBtn")?.click();
    } else if ((e.key.toLowerCase() === "o" || e.key.toLowerCase() === "q") && state.activePage === "edit") {
      e.preventDefault();
      $("tlMarkOutBtn")?.click();
    } else if (e.key.toLowerCase() === "j" && state.activePage === "edit") {
      e.preventDefault();
      jumpToShotIndex(Math.max(0, state.reelShotIdx - 1));
    } else if (e.key.toLowerCase() === "k" && state.activePage === "edit") {
      e.preventDefault();
      stopReelPlayback();
      const vid = $("mainVideo");
      if (vid && !vid.paused) vid.pause();
    } else if (e.key.toLowerCase() === "l" && state.activePage === "edit") {
      e.preventDefault();
      const vid = $("mainVideo");
      const isPlaying = state.reelPlaying || (vid && !vid.paused);
      if (!isPlaying) {
        applyPlaybackRate(state.playbackRate || loadSavedPlaybackRate(), { persist: false });
        togglePlay();
      } else {
        const fastRates = [1.0, 1.5, 2.0, 3.0];
        const cur = Number(state.playbackRate) || DEFAULT_PLAYBACK_RATE;
        const idx = fastRates.findIndex((x) => Math.abs(x - cur) < 0.01);
        const next = fastRates[(idx + 1) % fastRates.length];
        applyPlaybackRate(next);
        showToast(`⏩ 快放倍速：${formatPlaybackRate(next)}（已记住）`);
      }
    }
  });
  window.addEventListener("resize", () => {
    resizeDrawCanvas();
    redrawTimelineWaveforms();
  });
}

async function handleAudioUpload(f) {
  const v = getCurrentVideo();
  if (!f || !v) return;
  const res = await reviewApi.uploadAudio(f);
  if (res.ok) {
    getSegState(v.id).bgm = { ...getSegState(v.id).bgm, ...res.audio, beats: [] };
    scheduleSave();
    renderBgmUi(v);
    showToast(`🎵 已添加音乐：${res.audio.name}`);
  }
}

async function handleRefUpload(f) {
  const v = getCurrentVideo();
  if (!f || !v) return;
  const res = await reviewApi.uploadReference(f);
  if (res.ok) {
    state.draft.referenceLibrary.unshift(res.ref);
    getSegState(v.id).activeRefId = res.ref.id;
    scheduleSave();
    renderComparePage();
    if (state.dualViewerOpen) syncDualRefViewer();
    showToast(`🎯 已导入参考样片：${res.ref.name}`);
  }
}

async function handleDocUpload(kind, f) {
  if (!f) return;
  const res = await reviewApi.uploadDoc(kind, f);
  if (res.ok) {
    $("uploadDocModal").classList.add("hidden");
    await loadSelectedDrama(state.currentDramaId);
    showToast(`📄 已上传 ${res.filename}`);
  } else {
    showToast(res.error || "上传失败");
  }
}

function saveRefRange() {
  const v = getCurrentVideo();
  if (!v) return;
  const segSt = getSegState(v.id);
  segSt.refIn = Number($("refInInput").value || 0);
  segSt.refOut = Number($("refOutInput").value || 15);
  scheduleSave();
}

window.showToast = showToast;
window.switchPageTo = switchPage;
window.getReviewStudioContext = () => ({
  drama: state.drama,
  currentDocName: state.currentDocName,
  getDocVideos,
  selectSegment,
  switchPage,
  showToast,
  openAssetLightbox,
});
window.__REVIEW_BRIDGE__ = {
  state,
  getCurrentVideo,
  getDocVideos,
  getEffectiveShots,
  getSegState,
  isAnnotationPendingForAi,
  scheduleSave,
  renderSegmentBar,
  renderTimelineShots,
  renderTimelineMarkers,
  updateGlobalCounts,
  openCompareModal,
  approveAnnotationAndSync: (...args) => window.approveAnnotationAndSync?.(...args),
  batchApproveAnnotations: (...args) => window.batchApproveAnnotations?.(...args),
  undoApprovedAnnotation: (...args) => window.undoApprovedAnnotation?.(...args),
  keepAnnotationUnchanged: (...args) => window.keepAnnotationUnchanged?.(...args),
  dismissAnnotationProposal,
  submitToAiAndExport,
  togglePlay,
  jumpToShotIndex,
  stopReelPlayback,
  compositeCurrentFrameWithStrokes,
  clearDrawCanvas,
  jumpToShotIndex,
  selectSegment,
  getAnnDisplayStatus,
  fmtSec,
  showToast,
};
window.refreshMainStudioData = async function (selectDocName = "", preferDramaId = "") {
  const targetDrama = preferDramaId && state.dramas.some((d) => d.id === preferDramaId) ? preferDramaId : state.currentDramaId;
  if (!targetDrama) return;
  await loadSelectedDrama(targetDrama, { preferDocName: selectDocName || "" });
  refreshMoyuwanSyncStatus();
};

// ============================================================================
// 墨鱼丸实时同步验真灯（顶栏位点① + 画面HUD位点② + 逐段明细弹窗）
// ============================================================================
let _mywSyncData = null;
let _mywSyncInFlight = false;

function _fmtSyncTime(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function _fmtSyncFullTime(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function _escSyncHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderMoyuwanSyncBadges() {
  const topBtn = $("moyuwanSyncBadge");
  const topTxt = $("moyuwanSyncBadgeText");
  const hudPill = $("hudMoyuwanSyncPill");
  const docName = state.currentDocName || "";
  const data = _mywSyncData;

  if (topBtn && topTxt) {
    topBtn.classList.remove("is-loading", "is-synced", "is-outdated", "is-draft", "is-missing");
    if (!data) {
      topBtn.classList.add("is-loading");
      topTxt.textContent = "检测墨鱼丸…";
    } else if (!data.bound) {
      topBtn.classList.add("is-missing");
      topTxt.textContent = "未绑墨鱼丸";
      topBtn.title = "当前工作区尚未绑定墨鱼丸剧目";
    } else {
      const ep = data.episodes?.[docName];
      if (!ep) {
        topBtn.classList.add("is-missing");
        topTxt.textContent = "同步到墨鱼丸";
        topBtn.title = `${docName || "当前集"} 尚未同步到墨鱼丸，点击一键同步`;
      } else if (ep.status === "synced") {
        topBtn.classList.add("is-synced");
        const hm = _fmtSyncTime(ep.moyuwanMtimeMs);
        topTxt.textContent = `墨已同步 ${hm}`;
        topBtn.title = `${docName} 全部 ${ep.totalSegs} 段与墨鱼丸底层 videos 逐字 100% 一致（${ep.liveTotalSec}s · 墨落盘 ${_fmtSyncFullTime(ep.moyuwanMtimeMs)}）。点击查看改动闭环与逐段明细`;
      } else if (ep.status === "draft_shadow") {
        topBtn.classList.add("is-draft");
        topTxt.textContent = `同步到墨鱼丸 (${ep.draftCount}旧草稿)`;
        topBtn.title = `${docName} 正式轨已一致，但墨鱼丸有 ${ep.draftCount} 段旧提示词草稿缓存，点击查看详情`;
      } else if (ep.status === "missing") {
        topBtn.classList.add("is-missing");
        topTxt.textContent = "同步到墨鱼丸 (未导入)";
        topBtn.title = `${docName} 尚未导入墨鱼丸，点击一键同步`;
      } else {
        const diffCnt = (ep.outdatedCount || 0) + (ep.missingCount || 0);
        topBtn.classList.add("is-outdated");
        topTxt.textContent = `同步到墨鱼丸 (${diffCnt}段)`;
        topBtn.title = `${docName} 本地已改，墨鱼丸仍有 ${diffCnt} 段未更新（本地 ${ep.localTotalSec}s vs 墨鱼丸 ${ep.liveTotalSec}s），点击查看逐镜改动并一键同步`;
      }
    }
  }

  if (hudPill) {
    const v = getCurrentVideo();
    const ep = data?.episodes?.[docName];
    if (!v || !ep || !Array.isArray(ep.segments)) {
      hudPill.classList.add("hidden");
    } else {
      const segNum = Number(v.number || 0) || Number(String(v.id || "").split(":").pop() || 0);
      const seg = ep.segments.find((s) => s.segNum === segNum || (v.id && s.videoId === v.id));
      hudPill.classList.remove("hidden", "is-synced", "is-outdated", "is-draft", "is-missing");
      if (!seg || seg.status === "missing") {
        hudPill.classList.add("is-missing");
        hudPill.textContent = "🔴 未入墨";
        hudPill.title = "本段尚未导入墨鱼丸，点击查看或推送";
      } else if (seg.status === "synced") {
        hudPill.classList.add("is-synced");
        hudPill.textContent = "🟢 墨已同步";
        hudPill.title = `本段与墨鱼丸底层 videos 逐字 100% 一致（${seg.liveDur ?? seg.localDur}s · 墨落盘 ${_fmtSyncFullTime(seg.moyuwanMtimeMs)} · 无旧草稿）`;
      } else if (seg.status === "draft_shadow") {
        hudPill.classList.add("is-draft");
        hudPill.textContent = "🟡 有旧草稿";
        hudPill.title = "本段正式轨已一致，但墨鱼丸 videoDrafts 存在旧草稿缓存，点击查看";
      } else {
        hudPill.classList.add("is-outdated");
        hudPill.textContent = "🟠 墨为旧版";
        hudPill.title = `本段本地已修改但墨鱼丸仍是旧版（本地 ${seg.localDur}s vs 墨鱼丸 ${seg.liveDur ?? "-"}s），点击查看或一键热同步`;
      }
    }
  }
}

async function refreshMoyuwanSyncStatus(forceRenderModal = false) {
  if (_mywSyncInFlight) return _mywSyncData;
  const targetDrama = state.currentDramaId || window.__WS_BOUND_DRAMA_ID__ || "";
  if (!targetDrama) return null;
  _mywSyncInFlight = true;
  try {
    const r = await fetch(`/api/moyuwan/sync-status?dramaId=${encodeURIComponent(targetDrama)}`);
    const d = await r.json();
    if (d?.ok) {
      _mywSyncData = d;
      renderMoyuwanSyncBadges();
      if (forceRenderModal || !$("moyuwanSyncModal")?.classList.contains("hidden")) {
        renderMoyuwanSyncModalBody();
      }
    }
    return d;
  } catch {
    return null;
  } finally {
    _mywSyncInFlight = false;
  }
}

function renderMoyuwanSyncModalBody() {
  const titleEl = $("moyuwanSyncModalTitle");
  const bodyEl = $("moyuwanSyncModalBody");
  if (!bodyEl) return;
  const data = _mywSyncData;
  const docName = state.currentDocName || "";
  if (!data || !data.bound) {
    bodyEl.innerHTML = `<div class="myw-sync-summary">当前工作区尚未绑定墨鱼丸剧目。</div>`;
    return;
  }
  const ep = data.episodes?.[docName];
  const epTitle = (docName || "当前集").replace(/\.md$/i, "");
  if (titleEl) {
    const icon = !ep || ep.status === "missing" ? "🔴" : ep.status === "synced" ? "🟢" : "🟠";
    titleEl.textContent = `${icon} 墨鱼丸同步验真台 · ${epTitle}`;
  }

  let html = "";
  const bridgeTag = data.bridgeOnline ? "🟢 本地热桥在线" : "⚪ 本地热桥离线";
  if (!ep) {
    html += `<div class="myw-sync-summary"><strong>${epTitle}</strong> 暂无本地分镜文件或尚未导入墨鱼丸 · ${bridgeTag}</div>`;
  } else {
    const statusLabel =
      ep.status === "synced"
        ? `🟢 全部 ${ep.totalSegs}/${ep.totalSegs} 段逐字一致（可放心进墨鱼丸出片）`
        : ep.status === "draft_shadow"
        ? `🟡 正式轨已一致，但有 ${ep.draftCount} 段旧草稿缓存`
        : `🟠 ${ep.outdatedCount + ep.missingCount} / ${ep.totalSegs} 段与墨鱼丸不一致`;
    html += `
      <div class="myw-sync-summary">
        <strong>${statusLabel}</strong>
        <span>本地总长：<code>${ep.localTotalSec}s</code> ｜ 墨鱼丸：<code>${ep.liveTotalSec}s</code></span>
        <span>本地落盘：<code>${_fmtSyncFullTime(ep.localMtimeMs)}</code></span>
        <span>墨鱼丸写入：<code>${_fmtSyncFullTime(ep.moyuwanMtimeMs)}</code></span>
        <span>${bridgeTag}${data.pendingStaging ? " · 🟡 存在离线候选包" : ""}</span>
      </div>
    `;
    // 最近改动闭环证据条（回答“墨鱼丸里的到底是不是我刚才改的那版？”）
    const trailNote = ep.recentTrail?.note
      ? _escSyncHtml(ep.recentTrail.note)
      : `本地文件最后保存于 ${_fmtSyncFullTime(ep.localMtimeMs)}`;
    const trailVerdict =
      ep.status === "synced"
        ? `→ <strong>墨鱼丸 ${_fmtSyncFullTime(ep.moyuwanMtimeMs)} 已逐字吃进 ✅</strong>`
        : `→ <strong>墨鱼丸尚未同步新版，差 ${ep.outdatedCount + ep.missingCount + ep.draftCount} 段 🟠</strong>`;
    html += `
      <div class="myw-sync-trail-bar">
        <span>📌 <strong>最近改动闭环</strong>：${trailNote}</span>
        <span>${trailVerdict}</span>
      </div>
    `;

    html += `<div class="myw-sync-seg-grid">`;
    for (const seg of ep.segments || []) {
      const cls =
        seg.status === "synced"
          ? "is-synced"
          : seg.status === "draft_shadow"
          ? "is-draft"
          : seg.status === "missing"
          ? "is-missing"
          : "is-outdated";
      const badge =
        seg.status === "synced"
          ? "🟢 已一致"
          : seg.status === "draft_shadow"
          ? "🟡 旧草稿"
          : seg.status === "missing"
          ? "🔴 未导入"
          : "🟠 墨为旧版";
      const durInfo =
        seg.liveDur != null && Math.abs(seg.liveDur - seg.localDur) > 0.05
          ? `本地 ${seg.localDur}s → 墨 ${seg.liveDur}s`
          : `${seg.localDur}s · 墨 ${_fmtSyncTime(seg.moyuwanMtimeMs)}`;
      const mediaTag = seg.hasGeneratedMedia ? ` <span class="myw-sync-media-tag">🎬 已有成片</span>` : "";
      html += `
        <button type="button" class="myw-sync-seg-chip ${cls}" data-myw-jump-vid="${seg.videoId || ""}" data-myw-jump-num="${seg.segNum}">
          <strong>第${String(seg.segNum).padStart(2, "0")}段 · ${badge}${mediaTag}</strong>
          <span class="chip-sub">${durInfo}</span>
        </button>
      `;
    }
    html += `</div>`;

    // 自动展开「本次待同步逐镜改动明细」（橙色/旧草稿段直接列出改了哪几镜，不用盲点覆盖）
    const diffSegs = (ep.segments || []).filter(
      (s) => s.status !== "synced" && Array.isArray(s.diffShots) && s.diffShots.length > 0
    );
    if (diffSegs.length) {
      html += `<div class="myw-sync-diff-panel">`;
      html += `<div class="myw-sync-diff-hd"><span>🔍 本次待同步逐镜改动明细（确认改了啥再同步，避免误盖已出片）</span></div>`;
      html += `<div class="myw-sync-diff-list">`;
      for (const ds of diffSegs) {
        const prot = ds.hasGeneratedMedia
          ? `<span class="myw-sync-media-tag">🎬 已有成片·受保护（推候选轨不毁旧片）</span>`
          : `<span class="myw-sync-tag">可热桥直写正式轨</span>`;
        html += `<div class="myw-sync-diff-item">`;
        html += `<div class="myw-sync-diff-tags"><strong>第${String(ds.segNum).padStart(2, "0")}段</strong> ${prot}</div>`;
        for (const sh of ds.diffShots) {
          const shLabel = sh.shotNo ? `镜${sh.shotNo}` : "段头";
          const tagsHtml = (sh.tags || []).map((t) => `<span class="myw-sync-tag">${_escSyncHtml(t)}</span>`).join("");
          html += `<div class="myw-sync-diff-tags"><span>${shLabel}：</span>${tagsHtml}</div>`;
          if (sh.liveDlg || sh.localDlg) {
            html += `<div class="myw-sync-dlg-cmp"><span class="myw-sync-dlg-old">旧：${_escSyncHtml(sh.liveDlg || "")}</span><br/><span class="myw-sync-dlg-new">新：${_escSyncHtml(sh.localDlg || "")}</span></div>`;
          }
        }
        html += `</div>`;
      }
      html += `</div></div>`;
    }
  }

  const others = (data.outdatedEpisodes || []).filter((e) => e.docName !== docName);
  if (others.length) {
    const desc = others
      .map((o) => {
        const segs = [...(o.outdatedSegs || []), ...(o.missingSegs || []), ...(o.draftSegs || [])];
        const shortName = o.docName.replace(/\.md$/i, "");
        return `<button type="button" class="myw-sync-ep-link" data-myw-switch-doc="${o.docName}">${shortName}（${segs.length ? `第${segs.map((n) => String(n).padStart(2, "0")).join("、")}段` : o.status}）</button>`;
      })
      .join(" ");
    html += `<div class="myw-sync-other-box">⚠️ 本剧其他集尚有未同步段落（点击可切过去一键同步）：${desc}</div>`;
  }
  bodyEl.innerHTML = html;
  bodyEl.querySelectorAll("[data-myw-jump-num]").forEach((btn) => {
    btn.onclick = () => {
      const vid = btn.getAttribute("data-myw-jump-vid");
      const num = Number(btn.getAttribute("data-myw-jump-num"));
      const target = (getDocVideos() || []).find((x) => (vid && x.id === vid) || Number(x.number) === num);
      if (target) {
        selectSegment(target.id);
        $("moyuwanSyncModal")?.classList.add("hidden");
      }
    };
  });
  bodyEl.querySelectorAll("[data-myw-switch-doc]").forEach((btn) => {
    btn.onclick = async () => {
      const targetDoc = btn.getAttribute("data-myw-switch-doc");
      if (!targetDoc) return;
      const docSel = $("docSelect");
      if (docSel) {
        docSel.value = targetDoc;
        docSel.dispatchEvent(new Event("change"));
      }
      setTimeout(() => renderMoyuwanSyncModalBody(), 180);
    };
  });

  const smartBtn = $("mywSyncSmartBtn");
  const hintEl = $("mywSyncActionHint");
  if (smartBtn) {
    if (ep?.status === "synced") {
      smartBtn.textContent = "✅ 本集已一致（重新校验）";
    } else {
      smartBtn.textContent = `🚀 一键同步 ${epTitle} 到墨鱼丸`;
    }
  }
  if (hintEl && ep) {
    hintEl.textContent =
      ep.status === "synced"
        ? "本集所有段落均已同步进墨鱼丸，切过去直接出片即可。"
        : "点右侧蓝色按钮：自动先走热桥直写正式轨；若该段已有成片受保护，则自动推入候选轨。";
  }
}

async function openMoyuwanSyncModal() {
  const modal = $("moyuwanSyncModal");
  if (!modal) return;
  modal.classList.remove("hidden");
  renderMoyuwanSyncModalBody();
  await refreshMoyuwanSyncStatus(true);
}

window.refreshMoyuwanSyncStatus = refreshMoyuwanSyncStatus;
window.renderMoyuwanSyncBadges = renderMoyuwanSyncBadges;

(function bindMoyuwanSyncUi() {
  if ($("moyuwanSyncBadge")) $("moyuwanSyncBadge").onclick = openMoyuwanSyncModal;
  if ($("hudMoyuwanSyncPill")) $("hudMoyuwanSyncPill").onclick = openMoyuwanSyncModal;
  if ($("mywSyncRecheckBtn")) {
    $("mywSyncRecheckBtn").onclick = async () => {
      await refreshMoyuwanSyncStatus(true);
      showToast("🔄 已重新比对墨鱼丸底层 videos 数据");
    };
  }
  if ($("mywSyncSmartBtn")) {
    $("mywSyncSmartBtn").onclick = async () => {
      const btn = $("mywSyncSmartBtn");
      const hintEl = $("mywSyncActionHint");
      const docName = state.currentDocName || "";
      if (!docName) return;
      const origText = btn.textContent;
      btn.disabled = true;
      try {
        btn.textContent = "⏳ 正在同步到墨鱼丸…";
        if (hintEl) hintEl.textContent = "第 1 步：通知墨鱼丸本地热桥免重启写入正式轨…";
        await fetch("/api/moyuwan/touch-sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ docName }),
        });
        // 等待热桥 1.8 秒写入并复验
        await new Promise((r) => setTimeout(r, 1800));
        let fresh = await refreshMoyuwanSyncStatus(true);
        let ep = fresh?.episodes?.[docName];
        if (ep?.status === "synced") {
          showToast(`✅ ${docName.replace(/\.md$/i, "")} 已同步进墨鱼丸，全部 ${ep.totalSegs} 段已一致！`);
          return;
        }
        // 热桥未覆写（通常是该段已有成片/草稿受保护，或热桥离线），自动补推候选轨
        if (hintEl) hintEl.textContent = "第 2 步：部分段落受保护未自动覆写，正在免重启推入墨鱼丸候选轨…";
        const targetDrama = state.currentDramaId || window.__WS_BOUND_DRAMA_ID__ || "";
        const pr = await fetch("/api/moyuwan/push-staging", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            dramaId: targetDrama,
            storyboards: [docName],
            sourceLabel: `审片台一键同步 (${docName.replace(/\.md$/i, "")})`,
          }),
        });
        const pd = await pr.json();
        await new Promise((r) => setTimeout(r, 1000));
        fresh = await refreshMoyuwanSyncStatus(true);
        ep = fresh?.episodes?.[docName];
        if (ep?.status === "synced") {
          showToast(`✅ ${docName.replace(/\.md$/i, "")} 已全部同步一致！`);
        } else if (pd?.ok) {
          if (hintEl) {
            hintEl.textContent = "🟡 已推入墨鱼丸「候选轨」（因该段已有出片受保护，请到墨鱼丸点「双开与更新 → 合入」后即翻绿）";
          }
          showToast("🟡 已推入墨鱼丸候选轨：请切到墨鱼丸点一次「合入」即可翻绿（不打断在跑任务）");
        } else {
          showToast("同步失败：" + (pd?.error || "请检查墨鱼丸是否在线"));
        }
      } catch (e) {
        showToast("同步异常：" + (e?.message || e));
      } finally {
        btn.disabled = false;
        renderMoyuwanSyncModalBody();
      }
    };
  }
  // 首次启动后延迟拉一次 + 前台每 25s 自动轻检，后台热同步完成后自动翻绿
  setTimeout(() => refreshMoyuwanSyncStatus(), 1200);
  setInterval(() => {
    if (!document.hidden && state.currentDramaId) refreshMoyuwanSyncStatus();
  }, 25000);
})();

init();
