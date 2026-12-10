#!/usr/bin/env python3
"""
分镜硬质检脚本（适配：外框6行外置 + 六维单镜脚本 + 双端安全红线）：
1. 检查段落标题是否符合 `## 第X集 · 第XX段（XX秒）`
2. 检查外框 `场景/人物/道具` 三行是否在 ```text 之前、无括号、无 @、无反引号
3. 检查每段是否有至少 1 个 ```text 代码块，且包含【负面提示】
4. 解析 `[镜头X] X.Xs` 逐镜累加秒数，核验是否在 15~45 整数秒区间且与标题/表头一致
5. 检查【出场角色与音色锚点】是否误写屏幕方位词（【画面前景/深处/左侧/右侧】）
6. 检查是否误用相对运动禁词（向前冲/向后退/面朝前方/面朝后方/面对面冲去）
7. 检查是否命中双端内容安全红线词（自杀/老子/他妈/光屁股/遛鸟/吃小孩/流血/炸药等）
"""

import re
import sys
from pathlib import Path

FORBIDDEN_REL_WORDS = ["向前冲", "向后退", "面朝前方", "面朝后方", "面对面冲去"]
FORBIDDEN_SAFETY_WORDS = [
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
    "旁白",
]
VOICE_ANCHOR_POS_WORDS = ["【画面前景】", "【画面深处】", "【画面左侧】", "【画面右侧】"]
FORBIDDEN_DRAFT_LEFTOVERS = ["改为", "不对，", "让我们", "总长不变"]
SILENT_TOKENS = {"无对白", "（无对白）", "(无对白)", "无"}
HEADING_RE = re.compile(r"^##\s+第(\d+)集\s*·\s*第(\d+)段（(\d+(?:\.\d+)?)秒）\s*$")
SHOT_RE = re.compile(r"^\[镜头\s*(\d+)\]\s*(\d+(?:\.\d+)?)s\s*\|", re.MULTILINE)


