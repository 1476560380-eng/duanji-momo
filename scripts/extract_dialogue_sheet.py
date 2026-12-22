#!/usr/bin/env python3
"""从分镜成品 Markdown 中抽提极简「纯台词审校单」或「剥壳动作骨架表」。

用法：
  # 1) 抽纯台词审校单（归档供快速通读改词）
  python3 scripts/extract_dialogue_sheet.py 03_分镜成品/第02集.md -o 02_拆段大纲/第02集_台词审校单.md
  # 2) 终端直出 ~100 行剥壳骨架（总控15秒防呆扫3题，不污染目录）
  python3 scripts/extract_dialogue_sheet.py 03_分镜成品/第02集.md --skeleton
"""

import argparse
import re
from pathlib import Path

from info_audio_utils import format_info_audio_badge

SILENT_TOKENS = {"无对白", "（无对白）", "(无对白)", "无"}
HEADING_RE = re.compile(r"^##\s+第(\d+)集\s*·\s*第(\d+)段（(\d+(?:\.\d+)?)秒）\s*$")
SHOT_BLOCK_RE = re.compile(
    r"\[镜头(\d+)\]\s*(\d+(?:\.\d+)?)s\s*\|\s*([^\|\n]+)(?:\|\s*([^\n]*))?\n([\s\S]*?)(?=\n\[镜头\d+\]|\n【负面提示】|\Z)"
)
SCENE_RE = re.compile(r"^场景：([^\n]+)", re.MULTILINE)
CHARS_RE = re.compile(r"^人物：([^\n]+)", re.MULTILINE)
PROPS_RE = re.compile(r"^道具：([^\n]+)", re.MULTILINE)
ACTION_RE = re.compile(r"【极速动势与拆招与肢体表演】：([^\n]+)")
REACT_RE = re.compile(r"【受击反馈与对手反应】：([^\n]+)")
INFO_AUDIO_RE = re.compile(r"【信息音频】：([^\n]+)")
DIALOGUE_RE = re.compile(r"【台词】：([^\n]+)")
QUOTE_RE = re.compile(r"“([^”]+)”")
CJK_RE = re.compile(r"[\u4e00-\u9fff0-9A-Za-z]")


def extract_skeleton(md_path: Path) -> str:
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()

    headings = []
    for idx, line in enumerate(lines):
        m = HEADING_RE.match(line.strip())
        if m:
            headings.append((idx, line.strip(), m.group(1), m.group(2), m.group(3)))

    if not headings:
        raise ValueError(f"未在 {md_path} 中找到段落标题")

    ep_num = headings[0][2]
    out_lines = [
        f"# 第 {ep_num} 集 · 剥壳动作与道具骨架（防呆 3 题速查）",
        "> 用途：剥离画质/光影/负面套话，专供 15 秒防呆扫 3 题：① 物理时间演得完吗 ② 道具归属与相邻动作有无穿帮/重复 ③ 跨段衔接顺不顺。无硬伤即 0 修改放行。",
        "",
    ]

    for i, (h_idx, _, _, seg_no, seg_dur) in enumerate(headings):
        end_idx = headings[i + 1][0] if i + 1 < len(headings) else len(lines)
        block = "\n".join(lines[h_idx:end_idx])
        m_code = re.search(r"```(?:text)?\s*\n([\s\S]*?)\n```", block)
        if not m_code:
            continue
        outer = block[: m_code.start()]
        m_sc = SCENE_RE.search(outer)
        m_ch = CHARS_RE.search(outer)
        m_pr = PROPS_RE.search(outer)
        meta = []
        if m_sc:
            meta.append(f"场景:{m_sc.group(1).strip()}")
        if m_ch:
            meta.append(f"人物:{m_ch.group(1).strip()}")
        if m_pr:
            meta.append(f"道具:{m_pr.group(1).strip()}")
        out_lines.append(f"## 第 {seg_no} 段（{seg_dur}秒）｜{' ｜ '.join(meta)}")

        prompt = m_code.group(1)
        for sm in SHOT_BLOCK_RE.finditer(prompt):
            shot_no, dur_s, short_title, cam_raw, body = sm.groups()
            cam_tag = f"｜{cam_raw.strip()}" if cam_raw and cam_raw.strip() else ""
            m_act = ACTION_RE.search(body)
            act = m_act.group(1).strip() if m_act else ""
            # 去掉开头【时间｜场景｜光影】与【承接...】前缀，保留净动作
            act = re.sub(r"^(?:【[^】]+】\s*\+?\s*)+", "", act).strip()
            m_rea = REACT_RE.search(body)
            rea = m_rea.group(1).strip() if m_rea else ""
            m_inf = INFO_AUDIO_RE.search(body)
            inf_badge = f" {format_info_audio_badge(m_inf.group(1).strip())}" if m_inf else ""
            m_dia = DIALOGUE_RE.search(body)
            dia = m_dia.group(1).strip() if m_dia else "无对白"
            dia_short = "" if dia in SILENT_TOKENS else f" ｜ 台词{inf_badge}：{re.split(r'[（(]语速[：:]', dia, maxsplit=1)[0].strip()}"
            rea_short = "" if (not rea or rea == "无") else f" 〔反应：{rea}〕"
            out_lines.append(f"- [镜{int(shot_no):02d}] {dur_s}s ({short_title.strip()}{cam_tag}): {act}{rea_short}{dia_short}")
        out_lines.append("")

    return "\n".join(out_lines).rstrip() + "\n"


