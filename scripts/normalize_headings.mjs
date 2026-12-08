#!/usr/bin/env node
/**
 * 把分镜文档里的「## 第 01 段」标题，转换成墨鱼丸能识别的「## 第2集 · 第01段（27.5秒）」。
 * 集数取自文件名（第02集_xxx.md），时长取自该段里的【总时长】。
 *
 * 用法：
 *   node normalize_headings.mjs              # 转换 产出分镜/ 下全部 md/txt（原文件备份为 .bak）
 *   node normalize_headings.mjs 第02集_提示词.md
 *   node normalize_headings.mjs --dry-run    # 只预览
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORYBOARD_DIR = path.join(__dirname, "产出分镜");

export function normalizeHeadings(text, fileName) {
  const epMatch = fileName.match(/第\s*0*(\d+)\s*集/) || text.match(/^#\s*第\s*0*(\d+)\s*集/m);
  if (!epMatch) return { text, changed: 0, reason: "文件名/标题中找不到集数" };
  const episode = epMatch[1];
  const lines = text.split("\n");
  const headingRe = /^(\s{0,3}#{1,6})[ \t]*第\s*([\d０-９]+)\s*段[ \t]*\r?$/;
  let inFence = null;
  let changed = 0;
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (!inFence) inFence = fence[1];
      else if (fence[1][0] === inFence[0] && fence[1].length >= inFence.length && !fence[2].trim()) inFence = null;
      continue;
    }
    if (inFence) continue;
    const m = lines[i].match(headingRe);
    if (!m) continue;
    const cr = lines[i].endsWith("\r") ? "\r" : "";
    let duration = "";
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s{0,3}#{1,6}\s/.test(lines[j])) break;
      const d = lines[j].match(/【总时长】\s*(\d+(?:\.\d+)?)\s*秒/);
      if (d) { duration = `（${d[1]}秒）`; break; }
    }
    lines[i] = `${m[1]} 第${episode}集 · 第${m[2].normalize("NFKC")}段${duration}${cr}`;
    changed++;
  }
  return { text: lines.join("\n"), changed };
}

/**
 * 去掉每一段里不该发给视频模型的内容：
 * 每个「## 第N集 · 第NN段」只保留标题 + 第一个代码块（全局要求…【负面提示】），
 * 其后的【本段节奏设计原因】、【时长核算计算器】、--- 分隔线等全部丢弃。
 * 非分镜段的章节（文档标题、本批新增资产汇总）原样保留。
 */
export function stripSegmentNotes(text) {
  const lines = text.split("\n");
  const out = [];
  const segRe = /^\s{0,3}#{1,6}[ \t]*第\s*[\d０-９]+\s*集[ \t]*[·・•—–-][ \t]*第\s*[\d０-９]+\s*段/;
  const headRe = /^\s{0,3}#{1,6}\s/;
  let mode = "keep"; // keep | seg-before | seg-in-fence | seg-drop
  let fence = null;
  let removed = 0;
  for (const line of lines) {
    const f = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const isHead = !fence && headRe.test(line);
    if (isHead) {
      mode = segRe.test(line) ? "seg-before" : "keep";
      if (mode === "keep" && out.length && out[out.length - 1].trim() !== "") out.push("");
      out.push(line);
      continue;
    }
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
    }
    if (mode === "keep") {
      if (!fence && /^\s*(?:-{3,}|\*{3,}|_{3,})\s*\r?$/.test(line)) { removed++; continue; }
      out.push(line);
      continue;
    }
    if (mode === "seg-before") {
      out.push(line);
      if (f && fence) mode = "seg-in-fence";
      continue;
    }
    if (mode === "seg-in-fence") {
      out.push(line);
      if (f && !fence) { mode = "seg-drop"; out.push(""); }
      continue;
    }
    if (line.trim()) removed++; // seg-drop
  }
  // 墨鱼丸会把分镜段后面的非分镜章节（如「本批新增资产汇总」）拼进上一段提示词，
  // 所以把它们统一挪到第一个分镜段之前（文档开头区域不属于任何一段）。
  const blocks = [];
  let cur = { seg: false, lines: [] };
  let fence2 = null;
  for (const line of out) {
    const f = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!fence2 && headRe.test(line)) {
      blocks.push(cur);
      cur = { seg: segRe.test(line), lines: [line] };
    } else cur.lines.push(line);
    if (f) {
      if (!fence2) fence2 = f[1];
      else if (f[1][0] === fence2[0] && f[1].length >= fence2.length && !f[2].trim()) fence2 = null;
    }
  }
  blocks.push(cur);
  const firstSeg = blocks.findIndex((b) => b.seg);
  if (firstSeg < 0) return { text: out.join("\n"), removed };
  const pre = blocks.slice(0, firstSeg);
  const rest = blocks.slice(firstSeg);
  const ordered = [...pre, ...rest.filter((b) => !b.seg), ...rest.filter((b) => b.seg)];
  const trim = (ls) => { const a = [...ls]; while (a.length && !a[a.length - 1].trim()) a.pop(); return a; };
  const result = ordered.map((b) => trim(b.lines).join("\n")).filter((s) => s.trim()).join("\n\n") + "\n";
  return { text: result, removed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const targets = args.filter((a) => !a.startsWith("--"));
  const files = (targets.length
    ? targets.map((t) => (path.isAbsolute(t) ? t : path.join(STORYBOARD_DIR, t)))
    : fs.readdirSync(STORYBOARD_DIR)
        .filter((f) => /\.(md|txt|markdown)$/i.test(f) && !f.startsWith("."))
        .map((f) => path.join(STORYBOARD_DIR, f)));
  for (const fp of files) {
    const src = fs.readFileSync(fp, "utf8");
    const { text, changed, reason } = normalizeHeadings(src, path.basename(fp));
    if (!changed) { console.log(`- ${path.basename(fp)}：无需转换${reason ? `（${reason}）` : ""}`); continue; }
    if (!dryRun) {
      fs.mkdirSync(path.join(path.dirname(fp), "备份"), { recursive: true }); fs.copyFileSync(fp, path.join(path.dirname(fp), "备份", path.basename(fp) + ".bak"));
      fs.writeFileSync(fp, text, "utf8");
    }
    console.log(`✓ ${path.basename(fp)}：转换 ${changed} 个段标题${dryRun ? "（预览）" : "，原文件已备份到 备份/"}`);
  }
}
