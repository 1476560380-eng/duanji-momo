#!/usr/bin/env node
/**
 * 📚 方法论调用库 & 活的模式引擎（零外部依赖）
 * - 自动加载内置方法论与编剧大师索引卡：tools/methodology_kb/*.md（含 jtydhr88/screenwriting-skills 8大核心技能索引）
 * - 自动发现用户自定义扩展库：05_审片复盘/methodology_kb/*.md
 * - 大白话「活的创作模式」（职场暗黑喜剧 / 韩剧高定写实 / 强反转短剧 / 自定义）+ 保存自定义模式
 * - 干什么活自动换什么老师（Phase-Aware Auto-Routing）+ 本剧专属小便签（最高优先级）
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REVIEW_DIR } from "./moyuwan_adapter.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BUILTIN_KB_DIR = path.join(__dirname, "methodology_kb");
export const CUSTOM_KB_DIR = path.join(REVIEW_DIR, "methodology_kb");
const CUSTOM_MODES_FILE = path.join(CUSTOM_KB_DIR, "_custom_modes.json");

fs.mkdirSync(BUILTIN_KB_DIR, { recursive: true });
fs.mkdirSync(CUSTOM_KB_DIR, { recursive: true });

export const WEB_REFERENCE_SOURCES = [
  {
    id: "savethecat",
    name: "Save the Cat!",
    domain: "savethecat.com",
    url: "https://savethecat.com",
    category: "剧作结构",
    desc: "15 节拍商业结构拆解、类型基因（Story DNA）与热门美剧 Pilot 节拍表",
  },
  {
    id: "studiobinder",
    name: "StudioBinder",
    domain: "studiobinder.com",
    url: "https://www.studiobinder.com/blog",
    category: "调度与分镜",
    desc: "剧本→调度→镜头表→分镜全流程、喜剧与长镜头运镜深度拆解",
  },
  {
    id: "scriptshadow",
    name: "ScriptShadow",
    domain: "scriptshadow.net",
    url: "https://scriptshadow.net",
    category: "实战排雷",
    desc: "实战剧本毒舌评审、开场钩子检验与改稿避坑思路",
  },
  {
    id: "thescriptlab",
    name: "The Script Lab",
    domain: "thescriptlab.com",
    url: "https://thescriptlab.com",
    category: "序列结构",
    desc: "八序列法（Sequence Approach）、五幕结构与经典影片剧作分析",
  },
  {
    id: "tvwriting",
    name: "TV Writing 剧本库",
    domain: "sites.google.com/site/tvwriting",
    url: "https://sites.google.com/site/tvwriting",
    category: "原版剧本",
    desc: "海量美剧 Pilot 原剧本与剧集圣经（Show Bible）参考",
  },
  {
    id: "shotdeck",
    name: "ShotDeck",
    domain: "shotdeck.com",
    url: "https://shotdeck.com",
    category: "视觉构图",
    desc: "按景别、焦段、布光、色调检索电影实拍参考画面",
  },
  {
    id: "douban_interviews",
    name: "豆瓣 & 幕后访谈",
    domain: "douban.com",
    url: "https://movie.douban.com",
    category: "中文口碑与幕后",
    desc: "中文影评口碑、分集看点、主创/摄影指导关于拍摄手法的公开访谈",
  },
];

export const BUILTIN_CREATIVE_MODES = [
  {
    id: "workplace_satire",
    label: "🎬 职场暗黑喜剧",
    shortDesc: "《片厂风云 × 公关》风：片场/职场荒诞搞笑 + 随时暴雷的冷汗紧迫感，不套韩剧慢镜头",
    selectedDocs: [
      "05_skill_succession",
      "06_skill_sitcom_comedy",
      "07_skill_chinese_practice",
      "08_skill_dialogue",
      "09_skill_scene_craft",
      "02_studiobinder_blocking_shots",
      "04_localization_comedy_guide",
    ],
    selectedWebSources: ["savethecat", "studiobinder", "scriptshadow", "douban_interviews"],
    defaultStyleTaboos: "现代写实电影感、高密度口语交锋与潜台词、荒诞喜感与高危紧迫感交织；严禁韩剧慢镜头唯美滤镜、严禁翻译腔、严禁悬浮纸片人",
    visualStyleLabel: "现代写实黑色幽默电影质感（16:9 横屏 · 广角跟拍 / 纵深反差 / 锐利真实光影）",
    videoPrefix: `全局核心要求复核确认：
【画面风格】顶级现代写实黑色幽默电影质感（《片厂风云 / 继承之战 / 公关》式高级写实美学），人物保留真实细腻的东亚原生骨相、微表情与职场疲惫/紧张呼吸感（严禁过度磨皮网红脸、严禁塑料感与廉价夸张喜剧鬼脸）；全程以高密度群像博弈、荒诞反差与暗涌紧迫感驱动叙事，视觉特效严格克制。
【相机 / 镜头参数】16:9 电影宽银幕，电影级变形/定焦镜头（24mm/35mm 广角跟拍制造压迫感 + 50mm/85mm 突发推镜捕捉社死与冷汗微表情）；善用斯坦尼康走廊跟拍、前景/后景纵深反差构图、甩摇（Whip Pan）与突发缓推（Push-in）作为喜剧与危机标点，拒绝无意义的唯美慢镜头。
【光影与材质】真实片场、酒店套房、走廊、酒局与会议室的自然动机光影，冷暖反差利落（走廊荧光冷调 vs 房间暖暗影），服化道与环境极具国内真实影视剧组与都市写实质感，暗部有层次不死黑。
【声画与硬性禁令】严格依据绑定参考图保持角色外观与服装一致；允许剧情内自然手机弹窗/环境道具文字，严禁画外附加字幕、花字、水印与漂浮 UI；不许出现背景音乐（BGM），仅保留精准口语台词与真实物理环境音效（高跟鞋声、手机震动、门锁咔哒、片场嘈杂背景）：`,
    isBuiltin: true,
  },
  {
    id: "kdrama_cinematic",
    label: "💎 韩剧高定写实",
    shortDesc: "原有韩剧高定现代写实美学：克制留白、眼神拉扯、柔和窗光与浅景深慢推",
    selectedDocs: [
      "12_skill_korean_french",
      "09_skill_scene_craft",
      "08_skill_dialogue",
      "11_skill_character_conflict",
      "02_studiobinder_blocking_shots",
      "03_scriptshadow_redflags",
    ],
    selectedWebSources: ["studiobinder", "shotdeck", "savethecat"],
    defaultStyleTaboos: "台词口语短句、不端着、走韩剧高定真人写实克制风、严禁照搬原片剧情和原台词",
    visualStyleLabel: "自定义 D（韩剧高定真人写实美学 · 16:9 宽银幕）",
    videoPrefix: "", // Empty means use existing project_style_and_rules.md / DEFAULT_KD_PREFIX untouched!
    isBuiltin: true,
  },
  {
    id: "fast_hook_drama",
    label: "⚡ 强反转连续短剧",
    shortDesc: "《一昭成名》式高密度现实短剧：开局即危机、连环滚雪球、强反转卡点、不悬浮",
    selectedDocs: [
      "07_skill_chinese_practice",
      "10_skill_story_structure",
      "11_skill_character_conflict",
      "09_skill_scene_craft",
      "08_skill_dialogue",
      "01_savethecat_beats",
      "03_scriptshadow_redflags",
    ],
    selectedWebSources: ["savethecat", "scriptshadow", "douban_interviews"],
    defaultStyleTaboos: "开局即危机绝不拖沓、连环因果滚雪球、强反转卡点、现实不悬浮（禁止无脑金手指与工具人反派）",
    visualStyleLabel: "16:9 高质感现实主义强冲突电影短剧（锐利剪辑节奏 + 强烈情绪对比）",
    videoPrefix: `全局核心要求复核确认：
【画面风格】高质感现代现实主义精品横屏短剧美学，人物保留真实细腻的东亚原生骨相与强烈情绪张力（严禁网红过度磨皮、严禁廉价AI塑料感）；全程节奏紧凑、眼神戏锋利、强冲突与反转极具冲击力。
【相机 / 镜头参数】16:9 电影宽银幕，35mm/50mm/85mm 电影镜头组合，善用由远及近递进压迫、过肩正反打移焦与关键反转瞬间特写定格，剪辑干净利落不拖泥带水。
【光影与材质】高级电影级动机布光，明暗对比富有戏剧张力，人物肤质通透真实，场景与服化道贴合当代都市与名利场真实质感。
【声画与硬性禁令】严格保持绑定参考图角色一致性；严禁画外附加字幕、花字、平台水印与漂浮文字；不许出现背景音乐（BGM），仅保留极具张力的角色台词与真实物理音效：`,
    isBuiltin: true,
  },
  {
    id: "custom_mode",
    label: "🪄 自定义 / 说人话定调",
    shortDesc: "不套固定模板：说一句你想拍的感觉，让 AI 自动帮你配班子、或自由混搭任意卡片",
    selectedDocs: [
      "10_skill_story_structure",
      "09_skill_scene_craft",
      "08_skill_dialogue",
      "02_studiobinder_blocking_shots",
    ],
    selectedWebSources: ["savethecat", "studiobinder", "scriptshadow", "douban_interviews"],
    defaultStyleTaboos: "一切服从本剧剧情自然生长与专属小便签要求，真实自然、不套路、不抄袭原片",
    visualStyleLabel: "自定义题材（以本剧基因卡与小便签为准 · 16:9 宽银幕）",
    videoPrefix: "",
    isBuiltin: true,
  },
];

export const DEFAULT_SELECTED_DOCS = [...BUILTIN_CREATIVE_MODES[0].selectedDocs];
export const DEFAULT_SELECTED_WEB_SOURCES = [...BUILTIN_CREATIVE_MODES[0].selectedWebSources];

// Phase-aware auto-routing rules: "干什么活自动请什么老师当主理"
const PHASE_LEAD_MAP = {
  beats: [
    "01_savethecat_beats",
    "10_skill_story_structure",
    "07_skill_chinese_practice",
    "04_localization_comedy_guide",
    "06_skill_sitcom_comedy",
  ],
  script: [
    "09_skill_scene_craft",
    "08_skill_dialogue",
    "05_skill_succession",
    "06_skill_sitcom_comedy",
    "11_skill_character_conflict",
    "12_skill_korean_french",
    "07_skill_chinese_practice",
  ],
  storyboard: [
    "02_studiobinder_blocking_shots",
    "05_skill_succession",
    "09_skill_scene_craft",
    "12_skill_korean_french",
  ],
  diagnose: [
    "03_scriptshadow_redflags",
    "01_savethecat_beats",
    "02_studiobinder_blocking_shots",
    "08_skill_dialogue",
    "11_skill_character_conflict",
    "07_skill_chinese_practice",
  ],
};

function safeDocId(raw) {
  return String(raw || "custom_rule")
    .trim()
    .replace(/\.md$/i, "")
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]/g, "_")
    .slice(0, 64);
}

function parseDocMeta(filePath, id, isCustom) {
  const raw = fs.readFileSync(filePath, "utf8");
  const firstHeading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() || id;
  const quoteLine = raw.match(/^>\s*(.+)$/m)?.[1]?.trim() || "";
  const skillPathMatch = raw.match(/底层完整技能[：:]\s*`([^`]+)`/);
  let category = isCustom ? "自定义库" : "内置方法论";
  const catMatch = quoteLine.match(/分类[：:]\s*([^｜|]+)/);
  if (catMatch) category = catMatch[1].trim();
  else if (/节拍|结构|Story DNA/i.test(firstHeading + quoteLine)) category = "剧作结构";
  else if (/调度|分镜|Shot/i.test(firstHeading + quoteLine)) category = "调度与分镜";
  else if (/排雷|弧光|台词/i.test(firstHeading + quoteLine)) category = "剧本排雷";
  else if (/本土|改编|喜剧/i.test(firstHeading + quoteLine)) category = "本土化改编";

  return {
    id,
    title: firstHeading,
    category,
    summary: quoteLine || raw.replace(/^#.*$/m, "").trim().slice(0, 90),
    isCustom,
    isSkillIndex: Boolean(skillPathMatch),
    linkedSkillPath: skillPathMatch ? skillPathMatch[1] : "",
    filePath,
    charCount: raw.length,
    updatedAt: fs.statSync(filePath).mtime.toISOString(),
  };
}

function loadCustomModes() {
  try {
    if (!fs.existsSync(CUSTOM_MODES_FILE)) return [];
    const arr = JSON.parse(fs.readFileSync(CUSTOM_MODES_FILE, "utf8"));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function listCreativeModes() {
  return [...BUILTIN_CREATIVE_MODES, ...loadCustomModes()];
}

export function getCreativeModeById(modeId) {
  const all = listCreativeModes();
  return all.find((m) => m.id === modeId) || BUILTIN_CREATIVE_MODES[0];
}

export function saveCustomMode({
  id = "",
  label = "",
  shortDesc = "",
  selectedDocs = [],
  selectedWebSources = [],
  defaultStyleTaboos = "",
  visualStyleLabel = "",
} = {}) {
  fs.mkdirSync(CUSTOM_KB_DIR, { recursive: true });
  const cleanLabel = String(label || "").trim() || "我的自定义模式";
  const modeId = id && !BUILTIN_CREATIVE_MODES.some((b) => b.id === id)
    ? safeDocId(id)
    : `cmode_${Date.now().toString(36)}`;
  const list = loadCustomModes().filter((m) => m.id !== modeId);
  const entry = {
    id: modeId,
    label: cleanLabel.startsWith("🎭") || cleanLabel.startsWith("🎬") || cleanLabel.startsWith("⚡") || cleanLabel.startsWith("💎")
      ? cleanLabel
      : `🎭 ${cleanLabel}`,
    shortDesc: String(shortDesc || "导演自配专属创作模式"),
    selectedDocs: Array.isArray(selectedDocs) ? selectedDocs : [],
    selectedWebSources: Array.isArray(selectedWebSources) ? selectedWebSources : DEFAULT_SELECTED_WEB_SOURCES,
    defaultStyleTaboos: String(defaultStyleTaboos || ""),
    visualStyleLabel: String(visualStyleLabel || "自定义题材 · 16:9 宽银幕"),
    videoPrefix: "",
    isBuiltin: false,
    updatedAt: new Date().toISOString(),
  };
  list.unshift(entry);
  fs.writeFileSync(CUSTOM_MODES_FILE, JSON.stringify(list, null, 2), "utf8");
  return entry;
}

export function deleteCustomMode(modeId) {
  const list = loadCustomModes();
  const next = list.filter((m) => m.id !== modeId);
  if (next.length === list.length) {
    throw new Error("未找到可删除的自定义模式（内置模式不可删除）");
  }
  fs.writeFileSync(CUSTOM_MODES_FILE, JSON.stringify(next, null, 2), "utf8");
  return { deleted: true, id: modeId };
}

export function listMethodologyDocs() {
  fs.mkdirSync(BUILTIN_KB_DIR, { recursive: true });
  fs.mkdirSync(CUSTOM_KB_DIR, { recursive: true });

  const docs = [];
  const seen = new Set();

  const builtinFiles = fs
    .readdirSync(BUILTIN_KB_DIR)
    .filter((f) => f.endsWith(".md"))
    .sort();
  for (const f of builtinFiles) {
    const id = f.replace(/\.md$/i, "");
    const full = path.join(BUILTIN_KB_DIR, f);
    try {
      docs.push(parseDocMeta(full, id, false));
      seen.add(id);
    } catch {}
  }

  const customFiles = fs
    .readdirSync(CUSTOM_KB_DIR)
    .filter((f) => f.endsWith(".md"))
    .sort();
  for (const f of customFiles) {
    const id = `custom_${f.replace(/\.md$/i, "").replace(/^custom_/, "")}`;
    const full = path.join(CUSTOM_KB_DIR, f);
    try {
      if (!seen.has(id)) {
        docs.push(parseDocMeta(full, id, true));
        seen.add(id);
      }
    } catch {}
  }

  return {
    docs,
    webSources: WEB_REFERENCE_SOURCES,
    modes: listCreativeModes(),
    defaults: {
      modeId: "kdrama_cinematic",
      selectedDocs: DEFAULT_SELECTED_DOCS,
      selectedWebSources: DEFAULT_SELECTED_WEB_SOURCES,
    },
  };
}

export function readMethodologyDoc(docId) {
  const cleanId = safeDocId(docId);
  const builtinPath = path.join(BUILTIN_KB_DIR, `${cleanId}.md`);
  if (fs.existsSync(builtinPath)) {
    return {
      ...parseDocMeta(builtinPath, cleanId, false),
      content: fs.readFileSync(builtinPath, "utf8"),
    };
  }
  const stripped = cleanId.replace(/^custom_/, "");
  const candidates = [
    path.join(CUSTOM_KB_DIR, `${cleanId}.md`),
    path.join(CUSTOM_KB_DIR, `${stripped}.md`),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return {
        ...parseDocMeta(p, `custom_${stripped}`, true),
        content: fs.readFileSync(p, "utf8"),
      };
    }
  }
  return null;
}

export function saveCustomMethodologyDoc({ id = "", title = "", category = "", content = "" }) {
  fs.mkdirSync(CUSTOM_KB_DIR, { recursive: true });
  const cleanTitle = String(title || "").trim() || "自定义审片方法论";
  const slug = safeDocId(id || cleanTitle).replace(/^custom_/, "");
  const fileName = `${slug || `rule_${Date.now().toString(36)}`}.md`;
  const fullPath = path.join(CUSTOM_KB_DIR, fileName);

  let body = String(content || "").trim();
  if (!body.startsWith("# ")) {
    const header = `# ${cleanTitle}\n\n${category ? `> 分类：${category}｜自定义审片调用库\n\n` : ""}`;
    body = `${header}${body}`;
  }
  fs.writeFileSync(fullPath, `${body}\n`, "utf8");
  const finalId = `custom_${fileName.replace(/\.md$/i, "")}`;
  return {
    ...parseDocMeta(fullPath, finalId, true),
    content: body,
  };
}

export function deleteCustomMethodologyDoc(docId) {
  const cleanId = safeDocId(docId);
  const stripped = cleanId.replace(/^custom_/, "");
  const candidates = [
    path.join(CUSTOM_KB_DIR, `${cleanId}.md`),
    path.join(CUSTOM_KB_DIR, `${stripped}.md`),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
      return { deleted: true, id: docId };
    }
  }
  throw new Error("未找到可删除的自定义调用库（内置方法论库不可删除）");
}

function resolveActionPhase(action = "") {
  if (action === "diagnose_project") return "diagnose";
  if (action.includes("storyboard")) return "storyboard";
  if (action.includes("beat") || action === "web_benchmark" || action === "brainstorm_ideas") return "beats";
  return "script";
}

/**
 * Build dynamic phase-aware markdown injection block for Antigravity task briefs
 */