def validate_file(md_path: Path) -> int:
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()

    seg_indices = [i for i, ln in enumerate(lines) if ln.startswith("## 第")]
    if not seg_indices:
        print(f"❌ 未找到任何 `## 第X集 · 第XX段（XX秒）` 段落标题: {md_path}")
        return 1

    errors = 0
    warnings = 0
    seg_durs = []

    for idx, start in enumerate(seg_indices):
        end = seg_indices[idx + 1] if idx + 1 < len(seg_indices) else len(lines)
        seg_lines = []
        for ln in lines[start:end]:
            if ln.startswith("## ") and ln != lines[start]:
                break
            seg_lines.append(ln)
        seg_text = "\n".join(seg_lines)
        title = seg_lines[0].strip()

        m_h = HEADING_RE.match(title)
        if not m_h:
            print(f"❌ 标题格式不合规: {title}")
            errors += 1
            title_dur = None
        else:
            title_dur = float(m_h.group(3))

        m_fence = re.search(r"```(?:text)?\s*\n([\s\S]*?)\n```", seg_text)
        if not m_fence:
            print(f"❌ [{title}] 缺少 ```text 提示词代码块")
            errors += 1
            continue

        outer_header = seg_text[: m_fence.start()]
        prompt_block = m_fence.group(1)

        if "【负面提示】" not in prompt_block:
            print(f"❌ [{title}] 第一个代码块未包含【负面提示】")
            errors += 1

        scene_val = ""
        for field in ("场景", "人物", "道具"):
            m_f = re.search(rf"^{field}：(.+)$", outer_header, re.MULTILINE)
            if not m_f:
                print(f"❌ [{title}] 代码块外缺少 `{field}：` 行（墨鱼丸资产识别必需）")
                errors += 1
                continue
            val = m_f.group(1).strip()
            if field == "场景":
                scene_val = val
            for bad_ch in ("（", "）", "(", ")", "@", "`"):
                if bad_ch in val:
                    print(f"❌ [{title}] `{field}：` 行包含禁止字符 `{bad_ch}` -> {val}")
                    errors += 1

        # Check voice anchor block does not contain screen-coordinate words
        m_voice = re.search(
            r"【出场角色与音色锚点】\n([\s\S]*?)(?=\n【|\n\[镜头)", prompt_block
        )
        if m_voice:
            voice_sec = m_voice.group(1)
            for pos_w in VOICE_ANCHOR_POS_WORDS:
                if pos_w in voice_sec:
                    print(
                        f"⚠️ [{title}] `【出场角色与音色锚点】` 含屏幕方位词 `{pos_w}`，建议下放至具体镜头"
                    )
                    warnings += 1

        shot_matches = SHOT_RE.findall(prompt_block)
        shot_durs = [float(d) for _, d in shot_matches]

        # 非阻塞净语速与站桩念稿哨兵：
        # 1) 单镜净语速 > 6.5 字/秒（扣除 0.6s 起收口气口）给 Warning
        # 2) 无对白单镜 > 4.5s 给 Warning（兼容“无对白”与“（无对白）”）
        # 3) 同一角色连续 >= 3 镜且累计 > 10.0s 无打断说话给站桩 Warning
        shot_blocks = re.findall(
            r"\[镜头(\d+)\]\s*(\d+(?:\.\d+)?)s[^\n]*\n([\s\S]*?)(?=\n\[镜头\d+\]|\n【负面提示】|\Z)",
            prompt_block,
        )
        streak_speaker = None
        streak_cnt = 0
        streak_dur = 0.0
        streak_warned = False

        def flush_streak() -> None:
            nonlocal warnings, streak_speaker, streak_cnt, streak_dur, streak_warned
            if streak_speaker and streak_cnt >= 3 and streak_dur > 10.0 and not streak_warned:
                print(
                    f"⚠️ [{title}] 疑似站桩念稿：`{streak_speaker}` 连续 {streak_cnt} 镜（{streak_dur:.1f}s）无反应镜/换人打断，建议拆镜或补听者反应"
                )
                warnings += 1
            streak_speaker = None
            streak_cnt = 0
            streak_dur = 0.0
            streak_warned = False

        for s_no, s_dur_str, s_body in shot_blocks:
            s_dur = float(s_dur_str)
            m_d = re.search(r"【台词】：([^\n]+)", s_body)
            dia_val = m_d.group(1).strip() if m_d else ""
            is_silent = (not dia_val) or (dia_val in SILENT_TOKENS)
            if is_silent:
                flush_streak()
                if s_dur > 4.5:
                    print(
                        f"⚠️ [{title} 镜{s_no}] 无对白单镜时长 {s_dur}s > 4.5s，请确认是否节奏偏慢或发呆"
                    )
                    warnings += 1
            else:
                m_spk = re.match(r"^([^：“\":]+)[：:]", dia_val)
                spk = m_spk.group(1).strip() if m_spk else "__unknown__"
                if spk == streak_speaker:
                    streak_cnt += 1
                    streak_dur += s_dur
                else:
                    flush_streak()
                    streak_speaker = spk
                    streak_cnt = 1
                    streak_dur = s_dur

                spoken_part = re.split(r"[（(]语速[：:]", dia_val, maxsplit=1)[0]
                quotes = re.findall(r"“([^”]+)”", spoken_part)
                if quotes and s_dur > 0.6:
                    cjk_cnt = sum(
                        len(re.findall(r"[\u4e00-\u9fff0-9A-Za-z]", q)) for q in quotes
                    )
                    rate = cjk_cnt / (s_dur - 0.6)
                    if rate > 6.5:
                        print(
                            f"⚠️ [{title} 镜{s_no}] 净语速 {rate:.1f}字/秒（{cjk_cnt}字/{s_dur}s）偏快，请确认能否念完或有无硬缩词"
                        )
                        warnings += 1
        flush_streak()

        if not shot_durs:
            print(f"❌ [{title}] 未解析到 `[镜头X] X.Xs | ...` 镜头行")
            errors += 1
        else:
            total_dur = round(sum(shot_durs), 2)
            seg_durs.append(total_dur)
            if not (15.0 <= total_dur <= 45.0):
                print(f"❌ [{title}] 真实累加时长 {total_dur}秒 超出 15~45秒 区间")
                errors += 1
            if total_dur > 30.0 and ("，" in scene_val or "," in scene_val):
                print(
                    f"⚠️ [{title}] 时长 {total_dur}秒 > 30秒 且包含多场景（{scene_val}），建议拆回 ≤30秒 或改跨段单场景互切防漂移"
                )
                warnings += 1
            if abs(total_dur - round(total_dur)) > 1e-6:
                print(f"❌ [{title}] 整段总时长必须为整数秒（当前 {total_dur}秒）")
                errors += 1
            if title_dur is not None and abs(total_dur - title_dur) > 0.05:
                print(f"❌ [{title}] 标题时长 {title_dur}秒 != 真实累加 {total_dur}秒")
                errors += 1

            m_hdr = re.search(r"【总时长】(\d+(?:\.\d+)?)秒（共(\d+)镜", prompt_block)
            if m_hdr:
                hdr_dur = float(m_hdr.group(1))
                hdr_cnt = int(m_hdr.group(2))
                if abs(hdr_dur - total_dur) > 0.05 or hdr_cnt != len(shot_durs):
                    print(
                        f"❌ [{title}] 表头标注({hdr_dur}秒/共{hdr_cnt}镜) != 实际({total_dur}秒/共{len(shot_durs)}镜)"
                    )
                    errors += 1

        for w in FORBIDDEN_REL_WORDS:
            if w in prompt_block:
                print(f"⚠️ [{title}] 检测到相对运动禁词 `{w}`，建议改用屏幕绝对坐标系")
                warnings += 1

        for sw in FORBIDDEN_SAFETY_WORDS:
            if sw in prompt_block or sw in outer_header:
                print(f"❌ [{title}] 触发双端内容安全红线词 `{sw}`，请按安全转译法则替换")
                errors += 1

        for dw in FORBIDDEN_DRAFT_LEFTOVERS:
            if dw in prompt_block:
                print(f"❌ [{title}] 检测到子代理思考草稿残留词 `{dw}`，请清理干净")
                errors += 1

        # 统计本段局部视觉特效条数（只打印透明提示，不强行硬加、不卡死）
        fx_lines = re.findall(r"【锚定特效与碰撞】：([^\n]+)", prompt_block)
        fx_count = sum(
            1 for fx in fx_lines if fx.strip() and fx.strip() != "无特效与碰撞"
        )
        if fx_count == 0:
            print(
                f"⚠️ [{title}] 本段局部视觉特效为 0 处（若为有意留白可忽略，若为喜剧/爆点段请确认是否漏加）"
            )
            warnings += 1
        elif fx_count > 4:
            print(
                f"⚠️ [{title}] 本段局部视觉特效达 {fx_count} 处（超出 1～4 处均衡建议，请确认是否过度堆砌）"
            )
            warnings += 1

        print(
            f"✅ [{title}] 核验完成: {len(shot_durs)} 镜, 真实累加 {round(sum(shot_durs), 2)} 秒, 局部特效 {fx_count} 处"
        )

    if seg_durs:
        dist = " / ".join(f"{int(d) if d.is_integer() else d}s" for d in seg_durs)
        total_ep = round(sum(seg_durs), 2)
        print(
            f"\n整集时长分布: 共 {len(seg_durs)} 段, 合计 {int(total_ep) if total_ep.is_integer() else total_ep}秒 ({dist})"
        )
    print(f"质检汇总: {errors} 个错误, {warnings} 个警告")
    return 1 if errors > 0 else 0


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("用法: python3 validate_storyboard.py <分镜文件.md>")
        sys.exit(2)
    sys.exit(validate_file(Path(sys.argv[1])))
