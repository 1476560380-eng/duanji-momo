#!/usr/bin/env python3
"""从分镜成品 Markdown 中抽提极简「纯台词审校单」，方便导演/作者30秒快速通读与改词。

用法：
  python3 scripts/extract_dialogue_sheet.py 03_分镜成品/第02集.md -o 02_拆段大纲/第02集_台词审校单.md
"""

import argparse
import re
from pathlib import Path

SILENT_TOKENS = {"无对白", "（无对白）", "(无对白)", "无"}
HEADING_RE = re.compile(r"^##\s+第(\d+)集\s*·\s*第(\d+)段（(\d+(?:\.\d+)?)秒）\s*$")
SHOT_BLOCK_RE = re.compile(
    r"\[镜头(\d+)\]\s*(\d+(?:\.\d+)?)s\s*\|\s*([^\|\n]+)(?:\|[^\n]*)?\n([\s\S]*?)(?=\n\[镜头\d+\]|\n【负面提示】|\Z)"
)
SCENE_RE = re.compile(r"^场景：([^\n]+)", re.MULTILINE)
DIALOGUE_RE = re.compile(r"【台词】：([^\n]+)")
QUOTE_RE = re.compile(r"“([^”]+)”")
CJK_RE = re.compile(r"[\u4e00-\u9fff0-9A-Za-z]")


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
            shot_no, dur_s, short_title, body = sm.groups()
            dur = float(dur_s)
            short_title = short_title.strip()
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
                warn_tag = f" ⚠️偏快({rate:.1f}字/s)" if rate > 6.5 else ""
                out_lines.append(
                    f"- `[镜{int(shot_no):02d}]` {dur_s}s | {dia_raw} （{char_cnt}字{warn_tag}）"
                )
            else:
                out_lines.append(f"- `[镜{int(shot_no):02d}]` {dur_s}s | {dia_raw}")
        out_lines.append("")

    return "\n".join(out_lines).rstrip() + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description="抽提分镜纯台词审校单")
    parser.add_argument("input_md", help="输入分镜成品路径，如 03_分镜成品/第02集.md")
    parser.add_argument("-o", "--output", required=True, help="输出台词审校单路径")
    args = parser.parse_args()

    sheet = extract_sheet(Path(args.input_md))
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(sheet, encoding="utf-8")
    print(f"✅ 已生成纯台词审校单: {out_path}")


if __name__ == "__main__":
    main()