def extract_sheet(md_path: Path) -> str:
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()

    headings = []
    for idx, line in enumerate(lines):
        m = HEADING_RE.match(line.strip())
        if m:
            headings.append((idx, line.strip(), m.group(1), m.group(2), m.group(3)))

    if not headings:
        raise ValueError(f"未在 {md_path} 中找到段落标题")

    ep_num = headings[0][2]
    out_lines = [
        f"# 第 {ep_num} 集 · 纯台词审校单",
        "",
        f"> 来源：`{md_path.as_posix()}` ｜ 用途：剥离画面描写，专供快速通读台词上下文逻辑与口语顺滑度。如需改词，直接修改本文件或告知对应段/镜号即可回填。",
        "",
    ]

    for i, (h_idx, title, _, _, seg_dur) in enumerate(headings):
        end_idx = headings[i + 1][0] if i + 1 < len(headings) else len(lines)
        block = "\n".join(lines[h_idx:end_idx])
        m_code = re.search(r"```text\s*\n([\s\S]*?)\n```", block)
        if not m_code:
            continue
        outer_header = block[: m_code.start()]
        m_scene = SCENE_RE.search(outer_header)
        scene_tag = f"｜场景：{m_scene.group(1).strip()}" if m_scene else ""
        prompt = m_code.group(1)

        out_lines.append(f"## 第 {headings[i][3]} 段（{seg_dur}秒）{scene_tag}")
        for sm in SHOT_BLOCK_RE.finditer(prompt):
            shot_no, dur_s, short_title, _cam_raw, body = sm.groups()
            dur = float(dur_s)
            short_title = short_title.strip()
            m_inf = INFO_AUDIO_RE.search(body)
            inf_badge = f"{format_info_audio_badge(m_inf.group(1).strip())} " if m_inf else ""
            m_dia = DIALOGUE_RE.search(body)
            dia_raw = m_dia.group(1).strip() if m_dia else "无对白"
            if dia_raw in SILENT_TOKENS:
                note = f" · {short_title}" if short_title else ""
                out_lines.append(f"- `[镜{int(shot_no):02d}]` {dur_s}s | *（无对白{note}）*")
                continue

            m_q = QUOTE_RE.search(dia_raw)
            if m_q:
                spoken = m_q.group(1)
                char_cnt = len(CJK_RE.findall(spoken))
                net_dur = max(dur - 0.6, 0.4)
                rate = char_cnt / net_dur
                tags = []
                rate_limit = 5.0 if m_inf else 6.0
                if rate > rate_limit:
                    tags.append(f"⚠️偏快({rate:.1f}字/s)")
                if not m_inf and dur > 4.8:
                    tags.append(f"⚠️单镜偏长({dur_s}s>4.8s)")
                warn_tag = (" " + " ".join(tags)) if tags else ""
                out_lines.append(
                    f"- `[镜{int(shot_no):02d}]` {dur_s}s | {inf_badge}{dia_raw} （{char_cnt}字{warn_tag}）"
                )
            else:
                out_lines.append(f"- `[镜{int(shot_no):02d}]` {dur_s}s | {inf_badge}{dia_raw}")
        out_lines.append("")

    return "\n".join(out_lines).rstrip() + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description="抽提分镜纯台词审校单或剥壳动作骨架")
    parser.add_argument("input_md", help="输入分镜成品路径，如 03_分镜成品/第02集.md")
    parser.add_argument("-o", "--output", help="输出路径（--skeleton 模式下省略则直接输出到终端）")
    parser.add_argument(
        "--skeleton",
        action="store_true",
        help="剥离画质/光影套话，输出极简动作与道具骨架表（供15秒防呆扫3题）",
    )
    args = parser.parse_args()

    if args.skeleton:
        content = extract_skeleton(Path(args.input_md))
        if args.output:
            out_path = Path(args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(content, encoding="utf-8")
            print(f"✅ 已生成剥壳动作骨架: {out_path}")
        else:
            print(content, end="")
        return

    if not args.output:
        parser.error("抽提纯台词审校单时必须指定 -o/--output")
    sheet = extract_sheet(Path(args.input_md))
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(sheet, encoding="utf-8")
    print(f"✅ 已生成纯台词审校单: {out_path}")


if __name__ == "__main__":
    main()
