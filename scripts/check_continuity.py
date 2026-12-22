#!/usr/bin/env python3
"""
跨集因果、台词 1:1、时钟单调性与账本同步校验脚本（Step 4 防呆闸门）：
用法：
  python3 scripts/check_continuity.py                              # 扫描当前仓库全库
  python3 scripts/check_continuity.py 19 22                        # 扫描第 19~22 集
  python3 scripts/check_continuity.py --workspace /path/to/剧目    # 扫描指定独立工作区
  python3 scripts/check_continuity.py --workspace /path/to/剧目 1 3
"""

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from info_audio_utils import match_info_audio_line, parse_info_audio_meta

DEFAULT_ROOT = Path(__file__).resolve().parent.parent

CN_DIGITS = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}


def cn_to_int(s: str) -> Optional[int]:
    s = s.strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    if s == "十":
        return 10
    if "十" in s:
        parts = s.split("十", 1)
        tens = CN_DIGITS.get(parts[0], 1) if parts[0] else 1
        ones = CN_DIGITS.get(parts[1], 0) if parts[1] else 0
        return tens * 10 + ones
    if len(s) == 2 and all(c in CN_DIGITS for c in s):
        return CN_DIGITS[s[0]] * 10 + CN_DIGITS[s[1]]
    if s in CN_DIGITS:
        return CN_DIGITS[s]
    return None


def parse_clock(text: str) -> Optional[Tuple[int, int, str]]:
    """返回 (day_offset_hint, minutes_0_1440, raw_str)，仅在能明确解析几点几分时返回。"""
    m = re.search(
        r"(次日|翌日|第二天|第一夜|次夜|凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|日落|夜间|深夜|入夜)?"
        r"(次日|翌日|第二天|凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|日落|夜间|深夜)?\s*"
        r"([零〇一二两三四五六七八九十\d]{1,3})[点时](?:([零〇一二两三四五六七八九十\d]{1,3})分?|半|整)?",
        text,
    )
    if not m:
        return None
    p1, p2, h_raw, m_raw = m.groups()
    period = (p1 or "") + (p2 or "")
    hour = cn_to_int(h_raw)
    if hour is None:
        return None
    if "半" in m.group(0) and m_raw is None:
        minute = 30
    elif m_raw:
        minute = cn_to_int(m_raw) or 0
    else:
        minute = 0

    if any(k in period for k in ("午后", "下午", "傍晚", "黄昏", "日落")) and 1 <= hour <= 11:
        hour += 12
    elif any(k in period for k in ("夜间", "深夜", "入夜")) and 1 <= hour <= 11 and hour >= 6:
        hour += 12
    elif "中午" in period and 1 <= hour <= 6:
        hour += 12

    day_hint = 1 if any(k in period for k in ("次日", "翌日", "第二天", "次夜")) else 0
    return day_hint, hour * 60 + minute, m.group(0).strip()


def extract_sb_dialogues(sb_text: str) -> List[str]:
    lines = []
    for l in sb_text.splitlines():
        if "【台词】：" in l and "无对白" not in l:
            m = re.search(r"【台词】：([^（\n]+)", l)
            if m:
                lines.append(m.group(1).strip())
    return lines


def extract_script_dialogues(sc_text: str) -> List[str]:
    if "## 四、" not in sc_text:
        return []
    sec4 = sc_text.split("## 四、", 1)[1]
    if "## 五、" in sec4:
        sec4 = sec4.split("## 五、", 1)[0]
    lines = []
    for l in sec4.splitlines():
        m = re.match(r"^([^\s（：]+)(?:（[^）]*）)?：\s*「([^」]+)」", l.strip())
        if m:
            lines.append(f"{m.group(1)}：“{m.group(2)}”")
    return lines


