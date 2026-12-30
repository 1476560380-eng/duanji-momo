/**
 * 导演审片台 2.0 · 智能净化与 1:1 墨鱼丸兼容发包拼装内核 (Sandbox Verified Edition)
 *
 * 严格对齐源码核实的全部规则 + 导演级增强防呆：
 * 1. 单遍最长词优先原子分词 ([name, ...aliases] 按长度降序)，保护带括号长道具名如「黑色链接眼镜（方泽·现实常服摘放书桌边）」不被拆碎
 * 2. 智能净化模式 (purifyMode=true 默认开，可切回 false 1:1 墨鱼丸原生模式)：
 *    - 严禁在 “……” / "..." 台词双引号内部插入（参考图N），保护 TTS 配音念白 100% 纯净
 *    - 传图白名单 = 顶部锚点区(出场角色/统一场景/核心道具) + 镜内画面动作/特效正文明确出镜的资产(完美兼容 UI·光幕卡门禁!) + 用户手动添加卡
 *    - 自动剔除仅在「←承上XX段」过渡行、台词双引号内、或心理非在场描写（“想起/已奔赴/远在”）中提及的幽灵人物，归入 filteredMentions 供界面透明查看
 * 3. 尾帧精确占位：开启尾帧时尾帧占（参考图1），精确插入在 ←承上 行前（或 # 标题行后），其余资产顺延 +1
 * 4. 音色音频 (asset.voice -> 音色（参考音频N）) 与 blackVideo 黑屏垫片 100% 同步携带
 * 5. 跨厂商模型参数自适应归一化（480P <-> 480p 大小写对齐、720p 起步回退预警、duration_ticks 上限红灯、ref_total_max 预算统计）
 * 6. 服装变体穿帮黄灯预警（正文写「陆青·白袍向导」却挂了基础卡「陆青」时自动识别并给出替换建议）
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const STRIP_AUDIO_NOTE_RE = /音色\s*[（(]参考音频\s*\d+(?:\s*[、,，]\s*(?:参考音频)?\d+)*[）)]/g;
const STRIP_REF_NOTE_RE = /[（(]参考(?:图|音频|视频)\s*\d+(?:\s*[、,，]\s*(?:参考(?:图|音频|视频))?\d+)*[）)]/g;
const EXPLICIT_REF_TOKEN_RE = /\[\[ref:([^\]]+)\]\]/g;

export function stripReferenceAnnotations(text = "") {
  return String(text)
    .replace(STRIP_AUDIO_NOTE_RE, "")
    .replace(STRIP_REF_NOTE_RE, "");
}

export function sumExplicitShotDurations(text = "") {
  const s = String(text);
  let sum = 0;
  let count = 0;
  const shotRe = /(?:\[\s*(?:镜头|镜)\s*\d+\s*\]|【\s*(?:镜头|镜)\s*\d+\s*】|(?<=^|\n)\s*镜\s*\d+)\s*[|｜·:：]?\s*(\d+(?:\.\d+)?)\s*(?:(?:s|sec)\b|秒)/gi;
  let m;
  while ((m = shotRe.exec(s)) !== null) {
    sum += Number(m[1]);
    count++;
  }
  return { count, sum, roundedSec: count > 0 ? Math.max(2, Math.round(sum)) : 0 };
}

export function syncPromptDurationHeaders(text = "", targetSec = 0) {
  const sec = Math.round(Number(targetSec) || 0);
  if (!(sec >= 2)) return String(text || "");
  return String(text || "")
    .replace(/^(\s*#{1,6}[^\n]*?[（(]\s*)\d+(?:\.\d+)?(\s*(?:秒|s|sec)\s*[）)])/im, `$1${sec}$2`)
    .replace(/(【总时长】\s*)\d+(?:\.\d+)?(\s*(?:(?:s|sec)\b|秒))/i, `$1${sec}$2`);
}

export function inferVideoDurationFromPrompt(text = "") {
  const s = String(text);
  // 1. 若正文存在明确逐镜时长 ([镜头1] 1.8s ...)，优先以各镜真实累加总和为准！
  //    这样导演在框内或二审时间线改任意一镜秒数时，总秒数与积分实时随之联动，绝不被段头旧括号锁死！
  const shots = sumExplicitShotDurations(s);
  if (shots.count > 0) return shots.roundedSec;

  // 2. 无逐镜行时，读段头标题: ## 第14集 · 第10段（21秒） 或 (28.5s)
  const headMatch = /^\s*#{1,6}[^\n]*?[（(]\s*(\d+(?:\.\d+)?)\s*(?:秒|s|sec)\s*[）)]/im.exec(s);
  if (headMatch) return Math.max(2, Math.round(Number(headMatch[1])));

  // 3. 读【画面规格】/【总时长】... 21秒
  const specMatch = /【(?:画面规格|总时长)】[^\n]*?(\d+(?:\.\d+)?)\s*(?:(?:s|sec)\b|秒)/i.exec(s);
  if (specMatch) return Math.max(2, Math.round(Number(specMatch[1])));

  return 15;
}

export function tailFramePosition(promptText = "") {
  const recapMatch = /^[ \t]*(?:[（(]参考图1[）)])?[←↖↩]?[ \t]*承上/m.exec(promptText);
  if (recapMatch) {
    const leadWs = recapMatch[0].match(/^[ \t]*/)?.[0]?.length || 0;
    return recapMatch.index + leadWs;
  }
  const headingMatch = /^\s*#{1,6}[^\n]*(?:\n|$)/.exec(promptText);
  const headLen = headingMatch?.[0]?.length || 0;
  const afterWs = promptText.slice(headLen).match(/^\s*/)?.[0]?.length || 0;
  return headLen + afterWs;
}

export function insertTailFrameNote(promptText = "") {
  const note = "（参考图1）";
  const pos = tailFramePosition(promptText);
  if (promptText.startsWith(note, pos)) return promptText;
  return promptText.slice(0, pos) + note + promptText.slice(pos);
}

export function normalizePromptForHash(text = "") {
  return stripReferenceAnnotations(String(text || ""))
    .replace(/^[ \t]*【信息音频(?:】\s*[：:]|[：:])[^\n]*(?:\r?\n|$)/gm, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function computePromptHash(text = "") {
  return crypto.createHash("sha256").update(normalizePromptForHash(text)).digest("hex").slice(0, 16);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 扫描某一行内所有成对双引号区间 (“...” 与 "...")，用于保护台词念白不被塞进（参考图N）
 */
export function findSpokenQuoteRanges(line = "") {
  const ranges = [];
  // 中文弯引号 “...”
  let openIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "“") {
      if (openIdx === -1) openIdx = i;
    } else if (ch === "”" && openIdx !== -1) {
      ranges.push([openIdx, i + 1]);
      openIdx = -1;
    }
  }
  // 英文直引号 "..."
  let straightOpen = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') {
      if (straightOpen === -1) straightOpen = i;
      else {
        ranges.push([straightOpen, i + 1]);
        straightOpen = -1;
      }
    }
  }
  return ranges;
}

function isOffsetInsideRanges(offset, endOffset, ranges) {
  for (const [s, e] of ranges) {
    if (offset >= s && endOffset <= e) return true;
  }
  return false;
}

/**
 * 判断某一行在分镜结构中的区域语义：
 * - 'recap': ←承上XX段 过渡回顾行
 * - 'anchor': 顶部【出场角色...】【统一场景...】【核心道具...】白名单锚点行
 * - 'dialogue': 【台词】行
 * - 'reaction': 【受击反馈与对手反应】行（需识别“心中对已奔赴/想起/远在”等非在场心理描写）
 * - 'visual': [镜头N] / 【极速动势...】 / 【锚定特效...】 / 【环境反馈】等真实画面出镜行（含 UI·光幕卡合法出镜区！）
 * - 'meta': 画面风格/相机参数/声画禁令/负面预期等全局声明行
 */
