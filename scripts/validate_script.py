#!/usr/bin/env python3
"""上半场分集剧本轻量硬校验脚本（安全网，不束缚动作文笔，支持自然完整活人口语）：
1. 检查必需核心段落结构（章节边界 / 纯资产白名单 / 正式分集剧本正文 / 跨集断头台咬合锚点）
2. 检查正文内每句台词字数（常规 6~20 字自然口语，21~24 字给气口提示，> 24 字 Warning 建议按自然逗号气口拆成紧邻 2 行防单镜超 4.8s）
3. 统计纯台词总量（推荐 380~650 字，兼容警戒区间 250~720 字；正文总字数仅统计不卡死）
4. 拦截正文混入分镜工程词（[镜头X]、推拉摇移、8K/HDR、负面提示）或违规形式（Q版/弹幕）
5. 拦截正文触发双端安全红线词（鲜血/流血/血液/血迹/自杀/粗口等）
6. 检查单段连续无台词纯动作是否 > 5 行，检查结构化《本集交接因果卡》必需字段与盲听双代词/模糊指代风险
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from info_audio_utils import (
    INFO_AUDIO_MAX_CHARS,
    find_forbidden_silent_screen,
    match_info_audio_line,
    parse_info_audio_meta,
    validate_info_audio_meta,
)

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
    "Q版",
    "Ｑ版",
    "弹幕",
)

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

# 可按单书需要填写免单卡黑名单（如 ("P02 ·", "P05 ·")），通用母版默认为空
DISALLOWED_PROP_CARDS: tuple[str, ...] = ()

SEG_HEADER_RE = re.compile(r"^###\s+第\s*(\d+)\s*段[^\n]*")
DIALOGUE_LINE_RE = re.compile(r"^([^「“\n：:]+)[：:]\s*[「“](.+)[」”](?:\s*[（(][^）)\n]+[）)])*\s*$")
QUOTED_SPAN_RE = re.compile(r"[「“]([^」”]+)[」”]")
CJK_ALNUM_RE = re.compile(r"[\u4e00-\u9fff0-9A-Za-z]")
VAGUE_DIALOGUE_CHECKS = (
    (re.compile(r"(?=.*(?<!其)他(?!们|人))(?=.*她(?!们))"), "单句同时含『他』与『她』双第三人称代词，盲听易歧义，请用姓名/称谓消歧"),
    (re.compile(r"(?:这东西|那东西|这玩意|那玩意)"), "含模糊指代词，建议直呼具体道具/怪物/实体名以保证盲听可读"),
)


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
    else:
        for bad_silent in find_forbidden_silent_screen(hook_sec):
            print(f"❌ [跨集断头台锚点] 命中禁用无声屏幕标记 `{bad_silent}`，剧情承载型屏幕信息必须配置 `【信息音频】`")
            errors += 1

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
        pending_info_audio = None

        for ln in seg_lines:
            for bad_silent in find_forbidden_silent_screen(ln):
                print(f"❌ [{seg_title}] 命中禁用无声屏幕标记 `{bad_silent}`，剧情承载型屏幕信息必须配置 `【信息音频】` -> {ln}")
                errors += 1

            info_payload = match_info_audio_line(ln)
            if info_payload is not None:
                if pending_info_audio is not None:
                    print(f"❌ [{seg_title}] 上一条 `【信息音频】` 后未紧跟发声主体的台词行")
                    errors += 1
                for err in validate_info_audio_meta(info_payload, seg_title):
                    print(err)
                    errors += 1
                pending_info_audio = parse_info_audio_meta(info_payload)
                continue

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
            for sw in FORBIDDEN_SAFETY_WORDS:
                if sw in ln:
                    print(f"❌ [{seg_title}] 触发双端安全红线词 `{sw}` -> {ln}")
                    errors += 1

            m_dia = DIALOGUE_LINE_RE.match(ln)
            if m_dia:
                action_streak = 0
                seg_dialogue_cnt += 1
                total_dialogue_lines += 1
                spk_raw = m_dia.group(1).strip()
                spk_base = re.split(r"[（(]", spk_raw, maxsplit=1)[0].strip()
                quotes = QUOTED_SPAN_RE.findall(ln)
                line_chars = sum(len(CJK_ALNUM_RE.findall(q)) for q in quotes)
                total_dialogue_chars += line_chars
                if line_chars > max_line_chars:
                    max_line_chars = line_chars

                if pending_info_audio is not None:
                    exp_spk = pending_info_audio.get("speaker", "")
                    if exp_spk and spk_base != exp_spk:
                        print(
                            f"❌ [{seg_title}] `【信息音频】` 发声主体为 `{exp_spk}`，但紧接台词说话人为 `{spk_base}`"
                        )
                        errors += 1
                    if line_chars > INFO_AUDIO_MAX_CHARS:
                        print(
                            f"❌ [{seg_title}] `【信息音频】` 屏幕文本 {line_chars} 字 > {INFO_AUDIO_MAX_CHARS} 字硬上限，请按完整信息项或标点拆分"
                        )
                        errors += 1
                    elif line_chars > 65:
                        print(
                            f"ℹ️ [{seg_title}] `【信息音频】` {line_chars} 字（按 3.5~4.5 字/秒需约 {line_chars/4.0:.1f}s，请确认单镜/段时长充足）"
                        )
                    pending_info_audio = None
                else:
                    if line_chars > 24:
                        print(
                            f"⚠️ [{seg_title}] 单句台词 {line_chars} 字 > 24 字（建议按自然逗号气口拆成紧邻 2 行，防单镜 > 4.8s 漂移或吞字）-> {ln}"
                        )
                        warnings += 1
                    elif line_chars > 20:
                        print(
                            f"ℹ️ [{seg_title}] 完整长句 {line_chars} 字（21~24 字，请确认分镜按气口拆 2 镜或给足 4.5~4.8s）-> {ln}"
                        )
                spoken_joined = "".join(quotes)
                for pat, reason in VAGUE_DIALOGUE_CHECKS:
                    if pat.search(spoken_joined):
                        print(f"⚠️ [{seg_title}] 台词盲听指代风险（{reason}）-> {ln}")
                        warnings += 1
            else:
                if pending_info_audio is not None:
                    print(f"❌ [{seg_title}] `【信息音频】` 后必须紧跟 `发声主体：「屏幕正文」`，不得插入其他动作行 -> {ln}")
                    errors += 1
                    pending_info_audio = None
                # Ignore scene switch tags like `【演播室】...` if inline with action
                action_streak += 1
                if action_streak == 6:
                    print(
                        f"⚠️ [{seg_title}] 连续超过 5 行无台词纯动作，请确认是否偏哑巴或需穿插台词"
                    )
                    warnings += 1

        if pending_info_audio is not None:
            print(f"❌ [{seg_title}] 段末 `【信息音频】` 缺少紧接台词正文")
            errors += 1

        print(f"✅ [{seg_title}] 核验通过: {seg_dialogue_cnt} 句台词")

    if not (3 <= seg_count <= 16):
        print(f"⚠️ 全集段数为 {seg_count} 段（v3.0 弹性区间 3～16 段）")
        warnings += 1
    if total_dialogue_chars < 220 or total_dialogue_chars > 1600:
        print(
            f"⚠️ 纯台词总字数 {total_dialogue_chars} 字超出常规区间（v3.0 弹性区间 220～1600 字）"
        )
        warnings += 1

    # 强制校验结构化《本集交接因果卡》必需字段（第 1 集起全面生效）
    m_ep = re.search(r"第(\d+)集", md_path.name)
    ep_num = int(m_ep.group(1)) if m_ep else 0
    if ep_num >= 1 or "交接因果卡" in text:
        card_sec = extract_section(text, "六、")
        if "交接因果卡" not in card_sec:
            print("❌ 缺少结构化 `《本集交接因果卡》`（必填：末镜精确时钟 / 全员实时位置 / 道具状态 / 伤势与未收伏笔）")
            errors += 1
        else:
            required_card_keys = (
                ("末镜时钟/精确时钟", ("末镜精确时钟", "末镜时钟")),
                ("全员实时位置", ("全员实时位置", "全员位置")),
                ("道具状态", ("道具",)),
                ("伤势/伏笔/已约事项", ("伤势", "伏笔", "已约")),
            )
            for label, variants in required_card_keys:
                if not any(v in card_sec for v in variants):
                    print(f"❌ 《本集交接因果卡》缺少必需字段：`{label}`")
                    errors += 1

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