def extract_info_audio_records(text: str) -> List[Dict[str, str]]:
    """Extract ordered `【信息音频】` metadata records from a script or storyboard."""
    records: List[Dict[str, str]] = []
    for raw in text.splitlines():
        payload = match_info_audio_line(raw)
        if payload is not None:
            records.append(parse_info_audio_meta(payload))
    return records


def normalize_dialogue_line(line: str) -> str:
    """规范化说话人基础名（去掉 `·形态后缀`）并去除英文数字两侧多余空格以便比对真实台词差异。"""
    if "：“" in line:
        spk, body = line.split("：“", 1)
        spk = spk.split("·", 1)[0].strip()
        body = re.sub(r"\s+", "", body)
        return f"{spk}：“{body}"
    return re.sub(r"\s+", "", line)


def main() -> int:
    parser = argparse.ArgumentParser(description="跨集因果、台词 1:1、时钟单调性与账本同步校验")
    parser.add_argument(
        "--workspace",
        type=Path,
        default=DEFAULT_ROOT,
        help="目标剧目工作区根目录（默认当前 duanji-momo 仓库根目录）",
    )
    parser.add_argument("episodes", nargs="*", type=int, help="可选：单集号，或 起 止 集号")
    args = parser.parse_args()

    root = args.workspace.resolve()
    script_dir = root / "02_拆段大纲"
    sb_dir = root / "03_分镜成品"
    json_path = root / "context_and_assets" / "assets_and_progress.json"
    md_path = root / "context_and_assets" / "assets_and_progress.md"

    if not sb_dir.exists():
        print(f"❌ 找不到分镜目录: {sb_dir}")
        return 1

    ep_files = sorted(sb_dir.glob("第*集.md"))
    eps = []
    for p in ep_files:
        m = re.match(r"第(\d+)集\.md", p.name)
        if m:
            eps.append(int(m.group(1)))

    if len(args.episodes) >= 2:
        lo, hi = args.episodes[0], args.episodes[1]
        eps = [e for e in eps if lo <= e <= hi]
    elif len(args.episodes) == 1:
        target = args.episodes[0]
        eps = [e for e in eps if e == target]

    json_data = json.loads(json_path.read_text(encoding="utf-8")) if json_path.exists() else {}
    json_segs = json_data.get("current_progress", {}).get("completed_segments", [])
    md_text = md_path.read_text(encoding="utf-8") if md_path.exists() else ""

    errors = 0
    warnings = 0
    prev_ep_end: Optional[Tuple[int, str, Optional[Tuple[int, int, str]]]] = None
    prev_appts: List[Tuple[int, str]] = []

    for ep in eps:
        sb_path = sb_dir / f"第{ep:02d}集.md"
        sc_path = script_dir / f"第{ep:02d}集_分集剧本.md"
        sb_text = sb_path.read_text(encoding="utf-8")
        segs = re.split(r"\n(?=## 第\d+集)", sb_text)
        seg_blocks = segs[1:]

        # 1. 台词 1:1 校验（忽略形态后缀与英文空格差异；并保留断行合并兼容提示）
        if sc_path.exists():
            sc_text = sc_path.read_text(encoding="utf-8")
            sc_lines = [normalize_dialogue_line(x) for x in extract_script_dialogues(sc_text)]
            sb_lines = [normalize_dialogue_line(x) for x in extract_sb_dialogues(sb_text)]
            if sc_lines != sb_lines:
                sc_joined = "".join(re.sub(r'^[^：]+：“|”$', "", x) for x in sc_lines)
                sb_joined = "".join(re.sub(r'^[^：]+：“|”$', "", x) for x in sb_lines)
                if sc_joined == sb_joined:
                    print(f"ℹ️ [第{ep:02d}集] 台词总字面完全一致，仅分镜拆/并句数不同（剧本{len(sc_lines)}句 vs 分镜{len(sb_lines)}句）")
                else:
                    print(f"❌ [第{ep:02d}集] 剧本({len(sc_lines)}句) vs 分镜({len(sb_lines)}句) 台词有实质差异！")
                    for idx in range(max(len(sc_lines), len(sb_lines))):
                        a = sc_lines[idx] if idx < len(sc_lines) else "<缺失>"
                        b = sb_lines[idx] if idx < len(sb_lines) else "<缺失>"
                        if a != b:
                            print(f"   首个差异 #{idx+1}: 剧本=[{a}] vs 分镜=[{b}]")
                            break
                    errors += 1
            sc_info = extract_info_audio_records(sc_text)
            sb_info = extract_info_audio_records(sb_text)
            if len(sb_info) < len(sc_info):
                print(
                    f"❌ [第{ep:02d}集] 剧本含 {len(sc_info)} 条 `【信息音频】`，但分镜仅保留 {len(sb_info)} 条，请勿漏配屏幕信息音轨"
                )
                errors += 1
            elif len(sc_info) > 0 and len(sc_info) == len(sb_info):
                for idx, (sc_rec, sb_rec) in enumerate(zip(sc_info, sb_info), 1):
                    if sc_rec.get("layer") != sb_rec.get("layer") or sc_rec.get("scope") != sb_rec.get("scope"):
                        print(
                            f"❌ [第{ep:02d}集] 第 {idx} 条 `【信息音频】` 层级/可闻范围与剧本不一致："
                            f"剧本=({sc_rec.get('layer')}/{sc_rec.get('scope')}) vs "
                            f"分镜=({sb_rec.get('layer')}/{sb_rec.get('scope')})"
                        )
                        errors += 1

        # 2. JSON completed_segments 与 MD 摘要同步校验
        expected_json_segs = [f"EP{ep:02d}-{i:02d}" for i in range(1, len(seg_blocks) + 1)]
        actual_json_segs = [s for s in json_segs if s.startswith(f"EP{ep:02d}-")]
        if json_segs and ep in json_data.get("current_progress", {}).get("completed_episodes", []):
            if actual_json_segs != expected_json_segs:
                print(f"❌ [第{ep:02d}集] JSON completed_segments({len(actual_json_segs)}段) != 分镜实际({len(expected_json_segs)}段)")
                errors += 1

        total_shots = sum(len(re.findall(r"\[镜头\s*\d+\]\s*[\d.]+s", s)) for s in seg_blocks)
        total_secs = round(sum(float(x) for s in seg_blocks for x in re.findall(r"\[镜头\s*\d+\]\s*([\d.]+)s", s)))
        m_md = re.search(rf"第\s*{ep}\s*集（(?:第\s*\d+～\d+\s*段[，,]?\s*共\s*|\d+\s*段\s*)(\d+)\s*镜[，,]?\s*(\d+)\s*秒", md_text)
        if m_md:
            md_shots, md_secs = int(m_md.group(1)), int(m_md.group(2))
            if md_shots != total_shots or md_secs != total_secs:
                print(f"⚠️ [第{ep:02d}集] assets_and_progress.md 记录({md_shots}镜/{md_secs}秒) != 分镜实际({total_shots}镜/{total_secs}秒)")
                warnings += 1

        # 3. 跨集时钟锚点 & 同框接缝检查（默认全查相邻集时钟，去除窄关键词盲区）
        seg_clocks: List[Tuple[int, str, Optional[Tuple[int, int, str]], Optional[Tuple[int, int, str]]]] = []
        for idx, blk in enumerate(seg_blocks, 1):
            m_t = re.search(r"【统一时间与光影锚点】\n([^\n]+)", blk)
            full_anchor = m_t.group(1).strip() if m_t else ""
            raw_anchor = full_anchor.split("|")[0].strip()
            parts = [p for p in re.split(r"→|切换至", full_anchor) if p.strip()]
            parsed = [parse_clock(p) for p in parts]
            parsed = [c for c in parsed if c is not None]
            s_clk = parsed[0] if parsed else None
            e_clk = parsed[-1] if parsed else None
            seg_clocks.append((idx, raw_anchor, s_clk, e_clk))

        first_seg_raw = seg_clocks[0][1] if seg_clocks else ""
        first_seg_clk = seg_clocks[0][2] if seg_clocks else None
        last_seg_raw = seg_clocks[-1][1] if seg_clocks else ""
        last_seg_clk = seg_clocks[-1][3] if seg_clocks else None

        if prev_ep_end is not None:
            p_ep, p_raw, p_clk = prev_ep_end
            m_hand = re.search(r"←承上[^\n]+", seg_blocks[0]) if seg_blocks else None
            hand_txt = m_hand.group(0) if m_hand else ""
            # 仅当显式跨天/进出副本/演播室实况直切时豁免时钟顺行检查，其余一律强制校验
            is_explicit_jump = any(
                k in first_seg_raw
                for k in ("次日", "翌日", "第二天", "次晨", "跳切", "实况直播", "中转站")
            ) or ("副本" in first_seg_raw and "副本" not in p_raw and "第一夜" not in first_seg_raw)
            if p_clk and first_seg_clk and not is_explicit_jump:
                _, p_min, _ = p_clk
                c_day, c_min, _ = first_seg_clk
                if "第一夜" in first_seg_raw and "次夜" in p_raw and "副本" not in first_seg_raw:
                    print(f"❌ [第{p_ep:02d}→{ep:02d}集] 夜次称谓倒退：`{p_raw}` → `{first_seg_raw}`")
                    errors += 1
                elif c_day == 0 and c_min < p_min and not (p_min >= 22 * 60 and c_min <= 4 * 60):
                    print(f"❌ [第{p_ep:02d}→{ep:02d}集] 跨集时钟倒流：`{p_raw}` → `{first_seg_raw}`")
                    errors += 1
                elif any(k in hand_txt for k in ("无缝承接", "同帧")) and abs(c_min - p_min) >= 30 and "次" not in first_seg_raw and "夕阳" not in first_seg_raw:
                    print(f"⚠️ [第{p_ep:02d}→{ep:02d}集] 同帧咬合时段差 ≥30 分钟：`{p_raw}` → `{first_seg_raw}`")
                    warnings += 1
            elif p_clk and not first_seg_clk and not is_explicit_jump:
                # 捕获类似 第17集末「凌晨一时十六分」→ 第18集首「傍晚铅灰转入夜深蓝」的昼夜回拨
                _, p_min, _ = p_clk
                if p_min <= 5 * 60 and any(k in first_seg_raw for k in ("傍晚", "黄昏", "午后", "下午")):
                    print(f"❌ [第{p_ep:02d}→{ep:02d}集] 跨集昼夜回拨：`{p_raw}` → `{first_seg_raw}`")
                    errors += 1

        # 4. 关键时间约定关键词提取（防明天中午 vs 明天下午打架）
        appts = re.findall(r"(明天[中下早晚]午[一二两三四五六七八九十\d]*点?|明午[一二两三四五六七八九十\d]*点?|明下午[一二两三四五六七八九十\d]*点?)", sb_text)
        if appts and prev_appts:
            cur_set = set(appts)
            prev_set = set(a for _, a in prev_appts)
            if any("中午" in x or "明午" in x for x in prev_set) and any("下午" in x for x in cur_set):
                print(f"⚠️ [第{ep-1:02d}→{ep:02d}集] 约定时间口径冲突：上集={sorted(prev_set)} vs 本集={sorted(cur_set)}")
                warnings += 1
        prev_appts = [(ep, a) for a in appts]
        prev_ep_end = (ep, last_seg_raw, last_seg_clk)

    print(f"\n跨集连贯性核验完成（覆盖 {len(eps)} 集）: {errors} 个错误, {warnings} 个警告")
    return 1 if errors > 0 else 0


if __name__ == "__main__":
    sys.exit(main())