export function classifyPromptLineZone(line = "", currentSection = "") {
  const trimmed = line.trim();
  if (!trimmed) return { zone: "empty", nextSection: currentSection };
  if (/^[←↖↩]?\s*承上\s*\d*\s*段/.test(trimmed)) {
    return { zone: "recap", nextSection: currentSection };
  }
  if (/^【(?:画面风格|相机\s*\/\s*镜头参数|光影与材质|画质与色彩|声画与硬性禁令|负面预期|画面规格)】/.test(trimmed)) {
    return { zone: "meta", nextSection: "meta" };
  }
  if (/^【(?:出场角色|统一场景|核心道具)[^】]*】/.test(trimmed)) {
    return { zone: "anchor", nextSection: "anchor" };
  }
  if (/^【镜头脚本序列】/.test(trimmed) || /^\[\s*镜头\s*\d+\s*\]/.test(trimmed)) {
    return { zone: "visual", nextSection: "visual" };
  }
  if (/^【台词】/.test(trimmed)) {
    return { zone: "dialogue", nextSection: currentSection };
  }
  if (/^【音效】/.test(trimmed)) {
    return { zone: "audio_desc", nextSection: currentSection };
  }
  if (/^【受击反馈与对手反应】/.test(trimmed)) {
    return { zone: "reaction", nextSection: currentSection };
  }
  if (/^【(?:极速动势|锚定特效|环境反馈)[^】]*】/.test(trimmed)) {
    return { zone: "visual", nextSection: "visual" };
  }
  if (currentSection === "anchor" && /^[-•*]/.test(trimmed)) {
    return { zone: "anchor", nextSection: "anchor" };
  }
  return { zone: currentSection || "visual", nextSection: currentSection };
}

/**
 * 防止二字短名（如「影一」）误命中常见中文合成词（如“身影一晃 / 光影一暗 / 黑影一闪 / 残影一掠”）
 */
function isCompoundWordFalsePositive(line, matchedText, startIdx) {
  if (matchedText === "影一" && startIdx > 0) {
    const prevChar = line[startIdx - 1];
    if (/[身光黑暗残背倒掠剪虚人树剑刀拳掌孤血鬼魔神龙狼兽云雾水火风雷电灯烛月日星投影]/.test(prevChar)) {
      return true;
    }
  }
  return false;
}

/**
 * 判断心理反应句中的某个名字是否属于“非在场远方提及”（如“心中对已奔赴青城的师父程海行升起极度不安”）
 */
function isNonPresentMentalMention(line, matchStart, matchEnd) {
  const before = line.slice(Math.max(0, matchStart - 28), matchStart);
  const after = line.slice(matchEnd, Math.min(line.length, matchEnd + 18));
  const nonPresentBeforeRe = /(?:心中对|想起|想念|回忆起|念及|担忧远在|已奔赴[^\s，。；]{0,10}的(?:师父|同伴|好友)?|远在[^\s，。；]{0,10}的|不在场的|死去的|故去的)/;
  const nonPresentAfterRe = /^(?:是否安好|如今身在何处|早已不在)/;
  return nonPresentBeforeRe.test(before) || nonPresentAfterRe.test(after);
}

/**
 * 建立单遍最长词优先匹配器
 */
