#!/usr/bin/env python3
"""
通用确定性 AI 视频防雷与卡文一致性校验脚本（validate_ai_pitfalls.py）。

检查范围（对所有剧目通用）：
1. 严禁高危 2D 平面线条/石化龟裂/卡通词/未要求抽帧（允许 3D 实体特效、鱼眼、追光等）
2. 严禁【负面提示】里的粉红大象反向诱发词（如眼周虚线/无语黑线/冷场竖线，及项目自定义词）
3. 严禁同段误叠本名与换装变体卡（除非人物状态明确写明前后半切换/变身/双实体）
4. 严禁卡文冲突（正文出现悬空服装描写词但外层未挂对应换装变体卡，防止视频模型覆写角色服装）
5. 可选项目级扩展配置：`<workspace>/rules_and_guides/ai_pitfalls_rules.json`
   支持按剧目追加：
   - director_protected_vfx_segs: [["第02集.md", "第01段"], ...]
   - baked_wearable_pairs: [["角色·形态", "自带穿戴P卡"], ...]
   - empty_armor_props: ["粗制木板藤蔓甲", ...]
   - strict_variant_suffixes: ["·木甲装", ...]
   - extra_pink_elephant_patterns: ["某角色佩戴眼镜", ...]
   - extra_forbidden_action_patterns: ["推空鼻梁", ...]
   - wearable_min_ep: 1

用法：
  python3 scripts/validate_ai_pitfalls.py 03_分镜成品/第01集.md
  python3 scripts/validate_ai_pitfalls.py 03_分镜成品/第01集.md --workspace /path/to/drama
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys

FORBIDDEN_FLAT_2D_PAT = re.compile(
    r"惊愕虚线|无语黑线|冷场竖线|冷场黑线|冷场微线|无语竖线|头顶黑线雨|眼周[^，。\n]{0,10}(?:虚线|黑线)|抛物虚线|抖动虚线|冷风虚线|"
    r"石化灰白|石化裂纹|石化碎纹|石化咔嚓|石化冷场|石化微效|局部石化|灰白石化|灰白龟裂|"
    r"JoJo|12fps|顿挫抽帧|速度线|漫画小泪花|漫画愤懑蒸气|漫画式挫败|冷汗符号|卡通汗滴"
)

DEFAULT_PINK_ELEPHANT_NEG_PAT = re.compile(r"眼周虚线|无语黑线|冷场竖线")

PROHIBITION_CONTEXT_PAT = re.compile(
    r"(?:严禁|零|无|绝不|剥离|清零|撤除|褪去)[^，。\n]{0,16}(?:2D|漫画|搞笑特效|喜剧特效)"
)

WEARABLE_ACTION_PAT = re.compile(
    r"递|套甲|脱下|换穿|披上|扣面|扣向|扣紧|扣死|扯离|扯走|撕下|摘下|摘掉|摘镜|换戴|交替佩戴|手持|怀抱|捧着|拿起|放下|陈列|挂满|静置桌面"
)

DUAL_FORM_TRANSITION_PAT = re.compile(
    r"前半|后半|初时|初态|形态|换穿|脱下|蜕变|变身|退化|扣面|扯离|真身|替身|假人|现实|游戏|俯瞰|阴影|倒灌|切换|链接眼镜|化身|登入"
)

UNCARDED_CLOTHING_PAT = re.compile(
    r"(?:日常休闲常服|休闲常服|居家常服|居家休闲服|居家睡衣|居家卫衣|清爽(?:浅色)?休闲轻装|休闲轻装|深色现实便装|现实便装|深色便装|浅色便装|休闲便装|粗布便服|日常便服|居家服|休闲装|睡衣|睡袍|常服外套|"
    r"(?:换上|换穿|改穿)(?:一身|一件|一套)?[^，。；！？\n（()）【】]{0,10}(?:T恤|短袖|卫衣|睡衣|便装|便服|常服|休闲|居家|轻装))"
)


def resolve_workspace(explicit_ws: str | None, files: list[str]) -> str:
    if explicit_ws:
        return os.path.abspath(os.path.expanduser(explicit_ws))
    for fp in files or []:
        cand = os.path.abspath(os.path.expanduser(fp))
        if os.path.exists(cand):
            parent = os.path.dirname(cand)
            if os.path.basename(parent) == "03_分镜成品":
                return os.path.dirname(parent)
            if os.path.isdir(os.path.join(parent, "rules_and_guides")):
                return parent
    return os.getcwd()


def load_project_rules(ws: str) -> dict:
    cfg_path = os.path.join(ws, "rules_and_guides", "ai_pitfalls_rules.json")
    if not os.path.isfile(cfg_path):
        return {}
    try:
        with open(cfg_path, encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _ep_num_from_filename(ep: str) -> int:
    m = re.search(r"第(\d+)集", ep)
    return int(m.group(1)) if m else 999


def validate_file(path: str, rules: dict) -> tuple[int, list[str]]:
    ep = os.path.basename(path)
    ep_num = _ep_num_from_filename(ep)
    text = open(path, encoding="utf-8").read()
    errors: list[str] = []
    parts = re.split(r"(?=^## 第)", text, flags=re.M)

    protected_segs = {
        (item[0], item[1])
        for item in (rules.get("director_protected_vfx_segs") or [])
        if isinstance(item, (list, tuple)) and len(item) >= 2
    }
    baked_pairs = [
        (item[0], item[1])
        for item in (rules.get("baked_wearable_pairs") or [])
        if isinstance(item, (list, tuple)) and len(item) >= 2
    ]
    empty_armors = list(rules.get("empty_armor_props") or [])
    strict_suffixes = tuple(rules.get("strict_variant_suffixes") or ())
    wearable_min_ep = int(rules.get("wearable_min_ep", 1))

    extra_neg = [p for p in (rules.get("extra_pink_elephant_patterns") or []) if isinstance(p, str) and p.strip()]
    neg_pat = (
        re.compile(DEFAULT_PINK_ELEPHANT_NEG_PAT.pattern + "|" + "|".join(extra_neg))
        if extra_neg
        else DEFAULT_PINK_ELEPHANT_NEG_PAT
    )
    extra_act = [p for p in (rules.get("extra_forbidden_action_patterns") or []) if isinstance(p, str) and p.strip()]
    extra_act_pat = re.compile("|".join(extra_act)) if extra_act else None

    for part in parts:
        if not part.startswith("## 第"):
            continue
        seg = part.splitlines()[0].strip()
        m_seg = re.search(r"(第\d+段)", seg)
        is_protected = (ep, m_seg.group(1) if m_seg else "") in protected_segs

        if ep_num >= wearable_min_ep:
            outer = part.split("```", 1)[0]
            m_chars = re.search(r"^人物[：:]\s*(.+)$", outer, re.M)
            m_props = re.search(r"^道具[：:]\s*(.+)$", outer, re.M)
            m_state = re.search(r"^人物状态[：:]\s*(.+)$", outer, re.M)
            chars_set = {x.strip() for x in re.split(r"[，,]", m_chars.group(1)) if x.strip()} if m_chars else set()
            props_set = {x.strip() for x in re.split(r"[，,]", m_props.group(1)) if x.strip()} if m_props else set()
            state_txt = m_state.group(1).strip() if m_state else ""
            shots_body = part.split("【镜头脚本序列】", 1)[1] if "【镜头脚本序列】" in part else part
            action_scope = state_txt + "\n" + shots_body

            for var_char, dup_prop in baked_pairs:
                if var_char in chars_set and dup_prop in props_set:
                    if not WEARABLE_ACTION_PAT.search(action_scope):
                        errors.append(
                            f"{path} [{seg}]: 穿戴重复挂卡：`{var_char}` 已自带 `{dup_prop}` 且本段无手持/摘戴动作，请从外层 `道具：` 摘除防浮空穿帮"
                        )

            for armor_prop in empty_armors:
                if armor_prop in props_set:
                    if not WEARABLE_ACTION_PAT.search(action_scope):
                        errors.append(
                            f"{path} [{seg}]: 禁穿着态叠挂空护甲P卡：外层 `道具：` 含 `{armor_prop}` 且本段无递交/穿脱动作，请改用对应换装变体卡并摘除空甲P卡"
                        )

            for c in sorted(chars_set):
                if "·" in c:
                    base = c.split("·", 1)[0].strip()
                    if base in chars_set and not DUAL_FORM_TRANSITION_PAT.search(state_txt):
                        errors.append(
                            f"{path} [{seg}]: 同段疑似误叠本名与换装卡：`{base}` 与 `{c}` 同挂但 `人物状态：` 未写明前后半切换/双实体，请只保留当前形态防分身串图"
                        )
                    if base not in chars_set and strict_suffixes and any(c.endswith(sfx) for sfx in strict_suffixes):
                        in_code = shots_body.split("```", 1)[0]
                        unquoted = re.sub(r"“[^”]*”", "", in_code)
                        unquoted = re.sub(r"^(?:\[镜头|【信息音频】|【负面提示】)[^\n]*$", "", unquoted, flags=re.M)
                        if re.search(rf"{re.escape(base)}(?!·|书房|领地|公会|电脑|家|公寓|出租屋|卧室|矿|楼|手机|群)", unquoted):
                            errors.append(
                                f"{path} [{seg}]: 正文漏写换装全称：外层仅挂 `{c}` 但镜头/说话人仍残留本名 `{base}`，墨鱼丸将漏挂（参考图N），请统一替换为 `{c}`"
                            )

            m_fence_ai = re.search(r"```(?:text)?\n([\s\S]*?)```", part)
            if m_fence_ai:
                p_body = m_fence_ai.group(1)
                p_clean = re.sub(r"^(?:【负面提示】|【信息音频】)[^\n]*$", "", p_body, flags=re.M)
                p_clean = re.sub(r"“[^”]*”", "", p_clean)
                for c in sorted(chars_set, key=len, reverse=True):
                    if "·" in c:
                        p_clean = p_clean.replace(c, "")
                p_clean = re.sub(r"休闲钓椅|休闲躺椅|休闲椅|休闲区|休闲桌|云淡风轻装|轻装上阵", "", p_clean)
                m_uncarded = UNCARDED_CLOTHING_PAT.search(p_clean)
                if m_uncarded:
                    phrase = m_uncarded.group(0)
                    sfx_list = [c.split("·", 1)[1].strip() for c in chars_set if "·" in c]
                    if not any(sfx and (sfx in phrase or phrase in sfx) for sfx in sfx_list):
                        errors.append(
                            f"{path} [{seg}]: 卡文冲突（悬空服装词）：正文含 `{phrase}` 但外层未挂对应换装变体卡，视频模型会覆盖角色卡服装致穿帮——请删去冲突词或建对应变体卡"
                        )

        for line in part.splitlines():
            if line.startswith("【负面提示】"):
                if neg_pat.search(line):
                    errors.append(f"{path} [{seg}]: 【负面提示】含粉红大象反向诱发词 -> {line[-100:]}")
                continue
            if line.startswith("【台词】"):
                if extra_act_pat and "”" in line:
                    tail = line.split("”")[-1]
                    if extra_act_pat.search(tail):
                        errors.append(f"{path} [{seg}]: 台词括号动作提示含高危禁词 -> {tail}")
                continue
            if extra_act_pat and extra_act_pat.search(line):
                errors.append(f"{path} [{seg}]: 含项目自定义高危防雷词 -> {line[:120]}")
            if not is_protected and FORBIDDEN_FLAT_2D_PAT.search(line):
                if not PROHIBITION_CONTEXT_PAT.search(line):
                    errors.append(f"{path} [{seg}]: 含高危 2D 平面线条/卡通词/抽帧描述 -> {line[:120]}")

    return len(errors), errors


def main():
    parser = argparse.ArgumentParser(description="通用确定性 AI 视频防雷与卡文一致性校验脚本")
    parser.add_argument("files", nargs="+", help="待校验分镜 .md 文件路径")
    parser.add_argument("--workspace", default=None, help="项目根目录（省略时自动从分镜路径或当前目录推断）")
    args = parser.parse_args()

    ws = resolve_workspace(args.workspace, args.files)
    rules = load_project_rules(ws)

    total_err = 0
    for p in args.files:
        full = os.path.abspath(p) if (os.path.isabs(p) or os.path.exists(p)) else os.path.join(ws, p)
        cnt, errs = validate_file(full, rules)
        total_err += cnt
        if cnt == 0:
            print(f"✅ AI防雷质检通过: {p} (0 Error)")
        else:
            print(f"❌ AI防雷质检失败: {p} ({cnt} Error)")
            for e in errs[:20]:
                print("  -", e)
    print(f"\nAI防雷质检总计: {total_err} 个错误")
    sys.exit(1 if total_err else 0)


if __name__ == "__main__":
    main()