export function buildMethodologyInjectionBlock({
  modeId = "kdrama_cinematic",
  modeDesc = "",
  selectedDocs = DEFAULT_SELECTED_DOCS,
  selectedWebSources = DEFAULT_SELECTED_WEB_SOURCES,
  allowWebSearch = true,
  projectStickyNote = "",
  action = "draft_script",
} = {}) {
  const lines = [];
  const mode = getCreativeModeById(modeId);
  const phase = resolveActionPhase(action);
  const phaseLabel = {
    beats: "搭骨架 / 拉片拆节奏",
    script: "写剧本 / 精修台词与单场戏",
    storyboard: "排调度 / 拆解分镜头",
    diagnose: "毒舌审片体检",
  }[phase];

  lines.push(`## 🎭 当前创作模式与本剧专属规矩`);
  lines.push(`- **已激活题材模式**：${mode.label}${modeDesc ? `（导演补充定调：${modeDesc}）` : `（${mode.shortDesc}）`}`);
  lines.push(`- **视觉与风格基调**：${mode.visualStyleLabel}`);
  if (modeId !== "kdrama_cinematic") {
    lines.push(`- **⚠️ 重要风格隔离**：当前项目**不是**韩剧唯美模式，请严格遵循本模式基调，**严禁**生搬工作区默认的韩剧慢镜头/奶油磨皮规范！`);
  }
  if (projectStickyNote && projectStickyNote.trim()) {
    lines.push(``);
    lines.push(`### 📌 本剧专属小便签（最高优先级 · 每一轮必读必守）`);
    lines.push(projectStickyNote.trim());
  }
  lines.push(``);

  const docIds = Array.isArray(selectedDocs) && selectedDocs.length ? selectedDocs : mode.selectedDocs || DEFAULT_SELECTED_DOCS;
  const loadedDocs = [];
  for (const id of docIds) {
    const doc = readMethodologyDoc(id);
    if (doc) loadedDocs.push(doc);
  }

  const leadPriority = new Set(PHASE_LEAD_MAP[phase] || []);
  const leadDocs = loadedDocs.filter((d) => leadPriority.has(d.id) || d.isCustom);
  const supportDocs = loadedDocs.filter((d) => !leadPriority.has(d.id) && !d.isCustom);
  const finalLeads = leadDocs.length ? leadDocs : loadedDocs;

  lines.push(`## 📚 本轮挂载的方法论调用库（当前环节：**${phaseLabel}** · 已自动换班主理老师）`);
  if (!loadedDocs.length) {
    lines.push(`（未勾选额外方法论文档）`);
  } else {
    lines.push(`- **🔥 本轮主理顾问（重点执行，含底层完整技能路径的请按需 \`read_file\` 深读案例）**：`);
    for (const d of finalLeads) {
      lines.push(`  - **${d.title}**（${d.category}）${d.linkedSkillPath ? ` → 完整技能：\`${d.linkedSkillPath}\`` : ""}`);
    }
    if (supportDocs.length) {
      lines.push(`- **📎 底盘参考顾问**：${supportDocs.map((d) => d.title).join(" / ")}`);
    }
    lines.push(``);
    lines.push(`### 主理顾问核心要点摘要：`);
    for (const d of finalLeads) {
      lines.push(`---`);
      lines.push(d.content.slice(0, 2200));
      lines.push(``);
    }
  }

  const webIds = new Set(Array.isArray(selectedWebSources) ? selectedWebSources : DEFAULT_SELECTED_WEB_SOURCES);
  const activeSites = WEB_REFERENCE_SOURCES.filter((w) => webIds.has(w.id));
  if (allowWebSearch && activeSites.length) {
    lines.push(`### 🌐 已开启按需联网参考源（可用 \`search_web\` 定向查案例与原片拆解）：`);
    for (const s of activeSites) {
      lines.push(`- **${s.name}**（\`${s.domain}\`）：${s.desc}`);
    }
    lines.push(``);
  } else {
    lines.push(`### 🌐 联网参考模式：已关闭（仅依据本地方法论库与项目内素材判断）`);
    lines.push(``);
  }

  return lines.join("\n");
}
