/**
 * 墨鱼丸资产工作台 · 智能自动寻母版秒垫与「先母后子」去重接力引擎 (v1.0)
 *
 * 核心能力（纯外挂插件，零修改墨鱼丸加密核心包）：
 * 1. 第一层（进场静默秒垫）：检测到全剧未锁定的 UI· 子卡或 角色名·换装 子卡缺参考图，且母版/角色主卡已有成品图时，
 *    直接通过 React Fiber `patch` 在内存一次批量补齐参考图（0 刷新、0 闪烁、不丢滚动条）；
 *    母版重抽换主图（videoImageId 变更）时，自动同步刷新尚未出成品图的子卡参考图。
 * 2. 第二层（缺母版一键先母后子接力）：当母版尚未出图（甚至尚未建卡）时，无论点击卡片角标还是右上角
 *    「一键生成资产 / 批量生图」：
 *    - 缺母版卡则按标准 UM01~UM05 无字空框规范自动补建（未知模板码绝不瞎编提示词）；
 *    - 多张子卡共用同一母版时「1 对 N 去重合并锁」，同一母版全局只生图 1 次；
 *    - 章节筛选隐藏母版时「无感快照桥接」入队并自动还原原章节、原搜索词、原勾选与滚动位置；
 *    - React 状态坐实校验（确认 referenceImages 已提交内存后再放行原生生图，消灭 1 帧竞态跳过）；
 *    - 母版生图失败 / 手动终止 / 切剧时立即刹车中止子卡接力，0 积分浪费、0 串剧。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    window.__MYW_SMART_TEMPLATE_RELAY__ = api;
    api.mountBrowserPlugin();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const AUTO_REF_SOURCES = new Set(["ui-template", "character-base"]);

  /**
   * 标准 UM01~UM05 单框无字纯黑底母版兜底规范（当新剧尚未导入母版卡时可安全自动建卡，未知编号绝不瞎编）
   */
  const CANONICAL_UI_TEMPLATES = {
    UM01: {
      uiCode: "UM01",
      name: "UI母版01·创世暗金系统面板",
      description:
        "[UI母版 · UM01] 创世暗金高维悬浮系统面板单框空壳母版，严格居中单个宽屏黑曜石半透明磨砂玻璃面板，配锐利精密暗金双线几何边框、四角东方星轨折角、顶部居中暗金标题横栏与下方宽阔纯净留白正文区，纯黑无杂物底，零任何文字、零多余附框。",
      prompt:
        "16:9 single isolated centered horizontal floating holographic UI panel frame (strictly ONE single window only, centered in frame, filling 78% of canvas width), 8K 3D CG cinematic PBR render on a pure solid pitch-black #000000 background. God-tier Creator System dark-gold translucent smoked obsidian frosted glass rectangular panel with crisp high-contrast brushed antique-gold geometric double borders, delicate symmetrical Eastern celestial corner brackets, one slim clean top title bar separated by a fine luminous warm-gold hairline divider, and one spacious uncluttered completely blank dark-glass main content zone reserved for large Chinese typography, anchored by a subtle warm-gold bottom accent line. Restrained warm amber-gold edge luminescence, razor-sharp edges, strictly ONE single panel only, NO side-by-side layouts, NO multi-view sheets, NO extra floating widgets, COMPLETELY EMPTY blank text zones with zero letters, zero numbers, zero Chinese characters, zero English words, zero gibberish, zero faces, zero scenery --ar 16:9 --no multi-panel, side-by-side, split screen, smartphone, phone, sidebar, design sheet, text, letters, numbers, words, chinese, english, gibberish, watermark, logo, person, face, hand, messy clutter, neon rainbow, blurry",
    },
    UM02: {
      uiCode: "UM02",
      name: "UI母版02·封印之塔幽蓝任务框",
      description:
        "[UI母版 · UM02] 幽蓝半透明全息任务与属性光幕单框空壳母版，严格居中单个深靛冷蓝磨砂全息玻璃宽框，配高对比锐利银白流光几何斜切边框、左侧细长淡蓝能量竖条、顶部清晰标题横槽与中央宽阔纯净正文留白区，纯黑无杂物底，零任何文字、零多余附框。",
      prompt:
        "16:9 single isolated centered horizontal floating holographic game HUD panel frame (strictly ONE single window only, centered in frame, filling 78% of canvas width), 8K 3D CG cinematic PBR render on a pure solid pitch-black #000000 background. Seal Tower player system semi-transparent deep indigo-sapphire frosted crystal glass rectangular dialog frame with crisp bright silver-white beveled chamfered geometric corners, one thin glowing ice-blue vertical accent bar along the left edge, one clean top title header strip separated by a sharp luminous silver hairline, and one wide uncluttered completely blank dark-blue translucent main content zone reserved for large crisp Chinese text. Refined high-end 3D anime MMO cinematic UI aesthetic, sharp cool blue-silver border contrast, strictly ONE single panel only, NO side-by-side layouts, NO multi-view sheets, COMPLETELY EMPTY blank text zones with zero letters, zero numbers, zero Chinese characters, zero English words, zero gibberish, zero faces, zero scenery --ar 16:9 --no multi-panel, side-by-side, split screen, smartphone, phone, sidebar, design sheet, text, letters, numbers, words, chinese, english, gibberish, watermark, logo, person, face, hand, messy icons, rainbow neon, blurry",
    },
    UM03: {
      uiCode: "UM03",
      name: "UI母版03·现实私信与论坛对话框",
      description:
        "[UI母版 · UM03] 现代极简暗灰磨砂科技感单框弹窗空壳母版，严格居中单个干净圆角深炭灰半透弹窗，配柔和亮银白细边框、顶部简洁标题横栏与中央一整块宽阔纯净留白正文区，纯黑底，零任何文字与乱码占位。",
      prompt:
        "16:9 single isolated centered horizontal modern minimalist dark frosted-glass notification & forum dialog popup window frame (strictly ONE single window with ONE single unified content area only, centered in frame, filling 74% of canvas width), 8K clean UI render on a pure solid pitch-black #000000 background. Sleek matte charcoal-slate translucent rounded-rectangle floating dialog card with crisp subtle silver-white 1px outer border, one clean slim top header bar separated by a fine silver hairline, and ONE single continuous undivided spacious dark-slate rounded blank central content zone reserved for crisp large Chinese text (NO split upper/lower boxes, NO stacked sub-cards, NO horizontal divider inside the body). Ultra-sharp vector-grade UI clarity, clean symmetrical modern layout, strictly ONE single popup card with ONE single body box only, NO smartphone beside it, NO dual devices, NO sidebar, NO traffic light buttons, COMPLETELY EMPTY blank text zones with zero letters, zero numbers, zero Chinese characters, zero English words, zero gibberish, zero avatars, zero photos, zero scenery --ar 16:9 --no smartphone, phone, mobile device, dual screen, two windows, two boxes, stacked boxes, split panel, horizontal divider, dual slot, side-by-side, sidebar, contact list, red yellow green dots, macOS traffic lights, design sheet, text, letters, numbers, words, chinese, english, gibberish, watermark, logo, person, face, photo, blurry",
    },
    UM04: {
      uiCode: "UM04",
      name: "UI母版04·真实之眼赤金警报框",
      description:
        "[UI母版 · UM04] 高维强制任务与警报专属暗红鎏金锋利尖角单框空壳母版，严格居中单个深玄黑半透琉璃宽框，配暗红鎏金双层菱形尖角边框、顶部警示标题栏与下方宽阔纯净留白正文区，纯黑底，零任何文字与多余附框。",
      prompt:
        "16:9 single isolated centered horizontal dark-fantasy high-dimensional alert HUD panel frame (strictly ONE single window only, centered in frame, filling 78% of canvas width), 8K 3D CG cinematic PBR render on a pure solid pitch-black #000000 background. Ominous razor-sharp crimson-and-burnished-gold holographic alert dialog frame: translucent obsidian-crimson dark glass rectangular panel bordered by sharp angular forged antique-gold and vivid ruby-red double frames, restrained glowing crimson hairline fracture energy along the four pointed outer corners, one sleek narrow top alert header bar separated by a sharp crimson-gold hairline, and one wide completely blank dark-tinted central content zone reserved for stark crisp Chinese typography. High-contrast majestic supernatural tension, strictly ONE single panel only, NO side-by-side layouts, NO multi-view sheets, COMPLETELY EMPTY blank text zones with zero letters, zero numbers, zero Chinese characters, zero English words, zero gibberish, zero eyes, zero skulls, zero faces --ar 16:9 --no multi-panel, side-by-side, split screen, smartphone, sidebar, design sheet, text, letters, numbers, words, chinese, english, gibberish, watermark, logo, eyeball, skull, person, face, messy smoke, blurry",
    },
    UM05: {
      uiCode: "UM05",
      name: "UI母版05·零号局机密电子终端框",
      description:
        "[UI母版 · UM05] 冷青军工极简电子终端单框空壳母版，严格居中单个深海蓝黑微网格电子屏幕框，配高对比冷青色军工直角切角线框、左上警示红条标位、顶部硬朗标题横栏与中央宽阔纯净留白数据区，纯黑底，零任何文字与多余附框。",
      prompt:
        "16:9 single isolated centered horizontal tactical intelligence bureau electronic terminal HUD panel frame (strictly ONE single monitor window only, centered in frame, filling 78% of canvas width), 8K 3D CG cinematic render on a pure solid pitch-black #000000 background. Authoritative military-grade dark cyan-slate digital security monitor frame: deep navy-black terminal glass screen with ultra-subtle faint micro tactical grid texture, crisp bright cyan-steel chamfered technical wireframe outer borders, one sharp crimson security status bar accent on the top-left header edge, one clean structured top title strip separated by a bright cyan hairline, and one wide uncluttered completely blank central readout zone reserved for crisp official Chinese alerts and archive codes. Cold disciplined classified intelligence aesthetic, razor-sharp border contrast, strictly ONE single panel only, NO side-by-side layouts, NO multi-view sheets, COMPLETELY EMPTY blank text zones with zero letters, zero numbers, zero Chinese characters, zero English words, zero gibberish, zero maps, zero charts, zero faces --ar 16:9 --no multi-panel, side-by-side, split screen, smartphone, sidebar, design sheet, text, letters, numbers, words, chinese, english, gibberish, watermark, logo, person, face, map, radar, messy charts, blurry",
    },
  };

  function genUuid() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  /**
   * 严格只取资产自身已生成的成品图（严禁误取母卡自身的 referenceImages！）
   */
  function pickBestGeneratedImage(asset) {
    if (!asset || !Array.isArray(asset.images) || asset.images.length === 0) {
      return null;
    }
    if (asset.videoImageId) {
      const pinned = asset.images.find((img) => img && img.id === asset.videoImageId);
      if (pinned) return pinned;
    }
    return asset.images[asset.images.length - 1] || asset.images[0] || null;
  }

  function hasOwnGeneratedImage(asset) {
    return Boolean(pickBestGeneratedImage(asset));
  }

  function isUiTemplateCard(asset) {
    if (!asset) return false;
    if (asset.uiRole === "template") return true;
    const name = String(asset.name || "").trim();
    const desc = String(asset.description || "");
    return /^UI母版\d*/i.test(name) || /^\[UI母版/i.test(desc);
  }

  function extractUiTemplateCodeFromTemplate(asset) {
    if (!asset) return "";
    if (asset.uiCode && /^UM\d{2,}$/i.test(asset.uiCode)) return asset.uiCode.toUpperCase();
    const nameMatch = String(asset.name || "").match(/UI母版\s*0?(\d+)/i);
    if (nameMatch) return `UM${String(nameMatch[1]).padStart(2, "0")}`;
    const descMatch = String(asset.description || "").match(/\b(UM\d{2,})\b/i);
    if (descMatch) return descMatch[1].toUpperCase();
    return "";
  }

  function isUiChildCard(asset) {
    if (!asset || isUiTemplateCard(asset)) return false;
    if (asset.uiRole === "instance") return true;
    const name = String(asset.name || "").trim();
    const desc = String(asset.description || "");
    return /^UI[·・]/i.test(name) || /^\[UI\s*[①②✔]/i.test(desc);
  }

  function extractRequiredUiTemplateCode(child) {
    if (!child) return "";
    if (child.uiTemplateCode && /^UM\d{2,}$/i.test(child.uiTemplateCode)) {
      return child.uiTemplateCode.toUpperCase();
    }
    const desc = String(child.description || "");
    const m1 = desc.match(/(?:模板|母版)[：:\s]*(UM\d{2,})/i) || desc.match(/基于\s*(UM\d{2,})/i);
    if (m1) return m1[1].toUpperCase();
    const prompt = String(child.prompt || "");
    const m2 =
      prompt.match(/template\s+image\s*\((UM\d{2,})\)/i) ||
      prompt.match(/\b(UM\d{2,})\b/);
    if (m2) return m2[1].toUpperCase();
    return "UM01";
  }

  function parseCharacterVariantBaseName(asset) {
    if (!asset || asset.type !== "character") return "";
    const name = String(asset.name || "").trim();
    const m = name.match(/^([^·・]{1,24})[·・](.+)$/);
    if (!m) return "";
    const baseName = m[1].trim();
    const variantSuffix = m[2].trim();
    if (!baseName || !variantSuffix) return "";
    return baseName;
  }

  /**
   * 判断子卡当前的 referenceImages 是否属于「为空」或「由自动母版引擎写入（允许跟随母版最新选图同步）」
   * 若用户曾手动上传/挑选过自定义参考图（非自动写入），绝对不覆盖！
   */
  function canAutoManageReference(child, allowFollowLatestMother) {
    if (!child || child.locked) return false;
    const refs = Array.isArray(child.referenceImages) ? child.referenceImages : [];
    if (refs.length === 0) return true;
    if (!allowFollowLatestMother) return false;
    // 已出成品图的子卡绝不改参考图，保持历史一致性
    if (hasOwnGeneratedImage(child)) return false;
    if (refs.length !== 1) return false;
    const only = refs[0] || {};
    if (AUTO_REF_SOURCES.has(only.source)) return true;
    if (/_(母版参考图|基础锁脸参考)\.png$/i.test(String(only.name || ""))) return true;
    return false;
  }

  /**
   * 解析任意资产的「母卡依赖关系」
   * 返回 null（普通独立资产）或：
   * {
   *   kind: "ui" | "character_variant",
   *   parentKey: "UI:UM02" | "CHAR:方泽",
   *   templateCode: "UM02" | "",
   *   baseName: "方泽" | "",
   *   parentAsset: object | null,
   *   parentImage: object | null,
   *   canAutoCreateParent: boolean,
   * }
   */
  function resolveParentRelation(asset, allAssets) {
    if (!asset || !Array.isArray(allAssets)) return null;

    if (isUiChildCard(asset)) {
      const tplCode = extractRequiredUiTemplateCode(asset);
      const parentAsset =
        allAssets.find((a) => isUiTemplateCard(a) && extractUiTemplateCodeFromTemplate(a) === tplCode) ||
        null;
      const parentImage = parentAsset ? pickBestGeneratedImage(parentAsset) : null;
      return {
        kind: "ui",
        parentKey: `UI:${tplCode}`,
        label: tplCode,
        templateCode: tplCode,
        baseName: "",
        parentAsset,
        parentImage,
        canAutoCreateParent: !parentAsset && Boolean(CANONICAL_UI_TEMPLATES[tplCode]),
      };
    }

    const baseName = parseCharacterVariantBaseName(asset);
    if (baseName) {
      const parentAsset =
        allAssets.find(
          (a) => a && a.id !== asset.id && a.type === "character" && String(a.name || "").trim() === baseName
        ) || null;
      // 只有当库里确实存在该本名角色主卡（且该变体需要参考图或尚未挂参考图）时才建立父子关联
      if (!parentAsset) return null;
      const parentImage = pickBestGeneratedImage(parentAsset);
      return {
        kind: "character_variant",
        parentKey: `CHAR:${parentAsset.id}`,
        label: baseName,
        templateCode: "",
        baseName,
        parentAsset,
        parentImage,
        canAutoCreateParent: false,
      };
    }

    return null;
  }

  function buildReferenceEntryFromParent(rel) {
    if (!rel || !rel.parentAsset || !rel.parentImage) return null;
    const img = rel.parentImage;
    const suffix = rel.kind === "ui" ? "_母版参考图.png" : "_基础锁脸参考.png";
    const source = rel.kind === "ui" ? "ui-template" : "character-base";
    return {
      id: img.id,
      url: img.url || `studio-media://local/${img.id}`,
      width: img.width || 1920,
      height: img.height || 1088,
      hasAlpha: Boolean(img.hasAlpha),
      name: `${rel.parentAsset.name}${suffix}`,
      source,
    };
  }

  function upgradeUiChildDescription(desc, tplCode, hasOwnImg) {
    const raw = String(desc || "");
    if (!raw) {
      return hasOwnImg ? `[UI ✔ · 模板:${tplCode}]` : `[UI ② 待生字 · 模板:${tplCode}]`;
    }
    if (hasOwnImg) {
      return raw.replace(/^\[UI\s*(?:①[^\]·]*|②[^\]·]*|✔[^\]·]*)/, "[UI ✔ ");
    }
    if (/^\[UI\s*①/.test(raw)) {
      return raw.replace(/^\[UI\s*①\s*(?:待垫母版)?/, "[UI ② 待生字");
    }
    return raw;
  }

  function computeNextPropCode(assets) {
    let maxNum = 100;
    for (const a of assets || []) {
      const m = String(a?.code || "").match(/^P(\d+)$/i);
      if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    }
    return `P${String(maxNum + 1).padStart(3, "0")}`;
  }

  function buildAutoCreatedUiTemplateAsset(tplCode, existingAssets, customSpec) {
    const spec = customSpec || CANONICAL_UI_TEMPLATES[tplCode];
    if (!spec) return null;
    return {
      id: genUuid(),
      code: computeNextPropCode(existingAssets),
      name: spec.name,
      type: "prop",
      uiRole: "template",
      uiCode: tplCode,
      description: spec.description,
      prompt: spec.prompt,
      promptWorkflow: "default",
      needsReference: false,
      locked: false,
      images: [],
      referenceImages: [],
      refs: [],
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * 纯函数：计算在当前 assets 列表上执行一次「静默秒垫 + 未出图子卡跟随母版最新选图」后的增量更新
   * - 严守：只改未锁定卡、不覆盖手动上传参考图、角色换装绝不复制 voice！
   * - 若无任何卡片需要变更，返回 { changed: false, paddedIds: [], updatedFollowIds: [], nextAssets: assets }（0 额外渲染）
   */
  function planSilentAutoPad(assets, options = {}) {
    const allowFollowLatestMother = options.allowFollowLatestMother !== false;
    const onlyTargetIds = options.onlyTargetIds ? new Set(options.onlyTargetIds) : null;
    if (!Array.isArray(assets) || assets.length === 0) {
      return { changed: false, paddedIds: [], updatedFollowIds: [], nextAssets: assets };
    }

    const paddedIds = [];
    const updatedFollowIds = [];
    let mutated = false;

    const nextAssets = assets.map((asset) => {
      if (!asset || asset.locked) return asset;
      if (onlyTargetIds && !onlyTargetIds.has(asset.id)) return asset;

      const rel = resolveParentRelation(asset, assets);
      if (!rel || !rel.parentAsset || !rel.parentImage) return asset;

      // 角色换装卡若本身已出图且未要求 needsReference，不打扰；只针对未出图或缺参考图的子卡自动垫锁脸图
      if (
        rel.kind === "character_variant" &&
        !asset.needsReference &&
        hasOwnGeneratedImage(asset) &&
        Array.isArray(asset.referenceImages) &&
        asset.referenceImages.length > 0
      ) {
        return asset;
      }

      if (!canAutoManageReference(asset, allowFollowLatestMother)) {
        return asset;
      }

      const desiredRef = buildReferenceEntryFromParent(rel);
      if (!desiredRef) return asset;

      const curRefs = Array.isArray(asset.referenceImages) ? asset.referenceImages : [];
      const wasEmpty = curRefs.length === 0;
      const alreadySame = curRefs.length === 1 && curRefs[0]?.id === desiredRef.id;

      const nextDesc =
        rel.kind === "ui"
          ? upgradeUiChildDescription(asset.description, rel.templateCode, hasOwnGeneratedImage(asset))
          : asset.description;

      if (alreadySame && nextDesc === asset.description) {
        return asset;
      }

      mutated = true;
      if (wasEmpty) paddedIds.push(asset.id);
      else if (!alreadySame) updatedFollowIds.push(asset.id);

      // 注意：仅更新 referenceImages（及 UI 状态描述），严禁触碰或复制 parentAsset.voice！
      const updated = {
        ...asset,
        referenceImages: [desiredRef],
      };
      if (rel.kind === "ui" && nextDesc !== asset.description) {
        updated.description = nextDesc;
      }
      return updated;
    });

    return {
      changed: mutated,
      paddedIds,
      updatedFollowIds,
      nextAssets: mutated ? nextAssets : assets,
    };
  }

  /**
   * 创建带完整状态机的接力协调器（可注入真实浏览器适配器或沙盒压测适配器）
   *
   * adapter 接口：
   * - getState(): { dramaId, assets, jobs }
   * - patch(updaterFn): void
   * - notify(msg, tone?): void
   * - enqueueAssetImages(assetIds, meta?): Promise<{ ok: boolean, queued?: number, reason?: string }>
   * - loadCustomTemplateSpecs?(dramaId): Promise<Record<string, {name, description, prompt}>>
   * - relayTimeoutMs?: number (默认 8 * 60 * 1000)
   * - commitPollIntervalMs?: number (默认 16)
   * - commitTimeoutMs?: number (默认 1200)
   */
  function createRelayCoordinator(adapter) {
    const relayTimeoutMs = adapter.relayTimeoutMs ?? 8 * 60 * 1000;
    const commitPollIntervalMs = adapter.commitPollIntervalMs ?? 16;
    const commitTimeoutMs = adapter.commitTimeoutMs ?? 1200;

    // Map<dramaId, Map<parentKey, RelayEntry>>
    // RelayEntry: {
    //   dramaId, parentKey, parentId, parentLabel, kind, templateCode,
    //   waitingChildIds: Set<string>,
    //   status: "enqueuing_parent" | "waiting_parent_image" | "padding_children" | "done" | "aborted",
    //   startedAt: number,
    //   sawActiveJob: boolean,
    // }
    const relaysByDrama = new Map();
    let lastSilentSignature = "";

    function getDramaRelayMap(dramaId) {
      let m = relaysByDrama.get(dramaId);
      if (!m) {
        m = new Map();
        relaysByDrama.set(dramaId, m);
      }
      return m;
    }

    function getActiveRelaysForDrama(dramaId) {
      const m = relaysByDrama.get(dramaId);
      if (!m) return [];
      return [...m.values()].filter(
        (r) =>
          r.status === "enqueuing_parent" ||
          r.status === "waiting_parent_image" ||
          r.status === "padding_children"
      );
    }

    function getChildRelayBadgeState(dramaId, childId) {
      const list = getActiveRelaysForDrama(dramaId);
      for (const r of list) {
        if (r.waitingChildIds.has(childId)) {
          return {
            parentKey: r.parentKey,
            parentLabel: r.parentLabel,
            phase: r.status === "padding_children" ? "2/2" : "1/2",
            status: r.status,
          };
        }
      }
      return null;
    }

    function computeAssetsQuickSignature(state) {
      if (!state || !state.dramaId || !Array.isArray(state.assets)) return "";
      let h = `${state.dramaId}:${state.assets.length}:`;
      for (let i = 0; i < state.assets.length; i++) {
        const a = state.assets[i];
        if (!a) continue;
        const imgTail = a.images?.length ? a.images[a.images.length - 1]?.id || "" : "";
        const ref0 = a.referenceImages?.length ? a.referenceImages[0]?.id || "" : "";
        if (a.needsReference || isUiTemplateCard(a) || isUiChildCard(a) || a.type === "character") {
          h += `${a.id.slice(0, 6)},${a.locked ? 1 : 0},${a.videoImageId || ""},${imgTail.slice(-10)},${ref0.slice(-10)};`;
        }
      }
      return h;
    }

    /**
     * 第一层：进场/资产变更时自动静默秒垫所有母版已就绪的子卡
     */
    function runSilentAutoPadIfNeeded(force = false) {
      const st = adapter.getState();
      if (!st || !st.dramaId || !Array.isArray(st.assets)) {
        return { changed: false, paddedIds: [], updatedFollowIds: [] };
      }
      const sig = computeAssetsQuickSignature(st);
      if (!force && sig === lastSilentSignature) {
        return { changed: false, paddedIds: [], updatedFollowIds: [] };
      }
      lastSilentSignature = sig;

      const plan = planSilentAutoPad(st.assets, { allowFollowLatestMother: true });
      if (!plan.changed) {
        return { changed: false, paddedIds: [], updatedFollowIds: [] };
      }

      const targetDramaId = st.dramaId;
      adapter.patch((prev) => {
        if (!prev || prev.dramaId !== targetDramaId) return prev;
        const freshPlan = planSilentAutoPad(prev.assets, { allowFollowLatestMother: true });
        if (!freshPlan.changed) return prev;
        return { ...prev, assets: freshPlan.nextAssets };
      });

      return {
        changed: true,
        paddedIds: plan.paddedIds,
        updatedFollowIds: plan.updatedFollowIds,
      };
    }

    /**
     * 等待 React 异步渲染把 patch 真正提交进 getState().assets（消灭 1 帧竞态！）
     */
    async function waitForCommittedPredicate(dramaId, predicate, timeoutMs = commitTimeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() <= deadline) {
        const st = adapter.getState();
        if (!st || st.dramaId !== dramaId) return false;
        if (predicate(st)) return true;
        await new Promise((r) => setTimeout(r, commitPollIntervalMs));
      }
      const finalSt = adapter.getState();
      return Boolean(finalSt && finalSt.dramaId === dramaId && predicate(finalSt));
    }

    /**
     * 第二层核心：处理用户点击单卡角标或点击顶部「一键生成资产 / 批量生图」
     *
     * 返回决策：
     * - { action: "passthrough" } -> 所有目标卡均不缺参考图，直接0延迟走原生点击！
     * - { action: "padded_and_ready", readyIds } -> 现成母版已秒垫并验证落入 React 内存，可立即触发原生按钮！
     * - { action: "relayed", readyNowIds, waitingChildIds, enqueuedParentIds, skippedErrors } ->
     *     缺图的母版已去重合并入队（1 对 N），就绪卡先行，等待子卡由后台监听器在母版出图后自动垫图接力！
     */
    async function prepareAndRelayTargets(targetAssetIds) {
      const st = adapter.getState();
      if (!st || !st.dramaId || !Array.isArray(st.assets)) {
        return { action: "passthrough" };
      }
      const dramaId = st.dramaId;
      const idSet = new Set(targetAssetIds || []);
      const targets = st.assets.filter((a) => a && idSet.has(a.id) && !a.locked);
      if (!targets.length) return { action: "passthrough" };

      // 分类扫描目标资产
      const needImmediatePadIds = [];
      const missingMotherGroups = new Map(); // parentKey -> { rel, childIds: [] }
      const readyNowIds = [];
      const skippedErrors = [];

      for (const item of targets) {
        const hasRefs = Array.isArray(item.referenceImages) && item.referenceImages.length > 0;
        const rel = resolveParentRelation(item, st.assets);

        // 已有成品图、或不需要参考图且已有参考图的普通卡
        if (!rel) {
          readyNowIds.push(item.id);
          continue;
        }

        // 若子卡已挂好参考图（除非母版换了新主图且子卡尚未出图，顺手同步最新母版图）
        if (hasRefs) {
          if (
            rel.parentImage &&
            canAutoManageReference(item, true) &&
            item.referenceImages[0]?.id !== rel.parentImage.id
          ) {
            needImmediatePadIds.push(item.id);
          } else {
            readyNowIds.push(item.id);
          }
          continue;
        }

        // 子卡缺参考图：看母版是否已有成品图
        if (rel.parentAsset && rel.parentImage) {
          needImmediatePadIds.push(item.id);
        } else if ((rel.parentAsset && !rel.parentAsset.locked) || rel.canAutoCreateParent) {
          let grp = missingMotherGroups.get(rel.parentKey);
          if (!grp) {
            grp = { rel, childIds: [] };
            missingMotherGroups.set(rel.parentKey, grp);
          }
          grp.childIds.push(item.id);
        } else if (rel.parentAsset && rel.parentAsset.locked) {
          skippedErrors.push(`母卡「${rel.parentAsset.name}」尚未出图且已被锁定，请先解锁母卡`);
        } else {
          skippedErrors.push(`未找到「${item.name}」对应的标准母版定义（${rel.label}），已安全跳过避免瞎编提示词`);
        }
      }

      // Case 1: 没有任何缺参考图的子卡 -> 原生直通 0 开销
      if (needImmediatePadIds.length === 0 && missingMotherGroups.size === 0) {
        if (skippedErrors.length > 0) {
          adapter.notify(`⚠️ ${skippedErrors[0]}`, "error");
        }
        return { action: "passthrough", skippedErrors };
      }

      // 先把所有「母版已有现成图」的子卡一次性内存秒垫并确认 React 提交坐实！
      if (needImmediatePadIds.length > 0) {
        adapter.patch((prev) => {
          if (!prev || prev.dramaId !== dramaId) return prev;
          const p = planSilentAutoPad(prev.assets, {
            allowFollowLatestMother: true,
            onlyTargetIds: needImmediatePadIds,
          });
          return p.changed ? { ...prev, assets: p.nextAssets } : prev;
        });

        const committed = await waitForCommittedPredicate(dramaId, (cur) =>
          needImmediatePadIds.every((cid) => {
            const found = cur.assets.find((x) => x.id === cid);
            return !found || found.locked || (Array.isArray(found.referenceImages) && found.referenceImages.length > 0);
          })
        );
        if (!committed) {
          skippedErrors.push("参考图写入内存超时，请重试");
        } else {
          readyNowIds.push(...needImmediatePadIds);
        }
      }

      // Case 2: 所有缺参考图的子卡都通过现成母版秒垫就绪，不需要等任何未出图母版！
      if (missingMotherGroups.size === 0) {
        return {
          action: "padded_and_ready",
          paddedCount: needImmediatePadIds.length,
          readyIds: readyNowIds,
          skippedErrors,
        };
      }

      // Case 3: 存在「母版自身尚未出图（甚至尚未建卡）」的分组 -> 启动 1 对 N 去重先母后子接力！
      const dramaRelays = getDramaRelayMap(dramaId);
      let customSpecs = null;
      if (
        [...missingMotherGroups.values()].some((g) => !g.rel.parentAsset && g.rel.canAutoCreateParent) &&
        typeof adapter.loadCustomTemplateSpecs === "function"
      ) {
        try {
          customSpecs = await adapter.loadCustomTemplateSpecs(dramaId);
        } catch {}
      }

      // 3a) 若有尚未建卡的标准 UI 母版（UM01~UM05），先在内存中去重补建母版卡
      const templatesToCreate = [];
      for (const [parentKey, grp] of missingMotherGroups.entries()) {
        const existingRelay = dramaRelays.get(parentKey);
        if (
          existingRelay &&
          ["enqueuing_parent", "waiting_parent_image", "padding_children"].includes(existingRelay.status)
        ) {
          continue;
        }
        const latestState = adapter.getState();
        const freshSample = latestState?.assets?.find((x) => x.id === grp.childIds[0]);
        const freshRel = freshSample ? resolveParentRelation(freshSample, latestState.assets) : grp.rel;
        if (!freshRel.parentAsset && freshRel.canAutoCreateParent) {
          templatesToCreate.push({
            parentKey,
            tplCode: freshRel.templateCode,
            customSpec: customSpecs?.[freshRel.templateCode] || null,
          });
        }
      }

      if (templatesToCreate.length > 0) {
        adapter.patch((prev) => {
          if (!prev || prev.dramaId !== dramaId) return prev;
          let nextAssets = [...prev.assets];
          let added = false;
          for (const item of templatesToCreate) {
            const existsNow = nextAssets.some(
              (a) => isUiTemplateCard(a) && extractUiTemplateCodeFromTemplate(a) === item.tplCode
            );
            if (!existsNow) {
              const created = buildAutoCreatedUiTemplateAsset(item.tplCode, nextAssets, item.customSpec);
              if (created) {
                nextAssets.push(created);
                added = true;
              }
            }
          }
          return added ? { ...prev, assets: nextAssets } : prev;
        });

        await waitForCommittedPredicate(dramaId, (cur) =>
          templatesToCreate.every((item) =>
            cur.assets.some((a) => isUiTemplateCard(a) && extractUiTemplateCodeFromTemplate(a) === item.tplCode)
          )
        );
      }

      // 3b) 按 parentKey 做严格去重合并锁（同一母版全局只入队 1 次！）
      const latestSt = adapter.getState();
      if (!latestSt || latestSt.dramaId !== dramaId) {
        return { action: "aborted_drama_switched" };
      }

      const parentsToEnqueueNow = [];
      const allWaitingChildIds = [];

      for (const [parentKey, grp] of missingMotherGroups.entries()) {
        grp.childIds.forEach((cid) => allWaitingChildIds.push(cid));

        let existing = dramaRelays.get(parentKey);
        if (
          existing &&
          ["enqueuing_parent", "waiting_parent_image", "padding_children"].includes(existing.status)
        ) {
          // 已在生图中的同一母版：直接把新子卡挂进同一等待集合，绝不重复发第 2 单母版生图！
          grp.childIds.forEach((cid) => existing.waitingChildIds.add(cid));
          continue;
        }

        // 重新定位母版（含刚自动创建的母版卡）
        const sampleChild = latestSt.assets.find((a) => a.id === grp.childIds[0]);
        const resolved = sampleChild ? resolveParentRelation(sampleChild, latestSt.assets) : null;
        if (!resolved || !resolved.parentAsset) {
          skippedErrors.push(`未能定位母版 ${grp.rel.label}`);
          continue;
        }

        // 检查墨鱼丸队列里是否已经有这张母版正在 running / queued 的生图任务
        const alreadyInNativeJobs = (latestSt.jobs || []).some(
          (j) =>
            j &&
            !j.terminated &&
            (j.kind === "image" || j.kind === "pipeline") &&
            (j.assetId === resolved.parentAsset.id || j.assetIds?.includes(resolved.parentAsset.id)) &&
            (j.status === "queued" || j.status === "running")
        );

        const entry = {
          dramaId,
          parentKey,
          parentId: resolved.parentAsset.id,
          parentName: resolved.parentAsset.name,
          parentLabel: resolved.label,
          kind: resolved.kind,
          templateCode: resolved.templateCode,
          waitingChildIds: new Set(grp.childIds),
          status: alreadyInNativeJobs ? "waiting_parent_image" : "enqueuing_parent",
          startedAt: Date.now(),
          sawActiveJob: alreadyInNativeJobs,
        };
        dramaRelays.set(parentKey, entry);
        if (!alreadyInNativeJobs) {
          parentsToEnqueueNow.push(entry);
        }
      }

      // 3c) 把本次真正需要新入队的母版（去重后）一次性送入墨鱼丸原生队列
      const enqueuedParentIds = [];
      if (parentsToEnqueueNow.length > 0) {
        const pIds = parentsToEnqueueNow.map((e) => e.parentId);
        const enqRes = await adapter.enqueueAssetImages(pIds, { role: "parent" });
        if (enqRes && enqRes.ok) {
          for (const entry of parentsToEnqueueNow) {
            entry.status = "waiting_parent_image";
            enqueuedParentIds.push(entry.parentId);
          }
          const names = parentsToEnqueueNow.map((e) => e.parentLabel).join("、");
          adapter.notify(
            `⚡ 已自动定位并先行生成母版（${names}），出图后将自动垫入 ${allWaitingChildIds.length} 张子卡并接力生图！`,
            "info"
          );
        } else {
          for (const entry of parentsToEnqueueNow) {
            entry.status = "aborted";
            dramaRelays.delete(entry.parentKey);
          }
          const reason = enqRes?.reason || "母版提交队列未成功";
          adapter.notify(`⚠️ 母版入队失败（${reason}），已安全中止子卡接力`, "error");
          skippedErrors.push(reason);
        }
      } else if (allWaitingChildIds.length > 0) {
        adapter.notify(
          `⏳ 母版已在生图队列中，已将 ${allWaitingChildIds.length} 张子卡并入同一接力队列（不重复生母版）`,
          "info"
        );
      }

      // 3d) 如果同批里还有其它已经就绪的普通卡片，不耽误它们，直接并行送入生图队列！
      if (readyNowIds.length > 0) {
        await adapter.enqueueAssetImages(readyNowIds, { role: "ready_peers" });
      }

      return {
        action: "relayed",
        readyNowIds,
        waitingChildIds: allWaitingChildIds,
        enqueuedParentIds,
        skippedErrors,
      };
    }

    /**
     * 后台接力状态机轮询：监测母版出图 -> 自动垫图 -> 坐实校验 -> 自动放行子卡生图；
     * 若母版生图失败 / 被手动终止 / 超时 -> 立即刹车告警，绝不盲跑子卡！
     */
    let ticking = false;
    async function tickRelayWatchers() {
      if (ticking) return;
      const st = adapter.getState();
      if (!st || !st.dramaId || !Array.isArray(st.assets)) return;

      // 先跑一次常规静默秒垫
      runSilentAutoPadIfNeeded(false);

      const dramaId = st.dramaId;
      const dramaRelays = relaysByDrama.get(dramaId);
      if (!dramaRelays || dramaRelays.size === 0) return;

      ticking = true;
      try {
        for (const [parentKey, entry] of [...dramaRelays.entries()]) {
          if (entry.status !== "waiting_parent_image") continue;

          const curSt = adapter.getState();
          if (!curSt || curSt.dramaId !== dramaId) break;

          const parentAsset = curSt.assets.find((a) => a.id === entry.parentId);
          if (!parentAsset) {
            entry.status = "aborted";
            dramaRelays.delete(parentKey);
            adapter.notify(`⚠️ 母版「${entry.parentName}」已被删除，已中止子卡接力`, "error");
            continue;
          }

          const readyImg = pickBestGeneratedImage(parentAsset);
          if (readyImg) {
            // 母版已成功出图！开始 1 对 N 批量垫图并接力生成所有等待子卡
            entry.status = "padding_children";
            const waitingIds = [...entry.waitingChildIds].filter((cid) => {
              const c = curSt.assets.find((x) => x.id === cid);
              return c && !c.locked && !hasOwnGeneratedImage(c);
            });

            if (waitingIds.length === 0) {
              entry.status = "done";
              dramaRelays.delete(parentKey);
              continue;
            }

            adapter.patch((prev) => {
              if (!prev || prev.dramaId !== dramaId) return prev;
              const p = planSilentAutoPad(prev.assets, {
                allowFollowLatestMother: true,
                onlyTargetIds: waitingIds,
              });
              return p.changed ? { ...prev, assets: p.nextAssets } : prev;
            });

            const committed = await waitForCommittedPredicate(dramaId, (s2) =>
              waitingIds.every((cid) => {
                const c = s2.assets.find((x) => x.id === cid);
                return !c || c.locked || (Array.isArray(c.referenceImages) && c.referenceImages.length > 0);
              })
            );

            dramaRelays.delete(parentKey);
            if (!committed) {
              entry.status = "aborted";
              adapter.notify(`⚠️ 母版「${entry.parentLabel}」垫入内存超时，请点一下批量生图重试`, "error");
              continue;
            }

            const childRes = await adapter.enqueueAssetImages(waitingIds, {
              role: "relayed_children",
              parentId: entry.parentId,
            });
            entry.status = childRes?.ok ? "done" : "aborted";
            if (childRes?.ok) {
              adapter.notify(
                `✅ 母版「${entry.parentLabel}」已出图并自动垫入 ${waitingIds.length} 张子卡，已自动接力生图！`,
                "info"
              );
            } else {
              adapter.notify(
                `⚠️ 母版「${entry.parentLabel}」已垫好，但子卡入队未成功：${childRes?.reason || "请点一键生成"}`,
                "error"
              );
            }
            continue;
          }

          // 母版尚未出图：检查墨鱼丸 jobs 状态是否失败 / 被用户手动终止 / 超时
          const relatedJobs = (curSt.jobs || []).filter(
            (j) =>
              j &&
              (j.kind === "image" || j.kind === "pipeline") &&
              (j.assetId === entry.parentId || j.assetIds?.includes(entry.parentId))
          );
          const hasRunningOrQueued = relatedJobs.some(
            (j) => !j.terminated && (j.status === "queued" || j.status === "running")
          );
          if (hasRunningOrQueued) {
            entry.sawActiveJob = true;
            if (Date.now() - entry.startedAt > relayTimeoutMs) {
              entry.status = "aborted";
              dramaRelays.delete(parentKey);
              adapter.notify(
                `⚠️ 等待母版「${entry.parentLabel}」超时，已解除 ${entry.waitingChildIds.size} 张子卡接力等待`,
                "error"
              );
            }
            continue;
          }

          const latestJob = relatedJobs[relatedJobs.length - 1] || null;
          const failedOrKilled =
            latestJob &&
            (latestJob.terminated ||
              latestJob.status === "failed" ||
              latestJob.status === "interrupted" ||
              latestJob.status === "cancelled");

          if (failedOrKilled || (entry.sawActiveJob && !hasRunningOrQueued)) {
            entry.status = "aborted";
            const cancelledCount = entry.waitingChildIds.size;
            dramaRelays.delete(parentKey);
            const reason = latestJob?.error || latestJob?.message || "母版任务已终止或失败";
            adapter.notify(
              `🛑 母版「${entry.parentLabel}」未出图（${reason}），已自动取消 ${cancelledCount} 张子卡接力，零积分浪费`,
              "error"
            );
            continue;
          }

          if (Date.now() - entry.startedAt > relayTimeoutMs) {
            entry.status = "aborted";
            dramaRelays.delete(parentKey);
            adapter.notify(`⚠️ 母版「${entry.parentLabel}」等待超时，已中止子卡接力`, "error");
          }
        }
      } finally {
        ticking = false;
      }
    }

    return {
      runSilentAutoPadIfNeeded,
      prepareAndRelayTargets,
      tickRelayWatchers,
      getActiveRelaysForDrama,
      getChildRelayBadgeState,
      _relaysByDrama: relaysByDrama,
    };
  }

  /* ============================================================================
   * 浏览器端（墨鱼丸资产工作台 DOM + React Fiber 桥接层）
   * ============================================================================ */
  function mountBrowserPlugin() {
    if (window.__mywSmartTemplateRelayMounted) return;
    window.__mywSmartTemplateRelayMounted = true;

    const STYLE_ID = "myw-smart-template-relay-style";
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let bypassNativeClickIntercept = false;
    let bridgeBusy = false;

    function injectStyles() {
      if (document.getElementById(STYLE_ID)) return;
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = `
        .myw-ui-pill-need,
        .myw-ui-pill-ready,
        .myw-relay-action-pill {
          pointer-events: auto !important;
          cursor: pointer !important;
          transition: transform 0.14s ease, filter 0.14s ease, box-shadow 0.14s ease;
        }
        .myw-ui-pill-need:hover,
        .myw-ui-pill-ready:hover,
        .myw-relay-action-pill:hover {
          transform: translateY(-1px);
          filter: brightness(1.08);
          box-shadow: 0 4px 12px rgba(234, 88, 12, 0.26);
        }
        .myw-relay-action-pill {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 2px 8px;
          margin-right: 6px;
          border-radius: 999px;
          border: none;
          font-size: 11px;
          font-weight: 700;
          line-height: 1.4;
          color: #ffffff !important;
          background: linear-gradient(135deg, #ea580c, #f97316);
          user-select: none;
          vertical-align: middle;
        }
        .myw-relay-action-pill.is-ready-gen {
          background: linear-gradient(135deg, #059669, #10b981);
        }
        .myw-relay-action-pill.is-waiting {
          background: linear-gradient(135deg, #7c3aed, #6366f1);
        }
      `;
      document.head.appendChild(style);
    }

    function showToast(msg, tone = "info") {
      let el = document.getElementById("mywSmartRelayToast");
      if (!el) {
        el = document.createElement("div");
        el.id = "mywSmartRelayToast";
        el.style.cssText =
          "position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:100005;padding:10px 18px;border-radius:10px;font-size:12.5px;font-weight:600;color:#fff;box-shadow:0 12px 30px rgba(15,23,42,0.28);max-width:560px;pointer-events:none;transition:opacity 0.2s ease;";
        document.body.appendChild(el);
      }
      el.style.background = tone === "error" ? "#b91c1c" : "#0f172a";
      el.textContent = msg;
      el.style.opacity = "1";
      el.style.display = "block";
      clearTimeout(el.__hideTimer);
      el.__hideTimer = setTimeout(() => {
        el.style.opacity = "0";
        setTimeout(() => {
          if (el.style.opacity === "0") el.style.display = "none";
        }, 220);
      }, 4600);
    }

    function getReactFiberFromNode(dom) {
      if (!dom) return null;
      const key = Object.keys(dom).find(
        (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
      );
      return key ? dom[key] : null;
    }

    /**
     * 从资产工作台网格 `.asset-grid` 向上提取 ffMutableClaim_971 的实时 props
     * ({ state, patch, notify, selectedIds, onSelected })，
     * 并同时从兄弟 Fiber (hlNestedSession_4ca) 读取完整的当前筛选全量 ID 列表 (跨虚拟滚动占位与分页！)
     */
    function findAssetWorkbenchFiberProps() {
      const grid =
        document.querySelector(".asset-grid") ||
        document.querySelector(".viewport-mount[data-item-id]") ||
        document.querySelector("article.asset-card[data-asset-id]");
      let fib = getReactFiberFromNode(grid);
      for (let hop = 0; hop < 16 && fib; hop++) {
        const p = fib.memoizedProps;
        if (
          p &&
          p.state &&
          Array.isArray(p.state.assets) &&
          typeof p.patch === "function" &&
          typeof p.onSelected === "function"
        ) {
          let filteredIds = null;
          let sib = fib.return ? fib.return.child : null;
          while (sib) {
            if (sib.memoizedProps && Array.isArray(sib.memoizedProps.ids) && typeof sib.memoizedProps.pageSize === "number") {
              const assetIdSet = new Set(p.state.assets.map((a) => a.id));
              filteredIds = sib.memoizedProps.ids.filter((id) => assetIdSet.has(id));
              break;
            }
            sib = sib.sibling;
          }
          if (!filteredIds) {
            filteredIds = Array.from(
              document.querySelectorAll(".viewport-mount[data-item-id], article.asset-card[data-asset-id]")
            )
              .map((el) => el.getAttribute("data-item-id") || el.getAttribute("data-asset-id"))
              .filter(Boolean);
          }
          return { ...p, filteredIds: [...new Set(filteredIds)] };
        }
        fib = fib.return;
      }
      return null;
    }

    function setNativeSelectValue(sel, val) {
      if (!sel || sel.value === val) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set;
      if (setter) setter.call(sel, val);
      else sel.value = val;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    function setNativeInputValue(inp, val) {
      if (!inp || inp.value === val) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(inp, val);
      else inp.value = val;
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    function findNativeToolbarButton(label) {
      return Array.from(document.querySelectorAll("button")).find(
        (b) =>
          !b.closest("#mywUiSystemPanel, #mywVariantOutfitPanel, .studio-dialog") &&
          (b.textContent || "").trim() === label
      );
    }

    function findNativeCategoryTabBar() {
      const avBtn = Array.from(document.querySelectorAll("button, [role='tab']")).find((el) =>
        /^\s*音视频资产/.test(el.textContent || "")
      );
      return avBtn ? avBtn.parentElement : null;
    }

    /**
     * 无感快照桥接：按任意 assetIds（哪怕当前在「第23章」被隐藏的全局母版 UM02）送入墨鱼丸原生批量生图队列，
     * 并在 finally 中 100% 还原原章节、原分类 Tab、原搜索词、原勾选与原滚动条位置！
     */
    async function enqueueAssetImagesInBrowser(assetIds) {
      if (!assetIds || !assetIds.length) return { ok: true, queued: 0 };
      while (bridgeBusy) {
        await sleep(60);
      }
      bridgeBusy = true;

      const props0 = findAssetWorkbenchFiberProps();
      if (!props0) {
        bridgeBusy = false;
        return { ok: false, reason: "当前不在资产工作台列表视图" };
      }

      const currentFilteredSet = new Set(props0.filteredIds || []);
      const allTargetsAlreadyVisible = assetIds.every((id) => currentFilteredSet.has(id));

      // 记录用户当前视图完整快照
      const scrollEl =
        document.querySelector(".workspace-main, .main-scroll, main") || document.documentElement;
      const savedScrollTop = scrollEl ? scrollEl.scrollTop : window.scrollY;
      const prevSelectedIds = Array.isArray(props0.selectedIds) ? [...props0.selectedIds] : [];
      const chapSelect = document.querySelector('select[aria-label="按章节筛选资产"]');
      const searchInput = Array.from(document.querySelectorAll("input[placeholder*='搜索资产']")).find(
        (el) => !el.closest("#mywUiSystemPanel, #mywVariantOutfitPanel, .studio-dialog")
      );
      const allFilterSelects = chapSelect
        ? Array.from(chapSelect.parentElement?.querySelectorAll("select") || [])
        : [];
      const savedSelectValues = allFilterSelects.map((s) => ({ el: s, value: s.value }));
      const savedSearch = searchInput ? searchInput.value : "";

      const tabBar = findNativeCategoryTabBar();
      const activeTabBtn = tabBar
        ? Array.from(tabBar.querySelectorAll("button, [role='tab']")).find((b) =>
            /active|selected/i.test(b.className || "")
          )
        : null;

      try {
        // 若目标含被当前章节隐藏的母版卡（如 UM02），瞬时切到全量可见（~90ms）
        if (!allTargetsAlreadyVisible) {
          const targetAssets = assetIds
            .map((id) => props0.state.assets.find((a) => a.id === id))
            .filter(Boolean);
          const anyUnbound = targetAssets.some((a) => !Array.isArray(a.refs) || a.refs.length === 0);

          if (tabBar) {
            const wantPrefix = anyUnbound && targetAssets.every((a) => !a.refs?.length) ? "无绑定分镜" : "全部资产";
            const tabBtn = Array.from(tabBar.querySelectorAll("button, [role='tab']")).find((b) =>
              new RegExp("^\\s*" + wantPrefix).test(b.textContent || "")
            );
            if (tabBtn && tabBtn !== activeTabBtn) tabBtn.click();
          }
          for (const { el } of savedSelectValues) {
            if (el.options && el.options.length > 0 && el.value !== el.options[0].value) {
              setNativeSelectValue(el, el.options[0].value);
            }
          }
          if (searchInput && targetAssets.length === 1) {
            setNativeInputValue(searchInput, targetAssets[0].name);
          } else if (searchInput && savedSearch) {
            setNativeInputValue(searchInput, "");
          }
          await sleep(75);
        }

        // 精确只勾选目标 assetIds
        const props1 = findAssetWorkbenchFiberProps();
        if (!props1) return { ok: false, reason: "未能读取资产工作台状态" };
        const curSel = Array.isArray(props1.selectedIds) ? [...props1.selectedIds] : [];
        for (const oldId of curSel) {
          if (!assetIds.includes(oldId)) props1.onSelected(oldId, false);
        }
        for (const id of assetIds) {
          props1.onSelected(id, true);
        }
        await sleep(55);

        const batchBtn = findNativeToolbarButton("批量生图");
        if (!batchBtn || batchBtn.disabled) {
          return { ok: false, reason: "原生「批量生图」按钮未就绪（请检查生图通道配置）" };
        }

        bypassNativeClickIntercept = true;
        try {
          batchBtn.click();
        } finally {
          bypassNativeClickIntercept = false;
        }
        await sleep(45);
        return { ok: true, queued: assetIds.length };
      } finally {
        // 100% 恢复用户原本的筛选条件、勾选与滚动条位置！
        try {
          const propsRestore = findAssetWorkbenchFiberProps();
          if (propsRestore) {
            for (const id of assetIds) {
              if (!prevSelectedIds.includes(id)) propsRestore.onSelected(id, false);
            }
            for (const id of prevSelectedIds) {
              propsRestore.onSelected(id, true);
            }
          }
          if (!allTargetsAlreadyVisible) {
            if (activeTabBtn) activeTabBtn.click();
            if (searchInput && searchInput.value !== savedSearch) {
              setNativeInputValue(searchInput, savedSearch);
            }
            for (const { el, value } of savedSelectValues) {
              if (el.value !== value) setNativeSelectValue(el, value);
            }
            await sleep(30);
            if (scrollEl) scrollEl.scrollTop = savedScrollTop;
            else window.scrollTo(0, savedScrollTop);
          }
        } catch {}
        bridgeBusy = false;
      }
    }

    const coordinator = createRelayCoordinator({
      getState() {
        const p = findAssetWorkbenchFiberProps();
        return p ? p.state : null;
      },
      patch(updater) {
        const p = findAssetWorkbenchFiberProps();
        if (p && typeof p.patch === "function") {
          p.patch(updater);
        }
      },
      notify(msg, tone) {
        showToast(msg, tone);
      },
      enqueueAssetImages: enqueueAssetImagesInBrowser,
      async loadCustomTemplateSpecs() {
        if (typeof window.studio?.mywUiGetSummary === "function") {
          try {
            const res = await window.studio.mywUiGetSummary({});
            if (res?.ok && Array.isArray(res.templates)) {
              const map = {};
              for (const t of res.templates) {
                if (t.uiCode && t.prompt) {
                  map[t.uiCode] = {
                    name: t.name,
                    description: t.description || `[UI母版 · ${t.uiCode}]`,
                    prompt: t.prompt,
                  };
                }
              }
              return map;
            }
          } catch {}
        }
        return null;
      },
    });

    /**
     * 统一在 Capture 阶段拦截：
     * 1. 右上角原生「一键生成资产」与「批量生图」（覆盖虚拟滚动屏幕外及跨分页全部当前筛选卡片！）
     * 2. 卡片上的「UI ① 待垫母版」「UI ② 待生字」「⚡ 先母后子连跑」角标（阻止冒泡打开抽屉，一键自动连跑！）
     */
    document.addEventListener(
      "click",
      (ev) => {
        if (bypassNativeClickIntercept) return;

        // A) 检查是否点击了卡片上的快捷垫图/连跑角标
        const pillTarget = ev.target?.closest?.(".myw-relay-action-pill, .myw-ui-pill-need, .myw-ui-pill-ready");
        if (pillTarget) {
          const card = pillTarget.closest("article.asset-card[data-asset-id]");
          const assetId = card?.getAttribute("data-asset-id");
          if (assetId) {
            const props = findAssetWorkbenchFiberProps();
            const curAsset = props?.state?.assets?.find((x) => x.id === assetId);
            if (curAsset && !curAsset.locked && !hasOwnGeneratedImage(curAsset)) {
              ev.preventDefault();
              ev.stopPropagation();
              ev.stopImmediatePropagation();
              (async () => {
                const res = await coordinator.prepareAndRelayTargets([assetId]);
                if (res.action === "padded_and_ready" || res.action === "passthrough") {
                  await enqueueAssetImagesInBrowser([assetId]);
                }
                decorateVisibleCards();
              })();
              return;
            }
          }
        }

        // B) 检查是否点击了顶部工具条原生「批量生图 / 一键生成资产」
        const btn = ev.target?.closest?.("button");
        if (!btn) return;
        if (btn.closest("#mywUiSystemPanel, #mywVariantOutfitPanel, .studio-dialog, article.asset-card")) return;
        const label = (btn.textContent || "").trim();
        if (label !== "批量生图" && label !== "一键生成资产") return;

        const props = findAssetWorkbenchFiberProps();
        if (!props || !props.state?.dramaId) return;

        const allFilteredIds = props.filteredIds || [];
        const filteredSet = new Set(allFilteredIds);
        const selectedInFilter = (props.selectedIds || []).filter((id) => filteredSet.has(id));
        const targetIds = selectedInFilter.length > 0 ? selectedInFilter : allFilteredIds;
        if (!targetIds.length) return;

        // 预判是否存在任何缺参考图的子卡：若全部已有参考图，0 延迟直接放行原生点击！
        const anyNeedsHelp = targetIds.some((id) => {
          const a = props.state.assets.find((x) => x.id === id);
          if (!a || a.locked) return false;
          const rel = resolveParentRelation(a, props.state.assets);
          if (!rel) return false;
          const hasRefs = Array.isArray(a.referenceImages) && a.referenceImages.length > 0;
          if (!hasRefs) return true;
          return Boolean(
            rel.parentImage &&
              canAutoManageReference(a, true) &&
              a.referenceImages[0]?.id !== rel.parentImage.id
          );
        });

        if (!anyNeedsHelp) return;

        // 需要自动寻母版秒垫或先母后子接力：先拦住本次原生点击，完成后再无缝接力！
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();

        (async () => {
          const res = await coordinator.prepareAndRelayTargets(targetIds);
          if (res.action === "padded_and_ready" || res.action === "passthrough") {
            bypassNativeClickIntercept = true;
            try {
              btn.click();
            } finally {
              bypassNativeClickIntercept = false;
            }
          }
          decorateVisibleCards();
        })();
      },
      true
    );

    /**
     * 零闪烁卡片角标装饰：
     * 不去覆盖 ui-template-tab.js 的 `.myw-ui-pill` 文本（避免每 1.2s 互相争夺导致文字闪烁），
     * 而是在旁边挂载独立的 `.myw-relay-action-pill` 快捷动作胶囊，并给 `.myw-ui-pill-need/ready` 加上点击提示！
     */
    function decorateVisibleCards() {
      const props = findAssetWorkbenchFiberProps();
      if (!props || !props.state?.dramaId) return;
      const { dramaId, assets } = props.state;

      const cards = document.querySelectorAll("article.asset-card[data-asset-id]");
      for (const card of cards) {
        const assetId = card.getAttribute("data-asset-id");
        if (!assetId) continue;
        const asset = assets.find((a) => a.id === assetId);
        if (!asset) continue;

        const existingActionPill = card.querySelector(".myw-relay-action-pill");
        const rel = resolveParentRelation(asset, assets);
        if (!rel || asset.locked || hasOwnGeneratedImage(asset)) {
          if (existingActionPill) existingActionPill.remove();
          continue;
        }

        const relayBadge = coordinator.getChildRelayBadgeState(dramaId, assetId);
        const hasRefs = Array.isArray(asset.referenceImages) && asset.referenceImages.length > 0;
        const uiPill = card.querySelector(".myw-ui-pill");
        if (uiPill) {
          uiPill.title = hasRefs
            ? `已自动垫入母版 ${rel.label}，点击可直接提交本卡生图`
            : `点击自动定位母版 ${rel.label}（缺母版自动先跑母版再跑本卡）`;
        }

        const descNode = card.querySelector(".card-info > p") || card.querySelector("p");
        if (!descNode) continue;

        let pill = existingActionPill;
        if (!pill) {
          pill = document.createElement("button");
          pill.type = "button";
          pill.className = "myw-relay-action-pill";
          if (uiPill && uiPill.parentElement === descNode) {
            uiPill.insertAdjacentElement("afterend", pill);
          } else {
            descNode.insertBefore(pill, descNode.firstChild);
          }
        }

        let desiredCls = "myw-relay-action-pill";
        let desiredTxt = "";
        if (relayBadge) {
          desiredCls += " is-waiting";
          desiredTxt = `⏳ 等母版 ${relayBadge.parentLabel} (${relayBadge.phase})…`;
        } else if (!hasRefs) {
          desiredTxt = rel.parentImage
            ? `⚡ 秒垫 ${rel.label} 并生图`
            : `⚡ 缺 ${rel.label} · 点此自动连跑`;
        } else {
          desiredCls += " is-ready-gen";
          desiredTxt = `▶ 点此直接生图`;
        }

        if (pill.className !== desiredCls) pill.className = desiredCls;
        if (pill.textContent !== desiredTxt) pill.textContent = desiredTxt;
      }
    }

    injectStyles();
    setInterval(() => {
      const silentRes = coordinator.runSilentAutoPadIfNeeded(false);
      if (silentRes.changed && silentRes.paddedIds.length > 0) {
        showToast(
          `✨ 已自动寻母版秒垫 ${silentRes.paddedIds.length} 张待生子卡（现可直接一键生成）`,
          "info"
        );
      }
      coordinator.tickRelayWatchers();
      decorateVisibleCards();
    }, 650);
  }

  return {
    CANONICAL_UI_TEMPLATES,
    pickBestGeneratedImage,
    hasOwnGeneratedImage,
    isUiTemplateCard,
    isUiChildCard,
    extractRequiredUiTemplateCode,
    parseCharacterVariantBaseName,
    resolveParentRelation,
    planSilentAutoPad,
    createRelayCoordinator,
    mountBrowserPlugin,
  };
});
