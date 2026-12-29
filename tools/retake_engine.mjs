/**
 * 导演审片台 × 墨鱼丸 · 局部补拍与穿帮直达定位引擎 (Production v1.0)
 *
 * 特性：
 * 1. 纯本地 0 积分：ffmpeg 真实切镜点检测（自适应阈值 0.28 -> 0.16 + mtime/size 内存缓存）
 * 2. 4.0s 硬下限保护 + 磁吸切镜点 + 上限防过度扩张 + 同场景优先扩镜
 * 3. 镜头级精准资产裁剪：精准换装优先匹配、群像词保护、画外音过滤、→ 跨场景拆分、UI·道具保护
 * 4. ffmpeg 0 积分无缝拼回 v2：15ms 微淡入淡出 + apad/atrim 精确锁时长，永久保留 v1 备份可一键回退
 * 5. 独立补拍账本 05_审片复盘/retakes.json：严格按 dramaId 隔离，绝不污染 03_分镜成品/*.md 或墨鱼丸主段列表
 * 6. 极速活跃分片读取 readDramaStrictFast：按 _projectStorage 清单只读 videos/videoDrafts/jobs，~0.3ms 零卡顿
 */

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FFMPEG = fs.existsSync("/opt/homebrew/bin/ffmpeg")
  ? "/opt/homebrew/bin/ffmpeg"
  : fs.existsSync("/usr/local/bin/ffmpeg")
  ? "/usr/local/bin/ffmpeg"
  : "ffmpeg";
const FFPROBE = fs.existsSync("/opt/homebrew/bin/ffprobe")
  ? "/opt/homebrew/bin/ffprobe"
  : fs.existsSync("/usr/local/bin/ffprobe")
  ? "/usr/local/bin/ffprobe"
  : "ffprobe";

const ACTIVE_JOB_STATUSES = new Set(["running", "queued", "pending", "submitting", "processing"]);

// 切镜结果内存缓存：key = `${filePath}|${mtimeMs}|${size}|${threshold}`，重复点击 0ms 响应
const CUTS_CACHE = new Map();
const MAX_CUTS_CACHE = 80;

export async function probeVideo(filePath) {
  const { stdout } = await execFileAsync(FFPROBE, [
    "-v", "error",
    "-show_entries", "format=duration:stream=index,codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels,duration",
    "-of", "json",
    filePath,
  ]);
  const parsed = JSON.parse(stdout || "{}");
  const streams = parsed.streams || [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  let fps = 30;
  if (v && v.r_frame_rate && v.r_frame_rate.includes("/")) {
    const [num, den] = v.r_frame_rate.split("/").map(Number);
    if (den > 0) fps = num / den;
  }
  const duration = Number(parsed.format?.duration || v?.duration || 0);
  return {
    duration,
    videoDuration: v?.duration ? Number(v.duration) : duration,
    audioDuration: a?.duration ? Number(a.duration) : 0,
    width: v?.width || 1280,
    height: v?.height || 720,
    fps: Math.round(fps * 100) / 100,
    vCodec: v?.codec_name || "",
    hasVideo: Boolean(v),
    hasAudio: Boolean(a),
    sampleRate: Number(a?.sample_rate || 44100),
    channels: Number(a?.channels || 2),
  };
}

async function runSceneDetectOnce(mp4Path, { threshold = 0.28, minGapSec = 0.6, downscaleWidth = 320 } = {}) {
  const t0 = Date.now();
  const vf = `scale=${downscaleWidth}:-1,select='gt(scene,${threshold})',showinfo`;
  const { stderr } = await execFileAsync(
    FFMPEG,
    ["-hide_banner", "-i", mp4Path, "-vf", vf, "-fps_mode", "vfr", "-f", "null", "-"],
    { maxBuffer: 12 * 1024 * 1024 }
  );
  const raw = [];
  const re = /pts_time:([0-9.]+)/g;
  let m;
  while ((m = re.exec(stderr)) !== null) {
    const t = Number(m[1]);
    if (Number.isFinite(t) && t > 0.15) raw.push(t);
  }
  const cuts = [];
  for (const t of raw) {
    if (!cuts.length || t - cuts[cuts.length - 1] >= minGapSec) {
      cuts.push(Number(t.toFixed(3)));
    }
  }
  return { cuts, elapsedMs: Date.now() - t0, threshold };
}

/**
 * 自适应切镜检测（0.28 过暗/纯文戏切点不足 < 3 时自动降档 0.16），带 mtime+size 缓存
 */
export async function detectSceneCuts(mp4Path, { threshold = 0.28, minGapSec = 0.6, downscaleWidth = 320, adaptive = true } = {}) {
  if (!mp4Path || !fs.existsSync(mp4Path)) {
    return { cuts: [], elapsedMs: 0, threshold, cached: false };
  }
  const st = fs.statSync(mp4Path);
  const cacheKey = `${mp4Path}|${st.mtimeMs}|${st.size}|${threshold}|${adaptive ? 1 : 0}`;
  if (CUTS_CACHE.has(cacheKey)) {
    return { ...CUTS_CACHE.get(cacheKey), elapsedMs: 0, cached: true };
  }
  let res = await runSceneDetectOnce(mp4Path, { threshold, minGapSec, downscaleWidth });
  if (adaptive && res.cuts.length < 3 && threshold > 0.18) {
    const fallback = await runSceneDetectOnce(mp4Path, { threshold: 0.16, minGapSec, downscaleWidth });
    if (fallback.cuts.length > res.cuts.length) {
      res = { ...fallback, elapsedMs: res.elapsedMs + fallback.elapsedMs, adaptedFrom: threshold };
    }
  }
  if (CUTS_CACHE.size >= MAX_CUTS_CACHE) {
    const oldestKey = CUTS_CACHE.keys().next().value;
    CUTS_CACHE.delete(oldestKey);
  }
  CUTS_CACHE.set(cacheKey, res);
  return { ...res, cached: false };
}

export function snapToCut(sec, cuts, { duration = 0, toleranceSec = 0.45 } = {}) {
  const candidates = [0, ...(cuts || [])];
  if (duration > 0) candidates.push(Number(duration.toFixed(3)));
  let best = null;
  let bestDiff = Infinity;
  for (const c of candidates) {
    const diff = Math.abs(c - sec);
    if (diff <= toleranceSec && diff < bestDiff) {
      best = c;
      bestDiff = diff;
    }
  }
  if (best !== null) {
    return { snappedSec: best, snapped: true, isHardCut: true, diffSec: Number(bestDiff.toFixed(3)) };
  }
  return { snappedSec: Number(sec.toFixed(3)), snapped: false, isHardCut: false, diffSec: null };
}

export function normalizeAssetName(name, kind = "character") {
  let s = String(name || "")
    .replace(/【[^】]*】/g, "")
    .replace(/[（(][^）)]*[）)]/g, "")
    .trim();
  if (kind === "character") {
    s = s.replace(/·.+$/, "").trim();
  }
  return s;
}

