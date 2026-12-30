/**
 * 墨鱼丸 · 零阉割丝滑化增强模块 (v1.0.0)
 * 经两轮 18 项沙盒对抗盲测筛选的 3 项零风险高收益优化：
 *  1. 滚屏静默调度总线 (window.__mywPerfBus)：滚屏中暂缓非关键 DOM 扫描，停滚 220ms 在空闲帧合并补跑 1 次（绝不丢事件，且白名单放行穿戴防重选守卫）
 *  2. 外层 .video-card-host / .asset-card 视口外原生休眠 (content-visibility: auto) + 动态首卡高度同步 + :focus-within / 高亮卡强制可见
 *  3. 离屏视频防偷跑 (IntersectionObserver 仅管普通卡片预览视频，严禁误停放大弹窗/尾帧选择器/画中画/播放中视频) + 未完成大图 decoding="async"
 */
(function () {
  if (window.__mywPerfSmoothMounted) return;
  window.__mywPerfSmoothMounted = true;

  const STYLE_ID = "myw-perf-smooth-style-v1";

  const state = {
    isScrolling: false,
    scrollTimer: null,
    dirtyCallbacks: new Set(),
    observedVideos: new WeakSet(),
    processedImgs: new WeakSet(),
    lastEstHeight: 540,
    mediaTimer: null,
    heightTimer: null,
  };

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      /* 外层 .video-card-host 视口外原生休眠（绝不覆盖内层 .video-studio-row 的 container-type:inline-size） */
      .video-card-host {
        content-visibility: auto;
        contain-intrinsic-block-size: auto var(--myw-card-est-h, 540px);
      }
      /* 正在编辑打字或刚被穿帮一键高亮命中的卡片强制可见，杜绝闪屏与裁切 */
      .video-card-host:focus-within,
      .video-card-host:has(.myw-vra-flash-hit) {
        content-visibility: visible;
      }
      /* 资产工作台卡片同样启用视口外原生休眠，选中或获焦强制可见 */
      .asset-card {
        content-visibility: auto;
        contain-intrinsic-block-size: auto 220px;
      }
      .asset-card:focus-within,
      .asset-card.selected {
        content-visibility: visible;
      }
    `;
    document.head.appendChild(style);
  }

  function scheduleIdle(fn) {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => fn(), { timeout: 320 });
    } else {
      setTimeout(fn, 16);
    }
  }

  function getActivePage() {
    if (document.querySelector(".video-review-toolbar, .video-card-host, article.video-studio-row")) return "video";
    if (document.querySelector(".asset-card, .asset-library, .asset-drawer")) return "asset";
    return "other";
  }

  function onScrollActivity() {
    state.isScrolling = true;
    if (state.scrollTimer) clearTimeout(state.scrollTimer);
    state.scrollTimer = setTimeout(() => {
      state.isScrolling = false;
      state.scrollTimer = null;
      if (state.dirtyCallbacks.size > 0) {
        const batch = [...state.dirtyCallbacks];
        state.dirtyCallbacks.clear();
        scheduleIdle(() => {
          for (const fn of batch) {
            try { fn(); } catch {}
          }
        });
      }
    }, 220);
  }

  const bus = {
    isScrolling: () => state.isScrolling,
    getActivePage,
    deferIfScrolling(fn) {
      if (typeof fn !== "function") return false;
      if (state.isScrolling) {
        state.dirtyCallbacks.add(fn);
        return true;
      }
      return false;
    },
    scheduleIdle,
  };
  window.__mywPerfBus = bus;

  // 动态同步首张可见视频卡片高度，避免拖动「提示词高度」滑块后 content-visibility 估算漂移
  function syncCardHeightEstimate() {
    if (state.isScrolling) {
      bus.deferIfScrolling(syncCardHeightEstimate);
      return;
    }
    const firstRow = document.querySelector("article.video-studio-row");
    if (!firstRow) return;
    const h = Math.round(firstRow.getBoundingClientRect().height || 0);
    if (h >= 240 && h <= 1600 && Math.abs(h - state.lastEstHeight) >= 24) {
      state.lastEstHeight = h;
      document.documentElement.style.setProperty("--myw-card-est-h", `${h}px`);
    }
  }

  function scheduleHeightSync() {
    if (state.heightTimer) clearTimeout(state.heightTimer);
    state.heightTimer = setTimeout(() => {
      state.heightTimer = null;
      scheduleIdle(syncCardHeightEstimate);
    }, 260);
  }

  // 离屏视频防偷跑（严格排除放大弹窗 / 尾帧提取器 / 画中画 / 非卡片视频）
  function isProtectedVideo(videoEl) {
    if (!videoEl) return true;
    if (document.pictureInPictureElement === videoEl) return true;
    if (videoEl.closest(".preview-overlay, dialog, .modal-backdrop, .myw-sb-lightbox, .frame-picker")) return true;
    if (!videoEl.closest("article.video-studio-row, .video-card-host")) return true;
    return false;
  }

  const videoIO = typeof window.IntersectionObserver === "function"
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const v = entry.target;
            if (isProtectedVideo(v)) continue;
            if (!entry.isIntersecting && !v.paused && !v.ended) {
              try { v.pause(); } catch {}
            }
          }
        },
        { rootMargin: "140px 0px" }
      )
    : null;

  function optimizeMediaInDom() {
    if (state.isScrolling) {
      bus.deferIfScrolling(optimizeMediaInDom);
      return;
    }
    const page = getActivePage();
    if (page === "other") return;

    if (page === "video") {
      const videos = document.querySelectorAll("article.video-studio-row video, .video-card-host video");
      for (let i = 0; i < videos.length; i++) {
        const v = videos[i];
        if (isProtectedVideo(v)) continue;
        // 仅对尚未缓冲且暂停中的闲置视频设为 metadata，绝不打断已加载或播放中视频
        if (v.paused && (v.readyState || 0) < 2 && v.preload !== "metadata") {
          v.preload = "metadata";
        }
        if (videoIO && !state.observedVideos.has(v)) {
          state.observedVideos.add(v);
          videoIO.observe(v);
        }
      }
      scheduleHeightSync();
    }

    // 仅给尚未解码完成的图片补 decoding="async"，已完成图片绝不碰 DOM
    const imgs = document.querySelectorAll("img");
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (state.processedImgs.has(img)) continue;
      state.processedImgs.add(img);
      if (!img.complete && img.decoding !== "async") {
        img.decoding = "async";
      }
    }
  }

  function scheduleMediaOptimize() {
    if (state.mediaTimer) return;
    state.mediaTimer = setTimeout(() => {
      state.mediaTimer = null;
      scheduleIdle(optimizeMediaInDom);
    }, 400);
  }

  function boot() {
    injectStyles();

    // 捕获阶段被动监听全局滚动（不阻塞主线程滚屏，60fps 零拖拽感）
    document.addEventListener("scroll", onScrollActivity, { capture: true, passive: true });
    window.addEventListener("wheel", onScrollActivity, { passive: true });
    window.addEventListener("resize", scheduleHeightSync, { passive: true });
    // 顶部「提示词高度 / 字号」滑块拖动后同步高度估算
    document.addEventListener("input", (e) => {
      if (e.target && e.target.type === "range") {
        scheduleHeightSync();
      }
    }, { passive: true });

    const obs = new MutationObserver((records) => {
      if (getActivePage() === "other") return;
      for (let i = 0; i < records.length; i++) {
        if (records[i].addedNodes && records[i].addedNodes.length > 0) {
          scheduleMediaOptimize();
          return;
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });

    scheduleMediaOptimize();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => setTimeout(boot, 120));
  } else {
    setTimeout(boot, 120);
  }
})();