export function buildAssetLabelMatcher(assets = []) {
  const labelToAssets = new Map();
  const baseToVariants = new Map();

  for (const a of assets) {
    if (!a?.name) continue;
    const names = new Set([a.name, ...(a.aliases || [])].map((x) => String(x || "").trim()).filter(Boolean));
    for (const nm of names) {
      const list = labelToAssets.get(nm) || [];
      list.push(a);
      labelToAssets.set(nm, list);
    }
    // 记录 角色基础名 -> 服装/形态变体卡 映射 (如 陈烨 -> [陈烨·恶兽影傀儡, 陈烨·白金巨神])
    const sepMatch = /^([^·\-（(]+)[·\-](.+)$/.exec(a.name);
    if (sepMatch && a.type === "character") {
      const baseName = sepMatch[1].trim();
      const vList = baseToVariants.get(baseName) || [];
      vList.push(a);
      baseToVariants.set(baseName, vList);
    }
  }

  const sortedLabels = [...labelToAssets.keys()]
    .filter((l) => l.length >= 2)
    .sort((a, b) => b.length - a.length);

  const unionPattern = sortedLabels.length
    ? new RegExp(sortedLabels.map(escapeRegExp).join("|"), "g")
    : null;

  return { labelToAssets, sortedLabels, unionPattern, baseToVariants };
}

/**
 * 与墨鱼丸 100% 一致的资产主图选取单一真源：
 * 1. 优先取 asset.videoImageId（墨鱼丸「当前主图」指针）并核验磁盘文件真实存在；
 * 2. 若未设 videoImageId 或旧文件已被清理，按墨鱼丸追加顺序从后往前（最新贴入/最新生成优先）取最后一张真实存在的图片；
 * 3. 同步返回命中图片自身的真实宽高，彻底杜绝回退到最早废图或漏图。
 */
export function pickCanonicalAssetImage(asset, moyuwanMediaDir = "") {
  const images = Array.isArray(asset?.images) ? asset.images : [];
  const cleanId = (raw) => path.basename(String(raw || "").replace(/^studio-media:\/\/local\//, ""));
  const checkFile = (fname, imgObj = null) => {
    if (!fname) return null;
    const localPath = moyuwanMediaDir ? path.join(moyuwanMediaDir, fname) : null;
    const exists = localPath ? fs.existsSync(localPath) : true;
    if (!exists) return null;
    return {
      hasImage: true,
      imageId: fname,
      localPath,
      studioUrl: `studio-media://local/${fname}`,
      width: imgObj?.width || images[images.length - 1]?.width || 1920,
      height: imgObj?.height || images[images.length - 1]?.height || 1088,
    };
  };

  if (asset?.videoImageId) {
    const targetName = cleanId(asset.videoImageId);
    const matchedObj = images.find((x) => cleanId(x?.id || x?.url) === targetName) || null;
    const hit = checkFile(targetName, matchedObj);
    if (hit) return hit;
  }

  for (let i = images.length - 1; i >= 0; i--) {
    const item = images[i];
    const fname = cleanId(item?.id || item?.url);
    const hit = checkFile(fname, item);
    if (hit) return hit;
  }

  return {
    hasImage: false,
    imageId: null,
    localPath: null,
    studioUrl: null,
    width: 1920,
    height: 1088,
  };
}

/**
 * 解析资产是否有可用定稿图及本地路径（自动合并从成片提取绑定的角色音色覆盖）
 */
export function resolveAssetMediaInfo(asset, moyuwanMediaDir, voiceOverride = null, extractedVoicesDir = "") {
  const pickedImg = pickCanonicalAssetImage(asset, moyuwanMediaDir);
  let voiceInfo = null;

  // 优先读取导演在审片台从成片提取并绑定的角色专属音色
  if (voiceOverride?.voiceFile) {
    const vf = path.basename(voiceOverride.voiceFile);
    const vp = extractedVoicesDir ? path.join(extractedVoicesDir, vf) : "";
    if (!vp || fs.existsSync(vp)) {
      voiceInfo = {
        id: vf,
        localPath: vp || null,
        studioUrl: `studio-media://local/${vf}`,
        mimeType: "audio/mpeg",
        isExtractedOverride: true,
        label: voiceOverride.label || "",
      };
    }
  }

  if (!voiceInfo && (asset?.voice?.id || asset?.voice?.url)) {
    const vFile = path.basename(String(asset.voice.url || asset.voice.id).replace(/^studio-media:\/\/local\//, ""));
    const vPath = moyuwanMediaDir ? path.join(moyuwanMediaDir, vFile) : null;
    if (!vPath || fs.existsSync(vPath)) {
      voiceInfo = {
        id: vFile,
        localPath: vPath,
        studioUrl: `studio-media://local/${vFile}`,
        mimeType: asset.voice.mimeType || "audio/mpeg",
      };
    }
  }

  return {
    ...pickedImg,
    hasVoice: Boolean(voiceInfo),
    voice: voiceInfo,
  };
}

/* ==================== 换装/全身可穿戴防叠穿自动剥离双引擎（全人体品类 + 角色立绘描述语义穿透） ==================== */
// 严格手持武器、消耗品、环境家具与生物白名单（绝不误判为穿戴物）
const NON_WEARABLE_END_RE =
  /(?:剑|刀|矛|枪|弓|箭|盾|匕|匕首|斧|锤|杖|鞭|戟|刃|刃组|棒|棍|币|钱袋|铜币袋|瓶|药|药水|卷|书|页|晶|盒|箱|手提箱|纸箱|灯|桌|椅|支架|床|门|柜|架|车|虫|核心|图纸|碎片|残片|残骸|穿山甲|指甲|手机|电脑|地图|火把|打火机|手铐|核桃|烤肉架|烤草鱼|草鱼|泥窑|矿镐|铁铲|骨指|魔核|本源|蘑菇|草|兰|花|灰石|石块|兽皮骨料|步枪)$/;

// 从头到脚全品类可穿戴/佩戴物（帽盔发饰 / 面具眼镜耳饰耳机 / 衣袍甲裙裤 / 手套腕表戒镯 / 腰带玉佩徽章背具鞘套 / 鞋靴护膝）
const WEARABLE_END_RE =
  /(?:甲|铠|盔|战衣|圣衣|防弹衣|外骨骼|衣|袍|服|装|衫|裙|裤|袄|褂|袈裟|背心|马甲|毛衣|卫衣|夹克|大衣|外套|风衣|斗篷|披风|披肩|围巾|丝巾|领带|领结|面具|鬼面|面罩|眼罩|口罩|眼镜|墨镜|护目镜|风镜|耳机|耳麦|耳钉|耳环|耳坠|发簪|发钗|步摇|发箍|发带|头纱|头盔|头带|头巾|兜帽|帽|礼帽|草帽|斗笠|鸭舌帽|安全帽|发冠|皇冠|王冠|金冠|玉冠|项链|吊坠|挂坠|项圈|长命锁|护心镜|护腕|护臂|手套|手镯|手链|手串|手环|手表|腕表|戒指|扳指|腰带|皮带|束腰|玉佩|香囊|荷包|腰牌|工牌|胸牌|徽章|警徽|胸针|肩章|勋章|背包|双肩包|书包|挎包|腰包|箭袋|箭囊|剑鞘|刀鞘|枪套|战靴|长靴|皮靴|靴|皮鞋|布鞋|草鞋|运动鞋|高跟鞋|木屐|鞋|护膝|绑腿)$/;

const TWO_CHAR_MATERIAL_ARMOR_RE = /^([木皮铁钢铜银金骨藤石布丝鳞兽])甲$/;
const EXTRACT_WEARABLE_STEM_RE =
  /([\u4e00-\u9fa5]{0,3}(?:机甲|铠甲|战甲|护甲|软甲|重甲|轻甲|血甲|铁甲|钢甲|皮甲|木甲|银甲|金甲|黑甲|白甲|道袍|黑袍|白袍|法袍|龙袍|西装|军装|校服|警服|风衣|斗篷|披风|头盔|兜帽|礼帽|草帽|斗笠|鸭舌帽|安全帽|帽子|皇冠|发冠|发簪|步摇|耳机|耳麦|耳钉|耳环|项链|吊坠|玉佩|戒指|扳指|手镯|手表|腕表|腰带|徽章|腰牌|背包|箭袋|战靴|长靴|皮靴|口罩|面具|鬼面|护目镜|墨镜|眼镜))/;
const ARMOR_TIER_CONFLICT_RE = /(轻甲|重甲|重钢甲|软甲|布甲|皮甲|木甲)/;
const WEAR_VERB_IN_DESC_RE = /(?:头戴|佩戴|戴着|身穿|身披|穿着|披着|脚踏|脚穿|腰悬|腰系|腰佩|背着|背负|耳戴|手戴|腕戴|指戴)/;

const DEFAULT_BAKED_WEARABLE_ALIASES = {
  木甲装: ["粗制木板藤蔓甲"],
  恶兽影傀儡: ["恶兽面具"],
  鬼面魔躯: ["哭笑鬼面·司马错"],
  黑甲战神: ["白起武字漆黑鬼面"],
  现实常服: ["方泽的现实近视眼镜"],
};

function normalizePropBaseName(propName) {
  let p = String(propName || "").trim();
  // 剥离墨鱼丸分镜道具附带的括号/冒号场次说明，例如 "粗制木板藤蔓甲（全员穿戴）" -> "粗制木板藤蔓甲"
  p = p.replace(/[（(][^）)]*[）)]\s*$/, "").trim();
  if (p.includes("：")) p = p.split("：", 1)[0].trim();
  if (p.includes(":")) p = p.split(":", 1)[0].trim();
  return p;
}

export function isWearablePropName(propName, propAsset = null) {
  const raw = String(propName || "").trim();
  if (!raw || raw.startsWith("UI·") || raw.startsWith("UI母版") || raw.endsWith("音色")) return false;
  const p = normalizePropBaseName(raw);
  const head = p.includes("·") ? p.split("·", 1)[0].trim() : p;
  if (NON_WEARABLE_END_RE.test(p) || NON_WEARABLE_END_RE.test(head)) return false;
  if (WEARABLE_END_RE.test(p) || WEARABLE_END_RE.test(head)) return true;

  // 兜底：哪怕小说自创奇幻名字（如“九幽镇魂铃/苍穹猎魔章”），只要道具卡描述明确声明是穿戴防具/配饰/首饰/服饰且非武器
  const desc = String(propAsset?.description || propAsset?.prompt || "");
  if (desc && /(?:防具套装|穿戴配饰|头部配饰|耳部配饰|颈部配饰|腰间佩饰|随身佩戴|头饰单品|首饰单品)/.test(desc)) {
    return true;
  }
  return false;
}

export function matchVariantToWearableProp(variantName, propName, charAsset = null, propAsset = null) {
  const v = String(variantName || "").trim();
  const rawP = String(propName || "").trim();
  const p = normalizePropBaseName(rawP);
  if (!v || !p || v === p || v === rawP) return false;

  const hasDot = v.includes("·");
  const dotIdx = v.indexOf("·");
  const base = hasDot ? v.slice(0, dotIdx).trim() : v;
  const suffix = hasDot ? v.slice(dotIdx + 1).trim() : "";
  if (p.includes("·") && p.slice(0, p.indexOf("·")).trim() === base) return false;

  const ownerM = p.match(/^(.+?)的(.+)$/);
  if (ownerM && ownerM[1] && ownerM[1] !== base) return false;
  const strippedOwnerProp = ownerM ? ownerM[2].trim() : p;

  if (suffix) {
    const aliases = DEFAULT_BAKED_WEARABLE_ALIASES[suffix];
    if (Array.isArray(aliases) && (aliases.includes(rawP) || aliases.includes(p))) {
      return true;
    }
  }

  const charDesc = String(
    [charAsset?.description, charAsset?.prompt, charAsset?.turnaroundPrompt].filter(Boolean).join(" ")
  );

  // 引擎 2（描述语义穿透）：角色卡/换装卡自身立绘描述里已明确把该穿戴物画在身上（如立绘描述写有“佩戴黑钛小耳钉 / 头戴黄铜护目风镜 / 腰悬青玉玉佩”）
  if (charDesc && strippedOwnerProp.length >= 2 && !NON_WEARABLE_END_RE.test(strippedOwnerProp)) {
    if (charDesc.includes(strippedOwnerProp)) {
      if (isWearablePropName(rawP, propAsset) || WEAR_VERB_IN_DESC_RE.test(charDesc)) {
        return true;
      }
    }
  }

  if (!suffix) return false;
  if (!isWearablePropName(rawP, propAsset)) return false;

  const vTier = suffix.match(ARMOR_TIER_CONFLICT_RE);
  const pTier = p.match(ARMOR_TIER_CONFLICT_RE);
  if (vTier && pTier && vTier[1] !== pTier[1]) return false;

  if (p === suffix || strippedOwnerProp === suffix) return true;
  const core = suffix.replace(/装$/, "").trim();
  if (core.length >= 2) {
    if (p === core || p.includes(core) || strippedOwnerProp.includes(core)) return true;
    if (p.length >= 2 && suffix.includes(p)) return true;
    if (strippedOwnerProp.length >= 2 && suffix.includes(strippedOwnerProp)) return true;
    const matM = core.match(TWO_CHAR_MATERIAL_ARMOR_RE);
    if (matM && p.endsWith("甲") && p.includes(matM[1])) return true;
    const aliases = DEFAULT_BAKED_WEARABLE_ALIASES[suffix];
    if (!Array.isArray(aliases) || aliases.length === 0) {
      const stemM = core.match(EXTRACT_WEARABLE_STEM_RE);
      if (stemM && stemM[1] && stemM[1].length >= 2 && (p.includes(stemM[1]) || (charDesc && charDesc.includes(p)))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 归一化模型规格参数（消除 Up视频 480P vs 漫小白 480p vs 牛扎天 720p 起步的大小写与缺档位报错）
 */
export function normalizeModelParameters({ provider, modelId, requestedRatio, requestedResolution, requestedDuration }) {
  const catalog = provider?.modelCatalog || [];
  const modelEntry = catalog.find((m) => m.id === modelId) || null;
  const schemas = modelEntry?.parameter_schema || [];
  const warnings = [];
  const errors = [];

  let finalRatio = requestedRatio || "16:9";
  let finalResolution = requestedResolution || "480P";
  let finalDuration = Number(requestedDuration || 15);
  const extraParams = {};

  // 1. Ratio 对齐
  const ratioSchema = schemas.find((s) => s.bind === "ratio");
  const ratioOpts = ratioSchema?.options || modelEntry?.ratios || modelEntry?.outputSpecs?.ratios || [];
  if (ratioOpts.length > 0) {
    const hit = ratioOpts.find((o) => String(o).toLowerCase() === String(finalRatio).toLowerCase());
    if (hit) finalRatio = hit;
    else {
      const fallback = ratioOpts.includes("16:9") ? "16:9" : (ratioSchema?.default || ratioOpts[0]);
      warnings.push({
        code: "ratio_adjusted",
        message: `当前模型不支持画幅 ${finalRatio}，已自动对齐为 ${fallback}`,
      });
      finalRatio = fallback;
    }
  }
  if (ratioSchema?.key) extraParams[ratioSchema.key] = finalRatio;

  // 2. Resolution 大小写与最低档位对齐 (480P <-> 480p, 或 seedance_2.5 / happywan-rush 自动升至 720P)
  const resSchema = schemas.find((s) => s.bind === "resolution");
  const resOpts = resSchema?.options || modelEntry?.resolutions || modelEntry?.outputSpecs?.resolutions || [];
  if (resOpts.length > 0) {
    const hit = resOpts.find((o) => String(o).toLowerCase() === String(finalResolution).toLowerCase());
    if (hit) {
      finalResolution = hit; // 自动对齐大小写，例如 "480P" -> "480p"
    } else {
      const fallback = resSchema?.default || resOpts[0];
      warnings.push({
        code: "resolution_adjusted",
        message: `模型 ${modelId} 无 ${finalResolution} 档位，已自动对齐为 ${fallback}`,
      });
      finalResolution = fallback;
    }
  }
  if (resSchema?.key) extraParams[resSchema.key] = finalResolution;

  // 3. Duration 上下限校验（兼容 adapter parameter_schema 与即梦 CLI minDuration/maxDuration）
  const durSchema = schemas.find((s) => s.bind === "duration");
  const ticks = durSchema?.options || modelEntry?.duration_ticks || modelEntry?.capabilities?.supported_durations || [];
  const minDur = Number(
    durSchema?.min ??
    modelEntry?.minDuration ??
    modelEntry?.capabilities?.min_duration ??
    (ticks.length ? Math.min(...ticks) : 2)
  );
  const maxDur = Number(
    durSchema?.max ??
    modelEntry?.maxDuration ??
    modelEntry?.capabilities?.max_duration ??
    (ticks.length ? Math.max(...ticks) : 45)
  );

  if (finalDuration > maxDur) {
    errors.push({
      code: "duration_exceeds_model_max",
      message: `本段分镜时长 ${finalDuration} 秒，超出模型 ${modelId} 单段最大上限 ${maxDur} 秒`,
    });
  } else if (finalDuration < minDur) {
    finalDuration = minDur;
  }
  if (durSchema?.key) extraParams[durSchema.key] = finalDuration;

  const refTotalMax = Number(
    modelEntry?.capabilities?.ref_total_max ??
    modelEntry?.ref_total_max ??
    modelEntry?.maxReferenceImages ??
    (String(modelEntry?.name || "").includes("50图") ? 50 : 9)
  );
  const supportsAudioRef = Boolean(
    modelEntry?.capabilities?.supports_reference_audio ??
    (Number(modelEntry?.capabilities?.ref_audio_max || modelEntry?.maxReferenceAudios || 0) > 0 ||
      modelId.includes("happywan") ||
      String(modelEntry?.name || "").includes("音频"))
  );

  return {
    modelEntry,
    ratio: finalRatio,
    resolution: finalResolution,
    duration: finalDuration,
    minDur,
    maxDur,
    refTotalMax,
    supportsAudioRef,
    extraParams,
    warnings,
    errors,
  };
}

/**
 * 估算单段积分消耗
 */
export function estimateSegmentCredits({ modelId = "happywan", resolution = "480P", duration = 15 }) {
  const resUp = String(resolution).toUpperCase();
  let perSec = 9; // HappyWan 480P ~9 积分/秒 (28s ≈ 252 积分，与用户真实截图 28s = 252积分 精确吻合!)
  if (resUp.includes("720")) perSec = 15;
  else if (resUp.includes("1080")) perSec = 25;
  if (String(modelId).includes("rush")) perSec = Math.round(perSec * 0.65);
  return Math.max(1, Math.round(Number(duration || 15) * perSec));
}

/**
 * 核心：分析单段分镜、匹配并净化资产引用、执行红黄绿总检、并拼装 100% 精确发包载荷
 */
export function analyzeAndAssembleSegment({
  rawPrompt = "",
  assets = [],
  matcher = null,
  draft = {},
  provider = null,
  projectMeta = {},
  moyuwanMediaDir = "",
  previousSegmentHasCompletedVideo = false,
  previousTailFrameStudioUrl = null,
  storyboardStudioUrl = null,
  chapterLockedAssetIds = null,
  voiceOverridesByAssetId = null,
  extractedVoicesDir = "",
  customRefsDir = "",
}) {
  const m = matcher || buildAssetLabelMatcher(assets);
  const assetById = new Map(assets.map((a) => [a.id, a]));
  const baseCharAssetByName = new Map(
    assets
      .filter((a) => a && a.type === "character" && a.name && !String(a.name).includes("·"))
      .map((a) => [String(a.name).trim(), a])
  );
  const purifyMode = draft.purifyMode !== false;
  const lockedSet = chapterLockedAssetIds instanceof Set ? chapterLockedAssetIds : new Set(chapterLockedAssetIds || []);
  const voiceOverrideMap = voiceOverridesByAssetId instanceof Map ? voiceOverridesByAssetId : new Map();

  // 换装变体卡自动继承本名基础角色卡音色（无需在每套衣服/戴帽变体上重复绑音色！）
  const resolveMI = (asset) => {
    let vOverride = voiceOverrideMap.get(asset?.id) || null;
    let effectiveAsset = asset;
    if (asset && asset.type === "character" && String(asset.name || "").includes("·")) {
      const baseName = String(asset.name).split("·", 1)[0].trim();
      const baseAsset = baseCharAssetByName.get(baseName);
      if (!vOverride && baseAsset) {
        vOverride = voiceOverrideMap.get(baseAsset.id) || null;
      }
      if (!vOverride && !(asset.voice?.id || asset.voice?.url) && baseAsset?.voice) {
        effectiveAsset = { ...asset, voice: baseAsset.voice };
      }
    }
    return resolveAssetMediaInfo(effectiveAsset, moyuwanMediaDir, vOverride, extractedVoicesDir);
  };

  // 解码显式 [[ref:...]] 标记并保留纯文本扫描副本
  const explicitAssetIds = new Set();
  const decodedPrompt = String(rawPrompt).replace(EXPLICIT_REF_TOKEN_RE, (_full, encoded) => {
    try {
      const obj = JSON.parse(decodeURIComponent(encoded));
      for (const b of obj.bindings || []) {
        const aid = String(b.key || b.assetId || "").replace(/^asset:/, "");
        if (assetById.has(aid)) explicitAssetIds.add(aid);
      }
      return obj.text || "";
    } catch {
      return _full;
    }
  });

  const cleanPrompt = stripReferenceAnnotations(decodedPrompt);
  const inferredDuration = inferVideoDurationFromPrompt(cleanPrompt);
  const effectiveDuration = draft.durationLocked && draft.durationSec > 0 ? draft.durationSec : inferredDuration;

  // 扫描每一行，区分「合法在场出镜资产」与「仅台词/承上/心理提及的非在场幽灵资产」
  const presentAssetIds = new Set([...explicitAssetIds, ...(draft.addedAssetIds || [])]);
  const nonPresentReasonsById = new Map();
  const rawLines = cleanPrompt.split(/\r?\n/);
  let currentSection = "";

  if (m.unionPattern) {
    for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
      const line = rawLines[lineIdx];
      const { zone, nextSection } = classifyPromptLineZone(line, currentSection);
      currentSection = nextSection;
      if (zone === "empty" || zone === "meta") continue;

      const quoteRanges = purifyMode ? findSpokenQuoteRanges(line) : [];
      m.unionPattern.lastIndex = 0;
      let hit;
      while ((hit = m.unionPattern.exec(line)) !== null) {
        const matchedText = hit[0];
        const start = hit.index;
        const end = start + matchedText.length;
        if (isCompoundWordFalsePositive(line, matchedText, start)) continue;
        const candidates = m.labelToAssets.get(matchedText) || [];
        if (!candidates.length) continue;
        const primary = candidates[0];

        if (!purifyMode) {
          presentAssetIds.add(primary.id);
          continue;
        }

        // 智能净化判定：
        if (zone === "recap") {
          if (!presentAssetIds.has(primary.id)) {
            nonPresentReasonsById.set(primary.id, `仅在「←承上过渡句」出现 (L${lineIdx + 1})`);
          }
        } else if (isOffsetInsideRanges(start, end, quoteRanges)) {
          if (!presentAssetIds.has(primary.id)) {
            nonPresentReasonsById.set(primary.id, `仅在台词双引号“…”内被提起 (L${lineIdx + 1})`);
          }
        } else if (zone === "dialogue" && start > line.indexOf("：") + 1 && line.includes("“") && start > line.indexOf("“")) {
          if (!presentAssetIds.has(primary.id)) {
            nonPresentReasonsById.set(primary.id, `仅在台词内被提起 (L${lineIdx + 1})`);
          }
        } else if (zone === "reaction" && isNonPresentMentalMention(line, start, end)) {
          if (!presentAssetIds.has(primary.id)) {
            nonPresentReasonsById.set(primary.id, `仅在心理反应中提及远方人物 (L${lineIdx + 1})`);
          }
        } else {
          // anchor (顶部角色/场景/道具) 或 visual (镜内动作/特效/UI·光幕卡) -> 真实在场！
          presentAssetIds.add(primary.id);
          nonPresentReasonsById.delete(primary.id);
        }
      }
    }
  }

  const excludedSet = new Set(draft.excludedAssetIds || []);
  const forceAddedSet = new Set(draft.addedAssetIds || []);

  // 1) 本集上锁素材屏蔽（或墨鱼丸 auditRejectedVideoIds 指定本段屏蔽）
  const chapterShieldedIds = new Set();
  for (const aid of presentAssetIds) {
    const a = assetById.get(aid);
    if (!a) continue;
    const isRejectedHere = Array.isArray(a.auditRejectedVideoIds) && draft.videoId && a.auditRejectedVideoIds.includes(draft.videoId);
    if (lockedSet.has(aid) || isRejectedHere) {
      chapterShieldedIds.add(aid);
    }
  }

  // 按 用户拖拽调整顺序 (selectedAssetIds) -> 角色 -> 场景 -> 道具/UI 稳定排序
  const typeRank = { character: 1, scene: 2, prop: 3 };
  let candidateIds = [...presentAssetIds].filter(
    (id) => !excludedSet.has(id) && !chapterShieldedIds.has(id) && assetById.has(id)
  );
  const orderHint = draft.selectedAssetIds || [];
  candidateIds.sort((a, b) => {
    const ia = orderHint.indexOf(a);
    const ib = orderHint.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    const aa = assetById.get(a);
    const ab = assetById.get(b);
    return (typeRank[aa?.type] || 9) - (typeRank[ab?.type] || 9);
  });

  // 2) 同角色「换装/戴帽整体变体卡」自动接管「本名基础角色卡」（防止正文简称“陆青”把常服基础卡和白袍/戴帽变体卡同时传上去造成分身或脱帽脱装！）
  const baseSupersededByVariant = new Map(); // baseAssetId -> activeVariantAsset
  if (purifyMode) {
    const activeCharVariants = candidateIds
      .map((id) => assetById.get(id))
      .filter((a) => a && a.type === "character" && String(a.name || "").includes("·") && resolveMI(a).hasImage);

    if (activeCharVariants.length > 0) {
      // 检查外层 `人物：` 锚点行是否显式同时点名了本名基础卡与变体卡（真·双时空本体与分身同框特例）
      const outerCharLine = rawLines.find((ln) => /^[-*]?\s*人物[：:]/.test(ln.trim())) || "";
      const outerCharTokens = outerCharLine
        ? outerCharLine.replace(/^[-*]?\s*人物[：:]/, "").split(/[，,、；;]/).map((s) => s.trim())
        : [];

      candidateIds = candidateIds.filter((id) => {
        if (forceAddedSet.has(id)) return true;
        const a = assetById.get(id);
        if (!a || a.type !== "character" || String(a.name || "").includes("·")) return true;
        const baseName = String(a.name).trim();
        const matchingVar = activeCharVariants.find((v) => String(v.name).split("·", 1)[0].trim() === baseName);
        if (!matchingVar) return true;
        const explicitlyDualCast = outerCharTokens.includes(baseName) && outerCharTokens.includes(matchingVar.name);
        if (explicitlyDualCast) return true;
        baseSupersededByVariant.set(id, matchingVar);
        return false;
      });
    }
  }

  // 3) 全品类穿戴/配饰防叠穿自动剥离：当同段已启用角色卡/整体穿戴变体卡，自动剥离已画在人物身上的帽子/头饰/面具/眼镜/耳饰/首饰/盔甲/服装/腰佩/背具/鞋靴等独立单品卡（外层 `道具：` 明确列出或正文写摘脱/手持/离体时自动放行）
  const wearableMutedById = new Map(); // propAssetId -> charNames[]
  if (purifyMode) {
    const activeCharAssets = candidateIds
      .map((id) => assetById.get(id))
      .filter((a) => a && a.type === "character" && resolveMI(a).hasImage);

    if (activeCharAssets.length > 0) {
      const outerPropLine = rawLines.find((ln) => /^[-*]?\s*道具[：:]/.test(ln.trim())) || "";
      const outerPropSet = new Set(
        outerPropLine
          ? outerPropLine.replace(/^[-*]?\s*道具[：:]/, "").split(/[，,、；;]/).map((s) => s.trim()).filter((s) => s && s !== "无")
          : []
      );
      const handheldActionRe = /(?:摘下|摘放|脱下|取下|解下|拔出|半卸|戴上|佩戴按下|举镜|手持|握着|举起|递给|抛向|掉落|静置|放在桌|搁置|托在掌)/;

      candidateIds = candidateIds.filter((id) => {
        if (forceAddedSet.has(id)) return true; // 导演手动点选强制启用时放行
        const a = assetById.get(id);
        if (!a || a.type !== "prop") return true;
        const baseProp = normalizePropBaseName(a.name);
        if (outerPropSet.has(a.name) || outerPropSet.has(baseProp)) return true; // 外层 `道具：` 明确声明为独立交互道具时放行

        const isBakedAlias = Object.values(DEFAULT_BAKED_WEARABLE_ALIASES).some(
          (arr) => arr.includes(a.name) || arr.includes(baseProp)
        );
        // 若既不是穿戴品类、也没有任何在场角色的立绘描述直接包含该配饰，直接放行
        const matchedChars = activeCharAssets.filter((ch) => matchVariantToWearableProp(ch.name, a.name, ch, a));
        if (!matchedChars.length && !isBakedAlias) return true;
        if (!matchedChars.length) return true;

        // 检查道具名自身括号备注或分镜同一分句内是否写了离体/摘脱/手持特写（按分句隔离，防止前半句“手持长剑/取下发簪”误放行后半句穿在身上的耳饰/帽子！）
        if (handheldActionRe.test(a.name)) return true;
        const hasExplicitHandheld = rawLines.some((ln) => {
          if (!ln.includes(a.name) && !(baseProp.length >= 2 && ln.includes(baseProp))) return false;
          const clauses = ln.split(/[，,；;。！!？?｜|]/);
          return clauses.some(
            (cl) => (cl.includes(a.name) || (baseProp.length >= 2 && cl.includes(baseProp))) && handheldActionRe.test(cl)
          );
        });
        if (hasExplicitHandheld) return true;

        wearableMutedById.set(id, matchedChars.map((ch) => ch.name));
        return false;
      });
    }
  }

  // 收集本段未启用的全部卡片（手动停用 / 本集上锁 / 变体接管基础卡 / 戴帽穿戴防叠穿 / 智能净化幽灵提及），统一以「红色·未启用」透明展示
  const disabledCards = [];
  const seenDisabled = new Set();

  for (const [baseId, varAsset] of baseSupersededByVariant.entries()) {
    if (assetById.has(baseId) && !seenDisabled.has(baseId)) {
      seenDisabled.add(baseId);
      const a = assetById.get(baseId);
      const mi = resolveMI(a);
      disabledCards.push({
        assetId: baseId,
        code: a.code || "",
        name: a.name,
        type: a.type,
        enabled: false,
        uiColor: "red",
        disableKind: "variant_supersedes_base",
        statusNote: `👤 已由整体变体「${varAsset.name}」自动接管（防同人分身/脱帽脱装，点击可强制同框）`,
        hasImage: mi.hasImage,
        imageId: mi.imageId,
        studioUrl: mi.studioUrl,
        hasVoice: mi.hasVoice,
        refNumber: null,
      });
    }
  }

  for (const aid of chapterShieldedIds) {
    if (assetById.has(aid) && !seenDisabled.has(aid)) {
      seenDisabled.add(aid);
      const a = assetById.get(aid);
      const mi = resolveMI(a);
      disabledCards.push({
        assetId: aid,
        code: a.code || "",
        name: a.name,
        type: a.type,
        enabled: false,
        uiColor: "red",
        disableKind: "chapter_locked",
        statusNote: "🔒 本集已上锁屏蔽（不参与本集参考图）",
        hasImage: mi.hasImage,
        imageId: mi.imageId,
        studioUrl: mi.studioUrl,
        hasVoice: mi.hasVoice,
        refNumber: null,
      });
    }
  }

  for (const [aid, byVars] of wearableMutedById.entries()) {
    if (assetById.has(aid) && !seenDisabled.has(aid)) {
      seenDisabled.add(aid);
      const a = assetById.get(aid);
      const mi = resolveMI(a);
      disabledCards.push({
        assetId: aid,
        code: a.code || "",
        name: a.name,
        type: a.type,
        enabled: false,
        uiColor: "red",
        disableKind: "wearable_anti_layer",
        statusNote: `👕 防叠穿自动剥离：已穿戴于「${byVars.join("、")}」（点击可强制启用）`,
        hasImage: mi.hasImage,
        imageId: mi.imageId,
        studioUrl: mi.studioUrl,
        hasVoice: mi.hasVoice,
        refNumber: null,
      });
    }
  }

  for (const aid of presentAssetIds) {
    if (excludedSet.has(aid) && assetById.has(aid) && !seenDisabled.has(aid)) {
      seenDisabled.add(aid);
      const a = assetById.get(aid);
      const mi = resolveMI(a);
      disabledCards.push({
        assetId: aid,
        code: a.code || "",
        name: a.name,
        type: a.type,
        enabled: false,
        uiColor: "red",
        disableKind: "manual_off",
        statusNote: mi.hasImage ? "未启用（已手动停用，点击可启用）" : "未生成图片且已停用",
        hasImage: mi.hasImage,
        imageId: mi.imageId,
        studioUrl: mi.studioUrl,
        hasVoice: mi.hasVoice,
        refNumber: null,
      });
    }
  }

  // 过滤掉被净化的幽灵提及列表（同样归入「红色·未启用」，随时点一下即可变蓝绿色启用）
  const filteredMentions = [];
  for (const [aid, reason] of nonPresentReasonsById.entries()) {
    if (!presentAssetIds.has(aid) && assetById.has(aid)) {
      const a = assetById.get(aid);
      const mi = resolveMI(a);
      if (!excludedSet.has(aid)) {
        filteredMentions.push({ assetId: aid, name: a.name, type: a.type, reason });
      }
      if (!seenDisabled.has(aid)) {
        seenDisabled.add(aid);
        disabledCards.push({
          assetId: aid,
          code: a.code || "",
          name: a.name,
          type: a.type,
          enabled: false,
          uiColor: "red",
          disableKind: "auto_purified",
          statusNote: `默认未启用：${reason}`,
          hasImage: mi.hasImage,
          imageId: mi.imageId,
          studioUrl: mi.studioUrl,
          hasVoice: mi.hasVoice,
          refNumber: null,
        });
      }
    }
  }

  // 构建红黄绿核验卡片明细 + 服装变体错配检测
  const warnings = [];
  const errors = [];
  const boundCards = [];
  const activeImageRefs = [];
  const activeAudioRefs = [];
  const excludedAudioSet = new Set(draft.excludedAudioIds || []);
  const voiceEnabled = projectMeta?.videoGeneration?.voiceReferenceEnabled !== false;

  // 检查是否开启尾帧
  const useTailFrame = Boolean(draft.tailFrameEnabled && (draft.segNum || 1) > 1);
  const imageNumberOffset = useTailFrame ? 1 : 0; // 若开尾帧，尾帧占参考图1，其余资产从参考图2起算

  for (const aid of candidateIds) {
    const asset = assetById.get(aid);
    const mediaInfo = resolveMI(asset);
    let status = mediaInfo.hasImage ? "green" : "red";
    let statusNote = mediaInfo.hasImage ? "已定稿出图" : `「${asset.name}」尚未出图，需先补图`;
    let suggestedVariant = null;

    if (!mediaInfo.hasImage) {
      errors.push({ code: "missing_asset_image", assetId: aid, assetName: asset.name, message: statusNote });
    }

    // 服装变体穿帮预警
    if (asset.type === "character" && !/[·\-]/.test(asset.name)) {
      const variants = m.baseToVariants.get(asset.name) || [];
      for (const vAsset of variants) {
        if (!candidateIds.includes(vAsset.id) && cleanPrompt.includes(vAsset.name)) {
          status = status === "red" ? "red" : "yellow";
          suggestedVariant = { assetId: vAsset.id, name: vAsset.name };
          statusNote = `正文出现变体「${vAsset.name}」，当前挂的是基础卡「${asset.name}」`;
          warnings.push({
            code: "wardrobe_variant_mismatch",
            assetId: aid,
            suggestedAssetId: vAsset.id,
            message: `${statusNote}，建议一键切换防穿错衣服`,
          });
          break;
        }
      }
    }

    let assignedRefNumber = null;
    if (mediaInfo.hasImage) {
      activeImageRefs.push({
        assetId: aid,
        name: asset.name,
        type: asset.type,
        aliases: asset.aliases || [],
        studioUrl: mediaInfo.studioUrl,
        localPath: mediaInfo.localPath,
        imageId: mediaInfo.imageId,
      });
      assignedRefNumber = activeImageRefs.length + imageNumberOffset;
    }

    let assignedAudioNumber = null;
    if (voiceEnabled && mediaInfo.hasVoice && !excludedAudioSet.has(aid)) {
      activeAudioRefs.push({
        assetId: aid,
        name: asset.name,
        studioUrl: mediaInfo.voice.studioUrl,
        localPath: mediaInfo.voice.localPath,
        mimeType: mediaInfo.voice.mimeType,
      });
      assignedAudioNumber = activeAudioRefs.length;
    }

    boundCards.push({
      assetId: aid,
      code: asset.code || "",
      name: asset.name,
      type: asset.type,
      enabled: mediaInfo.hasImage,
      uiColor: mediaInfo.hasImage ? "teal" : "red",
      status,
      statusNote: mediaInfo.hasImage
        ? `已启用 · 参与生成 (参考图${assignedRefNumber})${mediaInfo.voice?.isExtractedOverride ? " · 🔊已绑提取音色" : ""}`
        : `未生成图片（缺图待补，暂不提交防报错）`,
      hasImage: mediaInfo.hasImage,
      imageId: mediaInfo.imageId,
      studioUrl: mediaInfo.studioUrl,
      hasVoice: mediaInfo.hasVoice,
      voiceActive: Boolean(assignedAudioNumber),
      refNumber: assignedRefNumber,
      audioNumber: assignedAudioNumber,
      suggestedVariant,
    });
  }

  // 3) 附加导演通过拖拽 / ⌘V 粘贴进本段的临时本地参考素材 (customRefs)
  for (const cref of draft.customRefs || []) {
    if (!cref?.fileName) continue;
    const fname = path.basename(cref.fileName);
    const lpath = customRefsDir ? path.join(customRefsDir, fname) : "";
    const exists = !lpath || fs.existsSync(lpath);
    if (!exists) continue;
    if (cref.kind === "audio") {
      activeAudioRefs.push({
        assetId: cref.id,
        name: cref.name || fname,
        studioUrl: `studio-media://local/${fname}`,
        localPath: lpath || null,
        mimeType: cref.mimeType || "audio/mpeg",
      });
      boundCards.push({
        assetId: cref.id,
        isCustomRef: true,
        customKind: "audio",
        code: "临时音频",
        name: cref.name || fname,
        type: "custom_audio",
        enabled: true,
        uiColor: "teal",
        status: "green",
        statusNote: `临时粘贴/拖入音频 (参考音频${activeAudioRefs.length})`,
        hasImage: false,
        imageId: null,
        customMediaFile: fname,
        hasVoice: true,
        voiceActive: true,
        refNumber: null,
        audioNumber: activeAudioRefs.length,
      });
    } else {
      activeImageRefs.push({
        assetId: cref.id,
        name: cref.name || fname,
        type: "custom_ref",
        aliases: [],
        studioUrl: `studio-media://local/${fname}`,
        localPath: lpath || null,
        imageId: fname,
      });
      const rNum = activeImageRefs.length + imageNumberOffset;
      boundCards.push({
        assetId: cref.id,
        isCustomRef: true,
        customKind: cref.kind || "image",
        code: "临时参考",
        name: cref.name || "临时粘贴参考图",
        type: "custom_image",
        enabled: true,
        uiColor: "teal",
        status: "green",
        statusNote: `已启用 · 临时粘贴/拖入素材 (参考图${rNum})`,
        hasImage: true,
        imageId: fname,
        customMediaFile: fname,
        studioUrl: `studio-media://local/${fname}`,
        hasVoice: false,
        voiceActive: false,
        refNumber: rNum,
        audioNumber: null,
      });
    }
  }

  // 模型规格归一化校验
  const modelId = draft.modelId || projectMeta?.routing?.video?.model || "happywan";
  const normParams = normalizeModelParameters({
    provider,
    modelId,
    requestedRatio: draft.ratio || projectMeta?.videoGeneration?.defaultRatio || "16:9",
    requestedResolution: draft.resolution || projectMeta?.videoGeneration?.defaultResolution || "480P",
    requestedDuration: effectiveDuration,
  });
  warnings.push(...normParams.warnings);
  errors.push(...normParams.errors);

  // 检查参考图总张数预算 (含尾帧 1 张 + 可选九宫格分镜图 1 张)
  const useStoryboardRef = Boolean(draft.storyboardRefEnabled && storyboardStudioUrl);
  const totalImageCount = activeImageRefs.length + (useTailFrame ? 1 : 0) + (useStoryboardRef ? 1 : 0);
  if (totalImageCount > normParams.refTotalMax) {
    warnings.push({
      code: "ref_budget_exceeded",
      message: `参考图共 ${totalImageCount} 张（含${useTailFrame ? "尾帧1张 " : ""}${useStoryboardRef ? "分镜图1张" : ""}），超过模型上限 ${normParams.refTotalMax} 张`,
    });
  }

  // 检查双重画风前缀冲突防呆
  const prefixes = projectMeta?.videoGeneration?.prefixes || [];
  const selectedPrefixObj =
    draft.prefixId && draft.prefixId !== "none"
      ? prefixes.find((p) => p.id === draft.prefixId)
      : null;
  const prefixText = (selectedPrefixObj?.text || "").trim();
  if (prefixText && /【画面风格】/.test(cleanPrompt)) {
    warnings.push({
      code: "double_style_prefix",
      message: "本段分镜正文已自带【画面风格】，同时又开启了全局风格前缀，疑似双重画风冲突（建议设为无前缀）",
    });
  }

  // ==================== 注入（参考图1..N）与音色标注 ====================
  const assetRefNumMap = new Map();
  activeImageRefs.forEach((r, idx) => {
    assetRefNumMap.set(r.assetId, idx + 1 + imageNumberOffset);
  });
  // 若本名基础角色卡已交由整体换装/戴帽变体卡接管，正文里简称“陆青”自动指向变体卡的参考图序号，保持全段衣帽造型 100% 统一！
  for (const [baseId, varAsset] of baseSupersededByVariant.entries()) {
    const varRefNo = assetRefNumMap.get(varAsset.id);
    if (varRefNo && !assetRefNumMap.has(baseId)) {
      assetRefNumMap.set(baseId, varRefNo);
    }
  }
  const assetAudioNumMap = new Map();
  if (normParams.supportsAudioRef) {
    activeAudioRefs.forEach((a, idx) => {
      assetAudioNumMap.set(a.assetId, idx + 1);
    });
  }

  // 按行标注，严格保护台词双引号“…”内绝不插入（参考图N）！
  let secState = "";
  const annotatedLines = rawLines.map((line) => {
    const { zone, nextSection } = classifyPromptLineZone(line, secState);
    secState = nextSection;
    if (!m.unionPattern || zone === "empty" || zone === "meta") return line;

    const quoteRanges = purifyMode ? findSpokenQuoteRanges(line) : [];
    m.unionPattern.lastIndex = 0;
    let cursor = 0;
    let out = "";
    let hit;

    while ((hit = m.unionPattern.exec(line)) !== null) {
      const matched = hit[0];
      const start = hit.index;
      const end = start + matched.length;
      out += line.slice(cursor, start);

      // 防止「影一」误插进“身影一晃”中间变成“身影一（参考图X）晃”！
      if (isCompoundWordFalsePositive(line, matched, start)) {
        out += matched;
        cursor = end;
        continue;
      }

      // 若在台词双引号保护区内，原样输出绝不污染台词！
      if (purifyMode && isOffsetInsideRanges(start, end, quoteRanges)) {
        out += matched;
        cursor = end;
        continue;
      }
      // 若在 ←承上 过渡行且属于未在场资产，也不打标
      const cands = m.labelToAssets.get(matched) || [];
      const chosen = cands.find((c) => assetRefNumMap.has(c.id)) || cands[0];
      const refNum = chosen ? assetRefNumMap.get(chosen.id) : null;

      if (refNum) {
        out += `${matched}（参考图${refNum}）`;
        // 若为顶部【出场角色】锚点行且该角色带音色参考，追加音色编号
        const audioNum = chosen ? assetAudioNumMap.get(chosen.id) : null;
        if (audioNum && zone === "anchor" && !line.includes("参考音频")) {
          out += ` 音色（参考音频${audioNum}）`;
        }
      } else {
        out += matched;
      }
      cursor = end;
    }
    out += line.slice(cursor);
    return out;
  });

  let annotatedBody = annotatedLines.join("\n");
  if (useTailFrame) {
    annotatedBody = insertTailFrameNote(annotatedBody);
  }
  const finalPrompt = [prefixText, annotatedBody.trim()].filter(Boolean).join("\n\n");

  // 组装最终按序排列的 references 媒体列表（100% 遵循 prepareVideoSubmission 顺序：尾帧 -> 资产图 -> 分镜图 -> 音色音频 -> blackVideo）
  const finalReferences = [];
  if (useTailFrame) {
    finalReferences.push({
      slot: 1,
      kind: "image",
      role: "tail_frame",
      name: "上段衔接尾帧",
      url: previousTailFrameStudioUrl || "pending://extract-prev-tail-frame",
    });
  }
  activeImageRefs.forEach((r, idx) => {
    finalReferences.push({
      slot: idx + 1 + imageNumberOffset,
      kind: "image",
      role: r.type,
      assetId: r.assetId,
      name: r.name,
      url: r.studioUrl,
      localPath: r.localPath,
    });
  });
  if (useStoryboardRef) {
    finalReferences.push({
      slot: activeImageRefs.length + 1 + imageNumberOffset,
      kind: "image",
      role: "storyboard_grid",
      name: "九宫格镜头分镜图",
      url: storyboardStudioUrl,
    });
  }
  if (normParams.supportsAudioRef) {
    activeAudioRefs.forEach((a, idx) => {
      finalReferences.push({
        audioSlot: idx + 1,
        kind: "audio",
        role: "voice",
        assetId: a.assetId,
        name: `${a.name}音色`,
        url: a.studioUrl,
        localPath: a.localPath,
      });
    });
  }

  const blackVideoEnabled = Boolean(projectMeta?.videoGeneration?.blackVideoEnabled && projectMeta?.videoGeneration?.blackVideo);
  if (blackVideoEnabled && activeAudioRefs.length > 0 && normParams.supportsAudioRef) {
    const bv = projectMeta.videoGeneration.blackVideo;
    const bvUrl = typeof bv === "string" ? bv : (bv?.url || (bv?.id ? `studio-media://local/${bv.id}` : null));
    if (bvUrl) {
      finalReferences.push({
        kind: "video",
        role: "black_pad_video",
        name: "黑屏音色垫片视频",
        url: bvUrl,
      });
    }
  }

  const overallLight = errors.length > 0 ? "red" : warnings.length > 0 ? "yellow" : "green";
  const providerProtocol = provider?.protocol || "adapter";
  const cliService = providerProtocol === "cli" ? (provider?.cliService || "jimeng-canvas") : "";
  const quoteSupported = Boolean(providerProtocol === "cli" && cliService === "jimeng-canvas");
  // 严禁使用写死的本地假公式 (如 duration*9=216) 误导用户！
  // 即梦 CLI 走官方 node quote 实时报价；无官方预报价接口的 API 通道不展示假预估（与墨鱼丸 VideoPanel 100% 一致）
  const estimatedCredits = null;
  const audioRefCount = finalReferences.filter((r) => r.kind === "audio").length;
  const videoRefCount = finalReferences.filter((r) => r.kind === "video").length;

  return {
    overallLight,
    purifyMode,
    promptHash: computePromptHash(cleanPrompt),
    inferredDuration,
    duration: normParams.duration,
    ratio: normParams.ratio,
    resolution: normParams.resolution,
    modelId,
    providerId: provider?.id || draft.providerId || "",
    providerProtocol,
    cliService,
    quoteSupported,
    audioRefCount,
    videoRefCount,
    refTotalMax: normParams.refTotalMax,
    totalImageCount,
    useTailFrame,
    waitingForPrevVideo: Boolean(useTailFrame && !previousSegmentHasCompletedVideo),
    estimatedCredits,
    boundCards,
    disabledCards,
    allDisplayCards: [...boundCards, ...disabledCards],
    filteredMentions,
    warnings,
    errors,
    submissionInput: {
      kind: "video",
      model: modelId,
      prompt: finalPrompt,
      ratio: normParams.ratio,
      resolution: normParams.resolution,
      duration: normParams.duration,
      params: normParams.extraParams,
      parameters: normParams.extraParams,
      request: {},
      references: finalReferences.map((r) => ({
        kind: r.kind,
        url: r.url,
        name: r.name,
        role: r.role,
      })),
    },
    finalReferencesDetailed: finalReferences,
  };
}