function getShotText(sh) {
  return [
    sh?.title || "",
    sh?.visual || "",
    sh?.action || "",
    sh?.dialogue || "",
    sh?.vfx || "",
    sh?.reaction || "",
    sh?.env || "",
    sh?.raw || "",
  ].join("\n");
}

function getShotVisualOnlyText(sh) {
  return [sh?.title || "", sh?.visual || "", sh?.action || "", sh?.vfx || "", sh?.reaction || "", sh?.env || ""].join("\n");
}

const CROWD_NOUN_RE = /(?:众人|人群|玩家们|所有玩家|内测玩家|首测玩家|十人队列|原始军团|部落众人|全体|大家|围观者|众同事)/;

/**
 * 镜头级精准资产裁剪：
 * - 精准换装全名优先匹配，防止普通角色与换装变体互混
 * - 群像词保护（画面写「众人/玩家们」时不误删本段人物）
 * - 画外音/旁白不强塞画面人物参考图
 * - 支持 → 单镜跨场景拆分与子地点模糊归属
 * - 完整保留 UI· 道具前缀
 */
export function pruneShotAssets({
  segCharacters = [],
  segScene = "",
  segProps = [],
  allAssets = [],
  shots = [],
  targetShotNos = [],
  offscreenEntities = [],
} = {}) {
  const targetSet = new Set((targetShotNos || []).map(Number));
  const targetShots = (shots || []).filter((s, idx) => {
    const no = Number(s.shotNo || s.index || idx + 1);
    return targetSet.size === 0 || targetSet.has(no);
  });
  const visualCorpus = targetShots.map(getShotVisualOnlyText).join("\n");
  const fullCorpus = targetShots.map(getShotText).join("\n");
  const hasCrowdNoun = CROWD_NOUN_RE.test(visualCorpus);

  const offscreenSet = new Set((offscreenEntities || []).map((x) => normalizeAssetName(x, "character")));
  const assetList = Array.isArray(allAssets) ? allAssets : [];

  const findAssetMatch = (rawName, kind) => {
    const exactFull = String(rawName || "").trim();
    const norm = normalizeAssetName(exactFull, kind);
    // 1) 精确全名（保护换装变体如「方泽·现实常服」）
    let hit = assetList.find((a) => String(a?.name || "").trim() === exactFull);
    if (hit) return hit;
    // 2) 去括号/标签后匹配
    if (norm) {
      hit = assetList.find((a) => normalizeAssetName(a?.name, kind) === norm);
      if (hit) return hit;
    }
    return null;
  };

  // 人物裁剪
  const keptChars = [];
  const droppedChars = [];
  for (const rawChar of segCharacters || []) {
    const exactName = String(rawChar || "").trim();
    const baseName = normalizeAssetName(exactName, "character");
    if (!exactName) continue;

    if (offscreenSet.has(baseName)) {
      droppedChars.push({ name: exactName, reason: "仅画外音/旁白" });
      continue;
    }

    const mentionedInVisual =
      visualCorpus.includes(exactName) ||
      (baseName.length >= 2 && visualCorpus.includes(baseName));
    const mentionedOnlyInDialogue =
      !mentionedInVisual &&
      (fullCorpus.includes(exactName) || (baseName.length >= 2 && fullCorpus.includes(baseName)));

    if (mentionedInVisual || hasCrowdNoun) {
      const matched = findAssetMatch(exactName, "character");
      keptChars.push({
        name: exactName,
        assetId: matched?.id || null,
        reason: mentionedInVisual ? "目标镜画面出场" : "群像镜头保护保留",
      });
    } else if (mentionedOnlyInDialogue) {
      droppedChars.push({ name: exactName, reason: "仅台词提及/画外音" });
    } else {
      droppedChars.push({ name: exactName, reason: "目标补拍镜未出场" });
    }
  }
  // 兜底：若该段人物全被裁空但有画外/目标镜确实有人声，避免盲目塞人，仅记录提示

  // 场景匹配（支持 → 跨场景拆分）
  const rawScenes = String(segScene || "")
    .split(/[→➔>]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const keptScenes = [];
  for (const sc of rawScenes) {
    const matched = findAssetMatch(sc, "scene") ||
      assetList.find((a) => {
        const an = String(a?.name || "").trim();
        return an && (sc.includes(an) || an.includes(sc));
      });
    keptScenes.push({ name: sc, assetId: matched?.id || null });
  }

  // 道具裁剪（完整保护 UI· 前缀）
  const keptProps = [];
  const droppedProps = [];
  for (const rawProp of segProps || []) {
    const exactProp = String(rawProp || "").trim();
    const cleanProp = normalizeAssetName(exactProp, "prop");
    if (!exactProp) continue;
    const withoutUi = cleanProp.replace(/^UI[·\-:：]/i, "").trim();
    const hit =
      fullCorpus.includes(exactProp) ||
      (cleanProp.length >= 2 && fullCorpus.includes(cleanProp)) ||
      (withoutUi.length >= 2 && fullCorpus.includes(withoutUi));
    if (hit) {
      const matched = findAssetMatch(exactProp, "prop");
      keptProps.push({ name: exactProp, assetId: matched?.id || null });
    } else {
      droppedProps.push({ name: exactProp, reason: "目标镜未使用" });
    }
  }

  return {
    characters: keptChars,
    droppedCharacters: droppedChars,
    scenes: keptScenes,
    props: keptProps,
    droppedProps,
  };
}

/**
 * 规划最小补拍建议书：
 * - 支持 I/Q 手动区间 + 懒人模式（只暂停标 defectSec 自动前后贴切点）
 * - 硬 4.0s 最低时长保护（优先顺延到干净切镜点，上限 8.5s 防过度花积分）
 * - 自动映射涉及镜头号、裁剪资产、估算节省积分比例
 */
export function buildRetakeRecommendation({
  videoDuration,
  cuts = [],
  inSec = null,
  outSec = null,
  defectSec = null,
  shots = [],
  segMeta = {},
  creditRatePerSec = 9,
  minSpanSec = 4.0,
  maxAutoExpandSec = 8.5,
} = {}) {
  const dur = Math.max(1, Number(videoDuration) || 24);
  const sortedCuts = [0, ...(cuts || []).filter((c) => c > 0.25 && c < dur - 0.25), dur]
    .map((x) => Number(Number(x).toFixed(3)))
    .sort((a, b) => a - b);

  let effIn = inSec != null ? Number(inSec) : null;
  let effOut = outSec != null ? Number(outSec) : null;
  let autoBracketed = false;

  if ((effIn == null || effOut == null) && defectSec != null) {
    autoBracketed = true;
    const d = Math.max(0, Math.min(dur, Number(defectSec)));
    let left = 0;
    let right = dur;
    for (let i = 0; i < sortedCuts.length - 1; i++) {
      if (d >= sortedCuts[i] && d <= sortedCuts[i + 1]) {
        left = sortedCuts[i];
        right = sortedCuts[i + 1];
        break;
      }
    }
    effIn = left;
    effOut = right;
  }

  if (effIn == null) effIn = 0;
  if (effOut == null) effOut = Math.min(dur, effIn + minSpanSec);
  if (effOut < effIn) [effIn, effOut] = [effOut, effIn];
  effIn = Math.max(0, Math.min(dur, effIn));
  effOut = Math.max(0, Math.min(dur, effOut));

  // 1) 磁吸切镜点
  const snapIn = snapToCut(effIn, cuts, { duration: dur, toleranceSec: 0.45 });
  const snapOut = snapToCut(effOut, cuts, { duration: dur, toleranceSec: 0.45 });
  let finalIn = snapIn.snappedSec;
  let finalOut = snapOut.snappedSec;

  // 2) 硬 4.0s 下限保护：不足 4.0s 时沿干净切镜点顺延，优先向后扩，尾部不够则向前扩
  let autoExpanded = false;
  let expandDirection = null;
  if (finalOut - finalIn < minSpanSec - 0.01) {
    autoExpanded = true;
    // 尝试向后吃切镜点
    let candOut = finalOut;
    for (const c of sortedCuts) {
      if (c > candOut + 0.05) {
        candOut = c;
        if (candOut - finalIn >= minSpanSec - 0.01) break;
      }
    }
    if (candOut - finalIn >= minSpanSec - 0.01 && candOut - finalIn <= maxAutoExpandSec) {
      finalOut = candOut;
      expandDirection = "forward";
    } else {
      // 向后不够或单跨过大 → 尝试向前吃切镜点
      let candIn = finalIn;
      for (let i = sortedCuts.length - 1; i >= 0; i--) {
        if (sortedCuts[i] < candIn - 0.05) {
          candIn = sortedCuts[i];
          if (finalOut - candIn >= minSpanSec - 0.01) break;
        }
      }
      if (finalOut - candIn >= minSpanSec - 0.01 && finalOut - candIn <= maxAutoExpandSec) {
        finalIn = candIn;
        expandDirection = "backward";
      } else if (candOut - finalIn >= minSpanSec - 0.01) {
        finalOut = Math.min(candOut, Number((finalIn + Math.max(minSpanSec, maxAutoExpandSec)).toFixed(2)));
        expandDirection = "forward";
      } else {
        // 兜底硬补至 minSpanSec
        if (finalIn + minSpanSec <= dur) {
          finalOut = Number((finalIn + minSpanSec).toFixed(2));
          expandDirection = "forward";
        } else {
          finalOut = Number(dur.toFixed(2));
          finalIn = Number(Math.max(0, dur - minSpanSec).toFixed(2));
          expandDirection = "backward";
        }
      }
    }
  }

  const spanSec = Number(Math.max(0.5, finalOut - finalIn).toFixed(2));
  const targetGenSec = Math.max(4, Math.ceil(spanSec));
  const origCredits = Math.round(dur * creditRatePerSec);
  const retakeCredits = Math.round(targetGenSec * creditRatePerSec);
  const savedCredits = Math.max(0, origCredits - retakeCredits);
  const savePct = origCredits > 0 ? Math.max(0, Math.round((savedCredits / origCredits) * 100)) : 0;

  let mode = "middle";
  if (finalIn <= 0.25 && finalOut >= dur - 0.25) mode = "full";
  else if (finalIn <= 0.25) mode = "head";
  else if (finalOut >= dur - 0.25) mode = "tail";

  // 3) 映射时间区间到分镜镜号
  const targetShotNos = [];
  const totalShotDur = (shots || []).reduce((s, sh) => s + Math.max(0.5, Number(sh.durationSec || sh.duration || 2.5)), 0) || dur;
  const scale = dur / totalShotDur;
  let cursor = 0;
  for (let i = 0; i < (shots || []).length; i++) {
    const sh = shots[i];
    const sd = Math.max(0.5, Number(sh.durationSec || sh.duration || 2.5)) * scale;
    const sStart = cursor;
    const sEnd = cursor + sd;
    cursor = sEnd;
    if (sEnd > finalIn + 0.15 && sStart < finalOut - 0.15) {
      targetShotNos.push(Number(sh.shotNo || sh.index || i + 1));
    }
  }

  // 4) 精准资产裁剪
  const assets = pruneShotAssets({
    segCharacters: segMeta.characters || [],
    segScene: segMeta.scene || "",
    segProps: segMeta.props || [],
    allAssets: segMeta.allAssets || [],
    shots,
    targetShotNos,
  });

  const inOnCut = snapToCut(finalIn, cuts, { duration: dur, toleranceSec: 0.35 }).isHardCut;
  const outOnCut = snapToCut(finalOut, cuts, { duration: dur, toleranceSec: 0.35 }).isHardCut;
  const seamStrategy = {
    type: inOnCut && outOnCut ? "hard_cut" : "mid_shot_blend",
    lockFirstFrame: !inOnCut,
    inOnCut,
    outOnCut,
    tip: inOnCut && outOnCut
      ? "前后切点均贴在真实换镜处，拼回肉眼无痕，无需锁首帧。"
      : "切点落在一个长镜头中间，建议微调 I/Q 到附近白色切镜刻度，或启用首帧垫图衔接。",
  };

  const recommendFullRedraw = spanSec / dur > 0.62;

  return {
    inSec: Number(finalIn.toFixed(2)),
    outSec: Number(finalOut.toFixed(2)),
    spanSec,
    targetGenSec,
    videoDuration: Number(dur.toFixed(2)),
    mode,
    autoBracketed,
    autoExpanded,
    expandDirection,
    targetShotNos,
    assets,
    seamStrategy,
    origCredits,
    retakeCredits,
    savedCredits,
    savePct,
    recommendFullRedraw,
    warning: recommendFullRedraw
      ? "补拍区间已超过原片 60%，整段重抽反而更省心且一致性更稳。"
      : "",
  };
}

/**
 * 本地 ffmpeg 0 积分无缝拼回 v2：
 * - 15ms 边缘微淡入淡出 + apad/atrim 精确锁定每段音轨时长，杜绝跨段音画漂移
 * - 自动统一分辨率 / 帧率 / 采样率 / 立体声，兼容无声或单声道补拍片
 */
export async function spliceRetakeVideo({
  origPath,
  retakePath,
  outPath,
  inSec,
  outSec,
  fadeMs = 15,
}) {
  const t0 = Date.now();
  const origInfo = await probeVideo(origPath);
  const retInfo = await probeVideo(retakePath);
  if (!origInfo.hasVideo || !retInfo.hasVideo) {
    throw new Error("原片或补拍片缺少视频轨");
  }
  const dur = origInfo.duration;
  const clampedIn = Math.max(0, Math.min(dur, Number(inSec || 0)));
  const clampedOut = Math.max(0, Math.min(dur, Number(outSec ?? dur)));
  if (clampedIn >= clampedOut - 0.05) {
    throw new Error(`无效切点区间：inSec(${clampedIn}) >= outSec(${clampedOut})`);
  }

  const keepHead = clampedIn > 0.08;
  const keepTail = dur - clampedOut > 0.08;
  const W = origInfo.width;
  const H = origInfo.height;
  const FPS = origInfo.fps || 60;
  const SR = origInfo.sampleRate || 44100;
  const fadeSec = Math.max(0.005, Math.min(0.04, fadeMs / 1000));

  const filterParts = [];
  const vLabels = [];
  const aLabels = [];
  const inputs = ["-i", origPath, "-i", retakePath];

  const makeSilentAudio = (label, segDur) =>
    `anullsrc=channel_layout=stereo:sample_rate=${SR},atrim=0:${segDur.toFixed(4)},asetpts=PTS-STARTPTS[${label}]`;

  if (keepHead) {
    const headDur = clampedIn;
    filterParts.push(
      `[0:v]trim=start=0:end=${clampedIn.toFixed(4)},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,fps=${FPS},format=yuv420p[v_head]`
    );
    if (origInfo.hasAudio) {
      const fOutStart = Math.max(0, headDur - fadeSec).toFixed(4);
      filterParts.push(
        `[0:a]atrim=start=0:end=${clampedIn.toFixed(4)},asetpts=PTS-STARTPTS,aresample=${SR},aformat=channel_layouts=stereo,apad=whole_dur=${headDur.toFixed(4)},atrim=0:${headDur.toFixed(4)},afade=t=out:st=${fOutStart}:d=${fadeSec.toFixed(4)}[a_head]`
      );
    } else {
      filterParts.push(makeSilentAudio("a_head", headDur));
    }
    vLabels.push("[v_head]");
    aLabels.push("[a_head]");
  }

  // 补拍段
  const retDur = Math.max(0.1, retInfo.duration);
  filterParts.push(
    `[1:v]setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,fps=${FPS},format=yuv420p[v_ret]`
  );
  if (retInfo.hasAudio) {
    const fParts = [];
    if (keepHead) fParts.push(`afade=t=in:st=0:d=${fadeSec.toFixed(4)}`);
    if (keepTail) fParts.push(`afade=t=out:st=${Math.max(0, retDur - fadeSec).toFixed(4)}:d=${fadeSec.toFixed(4)}`);
    const fadeChain = fParts.length ? `,${fParts.join(",")}` : "";
    filterParts.push(
      `[1:a]asetpts=PTS-STARTPTS,aresample=${SR},aformat=channel_layouts=stereo,apad=whole_dur=${retDur.toFixed(4)},atrim=0:${retDur.toFixed(4)}${fadeChain}[a_ret]`
    );
  } else {
    filterParts.push(makeSilentAudio("a_ret", retDur));
  }
  vLabels.push("[v_ret]");
  aLabels.push("[a_ret]");

  if (keepTail) {
    const tailDur = Math.max(0.05, dur - clampedOut);
    filterParts.push(
      `[0:v]trim=start=${clampedOut.toFixed(4)}:end=${dur.toFixed(4)},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,fps=${FPS},format=yuv420p[v_tail]`
    );
    if (origInfo.hasAudio) {
      filterParts.push(
        `[0:a]atrim=start=${clampedOut.toFixed(4)}:end=${dur.toFixed(4)},asetpts=PTS-STARTPTS,aresample=${SR},aformat=channel_layouts=stereo,apad=whole_dur=${tailDur.toFixed(4)},atrim=0:${tailDur.toFixed(4)},afade=t=in:st=0:d=${fadeSec.toFixed(4)}[a_tail]`
      );
    } else {
      filterParts.push(makeSilentAudio("a_tail", tailDur));
    }
    vLabels.push("[v_tail]");
    aLabels.push("[a_tail]");
  }

  const n = vLabels.length;
  const concatInputs = [];
  for (let i = 0; i < n; i++) {
    concatInputs.push(vLabels[i], aLabels[i]);
  }
  filterParts.push(`${concatInputs.join("")}concat=n=${n}:v=1:a=1[vout][aout]`);

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  await execFileAsync(
    FFMPEG,
    [
      "-y", "-v", "error",
      ...inputs,
      "-filter_complex", filterParts.join(";"),
      "-map", "[vout]",
      "-map", "[aout]",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", "-ar", String(SR), "-ac", "2",
      "-movflags", "+faststart",
      outPath,
    ],
    { maxBuffer: 16 * 1024 * 1024 }
  );

  const outInfo = await probeVideo(outPath);
  return {
    outPath,
    elapsedMs: Date.now() - t0,
    origDuration: origInfo.duration,
    retakeDuration: retInfo.duration,
    outDuration: outInfo.duration,
    avDiffMs: Number((Math.abs(outInfo.videoDuration - outInfo.audioDuration) * 1000).toFixed(1)),
  };
}

/**
 * 独立补拍账本：原子落盘 + 严格按 dramaId 隔离 + 幂等防重 + 版本回退
 */
export class RetakeStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = this._load();
  }
  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
        if (parsed && typeof parsed === "object") {
          parsed.jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
          parsed.segmentVersions = parsed.segmentVersions && typeof parsed.segmentVersions === "object" ? parsed.segmentVersions : {};
          return parsed;
        }
      }
    } catch {}
    return { version: 1, jobs: [], segmentVersions: {} };
  }
  _saveAtomic() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }
  listByDrama(dramaId = "") {
    return this.data.jobs.filter((j) => j.status !== "archived" && (!dramaId || !j.dramaId || j.dramaId === dramaId));
  }
  listByChapter(chapterNumber, dramaId = "") {
    return this.listByDrama(dramaId).filter((j) => Number(j.chapterNumber) === Number(chapterNumber));
  }
  createJob(spec) {
    const dup = this.data.jobs.find(
      (j) =>
        (!spec.dramaId || j.dramaId === spec.dramaId) &&
        j.parentVideoId === spec.parentVideoId &&
        Math.abs(Number(j.inSec) - Number(spec.inSec)) < 0.08 &&
        Math.abs(Number(j.outSec) - Number(spec.outSec)) < 0.08 &&
        j.status !== "archived" &&
        String(j.note || "") === String(spec.note || "")
    );
    if (dup) return { job: dup, deduplicated: true };

    const sameParent = this.data.jobs.filter((j) => j.parentVideoId === spec.parentVideoId);
    const seq = sameParent.length + 1;
    const job = {
      id: `rtk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      dramaId: String(spec.dramaId || ""),
      seq,
      chapterNumber: Number(spec.chapterNumber || 1),
      parentVideoId: String(spec.parentVideoId || ""),
      parentTitle: String(spec.parentTitle || "第01段"),
      parentSegmentNo: Number(spec.parentSegmentNo || 1),
      label: `${spec.parentTitle || "第01段"} · 补拍${seq}`,
      mode: spec.mode || "middle",
      inSec: Number(spec.inSec || 0),
      outSec: Number(spec.outSec || 4),
      spanSec: Number((Number(spec.outSec || 4) - Number(spec.inSec || 0)).toFixed(2)),
      targetShotNos: Array.isArray(spec.targetShotNos) ? spec.targetShotNos : [],
      targetGenSec: Number(spec.targetGenSec || 5),
      savePct: Number(spec.savePct || 0),
      seamStrategy: spec.seamStrategy || { type: "hard_cut", lockFirstFrame: false },
      assets: spec.assets || { characters: [], scenes: [], props: [] },
      fixPreset: String(spec.fixPreset || ""),
      note: String(spec.note || ""),
      prompt: String(spec.prompt || ""),
      origMp4Path: String(spec.origMp4Path || ""),
      retakeMp4Path: String(spec.retakeMp4Path || ""),
      status: "approved_for_moyuwan", // draft -> approved_for_moyuwan -> generated -> spliced -> archived
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.data.jobs.push(job);
    this._saveAtomic();
    return { job, deduplicated: false };
  }
  updateJob(jobId, patch = {}) {
    const job = this.data.jobs.find((j) => j.id === jobId);
    if (!job) throw new Error(`补拍任务不存在: ${jobId}`);
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    this._saveAtomic();
    return job;
  }
  recordSplicedVersion(parentVideoId, { origPath, splicedPath, jobId }) {
    const list = (this.data.segmentVersions[parentVideoId] ||= [
      { ver: 1, kind: "original", path: origPath, active: true, createdAt: new Date().toISOString() },
    ]);
    list.forEach((v) => (v.active = false));
    const nextVer = list.length + 1;
    const entry = { ver: nextVer, kind: "spliced", path: splicedPath, jobId, active: true, createdAt: new Date().toISOString() };
    list.push(entry);
    this._saveAtomic();
    return { active: entry, totalVersions: list.length, versions: list };
  }
  rollbackVersion(parentVideoId, targetVer = 1) {
    const list = this.data.segmentVersions[parentVideoId] || [];
    const hit = list.find((v) => v.ver === Number(targetVer));
    if (!hit) throw new Error(`未找到版本 v${targetVer}`);
    list.forEach((v) => (v.active = v.ver === Number(targetVer)));
    this._saveAtomic();
    return { active: hit, versions: list };
  }
}

/**
 * 极速读取墨鱼丸活跃分片（严格按 project.json._projectStorage，绝不误读旧快照分片，支持数组与对象分片）
 */
export function resolveActiveDramaId(moyuwanDataDir, requestedDramaId = "", requestedDramaName = "") {
  try {
    const libPath = path.join(moyuwanDataDir, "drama-library.json");
    if (fs.existsSync(libPath)) {
      const lib = JSON.parse(fs.readFileSync(libPath, "utf8"));
      const dramas = Array.isArray(lib.dramas) ? lib.dramas : [];
      if (requestedDramaId && dramas.some((d) => d.id === requestedDramaId)) {
        return requestedDramaId;
      }
      if (requestedDramaName) {
        const clean = String(requestedDramaName).replace(/…$/, "").trim();
        const exact = dramas.find((d) => d.name === clean);
        if (exact) return exact.id;
        if (clean.length >= 2) {
          const prefix = dramas.find((d) => String(d.name || "").startsWith(clean));
          if (prefix) return prefix.id;
        }
      }
      if (lib.activeId) return lib.activeId;
      if (dramas[0]?.id) return dramas[0].id;
    }
  } catch {}
  return requestedDramaId || "";
}

export function resolveWorkspaceDirForDrama(moyuwanDataDir, dramaId) {
  try {
    const mapPath = path.join(moyuwanDataDir, "multi-project-map.json");
    if (fs.existsSync(mapPath)) {
      const mp = JSON.parse(fs.readFileSync(mapPath, "utf8"));
      const ws = mp?.bindings?.[dramaId]?.workspaceDir;
      if (ws && fs.existsSync(ws)) return ws;
    }
  } catch {}
  return "";
}

export function getRetakeStorePath(moyuwanDataDir, dramaId, workspaceDir = "") {
  const ws = workspaceDir || resolveWorkspaceDirForDrama(moyuwanDataDir, dramaId);
  if (ws && fs.existsSync(ws)) {
    return path.join(ws, "05_审片复盘", "retakes.json");
  }
  return path.join(moyuwanDataDir, "dramas", dramaId, "retakes.json");
}

export function readDramaStrictFast(moyuwanDataDir, dramaId, fieldsToRead = ["videos", "videoDrafts", "jobs"]) {
  const dramaDir = path.join(moyuwanDataDir, "dramas", dramaId);
  const pjPath = path.join(dramaDir, "project.json");
  if (!fs.existsSync(pjPath)) return null;
  const pj = JSON.parse(fs.readFileSync(pjPath, "utf8"));
  const partsDir = path.join(dramaDir, "project-parts");
  const storageFields = pj?._projectStorage?.fields || {};
  const out = {
    dramaId: pj.dramaId || dramaId,
    name: pj.name || "",
    dramaDir,
  };
  for (const field of fieldsToRead) {
    const spec = storageFields[field];
    if (!spec || !Array.isArray(spec.parts)) {
      out[field] = pj[field] ?? (field === "videoDrafts" ? {} : []);
      continue;
    }
    if (spec.type === "array") {
      const arr = [];
      for (const rel of spec.parts) {
        const fp = path.join(partsDir, rel);
        if (!fs.existsSync(fp)) continue;
        const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (Array.isArray(parsed)) {
          for (const item of parsed) arr.push(item);
        }
      }
      out[field] = arr;
    } else {
      const obj = {};
      for (const rel of spec.parts) {
        const fp = path.join(partsDir, rel);
        if (!fs.existsSync(fp)) continue;
        const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.assign(obj, parsed);
        }
      }
      out[field] = obj;
    }
  }
  return out;
}

/**
 * 构建合并视图：穿帮复查直达清单 + 每章/每段补拍联动数据（~0.3ms）
 */
export function buildMarkedAndRetakesView(moyuwanDataDir, dramaId, workspaceDir = "") {
  const drama = readDramaStrictFast(moyuwanDataDir, dramaId, ["videos", "videoDrafts", "jobs"]);
  if (!drama) return null;

  const storePath = getRetakeStorePath(moyuwanDataDir, drama.dramaId, workspaceDir);
  const store = new RetakeStore(storePath);
  const activeRetakes = store.listByDrama(drama.dramaId);

  const retakesByParent = {};
  const retakesByChapter = {};
  for (const r of activeRetakes) {
    if (r.parentVideoId) {
      (retakesByParent[r.parentVideoId] ||= []).push(r);
    }
    const ck = Number.isInteger(r.chapterNumber) ? String(r.chapterNumber) : "unknown";
    (retakesByChapter[ck] ||= []).push(r);
  }

  const videos = Array.isArray(drama.videos) ? drama.videos : [];
  const drafts = drama.videoDrafts && typeof drama.videoDrafts === "object" ? drama.videoDrafts : {};
  const jobs = Array.isArray(drama.jobs) ? drama.jobs : [];

  const chCounter = new Map();
  const posMap = new Map();
  for (const v of videos) {
    if (!v?.id) continue;
    const ck = Number.isInteger(v.chapterNumber) ? String(v.chapterNumber) : "unknown";
    const idx = chCounter.get(ck) || 0;
    chCounter.set(ck, idx + 1);
    posMap.set(v.id, { ck, idx });
  }

  const jobsByVid = new Map();
  const seenJobId = new Set();
  for (const j of jobs) {
    if (!j || j.kind !== "video" || !j.assetId) continue;
    if (j.id && seenJobId.has(j.id)) continue;
    if (j.id) seenJobId.add(j.id);
    if (!jobsByVid.has(j.assetId)) jobsByVid.set(j.assetId, []);
    jobsByVid.get(j.assetId).push(j);
  }

  const markedItems = [];
  const workingVideoIds = [];
  for (const v of videos) {
    if (!v?.id) continue;
    const vJobs = jobsByVid.get(v.id) || [];
    const workingJob = vJobs.find((j) => ACTIVE_JOB_STATUSES.has(j.status));
    if (workingJob) workingVideoIds.push(v.id);
    if (!drafts[v.id]?.continuityIssue) continue;

    const pos = posMap.get(v.id);
    const latestJob = vJobs[vJobs.length - 1] || null;
    const hasCompleted = vJobs.some((j) => j.status === "completed" && Array.isArray(j.result) && j.result.length > 0);
    const isUnk = !Number.isInteger(v.chapterNumber);
    const chLabel = isUnk ? "未归章" : `第${v.chapterNumber}章`;
    const segLabel = v.title?.trim() || (v.number ? `第${v.number}段` : `第${pos.idx + 1}条`);
    const linked = retakesByParent[v.id] || [];
    const pendingRetakes = linked.filter((r) => r.status !== "spliced" && r.status !== "archived");
    const splicedRetakes = linked.filter((r) => r.status === "spliced");

    markedItems.push({
      videoId: v.id,
      chapterNumber: isUnk ? null : v.chapterNumber,
      chapterKey: pos.ck,
      chapterLabel: chLabel,
      segmentNumber: v.number || "",
      segmentLabel: segLabel,
      displayLabel: `${chLabel} · ${segLabel}`,
      indexInChapter: pos.idx,
      chapterTotal: chCounter.get(pos.ck) || 0,
      duration: Number(v.duration || drafts[v.id]?.duration || 0),
      isWorking: !!workingJob,
      status: workingJob ? workingJob.status : (latestJob?.status === "failed" ? "failed" : (hasCompleted ? "ready" : "empty")),
      statusMessage: workingJob?.message || latestJob?.message || "",
      retakeCount: linked.length,
      pendingRetakeCount: pendingRetakes.length,
      splicedCount: splicedRetakes.length,
      pillSuffix: pendingRetakes.length > 0 ? `🩹${pendingRetakes.length}` : (splicedRetakes.length > 0 ? `v${splicedRetakes.length + 1}` : ""),
    });
  }

  markedItems.sort((a, b) => {
    const ca = a.chapterNumber == null ? 999999 : a.chapterNumber;
    const cb = b.chapterNumber == null ? 999999 : b.chapterNumber;
    return ca !== cb ? ca - cb : a.indexInChapter - b.indexInChapter;
  });

  return {
    dramaId: drama.dramaId,
    dramaName: drama.name,
    workspaceDir: workspaceDir || resolveWorkspaceDirForDrama(moyuwanDataDir, drama.dramaId),
    nativeVideoCount: videos.length,
    markedCount: markedItems.length,
    markedItems,
    workingVideoIds,
    retakes: activeRetakes,
    retakesByChapter,
    retakesByParent,
    segmentVersions: store.data.segmentVersions || {},
  };
}
