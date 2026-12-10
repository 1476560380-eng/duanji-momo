#!/usr/bin/env python3
"""上半场分集剧本轻量硬校验脚本（安全网，不束缚动作文笔）：
1. 检查必需核心段落结构（章节边界 / 纯资产白名单 / 正式分集剧本正文 / 跨集断头台咬合锚点）
2. 检查正文内每句台词是否超长（> 15 字 Warning，防即梦吞字）
3. 统计纯台词总量（参考 250~450 字，< 200 或 > 480 给 Warning；正文总字数仅统计不卡死）
4. 拦截正文混入分镜工程词（[镜头X]、推拉摇移、8K/HDR、负面提示）或违规形式（OS/内心独白/旁白/Q版/弹幕）
5. 拦截正文触发双端安全红线词（鲜血/流血/血液/血迹/自杀/粗口等）
6. 检查单段连续无台词纯动作是否 > 5 行，以及白名单是否混入当前项目配置的免单卡（见 `DISALLOWED_PROP_CARDS`）
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

FORBIDDEN_STORYBOARD_TERMS = (
    "[镜头",
    "【负面提示】",
    "【极速动势与拆招与肢体表演】",
    "【画面左侧】",
    "【画面右侧】",
    "【画面前景】",
    "【画面深处】",
    "8K超高清",
    "HDR高动态",
    "推镜",
    "拉镜",
    "摇镜",
    "跟拍",
)

FORBIDDEN_FORMAT_TERMS = (
    "内心独白",
    "旁白",
    "Q版",
    "Ｑ版",
    "弹幕",
)
FORBIDDEN_OS_RE = re.compile(r"(?<![A-Za-z])OS(?![A-Za-z])")

FORBIDDEN_SAFETY_WORDS = (
    "自杀",
    "老子",
    "他妈",
    "他爹",
    "卧槽",
    "光屁股",
    "遛鸟",
    "全裸",
    "吃小孩",
    "头破血流",
    "鲜血",
    "流血",
    "血液",
    "血迹",
    "炸药",
    "死亡游戏",
)

# 开新书如有明确并入场景/正文直出的免单道具编号，可在此配置拦截前缀，如 ("P02 ·",)
DISALLOWED_PROP_CARDS: tuple[str, ...] = ()

SEG_HEADER_RE = re.compile(r"^###\s+第\s*(\d+)\s*段[^\n]*")
DIALOGUE_LINE_RE = re.compile(r"^([^「“\n：:]+)[：:]\s*[「“](.+)[」”]\s*$")
QUOTED_SPAN_RE = re.compile(r"[「“]([^」”]+)[」”]")
CJK_ALNUM_RE = re.compile(r"[\u4e00-\u9fff0-9A-Za-z]")


def extract_section(text: str, heading_prefix: str) -> str:
    """Extract content under a `## <heading_prefix>...` section up to the next `## `."""
    m = re.search(rf"^##\s+{re.escape(heading_prefix)}[^\n]*\n([\s\S]*?)(?=\n##\s+|\Z)", text, re.MULTILINE)
    return m.group(1) if m else ""


def validate_script(md_path: Path) -> int:
    if not md_path.exists():
        print(f"❌ 找不到剧本文件: {md_path}")
        return 1

    text = md_path.read_text(encoding="utf-8")
    errors = 0
    warnings = 0

    if "【本集章节：" not in text:
        print("❌ 缺少顶行章节边界声明 `【本集章节：...】`")
        errors += 1

    whitelist_sec = extract_section(text, "三、")
    body_sec = extract_section(text, "四、")
    hook_sec = extract_section(text, "五、")

    if not body_sec.strip():
        print("❌ 未找到 `## 四、 正式分集剧本正文` 区块")
        return 1
    if not hook_sec.strip():
        print("⚠️ 未找到 `## 五、 跨集断头台咬合锚点` 区块")
        warnings += 1

    # Check three-cut prop card hygiene in whitelist
    if whitelist_sec:
        for line in whitelist_sec.splitlines():
            stripped = line.strip()
            if stripped.startswith("- `") or stripped.startswith("- **"):
                for bad_p in DISALLOWED_PROP_CARDS:
                    if bad_p in stripped:
                        print(f"⚠️ 白名单混入三刀切免单卡 `{bad_p}` -> {stripped}")
                        warnings += 1

    # Split body into segments
    lines = body_sec.splitlines()
    seg_starts = [i for i, ln in enumerate(lines) if SEG_HEADER_RE.match(ln.strip())]
    if not seg_starts:
        print("❌ 正文区未找到任何 `### 第 0X 段 ...` 段落标题")
        errors += 1
        return 1

    total_body_chars = 0
    total_dialogue_chars = 0
    total_dialogue_lines = 0
    max_line_chars = 0
    seg_count = len(seg_starts)

    for idx, start in enumerate(seg_starts):
        end = seg_starts[idx + 1] if idx + 1 < seg_count else len(lines)
        seg_title = lines[start].strip().lstrip("#").strip()
        seg_lines = [ln.strip() for ln in lines[start + 1 : end] if ln.strip() and not ln.strip().startswith("---")]

        action_streak = 0
        seg_dialogue_cnt = 0

        for ln in seg_lines:
            total_body_chars += len(CJK_ALNUM_RE.findall(ln))

            # Forbidden storyboard / format / safety checks inside body
            for term in FORBIDDEN_STORYBOARD_TERMS:
                if term in ln:
                    print(f"❌ [{seg_title}] 正文混入分镜工程词 `{term}` -> {ln}")
                    errors += 1
            for term in FORBIDDEN_FORMAT_TERMS:
                if term in ln:
                    print(f"❌ [{seg_title}] 正文混入违规形式 `{term}` -> {ln}")
                    errors += 1
            if FORBIDDEN_OS_RE.search(ln):
                print(f"❌ [{seg_title}] 正文混入画外 `OS` -> {ln}")
                errors += 1
            for sw in FORBIDDEN_SAFETY_WORDS:
                if sw in ln:
                    print(f"❌ [{seg_title}] 触发双端安全红线词 `{sw}` -> {ln}")
                    errors += 1

            m_dia = DIALOGUE_LINE_RE.match(ln)
            if m_dia:
                action_streak = 0
                seg_dialogue_cnt += 1
                total_dialogue_lines += 1
                quotes = QUOTED_SPAN_RE.findall(ln)
                line_chars = sum(len(CJK_ALNUM_RE.findall(q)) for q in quotes)
                total_dialogue_chars += line_chars
                if line_chars > max_line_chars:
                    max_line_chars = line_chars
                if line_chars > 15:
                    print(
                        f"⚠️ [{seg_title}] 单句台词 {line_chars} 字 > 15 字（即梦有吞字风险）-> {ln}"
                    )
                    warnings += 1
            else:
                # Ignore scene switch tags like `【演播室】...` if inline with action
                action_streak += 1
                if action_streak == 6:
                    print(
                        f"⚠️ [{seg_title}] 连续超过 5 行无台词纯动作，请确认是否偏哑巴或需穿插台词"
                    )
                    warnings += 1

        print(f"✅ [{seg_title}] 核验通过: {seg_dialogue_cnt} 句台词")

    if not (4 <= seg_count <= 6):
        print(f"⚠️ 全集段数为 {seg_count} 段（常规建议 4～6 段）")
        warnings += 1
    if total_dialogue_chars < 200 or total_dialogue_chars > 480:
        print(
            f"⚠️ 纯台词总字数 {total_dialogue_chars} 字超出安全区间（建议 250～450 字，硬警戒 200～480 字）"
        )
        warnings += 1

    print(
        f"\n剧本统计: 共 {seg_count} 段 | 正文纯汉英数 {total_body_chars} 字（仅参考不卡死）| "
        f"纯台词 {total_dialogue_chars} 字（共 {total_dialogue_lines} 句，单句最长 {max_line_chars} 字）"
    )
    print(f"质检汇总: {errors} 个错误, {warnings} 个警告")
    return 1 if errors > 0 else 0


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("用法: python3 scripts/validate_script.py <分集剧本.md>")
        sys.exit(2)
    sys.exit(validate_script(Path(sys.argv[1])))
