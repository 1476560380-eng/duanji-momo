#!/usr/bin/env python3
"""
墨鱼丸下游接入硬契约校验器（上游 Skill 无关 · 纯接口守门员）

设计定位：
- 与具体上游分镜流派（大觉 3.0 / KSR / 潜力 / 未来任意自研 Skill）完全解耦；
- 仅校验下游「墨鱼丸工作台（sync_to_moyuwan.mjs）」与「导演审片台（moyuwan_adapter.mjs）」
  真实依赖的硬接口契约：
  1) 分镜端口（03_分镜成品/*.md）：
     - 段落标题 `## 第X集 · 第XX段（XX秒）`（连续无非法子编号、整数秒）
     - 外框 6 行（场景/场景布局/人物/人物状态/道具/道具外观）全部在首代码块之前
     - `场景：`、`人物：`、`道具：` 三行零禁用字符（无括号/@/反引号）、不塞入无实体画外音轨
     - 存在首个非空 ```text 代码块
     - 逐镜解析行 `[镜头X] X.Xs | 短标题` 可被审片台正则识别，且逐镜秒数之和 == 标题秒数（整数秒）
     - 若使用 `【信息音频】`，须独立成行且格式合法、未粘进 `【台词】：` 说话人栏
  2) 资产图/出卡端口（可选 --assets 04_资产与参考图/出卡结果.md）：
     - 每张资产卡含 `### 编号 · 资产名` + `中文简述：` + 非空 ```text 提示词块
     - 若项目存在账本 `context_and_assets/assets_and_progress.md`，校验出卡名与账本白名单对齐

用法：
  python3 scripts/validate_moyuwan_contract.py 03_分镜成品/第01集.md
  python3 scripts/validate_moyuwan_contract.py 03_分镜成品/第01集.md --assets 04_资产与参考图/出卡结果.md
  python3 scripts/validate_moyuwan_contract.py 03_分镜成品/第01集.md --workspace /path/to/项目目录
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from typing import Optional, Set, Tuple

from info_audio_utils import (
    NON_PHYSICAL_INFO_VOICES,
    match_info_audio_line,
    validate_info_audio_meta,
)

# 与 sync_to_moyuwan.mjs / normalize_headings.mjs / moyuwan_adapter.mjs 保持严格一致
SEG_SPLIT_RE = re.compile(r"(?=^##\s+第\d+集\s*·)", re.MULTILINE)
HEADING_RE = re.compile(r"^##\s+第(\d+)集\s*·\s*第(\d+)段（(\d+(?:\.\d+)?)秒）\s*$")
BAD_SUBSEG_RE = re.compile(r"^##\s+第\d+集\s*·\s*第\d+[-_a-zA-Z]\w*段", re.MULTILINE)
FENCE_RE = re.compile(r"```(?:text)?[ \t]*\r?\n([\s\S]*?)\r?\n```")
# 与 tools/moyuwan_adapter.mjs parseShotsFromContent 对齐（同时兼容 s / 秒）
SHOT_RE = re.compile(
    r"^\[镜头\s*(\d+)\]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)\s*\|\s*([^|\n]+?)(?:\s*\|\s*([^\n]+))?\s*$",
    re.MULTILINE,
)

OUTER_SIX_FIELDS = ("场景", "场景布局", "人物", "人物状态", "道具", "道具外观")
PURE_ASSET_FIELDS = ("场景", "人物", "道具")
FORBIDDEN_ASSET_CHARS = ("（", "）", "(", ")", "@", "`")

# 资产卡解析（与 sync_to_moyuwan.mjs loadAssetCardPrompts 对齐）
CARD_HEADER_RE = re.compile(r"^###\s+(?:([^·\n]+?)\s*·\s*)?(.+?)\s*$", re.MULTILINE)
CARD_DESC_RE = re.compile(r"^[-*]?\s*中文简述[：:]\s*(.+)$", re.MULTILINE)
WHITELIST_RE = re.compile(r"^-\s+\*\*([^·\n*]+?)\s*·\s*([^*]+?)\*\*：", re.MULTILINE)


def _infer_workspace_root(file_path: Path, workspace: Optional[Path]) -> Path:
    if workspace is not None:
        return workspace.resolve()
    for parent in file_path.resolve().parents:
        if (parent / "drama.meta.json").exists() or (
            parent / "context_and_assets" / "assets_and_progress.md"
        ).exists():
            return parent
    return Path(__file__).resolve().parent.parent


def _strip_mj_mode_tag(name: str) -> str:
    s = re.sub(r"【测试版[^】]*】", "", name or "")
    s = re.sub(r"\s*[\[\【]\s*(?:MJ|MG|GPT)(?:\s*[·:：\-]\s*[^\]\】]*)?\s*[\]\】]", "", s, flags=re.I)
    return s.strip()


def _load_whitelist_names(workspace_root: Path) -> Set[str]:
    ledger = workspace_root / "context_and_assets" / "assets_and_progress.md"
    if not ledger.exists():
        return set()
    names: Set[str] = set()
    for _, raw_name in WHITELIST_RE.findall(ledger.read_text(encoding="utf-8")):
        clean = _strip_mj_mode_tag(raw_name.strip())
        if clean:
            names.add(clean)
    return names


def validate_storyboard_contract(md_path: Path) -> Tuple[int, int]:
    if not md_path.exists():
        print(f"❌ 分镜文件不存在: {md_path}")
        return 1, 0

    text = md_path.read_text(encoding="utf-8")
    errors = 0
    warnings = 0

    for bad in BAD_SUBSEG_RE.findall(text):
        print(f"❌ 检测到非法子段号标题（墨鱼丸禁止 03-1 等子编号）: `{bad}`")
        errors += 1

    parts = SEG_SPLIT_RE.split(text)
    seg_blocks = [p for p in parts if re.match(r"^##\s+第\d+集\s*·", p)]
    if not seg_blocks:
        print("❌ 未找到符合墨鱼丸契约的段落标题（需为 `## 第X集 · 第XX段（XX秒）`）")
        return 1, 0

    seen_seg_ids = set()
    seg_durs = []
    total_shots = 0

    for idx, seg_text in enumerate(seg_blocks, start=1):
        first_line = seg_text.splitlines()[0].strip()
        m_head = HEADING_RE.match(first_line)
        if not m_head:
            print(f"❌ [第{idx}段] 标题不符合墨鱼丸标准 `## 第X集 · 第XX段（XX秒）`: `{first_line}`")
            errors += 1
            title = first_line
            title_dur: Optional[float] = None
        else:
            ep_no, seg_no, dur_str = m_head.groups()
            seg_key = (int(ep_no), int(seg_no))
            title = f"第{ep_no}集·第{seg_no}段"
            title_dur = float(dur_str)
            if seg_key in seen_seg_ids:
                print(f"❌ [{title}] 段落编号重复，会导致墨鱼丸覆盖/串段")
                errors += 1
            seen_seg_ids.add(seg_key)
            if abs(title_dur - round(title_dur)) > 1e-6:
                print(f"❌ [{title}] 段落标题时长必须为整数秒（当前 {title_dur}秒）")
                errors += 1

        m_fence = FENCE_RE.search(seg_text)
        if not m_fence:
            print(f"❌ [{title}] 缺少 ```text 提示词代码块（墨鱼丸无法读取正文）")
            errors += 1
            continue

        outer_header = seg_text[: m_fence.start()]
        prompt_block = m_fence.group(1)

        if not prompt_block.strip():
            print(f"❌ [{title}] 首个 ```text 提示词代码块为空")
            errors += 1
            continue

        # 外框 6 行存在性与位置检查（必须在首代码块之前）
        for field in OUTER_SIX_FIELDS:
            m_f = re.search(rf"^{field}：(.+)$", outer_header, re.MULTILINE)
            if not m_f:
                print(f"❌ [{title}] 外框缺少 `{field}：` 行（必须位于 ```text 代码块之前）")
                errors += 1
                continue
            if field in PURE_ASSET_FIELDS:
                val = m_f.group(1).strip()
                for bad_ch in FORBIDDEN_ASSET_CHARS:
                    if bad_ch in val:
                        print(f"❌ [{title}] 外框 `{field}：` 含墨鱼丸禁止字符 `{bad_ch}` -> {val}")
                        errors += 1
                if field == "人物":
                    for item in re.split(r"[，,]", val):
                        item = item.strip()
                        if any(nv in item for nv in NON_PHYSICAL_INFO_VOICES):
                            print(
                                f"❌ [{title}] 外框 `人物：` 严禁写入无实体画外音轨 `{item}`（会导致墨鱼丸建出幽灵角色卡）"
                            )
                            errors += 1

        # 逐镜解析锚点检查（匹配审片台 moyuwan_adapter.mjs 正则）
        shot_matches = SHOT_RE.findall(prompt_block)
        if not shot_matches:
            print(f"❌ [{title}] 首个 ```text 代码块内未解析到 `[镜头X] X.Xs | 标题` 逐镜锚点")
            errors += 1
        else:
            shot_durs = [float(m[1]) for m in shot_matches]
            total_dur = round(sum(shot_durs), 2)
            seg_durs.append(total_dur)
            total_shots += len(shot_durs)
            if abs(total_dur - round(total_dur)) > 1e-6:
                print(f"❌ [{title}] 逐镜累加时长必须为整数秒（当前 {total_dur}秒）")
                errors += 1
            if title_dur is not None and abs(total_dur - title_dur) > 0.05:
                print(f"❌ [{title}] 标题时长({title_dur}秒) != 逐镜真实累加({total_dur}秒)")
                errors += 1

        # 检查【信息音频】元数据独立成行、不粘进【台词】：说话人栏
        for raw_line in prompt_block.splitlines():
            stripped = raw_line.strip()
            if stripped.startswith("【台词】") and "【信息音频" in stripped:
                print(f"❌ [{title}] `【信息音频】` 误粘入 `【台词】：` 行，易被配音念出 -> {stripped[:80]}")
                errors += 1
            payload = match_info_audio_line(stripped)
            if payload is not None:
                for err in validate_info_audio_meta(payload, title):
                    print(err)
                    errors += 1

        # 兼容性提醒：检查负面提示块存在（兼容【负面提示】与 [NEGATIVE]）
        if "【负面提示】" not in prompt_block and "[NEGATIVE]" not in prompt_block:
            print(f"⚠️ [{title}] 未检测到 `【负面提示】` 或 `[NEGATIVE]`（建议补充防字幕水印与畸形）")
            warnings += 1

    print(
        f"✅ 分镜契约核验完毕：{md_path.name} 共 {len(seg_blocks)} 段 / {total_shots} 镜 / "
        f"合计 {round(sum(seg_durs), 2)} 秒（错误 {errors}，警告 {warnings}）"
    )
    return errors, warnings


def validate_assets_contract(assets_path: Path, workspace_root: Path) -> Tuple[int, int]:
    if not assets_path.exists():
        print(f"❌ 资产出卡文件不存在: {assets_path}")
        return 1, 0

    text = assets_path.read_text(encoding="utf-8")
    blocks = [b for b in re.split(r"(?=^###\s+)", text, flags=re.MULTILINE) if b.startswith("### ")]
    if not blocks:
        print(f"❌ 资产出卡文件未找到 `### 编号 · 资产名` 块: {assets_path}")
        return 1, 0

    whitelist = _load_whitelist_names(workspace_root)
    errors = 0
    warnings = 0
    valid_cards = 0

    for blk in blocks:
        m_h = CARD_HEADER_RE.match(blk)
        if not m_h:
            continue
        code = (m_h.group(1) or "").strip()
        raw_name = (m_h.group(2) or "").strip()
        clean_name = _strip_mj_mode_tag(raw_name)
        label = f"{code} · {clean_name}" if code else clean_name

        if not CARD_DESC_RE.search(blk):
            print(f"⚠️ [资产卡 {label}] 缺少 `中文简述：` 行，墨鱼丸资产简介将为空")
            warnings += 1

        fences = [m.group(1).strip() for m in FENCE_RE.finditer(blk) if m.group(1).strip()]
        if not fences:
            print(f"❌ [资产卡 {label}] 缺少非空 ```text 提示词块，sync_to_moyuwan.mjs 无法导入提示词")
            errors += 1
            continue

        if whitelist and clean_name not in whitelist:
            print(
                f"⚠️ [资产卡 {label}] 资产名 `{clean_name}` 未在 `assets_and_progress.md` 白名单中出现，请核对防命名漂移"
            )
            warnings += 1

        valid_cards += 1

    print(
        f"✅ 资产契约核验完毕：{assets_path.name} 共解析 {valid_cards} 张有效资产卡（错误 {errors}，警告 {warnings}）"
    )
    return errors, warnings


def main() -> int:
    ap = argparse.ArgumentParser(
        description="墨鱼丸下游接入硬契约校验器（上游 Skill 无关 · 纯接口守门员）"
    )
    ap.add_argument("storyboard", nargs="?", type=Path, help="分镜文件路径（如 03_分镜成品/第01集.md）")
    ap.add_argument("--assets", type=Path, default=None, help="可选：资产出卡文件路径（如 04_资产与参考图/出卡结果.md）")
    ap.add_argument("--workspace", type=Path, default=None, help="可选：项目工作区根目录")
    args = ap.parse_args()

    if not args.storyboard and not args.assets:
        ap.error("请至少传入分镜文件或 --assets 资产出卡文件")

    total_errors = 0
    total_warnings = 0

    if args.storyboard:
        e, w = validate_storyboard_contract(args.storyboard)
        total_errors += e
        total_warnings += w

    if args.assets:
        ws_root = _infer_workspace_root(args.assets, args.workspace)
        e, w = validate_assets_contract(args.assets, ws_root)
        total_errors += e
        total_warnings += w

    print(f"\n墨鱼丸接入契约总计: {total_errors} 个错误, {total_warnings} 个警告")
    return 1 if total_errors > 0 else 0


if __name__ == "__main__":
    sys.exit(main())
