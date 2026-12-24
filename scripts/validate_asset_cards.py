#!/usr/bin/env python3
"""Asset card hard-quality validator for `04_资产与参考图/出卡结果.md`.

Checks:
1. Sync compatibility with `sync_to_moyuwan.mjs` (`### 编号 · 资产名` + `中文简述：` + ```text block).
2. Exact asset-name whitelist match against `context_and_assets/assets_and_progress.md`.
3. Scene card (`S*`) rules: length <= 1000 chars, required lighting/space keywords, no forbidden spatial terms (`sunken`, `dock`, `one-point perspective`, `front wall` + `back wall`).
4. Character card (`C*`) rules: 16:9 four-panel turnaround keywords and `--ar 16:9`.
5. Prop card (`P*`) rules: `--ar 16:9` and non-empty prompt.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

CARD_HEADER_RE = re.compile(r"^###\s+([^·\n]+?)\s*·\s*(.+?)\s*$", re.MULTILINE)
WHITELIST_RE = re.compile(r"^-\s+\*\*([^·\n*]+?)\s*·\s*([^*]+?)\*\*：", re.MULTILINE)
DESC_RE = re.compile(r"^中文简述：(.+)$", re.MULTILINE)
PROMPT_RE = re.compile(r"```(?:text)?\s*\r?\n([\s\S]*?)\r?\n```")

SCENE_REQUIRED_PHRASES = (
    "volumetric god rays",
    "wide-angle perspective",
    "deep 3d space",
)
SCENE_FORBIDDEN_SPATIAL = (
    r"\bsunken\b",
    r"\bdock\b",
    r"\bone-point perspective\b",
)

# Character cards must remain in a pure non-VFX neutral state.
CHAR_FORBIDDEN_VFX = (
    (r"\bglowing\b", "glowing（发光特效）"),
    (r"\bsigil\b", "sigil（法阵/印记特效）"),
    (r"\bmagic\b", "magic（魔法特效）"),
    (r"\baura\b", "aura（光环特效）"),
    (r"\bparticles?\b", "particle（粒子特效）"),
    (r"\bflames?\b", "flame（火焰特效）"),
    (r"\bfire\b", "fire（火焰特效）"),
    (r"\bhologram\b", "hologram（全息特效）"),
    (r"\bfloating\b", "floating（漂浮物特效）"),
)
CHAR_FORBIDDEN_VFX_ZH = (
    (r"发光特效", "发光特效"),
    (r"能量光环", "能量光环"),
    (r"法阵", "法阵"),
    (r"漂浮粒子", "漂浮粒子"),
    (r"火焰特效", "火焰特效"),
    (r"全息投影", "全息投影"),
)

# Mapping from Chinese interactive fixture keywords in `_asset_brief_*.md`
# to required English or Chinese entity patterns in the corresponding `S*` scene card.
BRIEF_FIXTURE_CHECKS = (
    (r"主持台|台面|长桌|圆桌|茶几|餐桌|书桌", r"\b(desk|table|counter|podium)\b|长桌|书桌|餐桌|茶几|圆桌|主持台|台面", "桌/台面 (desk/table/counter)"),
    (r"沙发", r"\b(sofa|couch)\b|沙发", "沙发 (sofa/couch)"),
    (r"落地窗|花窗|格窗|舷窗", r"\bwindows?\b|落地窗|花窗|格窗|舷窗|玻璃窗", "窗 (window)"),
    (r"扶手椅|高背椅|木椅|座椅", r"\b(chair|armchair|stool|seat)\b|扶手椅|高背椅|木椅|座椅", "椅/座 (chair/seat)"),
    (r"吊灯", r"\b(chandelier|pendant lamp|lantern)\b|吊灯|枝形吊灯", "吊灯 (chandelier/pendant lamp)"),
    (r"幕墙|大屏", r"\b(display wall|screen|monitor)\b|幕墙|大屏|屏幕", "幕墙/大屏 (display wall/screen)"),
    (r"灌木", r"\b(bush|bushes|shrub)\b|灌木", "灌木 (bush/shrub)"),
)


def is_chinese_prompt(prompt: str) -> bool:
    """Return True when the prompt is primarily written in Chinese."""
    return len(re.findall(r"[\u4e00-\u9fff]", prompt)) >= 12


def strip_no_clauses(pos_lower: str) -> str:
    """Remove explicit negative phrases like 'no glowing effects' or '禁止...' before VFX scanning."""
    cleaned = re.sub(r"\bno\s+[a-z0-9-]+(?:\s+[a-z0-9-]+){0,2}", "", pos_lower)
    cleaned = re.sub(r"(?:禁止|不要出现|严禁|无)[^\n。；]*", "", cleaned)
    return cleaned


def load_scene_briefs(brief_dir: Path) -> dict[str, str]:
    """Load `### 场景：<name>` sections from `_asset_brief_*.md`, filtering out cross-cut shots of other scenes."""
    briefs: dict[str, str] = {}
    if not brief_dir.exists():
        return briefs
    for bf in sorted(brief_dir.glob("_asset_brief_*.md")):
        text = bf.read_text(encoding="utf-8")
        scene_section = text.split("\n## 二、")[0]
        parts = re.split(r"(?=^###\s+场景：)", scene_section, flags=re.MULTILINE)
        for part in parts:
            m = re.match(r"^###\s+场景：(.+?)\s*$", part, flags=re.MULTILINE)
            if not m:
                continue
            scene_name = m.group(1).strip()
            kept_lines: list[str] = []
            for line in part.splitlines():
                # Skip shot lines explicitly tagged with a different scene in 【时段｜场景名｜光影】
                tag = re.search(r"【[^】｜]+｜([^】｜]+)｜[^】]+】", line)
                if tag and scene_name not in tag.group(1):
                    continue
                # For dual-scene layout lines separated by '；', keep only clauses mentioning this scene or single-clause lines
                if line.startswith("- **布局") and "；" in line:
                    clauses = [c for c in line.split("；") if scene_name[:4] in c or scene_name[-4:] in c]
                    if clauses:
                        kept_lines.append("；".join(clauses))
                    continue
                kept_lines.append(line)
            briefs[scene_name] = briefs.get(scene_name, "") + "\n" + "\n".join(kept_lines)
    return briefs


def load_whitelist(progress_path: Path) -> set[str]:
    """Load exact asset names from `context_and_assets/assets_and_progress.md`."""
    if not progress_path.exists():
        return set()
    text = progress_path.read_text(encoding="utf-8")
    return {m.group(2).strip() for m in WHITELIST_RE.finditer(text)}


def split_positive_and_negative(prompt: str) -> tuple[str, str]:
    """Split a prompt into positive part and `--no ...` negative part."""
    parts = re.split(r"\s+--no\s+", prompt, maxsplit=1, flags=re.IGNORECASE)
    pos = parts[0]
    neg = parts[1] if len(parts) > 1 else ""
    return pos, neg


def validate_cards(cards_path: Path, whitelist_path: Path | None = None) -> int:
    """Validate all asset cards in `cards_path` and return 0 if valid, 1 otherwise."""
    if not cards_path.exists():
        print(f"❌ 找不到出卡文件: {cards_path}")
        return 1

    text = cards_path.read_text(encoding="utf-8")
    blocks = re.split(r"(?=^###\s+)", text, flags=re.MULTILINE)
    card_blocks = [b for b in blocks if b.lstrip().startswith("### ")]

    if not card_blocks:
        print(f"❌ 未找到任何 `### 编号 · 资产名` 卡片: {cards_path}")
        return 1

    whitelist = load_whitelist(whitelist_path) if whitelist_path else set()
    scene_briefs = load_scene_briefs(whitelist_path.parent) if whitelist_path else {}
    # Collect all base character names (C* without '-') to detect cross-character name leakage in variants
    base_char_names: set[str] = set()
    for blk in card_blocks:
        hm = CARD_HEADER_RE.match(blk.splitlines()[0].strip())
        if hm:
            c_code, c_name = hm.group(1).strip(), hm.group(2).strip()
            if c_code.startswith("C") and "-" not in c_code:
                base_char_names.add(c_name)
    errors = 0
    warnings = 0
    seen_names: set[str] = set()

    for blk in card_blocks:
        first_line = blk.splitlines()[0].strip()
        h = CARD_HEADER_RE.match(first_line)
        if not h:
            print(f"❌ 标题格式不符合 `### 编号 · 资产名`: {first_line}")
            errors += 1
            continue

        code = h.group(1).strip()
        name = h.group(2).strip()
        label = f"{code} · {name}"

        if name in seen_names:
            print(f"❌ 资产名重复: {label}")
            errors += 1
        seen_names.add(name)

        if whitelist and name not in whitelist:
            print(f"❌ [{label}] 不在白名单 `{whitelist_path.name}` 中（严禁改名或加括号）")
            errors += 1

        if not DESC_RE.search(blk):
            print(f"❌ [{label}] 缺少 `中文简述：` 行")
            errors += 1

        named_blocks: list[tuple[str, str]] = []
        last_end = 0
        for m in PROMPT_RE.finditer(blk):
            body = m.group(1).strip()
            between = blk[last_end : m.start()]
            headings = re.findall(r"^####\s*([^\n]+)$", between, flags=re.MULTILINE)
            heading = headings[-1].strip() if headings else ""
            last_end = m.end()
            if body:
                named_blocks.append((heading, body))

        code_blocks = [b for _, b in named_blocks]
        if not code_blocks:
            print(f"❌ [{label}] 缺少 ```text 代码块或提示词为空")
            errors += 1
            continue

        is_mj = bool(
            re.search(r"^(?:[-*]\s*)?(?:生成模式|生成引擎)\s*[：:]\s*(?:MJ|MG)\b", blk, re.MULTILINE | re.IGNORECASE)
            or re.search(r"^####\s*①\s*(?:MJ|MG)\b", blk, re.MULTILINE | re.IGNORECASE)
        )
        direct_prompt = ""
        seed_prompt = ""
        turnaround_prompt = ""
        if is_mj:
            for heading, body in named_blocks:
                if re.search(r"完整|一键|直出|常规|默认|GPT", heading, re.IGNORECASE):
                    if not direct_prompt:
                        direct_prompt = body
                elif re.search(r"①|Seed|抽卡|(?:MJ|MG)\s*(?:Prompt|提示词)", heading, re.IGNORECASE):
                    if not seed_prompt:
                        seed_prompt = body
                elif re.search(r"②|Reference|Turnaround|三转|精修|Final", heading, re.IGNORECASE):
                    if not turnaround_prompt:
                        turnaround_prompt = body
            if len(named_blocks) >= 3:
                if not direct_prompt:
                    direct_prompt = named_blocks[0][1]
                if not seed_prompt:
                    seed_prompt = named_blocks[1][1]
                if not turnaround_prompt:
                    turnaround_prompt = named_blocks[2][1]
            elif len(named_blocks) == 2:
                if not seed_prompt and not turnaround_prompt:
                    if re.search(r"--profile\b", named_blocks[0][1], re.IGNORECASE):
                        seed_prompt = named_blocks[0][1]
                        if re.search(r"Use the attached", named_blocks[1][1], re.IGNORECASE):
                            turnaround_prompt = named_blocks[1][1]
                        else:
                            direct_prompt = named_blocks[1][1]
                    elif re.search(r"--profile\b", named_blocks[1][1], re.IGNORECASE):
                        direct_prompt = named_blocks[0][1]
                        seed_prompt = named_blocks[1][1]
                    else:
                        seed_prompt = named_blocks[0][1]
                        turnaround_prompt = named_blocks[1][1]
            elif len(named_blocks) == 1:
                if re.search(r"--profile\b", named_blocks[0][1], re.IGNORECASE):
                    seed_prompt = named_blocks[0][1]
                else:
                    direct_prompt = named_blocks[0][1]

            if seed_prompt:
                # Validate ① MG Seed Prompt
                if not re.search(r"(?:^|\s)--ar\s+\d+:\d+\b", seed_prompt, re.IGNORECASE):
                    print(f"❌ [{label}] ① MG Seed Prompt 缺少 `--ar` 画幅参数")
                    errors += 1
                if not re.search(r"(?:^|\s)--(?:p|profile)\s+\S+", seed_prompt, re.IGNORECASE):
                    print(f"⚠️ [{label}] ① MG Seed Prompt 建议包含 `--profile` 画风码")
                    warnings += 1
                if re.search(r"(?:^|\s)--(?:v|version)\b", seed_prompt, re.IGNORECASE):
                    print(f"⚠️ [{label}] ① MG Seed Prompt 建议不要写死 `--v` 版本后缀")
                    warnings += 1
                if code.startswith("C"):
                    if "--ar 3:4" not in seed_prompt:
                        print(f"⚠️ [{label}] 角色 ① MG Seed Prompt 固定标准为 `--ar 3:4` 单视图角色设定（三视图放在 GPT 一键直出 / ② Reference-to-Turnaround）")
                        warnings += 1
                    if "character design sheet" in seed_prompt.lower() or "three-view turnaround" in seed_prompt.lower():
                        print(f"⚠️ [{label}] 角色 ① MG Seed Prompt 应为单视图，不应写成三视图（三视图放在 GPT 一键直出 / ② Reference-to-Turnaround）")
                        warnings += 1
                    is_live_action_card = bool(
                        re.search(r"真人质感|真人写实|韩剧高定|live-action\s+(?:film|drama)|k-drama\s+cinema", direct_prompt or turnaround_prompt or "", re.IGNORECASE)
                    )
                    if not is_live_action_card:
                        if not re.search(r"\bdigital\s+painting\b.*\bconcept\s+illustration\b|\bcharacter\s+concept\s+illustration\b", seed_prompt, re.IGNORECASE):
                            print(f"⚠️ [{label}] 非真人画风角色 ① MG Seed Prompt 缺少 `digital painting character concept illustration` 防仿真人锚点，现代日常服极易飘成真人写真")
                            warnings += 1
                        if not re.search(r"--no\s+[^\n]*\bphoto(?:graphy)?\b", seed_prompt, re.IGNORECASE):
                            print(f"⚠️ [{label}] 非真人画风角色 ① MG Seed Prompt 缺少 `--no photo, photography` 防仿真人后缀")
                            warnings += 1
                        if re.search(r"\b(?:film realism|photorealistic|photoreal|ue5 path tracing)\b", seed_prompt, re.IGNORECASE):
                            print(f"⚠️ [{label}] 非真人画风角色 ① MG Seed Prompt 严禁夹带 `film realism / photorealistic / UE5` 等写实词，仅保留 `digital painting character concept illustration` + `--no photo, photography` + `--profile`")
                            warnings += 1
            if direct_prompt and re.search(r"^Use the attached\s+(?:MG|MJ)\b", direct_prompt, re.IGNORECASE):
                print(f"⚠️ [{label}] 完整一键直出提示词不应依赖附件参考图（请移除开头的 `Use the attached ...`）")
                warnings += 1
            prompt = direct_prompt or turnaround_prompt or seed_prompt
        else:
            prompt = code_blocks[0]

        pos, _neg = split_positive_and_negative(prompt)
        pos_lower = pos.lower()
        zh_mode = is_chinese_prompt(prompt)

        if zh_mode:
            if "16:9" not in prompt:
                print(f"❌ [{label}] 纯中文提示词缺少 `16:9` 画幅参数")
                errors += 1
        elif "--ar 16:9" not in prompt:
            print(f"❌ [{label}] 缺少 `--ar 16:9` 画幅参数")
            errors += 1

        if code.startswith("S"):
            if len(prompt) > 1000:
                print(f"❌ [{label}] 场景卡提示词超长（{len(prompt)} > 1000 字符安全线）")
                errors += 1
            if zh_mode:
                if not any(k in prompt for k in ("空镜", "无人", "空无一人")):
                    print(f"⚠️ [{label}] 纯中文场景卡建议注明“空镜/空无一人”防人物混入")
                    warnings += 1
                if not any(k in prompt for k in ("光", "窗光", "柔光", "布光")):
                    print(f"❌ [{label}] 纯中文场景卡缺少光线/布光描述")
                    errors += 1
            else:
                for phrase in SCENE_REQUIRED_PHRASES:
                    if phrase not in prompt.lower():
                        print(f"❌ [{label}] 场景卡缺少必含光影/空间词: `{phrase}`")
                        errors += 1
            for pat in SCENE_FORBIDDEN_SPATIAL:
                if re.search(pat, pos_lower):
                    print(f"❌ [{label}] 场景卡命中空间禁用词 `{pat}`")
                    errors += 1
            if "front wall" in pos_lower and "back wall" in pos_lower:
                print(f"❌ [{label}] 场景卡同时出现 `front wall` 与 `back wall`")
                errors += 1
            if name in scene_briefs:
                brief_text = scene_briefs[name]
                for zh_pat, entity_pat, desc in BRIEF_FIXTURE_CHECKS:
                    if re.search(zh_pat, brief_text) and not re.search(entity_pat, pos_lower):
                        print(f"❌ [{label}] 分镜交互简报提及「{desc}」，但场景卡提示词中缺失对应实体词")
                        errors += 1

        elif code.startswith("C"):
            if "-" in code and "·" in name:
                owner_name, variant_suffix = name.split("·", 1)
                owner_name = owner_name.strip()
                for other_char in sorted(base_char_names):
                    if other_char != owner_name and len(other_char) >= 2 and other_char in variant_suffix:
                        print(
                            f"❌ [{label}] 变体名夹带其他角色名「{other_char}」，易引发资产串位/串脸（请改为纯服饰特征名）"
                        )
                        errors += 1
            if zh_mode:
                for kw in ("正视图", "侧视图", "后视图"):
                    if kw not in pos:
                        print(f"⚠️ [{label}] 纯中文角色卡建议包含三视图关键词 `{kw}`")
                        warnings += 1
            else:
                has_sheet = any(k in pos_lower for k in ("four-panel", "character design sheet", "three-view turnaround"))
                has_views = ("front view" in pos_lower and "back view" in pos_lower) or (
                    "front" in pos_lower and "side" in pos_lower and "back" in pos_lower
                )
                if not has_sheet:
                    print(f"⚠️ [{label}] 角色卡建议包含设定图版式词 `character design sheet` / `three-view turnaround` / `four-panel`")
                    warnings += 1
                if not has_views:
                    print(f"⚠️ [{label}] 角色卡建议包含正/侧/背三视图关键词 `(front, side, back)`")
                    warnings += 1
            cleaned_pos = strip_no_clauses(pos_lower)
            for pat, desc in CHAR_FORBIDDEN_VFX:
                if re.search(pat, cleaned_pos):
                    print(f"❌ [{label}] 角色基准卡严禁自带特效，检测到 `{desc}`（请移至分镜锚定特效）")
                    errors += 1
            for pat, desc in CHAR_FORBIDDEN_VFX_ZH:
                if re.search(pat, cleaned_pos):
                    print(f"❌ [{label}] 角色基准卡严禁自带特效，检测到 `{desc}`（请移至分镜锚定特效）")
                    errors += 1
            if not zh_mode:
                if re.search(r"\b(?:film realism|natural skin texture|realistic skin texture|refined skin texture|rugged skin texture)\b", pos_lower):
                    print(f"⚠️ [{label}] 角色三视图包含真人实拍触发词（`film realism` / `skin texture`），画境/GPT 直出极易变真人照")
                    warnings += 1
                if "office worker" in pos_lower and "clean studio lighting" in pos_lower and "not a real photo" not in pos_lower:
                    print(f"⚠️ [{label}] 现代职场服角色三视图含 `office worker` + `Clean studio lighting`，未加防真人媒介锚易变男装电商模特照")
                    warnings += 1

        elif code.startswith("P"):
            pass

    print(
        f"✅ 出卡质检完成：共检查 {len(card_blocks)} 张卡，"
        f"{errors} 个错误，{warnings} 个警告。"
    )
    return 1 if errors > 0 else 0


def _infer_workspace_root(cards_file: Path, default_root: Path) -> Path:
    resolved = cards_file.resolve()
    for parent in resolved.parents:
        if (parent / "context_and_assets" / "assets_and_progress.md").exists():
            return parent
    return default_root


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description="Validate asset cards in 出卡结果.md")
    parser.add_argument(
        "cards_file",
        nargs="?",
        type=Path,
        default=None,
        help="Path to 出卡结果.md",
    )
    parser.add_argument(
        "--workspace",
        type=Path,
        default=None,
        help="目标剧目工作区根目录（不传时按 cards_file 自动向上推断）",
    )
    parser.add_argument(
        "--whitelist",
        type=Path,
        default=None,
        help="Path to assets_and_progress.md",
    )
    args = parser.parse_args()

    ws_root = args.workspace.resolve() if args.workspace else repo_root
    cards_file = args.cards_file if args.cards_file else ws_root / "04_资产与参考图" / "出卡结果.md"
    if args.workspace is None and args.cards_file is not None:
        ws_root = _infer_workspace_root(cards_file, repo_root)
    whitelist = args.whitelist if args.whitelist else ws_root / "context_and_assets" / "assets_and_progress.md"
    return validate_cards(cards_file, whitelist)


if __name__ == "__main__":
    sys.exit(main())
