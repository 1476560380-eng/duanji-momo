#!/usr/bin/env python3
"""Extract an asset interaction brief from a finalized episode storyboard.

Reads a finalized storyboard markdown file (e.g. `03_分镜成品/第01集.md`),
aggregates every segment's `场景布局`, `人物状态`, `道具外观`, and physical
interaction cues per asset name, and writes a concise brief file for Stage 4
(`asset_card_artist`) so asset prompts respect all scene interactions and
locked visual details without loading the full novel or full storyboard.
"""

from __future__ import annotations

import argparse
import re
from collections import defaultdict
from pathlib import Path

INTERACTION_KEYWORDS = (
    "坐",
    "站",
    "立",
    "靠",
    "躺",
    "卧",
    "拍",
    "敲",
    "砸",
    "扶",
    "握",
    "端",
    "持",
    "看",
    "盯",
    "望",
    "舷窗",
    "屏幕",
    "大屏",
    "高台",
    "圆台",
    "被审席",
    "被告席",
    "餐桌",
    "窄床",
    "护栏",
    "栏杆",
)

SEGMENT_HEADER_RE = re.compile(r"^##\s*(第\d+集\s*·\s*第\d+段[^\n]*)")
SHOT_HEADER_RE = re.compile(r"^\[(镜头\d+)\]")


def split_asset_names(raw: str) -> list[str]:
    """Split comma-separated Chinese asset names while ignoring empty/none markers."""
    cleaned = raw.strip()
    if not cleaned or cleaned in {"无", "无道具"}:
        return []
    parts = [p.strip() for p in re.split(r"[，,、]", cleaned) if p.strip()]
    return [p for p in parts if p not in {"无", "无道具"}]


def extract_brief(storyboard_path: Path) -> str:
    """Parse the storyboard and build a structured markdown brief grouped by asset."""
    text = storyboard_path.read_text(encoding="utf-8")
    lines = text.splitlines()

    scenes: dict[str, list[tuple[str, str]]] = defaultdict(list)
    characters: dict[str, list[tuple[str, str]]] = defaultdict(list)
    props: dict[str, list[tuple[str, str]]] = defaultdict(list)
    scene_interactions: dict[str, list[str]] = defaultdict(list)

    current_seg = "未知段落"
    cur_scenes: list[str] = []
    cur_chars: list[str] = []
    cur_props: list[str] = []
    current_shot = ""

    for raw_line in lines:
        line = raw_line.strip()
        seg_match = SEGMENT_HEADER_RE.match(line)
        if seg_match:
            current_seg = seg_match.group(1)
            cur_scenes = []
            cur_chars = []
            cur_props = []
            current_shot = ""
            continue

        if line.startswith("场景："):
            cur_scenes = split_asset_names(line.removeprefix("场景："))
        elif line.startswith("场景布局："):
            layout = line.removeprefix("场景布局：").strip()
            for s in cur_scenes:
                scenes[s].append((current_seg, layout))
        elif line.startswith("人物："):
            cur_chars = split_asset_names(line.removeprefix("人物："))
        elif line.startswith("人物状态："):
            state = line.removeprefix("人物状态：").strip()
            for c in cur_chars:
                characters[c].append((current_seg, state))
        elif line.startswith("道具："):
            cur_props = split_asset_names(line.removeprefix("道具："))
        elif line.startswith("道具外观："):
            appearance = line.removeprefix("道具外观：").strip()
            for p in cur_props:
                if appearance and appearance != "无":
                    props[p].append((current_seg, appearance))
        else:
            shot_match = SHOT_HEADER_RE.match(line)
            if shot_match:
                current_shot = shot_match.group(1)
            elif line.startswith("【极速动势与拆招与肢体表演】：") or line.startswith("【受击反馈与对手反应】："):
                content = line.split("】：", 1)[1].strip()
                if any(kw in content for kw in INTERACTION_KEYWORDS):
                    tag = f"{current_seg} {current_shot}".strip()
                    for s in cur_scenes:
                        scene_interactions[s].append(f"- [{tag}] {content}")

    out: list[str] = [
        f"# 资产交互规格简报（源：{storyboard_path.name}）",
        "",
        "> 本文件由 `scripts/extract_asset_brief.py` 自动提取，供 Stage 4（`asset_card_artist`）出卡前必读。",
        "> 规则：场景卡必须包含下列所有跨段交互支点（座椅/扶手/高台/窄床/舷窗/大屏等），不得画死手持小道具；角色卡必须锁定分镜描述的服装配色与气质反差。",
        "",
        "## 一、 场景交互支点与布局汇总",
        "",
    ]

    for s_name, layouts in scenes.items():
        out.append(f"### 场景：{s_name}")
        seen_layouts: set[str] = set()
        for seg, layout in layouts:
            if layout not in seen_layouts:
                out.append(f"- **布局（{seg}）**：{layout}")
                seen_layouts.add(layout)
        interactions = scene_interactions.get(s_name, [])
        if interactions:
            out.append("- **分镜物理交互线索（场景卡必须提供对应支点）**：")
            out.extend(f"  {item}" for item in interactions[:12])
        out.append("")

    out.extend(["## 二、 角色状态与服装配色锁定", ""])
    for c_name, states in characters.items():
        out.append(f"### 人物：{c_name}")
        seen_states: set[str] = set()
        for seg, state in states:
            if state not in seen_states:
                out.append(f"- **状态/着装（{seg}）**：{state}")
                seen_states.add(state)
        out.append("")

    out.extend(["## 三、 道具与载具外观汇总", ""])
    for p_name, apps in props.items():
        out.append(f"### 道具/载具：{p_name}")
        seen_apps: set[str] = set()
        for seg, app in apps:
            if app not in seen_apps:
                out.append(f"- **外观（{seg}）**：{app}")
                seen_apps.add(app)
        out.append("")

    return "\n".join(out).rstrip() + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description="Extract Stage 4 asset interaction brief from a storyboard.")
    parser.add_argument("storyboard", type=Path, help="Path to finalized episode storyboard markdown")
    parser.add_argument("-o", "--output", type=Path, help="Output brief markdown path")
    args = parser.parse_args()

    brief = extract_brief(args.storyboard)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(brief, encoding="utf-8")
        print(f"Wrote asset brief to {args.output}")
    else:
        print(brief)


if __name__ == "__main__":
    main()
