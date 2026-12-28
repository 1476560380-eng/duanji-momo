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

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Optional, Set, Tuple

from info_audio_utils import (
    INFO_AUDIO_MAX_CHARS,
    NON_PHYSICAL_INFO_VOICES,
    find_forbidden_silent_screen,
    parse_info_audio_meta,
    validate_info_audio_meta,
)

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
]
VOICE_ANCHOR_POS_WORDS = ["【画面前景】", "【画面深处】", "【画面左侧】", "【画面右侧】"]
FORBIDDEN_DRAFT_LEFTOVERS = ["改为", "不对，", "让我们", "总长不变"]
SILENT_TOKENS = {"无对白", "（无对白）", "(无对白)", "无"}
HEADING_RE = re.compile(r"^##\s+第(\d+)集\s*·\s*第(\d+)段（(\d+(?:\.\d+)?)秒）\s*$")
SHOT_RE = re.compile(r"^\[镜头\s*(\d+)\]\s*(\d+(?:\.\d+)?)s\s*\|", re.MULTILINE)
VAGUE_DIALOGUE_CHECKS = (
    (re.compile(r"(?=.*(?<!其)他(?!们|人))(?=.*她(?!们))"), "单句同时含『他』与『她』双第三人称代词，盲听易歧义，请用姓名/称谓消歧"),
    (re.compile(r"(?:这东西|那东西|这玩意|那玩意)"), "含模糊指代词，建议直呼具体道具/怪物/实体名以保证盲听可读"),
)


def _infer_workspace_root(md_path: Path, workspace: Optional[Path] = None) -> Path:
    if workspace is not None:
        return workspace.resolve()
    for parent in md_path.resolve().parents:
        if (parent / "context_and_assets" / "assets_and_progress.json").exists():
            return parent
    return Path(__file__).resolve().parent.parent


def _load_character_card_descriptions(workspace_root: Path) -> dict:
    """从工作区出卡结果与资产总表加载角色卡服装/外观描述，用于「卡文一致 · 禁悬空服装词」校验。"""
    descs: dict = {}
    card_md = workspace_root / "04_资产与参考图" / "出卡结果.md"
    if card_md.exists():
        try:
            text = card_md.read_text(encoding="utf-8")
            for blk in re.split(r"(?=^###\s+)", text, flags=re.M):
                m = re.match(r"^###\s+(?:[A-Za-z]+\d+\s*·\s*)?(.+?)\s*$", blk, re.M)
                if not m:
                    continue
                name = re.sub(r"\s*[\[【][^\]】]*[\]】]", "", m.group(1)).strip()
                if name:
                    descs[name] = (descs.get(name, "") + "\n" + blk[:1600]).strip()
        except Exception:
            pass
    ledger_md = workspace_root / "context_and_assets" / "assets_and_progress.md"
    if ledger_md.exists():
        try:
            text = ledger_md.read_text(encoding="utf-8")
            for line in text.splitlines():
                m = re.match(r"^-\s*\*\*([^*]+?)\*\*[：:](.+)$", line.strip())
                if m:
                    name = re.sub(r"^[A-Za-z]+\d+\s*·\s*", "", m.group(1)).strip()
                    descs[name] = (descs.get(name, "") + "\n" + m.group(2)).strip()
        except Exception:
            pass
    return descs


UNCARDED_GENERIC_OUTFIT_RE = re.compile(
    r"(?:日常休闲常服|休闲常服|居家常服|居家休闲服|居家睡衣|居家卫衣|"
    r"清爽(?:浅色)?休闲轻装|休闲轻装|现实常服|深色现实便装|现实便装|"
    r"深色便装|浅色便装|休闲便装|粗布便服|日常便服|居家服|休闲装|睡衣|睡袍|常服外套)"
)
FREE_WEAR_GARMENT_RE = re.compile(
    r"(换上|换穿|改穿|身穿|身着|穿着)(?:一身|一件|一套|那件|这件)?[^，。；！？\n（()）【】]{0,10}"
    r"(T恤|短袖|卫衣|睡衣|睡袍|便装|便服|常服|休闲服|休闲装|居家服|牛仔裤|牛仔外套|运动服|运动装|轻装|夹克|毛衣)"
)
FORCE_SWAP_OUTFIT_RE = re.compile(
    r"(换上|换穿|改穿)(?:一身|一件|一套|那件|这件)?[^，。；！？\n（()）【】]{0,10}"
    r"(风衣|西装|衬衫|长袍|黑袍|白袍|大衣|外套|长裙|短裙|制服|旗袍|礼服|战甲|铠甲|皮甲|木甲|钢甲|轻甲|重甲)"
)
NON_CLOTHING_EXEMPT_RE = re.compile(
    r"休闲钓椅|休闲躺椅|休闲椅|休闲区|休闲桌|休闲座椅|云淡风轻装|轻装上阵|轻装简行"
)
PROHIBIT_BEFORE_RE = re.compile(r"(?:严禁|禁止|不得|绝不|告别|彻底告别|褪去|脱掉)[^，。\n]{0,8}$")


def find_uncarded_clothing_conflicts(
    raw_text: str,
    outer_chars: list,
    card_descs: dict,
    is_prompt: bool = True,
) -> list:
    """检查分镜正文/状态中与已绑角色卡打架的「悬空服装词」。返回 [(phrase, reason), ...]"""
    if not raw_text:
        return []
    text = raw_text
    if is_prompt:
        text = re.sub(r"^(?:【负面提示】|【信息音频】|【画面风格】|【相机 / 镜头参数】|【光影与材质】|【画质与色调】|【声画与硬性禁令】)[^\n]*$", "", text, flags=re.M)
        text = re.sub(r"“[^”]*”", "", text)
    # 先剥离已合法挂载的变体全名（如 方泽·现实常服、陈烨·海岛轻装）及非服装家具/成语
    for c in sorted(outer_chars, key=len, reverse=True):
        if "·" in c:
            text = text.replace(c, "")
    text = NON_CLOTHING_EXEMPT_RE.sub("", text)

    # 汇总当前段已挂载角色卡的真实服装描述
    mounted_descs_joined = "\n".join(card_descs.get(c, "") for c in outer_chars if c in card_descs)
    mounted_variant_descs = "\n".join(card_descs.get(c, "") for c in outer_chars if "·" in c and c in card_descs)
    mounted_variant_suffixes = [c.split("·", 1)[1].strip() for c in outer_chars if "·" in c]

    raw_hits = []

    for m in FREE_WEAR_GARMENT_RE.finditer(text):
        full = m.group(0)
        verb, garment = m.group(1), m.group(2)
        before = text[max(0, m.start() - 12) : m.start()]
        if PROHIBIT_BEFORE_RE.search(before):
            continue
        is_swap = verb in ("换上", "换穿", "改穿")
        if any(sfx and garment in sfx for sfx in mounted_variant_suffixes) and not is_swap:
            continue
        if is_swap and (any(sfx and garment in sfx for sfx in mounted_variant_suffixes) or (mounted_variant_descs and garment in mounted_variant_descs)):
            continue
        if not is_swap and mounted_descs_joined and garment in mounted_descs_joined:
            continue
        raw_hits.append((m.start(), m.end(), full, f"提示词「{full}」与已绑角色卡服装不符（无对应变体卡）"))

    for m in UNCARDED_GENERIC_OUTFIT_RE.finditer(text):
        phrase = m.group(0)
        before = text[max(0, m.start() - 12) : m.start()]
        if PROHIBIT_BEFORE_RE.search(before):
            continue
        if any(sfx and (sfx in phrase or phrase in sfx) for sfx in mounted_variant_suffixes):
            continue
        # 避免与已被 FREE_WEAR_GARMENT_RE 覆盖的同一区间重复报错
        if any(s <= m.start() and m.end() <= e for s, e, _, _ in raw_hits):
            continue
        raw_hits.append((m.start(), m.end(), phrase, "悬空泛称服装词无对应变体卡，视频模型会强行覆盖角色卡原服装"))

    for m in FORCE_SWAP_OUTFIT_RE.finditer(text):
        full = m.group(0)
        garment = m.group(2)
        before = text[max(0, m.start() - 12) : m.start()]
        if PROHIBIT_BEFORE_RE.search(before):
            continue
        if any(sfx and garment in sfx for sfx in mounted_variant_suffixes):
            continue
        if garment.endswith("甲") and any(re.search(r"甲$|铠$|战衣$", sfx) for sfx in mounted_variant_suffixes):
            continue
        if mounted_variant_descs and garment in mounted_variant_descs:
            continue
        if any(s <= m.start() and m.end() <= e for s, e, _, _ in raw_hits):
            continue
        raw_hits.append((m.start(), m.end(), full, f"显式换装指令「{full}」未挂载对应换装变体卡"))

    hits = []
    seen = set()
    for _, _, phrase, reason in sorted(raw_hits, key=lambda x: x[0]):
        if phrase not in seen:
            seen.add(phrase)
            hits.append((phrase, reason))
    return hits


def _load_base_character_names(workspace_root: Path) -> Set[str]:
    ledger = workspace_root / "context_and_assets" / "assets_and_progress.json"
    if not ledger.exists():
        return set()
    try:
        data = json.loads(ledger.read_text(encoding="utf-8"))
        names = set()
        for entry in data.get("active_characters", []):
            name = re.sub(r"^[A-Za-z]+\d+\s*[·\-:]\s*", "", entry.strip())
            base = name.split("·", 1)[0].strip()
            if len(base) >= 2:
                names.add(base)
        return names
    except Exception:
        return set()


def _parse_clock_anchor(anchor_line: str) -> Optional[Tuple[int, int, str]]:
    cn = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}

    def cn2i(s: str) -> Optional[int]:
        s = s.strip()
        if not s:
            return None
        if s.isdigit():
            return int(s)
        if s == "十":
            return 10
        if "十" in s:
            p = s.split("十", 1)
            return (cn.get(p[0], 1) if p[0] else 1) * 10 + (cn.get(p[1], 0) if p[1] else 0)
        if len(s) == 2 and all(c in cn for c in s):
            return cn[s[0]] * 10 + cn[s[1]]
        return cn.get(s)

    m = re.search(
        r"(次日|翌日|第二天|第一夜|次夜|凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|日落|夜间|深夜|入夜)?"
        r"(次日|翌日|第二天|凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|日落|夜间|深夜)?\s*"
        r"([零〇一二两三四五六七八九十\d]{1,3})[点时](?:([零〇一二两三四五六七八九十\d]{1,3})分?|半|整)?",
        anchor_line,
    )
    if not m:
        return None
    p1, p2, h_raw, m_raw = m.groups()
    period = (p1 or "") + (p2 or "")
    hour = cn2i(h_raw)
    if hour is None:
        return None
    if "半" in m.group(0) and m_raw is None:
        minute = 30
    elif m_raw:
        minute = cn2i(m_raw) or 0
    else:
        minute = 0
    if any(k in period for k in ("午后", "下午", "傍晚", "黄昏", "日落")) and 1 <= hour <= 11:
        hour += 12
    elif any(k in period for k in ("夜间", "深夜", "入夜")) and 6 <= hour <= 11:
        hour += 12
    elif "中午" in period and 1 <= hour <= 6:
        hour += 12
    day_hint = 1 if any(k in period for k in ("次日", "翌日", "第二天", "次夜")) else 0
    return day_hint, hour * 60 + minute, m.group(0).strip()


def _extract_start_end_clocks(anchor_line: str) -> Tuple[Optional[Tuple[int, int, str]], Optional[Tuple[int, int, str]]]:
    """若锚点行含 `→` / `切换至` 跨时段表达，分别解析起点与终点时钟，防单段跨夜触发误报。"""
    parts = re.split(r"→|切换至", anchor_line)
    parsed = [_parse_clock_anchor(p) for p in parts]
    parsed = [c for c in parsed if c is not None]
    if not parsed:
        return None, None
    return parsed[0], parsed[-1]


def validate_file(md_path: Path, workspace: Optional[Path] = None) -> int:
    text = md_path.read_text(encoding="utf-8")
    lines = text.splitlines()
    ws_root = _infer_workspace_root(md_path, workspace)
    base_char_names = _load_base_character_names(ws_root)
    card_descs = _load_character_card_descriptions(ws_root)

    seg_indices = [i for i, ln in enumerate(lines) if ln.startswith("## 第")]
    if not seg_indices:
        print(f"❌ 未找到任何 `## 第X集 · 第XX段（XX秒）` 段落标题: {md_path}")
        return 1

    errors = 0
    warnings = 0
    seg_durs = []
    prev_clk: Optional[Tuple[int, int, str]] = None
    prev_raw_anchor = ""

    # 校验整集顶行标题 `全集 X 段 · Y 镜 · Z 秒`
    total_shots_actual = 0
    m_ep_hdr = re.search(r"^#\s+第\s*\d+\s*集[^\n]*?(?:全集\s*(\d+)\s*段\s*·\s*)?(\d+)\s*镜\s*·\s*(\d+(?:\.\d+)?)\s*秒", lines[0] if lines else "")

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
            if field == "人物" and base_char_names:
                for item in re.split(r"[，,]", val):
                    item = item.strip()
                    if "·" in item:
                        owner, suffix = item.split("·", 1)
                        owner = owner.strip()
                        for other in base_char_names:
                            if other != owner and other in suffix:
                                print(
                                    f"❌ [{title}] 变体名跨角色污染：`{item}` 后缀含其他角色名 `{other}`，请去掉该角色名（如改纯服装描述）"
                                )
                                errors += 1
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
            # 闪回/画外防实体幻觉检查：若音色锚点标明某人“仅闪回/不在现场/非实体”，人物状态栏必须同步写明“闪回/不在”
            m_state_line = re.search(r"^人物状态：(.+)$", outer_header, re.MULTILINE)
            state_val = m_state_line.group(1) if m_state_line else ""
            for vline in voice_sec.splitlines():
                m_vc = re.match(r"^-\s*([^（(：:]+)[（(：:]", vline.strip())
                if m_vc and any(k in vline for k in ("闪回", "无实体", "不在现场")) and not any(v in vline for v in NON_PHYSICAL_INFO_VOICES):
                    cname = m_vc.group(1).strip()
                    if cname in outer_header and not any(k in state_val for k in ("闪回", "不在", "非在场")):
                        print(
                            f"⚠️ [{title}] 闪回防幻觉：`{cname}` 标为仅闪回/不在现场，但 `人物状态：` 未注明 `闪回/不在`，生视频易误画在场"
                        )
                        warnings += 1

        # 外框人物出镜反查：禁止把本段镜头中未点名出镜的角色塞进 `人物：`（防墨鱼丸/即梦串脸崩图）
        m_char_outer = re.search(r"^人物：(.+)$", outer_header, re.MULTILINE)
        m_prop_outer = re.search(r"^道具：(.+)$", outer_header, re.MULTILINE)
        m_state_outer = re.search(r"^人物状态：(.+)$", outer_header, re.MULTILINE)
        shots_only_text = prompt_block.split("【镜头脚本序列】", 1)[1] if "【镜头脚本序列】" in prompt_block else prompt_block
        if m_char_outer:
            outer_chars = [x.strip() for x in re.split(r"[，,]", m_char_outer.group(1)) if x.strip() and x.strip() != "无"]
            outer_chars_set = set(outer_chars)
            state_text_outer = m_state_outer.group(1) if m_state_outer else ""
            for item in outer_chars:
                base = item.split("·", 1)[0].strip()
                in_shots = (item in shots_only_text) or (base in shots_only_text) or (len(base) > 4 and base[-2:] in shots_only_text)
                if not in_shots:
                    print(
                        f"⚠️ [{title}] 外框 `人物：` 含未在镜头脚本出镜的角色 `{item}`，请核实并移出外框防生视频串脸"
                    )
                    warnings += 1
                # 通用防分身检查：同段同时挂载本名与换装变体，但人物状态未写明前后半切换/双实体
                if "·" in item and base in outer_chars_set:
                    if not re.search(r"前半|后半|初时|初态|形态|换穿|脱下|蜕变|变身|退化|扣面|扯离|真身|替身|假人|现实|游戏|俯瞰|阴影|倒灌|切换|链接眼镜|化身|登入", state_text_outer):
                        print(
                            f"⚠️ [{title}] 外框 `人物：` 同时挂载本名 `{base}` 与变体 `{item}`，但 `人物状态：` 未注明切换/双实体，易导致分身或串图"
                        )
                        warnings += 1
                # 通用防漏挂参考图检查：纯换装变体段（未挂本名），正文镜头/说话人不应残留裸本名
                if "·" in item and base not in outer_chars_set and re.search(r"甲$|战衣$|铠$|常服$|礼服$|西装$|校服$|轻装$|装$|袍$|服$|睡衣$", item):
                    unquoted_shots = re.sub(r"“[^”]*”", "", shots_only_text)
                    unquoted_shots = re.sub(r"^(?:\[镜头|【信息音频】|【负面提示】)[^\n]*$", "", unquoted_shots, flags=re.M)
                    if re.search(rf"{re.escape(base)}(?!·|书房|领地|公会|的|电脑|家|公寓|出租屋|卧室|矿|楼|手机|群|之)", unquoted_shots):
                        print(
                            f"⚠️ [{title}] 外框仅挂换装变体 `{item}`，但镜头正文/说话人残留本名 `{base}`，墨鱼丸可能漏挂（参考图N），请统一写全称 `{item}`"
                        )
                        warnings += 1
            # 卡文一致 · 悬空服装词硬门禁（扫整块 prompt_block，含光影锚点与全部镜头，防 6-3 类穿帮）
            for phrase, reason in find_uncarded_clothing_conflicts(
                prompt_block, outer_chars, card_descs, is_prompt=True
            ):
                print(
                    f"❌ [{title}] 卡文冲突·悬空服装词 `{phrase}`（{reason}）——请二选一：① 删去冲突词对齐原角色卡；② 建对应换装变体卡并在外框 `人物：` 挂载"
                )
                errors += 1
            for phrase, reason in find_uncarded_clothing_conflicts(
                state_text_outer, outer_chars, card_descs, is_prompt=False
            ):
                print(
                    f"⚠️ [{title}] 段首 `人物状态：` 含悬空服装词 `{phrase}`（{reason}），建议同步清除或对齐变体卡，避免后续改稿污染正文"
                )
                warnings += 1
            # 通用防空甲叠挂检查：已有护甲变体却同时挂空护甲 P 卡（且无手持/递交/穿脱动作）
            if m_prop_outer and any("·" in c and re.search(r"甲$|战衣$|铠$", c) for c in outer_chars):
                outer_props = [x.strip() for x in re.split(r"[，,]", m_prop_outer.group(1)) if x.strip() and x.strip() != "无"]
                action_text = state_text_outer + "\n" + shots_only_text
                for p_item in outer_props:
                    if re.search(r"(?:木|皮|钢|铁|战|重|轻|铠|盔)甲$", p_item) and not re.search(
                        r"递|套甲|脱下|换穿|披上|手持|捧|摆|陈列|挂满|拿下|放下", action_text
                    ):
                        print(
                            f"⚠️ [{title}] 外框已挂护甲变体卡，又同时挂空护甲道具 `{p_item}`（且无递交/穿脱动作），易导致叠穿，建议摘除空甲道具"
                        )
                        warnings += 1

        # 时钟锚点段内顺行检查（兼容 `→ / 切换至` 跨时段与午后→零点跨夜）
        single_anchor_clk: Optional[Tuple[int, int, str]] = None
        m_anchor = re.search(r"【统一时间与光影锚点】\n([^\n]+)", prompt_block)
        if m_anchor:
            full_anchor = m_anchor.group(1).strip()
            raw_anchor = full_anchor.split("|")[0].strip()
            start_clk, end_clk = _extract_start_end_clocks(full_anchor)
            if (
                start_clk
                and end_clk
                and start_clk[1] == end_clk[1]
                and not any(k in full_anchor for k in ("→", "切换至", "前半", "后半", "转入", "至"))
            ):
                single_anchor_clk = start_clk
            if start_clk and prev_clk and "实况直播" not in raw_anchor and "实况直播" not in prev_raw_anchor:
                p_day, p_min, _ = prev_clk
                c_day, c_min, c_txt = start_clk
                # 若本段显式声明 次日/翌日/第二天，视为在上一日基础上 +1；否则顺承上一日
                eff_c_day = (p_day + 1) if any(k in c_txt for k in ("次日", "翌日", "第二天")) else max(c_day, p_day)
                is_midnight_roll = (c_min <= 4 * 60) and (p_min >= 12 * 60) and any(k in c_txt for k in ("夜", "零点", "凌晨"))
                if not is_midnight_roll and eff_c_day == p_day and c_min < p_min and "副本" not in raw_anchor:
                    print(f"⚠️ [{title}] 本集内时间锚点疑似倒流：`{prev_raw_anchor}` → `{raw_anchor}`")
                    warnings += 1
            if end_clk and "实况直播" not in raw_anchor:
                e_day, e_min, e_txt = end_clk
                if prev_clk and any(k in e_txt for k in ("次日", "翌日", "第二天")):
                    next_day = prev_clk[0] + 1
                else:
                    next_day = max(e_day, prev_clk[0]) if prev_clk else e_day
                if prev_clk and (e_min <= 4 * 60) and (prev_clk[1] >= 12 * 60) and any(k in e_txt for k in ("夜", "零点", "凌晨")):
                    next_day += 1
                prev_clk = (next_day, e_min, e_txt)
                prev_raw_anchor = raw_anchor

        shot_matches = SHOT_RE.findall(prompt_block)
        shot_durs = [float(d) for _, d in shot_matches]

        # 非阻塞净语速、单镜上限与站桩念稿哨兵（只卡绝对客观红线，不按动作字数设死框）：
        # 1) 单镜净语速 > 6.0 字/秒（扣除 0.6s 起收口气口）给 Warning（防长句吞尾字）
        # 2) 含对白单镜 > 4.8s 给 Warning（防 AI 单镜脸部漂移，建议按气口拆 2 镜）
        # 3) 无对白单镜 > 4.5s 给 Warning（兼容“无对白”与“（无对白）”）
        # 4) 同一角色连续 >= 3 镜且累计 > 13.5s 无打断说话给站桩 Warning
        shot_blocks = re.findall(
            r"\[镜头(\d+)\]\s*(\d+(?:\.\d+)?)s([^\n]*)\n([\s\S]*?)(?=\n\[镜头\d+\]|\n【负面提示】|\Z)",
            prompt_block,
        )
        streak_speaker = None
        streak_cnt = 0
        streak_dur = 0.0
        streak_warned = False

        def flush_streak() -> None:
            nonlocal warnings, streak_speaker, streak_cnt, streak_dur, streak_warned
            if streak_speaker and streak_cnt >= 3 and streak_dur > 13.5 and not streak_warned:
                print(
                    f"⚠️ [{title}] 疑似站桩念稿：`{streak_speaker}` 连续 {streak_cnt} 镜（{streak_dur:.1f}s）无反应镜/换人打断，建议拆镜或补听者反应"
                )
                warnings += 1
            streak_speaker = None
            streak_cnt = 0
            streak_dur = 0.0
            streak_warned = False

        for s_no, s_dur_str, s_hdr, s_body in shot_blocks:
            s_dur = float(s_dur_str)
            if single_anchor_clk:
                m_st = re.search(r"【极速动势与拆招与肢体表演】：【([^｜|】]+)", s_body)
                if m_st:
                    st_txt = m_st.group(1).strip()
                    if not any(k in st_txt for k in ("→", "切换至", "实况", "演播", "闪回")):
                        st_clk = _parse_clock_anchor(st_txt)
                        if st_clk and st_clk[1] != single_anchor_clk[1]:
                            print(
                                f"❌ [{title} 镜{s_no}] 镜内时钟 `{st_clk[2]}` 与段首锚点 `{single_anchor_clk[2]}` 不一致，请同步修正"
                            )
                            errors += 1
            m_info = re.search(r"【信息音频】：([^\n]+)", s_body)
            info_meta = None
            if m_info:
                info_payload = m_info.group(1).strip()
                for err in validate_info_audio_meta(info_payload, f"{title} 镜{s_no}"):
                    print(err)
                    errors += 1
                info_meta = parse_info_audio_meta(info_payload)

            m_d = re.search(r"【台词】：([^\n]+)", s_body)
            dia_val = m_d.group(1).strip() if m_d else ""
            is_silent = (not dia_val) or (dia_val in SILENT_TOKENS)
            if info_meta is not None and is_silent:
                print(f"❌ [{title} 镜{s_no}] 含 `【信息音频】` 的镜头禁止标注为无对白")
                errors += 1
            if is_silent:
                flush_streak()
                if s_dur > 4.5:
                    print(
                        f"⚠️ [{title} 镜{s_no}] 无对白单镜时长 {s_dur}s > 4.5s，请确认是否节奏偏慢或发呆"
                    )
                    warnings += 1
                else:
                    # 按内容定秒：无对白瞬间特写/近景防注水（豁免大场面/升格/环绕/穿越等）
                    wide_or_slow = any(
                        k in (s_hdr + s_body[:100])
                        for k in ("大远景", "远景", "全景", "航拍", "升格", "长镜", "拉升", "环绕", "穿越", "流光", "破土", "砸立")
                    )
                    is_tight = any(k in s_hdr for k in ("特写", "近景", "反打"))
                    if is_tight and not wide_or_slow and s_dur > 2.2:
                        print(
                            f"⚠️ [{title} 镜{s_no}] 无对白瞬间动作/特写镜时长 {s_dur}s > 2.2s（建议 1.0~1.8s，防节奏发呆）"
                        )
                        warnings += 1
                m_act = re.search(r"【极速动势与拆招与肢体表演】：([^\n]+)", s_body)
                if m_act:
                    act_txt = m_act.group(1)
                    if re.search(
                        r"(?:大字标题|标题[：:]|系统提示|公告|新帖|弹窗|面板|屏幕)[^。\n]{0,18}[《「][^》」]{4,}[》」]",
                        act_txt,
                    ):
                        print(
                            f"⚠️ [{title} 镜{s_no}] 画面含关键屏幕标题/提示文字但为无对白且缺【信息音频】，若AI生图乱码将导致关键信息哑火，建议补极短界面信息音轨或角色低念兜底"
                        )
                        warnings += 1
            else:
                if info_meta is None and s_dur > 4.8:
                    print(
                        f"⚠️ [{title} 镜{s_no}] 含对白单镜时长 {s_dur}s > 4.8s（防即梦单镜脸部漂移，建议按自然气口拆成 2 镜）"
                    )
                    warnings += 1
                m_spk = re.match(r"^([^：“\":]+)[：:]", dia_val)
                spk = m_spk.group(1).strip() if m_spk else "__unknown__"
                if info_meta is not None:
                    exp_spk = info_meta.get("speaker", "")
                    if exp_spk and spk != exp_spk:
                        print(
                            f"❌ [{title} 镜{s_no}] `【信息音频】` 发声主体为 `{exp_spk}`，但 `【台词】` 说话人为 `{spk}`"
                        )
                        errors += 1
                    flush_streak()
                elif spk == streak_speaker:
                    streak_cnt += 1
                    streak_dur += s_dur
                else:
                    flush_streak()
                    streak_speaker = spk
                    streak_cnt = 1
                    streak_dur = s_dur

                spoken_part = re.split(r"[（(]语速[：:]", dia_val, maxsplit=1)[0]
                quotes = re.findall(r"“([^”]+)”", spoken_part)
                if quotes:
                    cjk_cnt = sum(
                        len(re.findall(r"[\u4e00-\u9fff0-9A-Za-z]", q)) for q in quotes
                    )
                    if info_meta is not None:
                        if cjk_cnt > INFO_AUDIO_MAX_CHARS:
                            print(
                                f"❌ [{title} 镜{s_no}] `【信息音频】` 字数 {cjk_cnt} 字 > {INFO_AUDIO_MAX_CHARS} 字硬上限，请按信息项/标点拆分"
                            )
                            errors += 1
                        info_rate = cjk_cnt / max(s_dur, 0.5)
                        if info_rate > 5.0:
                            print(
                                f"⚠️ [{title} 镜{s_no}] `【信息音频】` 语速 {info_rate:.1f}字/秒（{cjk_cnt}字/{s_dur}s）偏快（建议 3.5~4.5 字/秒保证清晰可听）"
                            )
                            warnings += 1
                        elif cjk_cnt >= 4 and s_dur > 3.0 and info_rate < 2.2:
                            print(
                                f"⚠️ [{title} 镜{s_no}] `【信息音频】` 语速 {info_rate:.1f}字/秒（{cjk_cnt}字/{s_dur}s）偏拖（建议压紧至 3.5~4.5 字/秒）"
                            )
                            warnings += 1
                    elif s_dur > 0.6:
                        rate = cjk_cnt / (s_dur - 0.6)
                        if rate > 6.0:
                            print(
                                f"⚠️ [{title} 镜{s_no}] 净语速 {rate:.1f}字/秒（{cjk_cnt}字/{s_dur}s）偏快（>6.0字/秒），请拉长镜长或按气口拆镜防吞字"
                            )
                            warnings += 1
                        else:
                            # 按字数定秒上限：防短句过度拉长注水（含慢语速/停顿合理豁免 +0.6s）
                            slow_exempt = 0.6 if any(
                                k in dia_val
                                for k in ("……", "——", "缓慢", "低沉", "阴森", "悲壮", "迟疑", "哽咽", "极缓", "停顿", "森然", "悠长")
                            ) else 0.0
                            if 1 <= cjk_cnt <= 5 and s_dur > 2.4 + slow_exempt:
                                print(
                                    f"⚠️ [{title} 镜{s_no}] 短句爆点（{cjk_cnt}字）给了 {s_dur}s 偏拖（建议 1.4~2.2s）"
                                )
                                warnings += 1
                            elif 6 <= cjk_cnt <= 11 and s_dur > 3.2 + slow_exempt:
                                print(
                                    f"⚠️ [{title} 镜{s_no}] 短句台词（{cjk_cnt}字）给了 {s_dur}s 偏拖（建议 2.0~3.0s）"
                                )
                                warnings += 1
                            elif 12 <= cjk_cnt <= 16 and s_dur > 3.8 + slow_exempt:
                                print(
                                    f"⚠️ [{title} 镜{s_no}] 常规台词（{cjk_cnt}字）给了 {s_dur}s 偏拖（建议 2.8~3.4s）"
                                )
                                warnings += 1
                    spoken_joined = "".join(quotes)
                    for pat, reason in VAGUE_DIALOGUE_CHECKS:
                        if pat.search(spoken_joined):
                            print(
                                f"⚠️ [{title} 镜{s_no}] 台词盲听指代风险（{reason}）-> {spoken_part.strip()}"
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
            multi_limit = 32.0 if any(k in scene_val for k in ("演播室", "直播间")) else 30.0
            if total_dur > multi_limit and ("，" in scene_val or "," in scene_val):
                print(
                    f"⚠️ [{title}] 时长 {total_dur}秒 > {int(multi_limit)}秒 且包含多场景（{scene_val}），建议拆回 ≤{int(multi_limit)}秒 或改跨段单场景互切防漂移"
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

            # 秒数三合一 + 防偷懒质量锚点存在性硬校验：【时长核算计算器】 + 【本段节奏设计原因】
            if "【时长核算计算器】" not in seg_text:
                print(f"❌ [{title}] 缺少防偷懒锚点 `【时长核算计算器】`，请补全逐镜累加核验算式")
                errors += 1
            m_calc_dur = re.search(r"时长区间核验[：:]\s*(\d+(?:\.\d+)?)\s*秒", seg_text)
            if m_calc_dur and abs(float(m_calc_dur.group(1)) - total_dur) > 0.05:
                print(
                    f"❌ [{title}] 计算器核验时长({m_calc_dur.group(1)}秒) != 真实累加({total_dur}秒)"
                )
                errors += 1
            m_calc_cnt = re.search(r"总镜数核验[：:].*?共\s*(\d+)\s*镜", seg_text)
            if m_calc_cnt and int(m_calc_cnt.group(1)) != len(shot_durs):
                print(
                    f"❌ [{title}] 计算器总镜数({m_calc_cnt.group(1)}镜) != 实际({len(shot_durs)}镜)"
                )
                errors += 1
            m_note = re.search(r"(?:\*\*)?【本段节奏设计原因】(?:\*\*)?[：:]?([^\n]+)", seg_text)
            if not m_note:
                print(f"❌ [{title}] 缺少防偷懒锚点 `**【本段节奏设计原因】**`，单遍直出严禁省略导演设计分析")
                errors += 1
            else:
                note_body = m_note.group(1).strip()
                if len(re.sub(r"\s+", "", note_body)) < 25:
                    print(f"⚠️ [{title}] 【本段节奏设计原因】偏短（<25字），请勿敷衍一句话，需说明节奏切分与情绪衔接构思")
                    warnings += 1
                m_note_dur = re.search(
                    r"(?:控在|压在|锁死在|全长|扩至|缩至|独立(?:享用)?|定格在|精准)\D{0,6}`?(\d+(?:\.\d+)?)\s*秒`?(?!\s*(?:安全线|上限|红线|以内|内))",
                    m_note.group(0),
                )
                if m_note_dur and float(m_note_dur.group(1)) >= 15.0 and abs(float(m_note_dur.group(1)) - total_dur) > 0.05:
                    print(
                        f"⚠️ [{title}] 【本段节奏设计原因】提及总时长 {m_note_dur.group(1)}秒 != 实际 {total_dur}秒，请同步说明文字"
                    )
                    warnings += 1
            total_shots_actual += len(shot_durs)

        for w in FORBIDDEN_REL_WORDS:
            if w in prompt_block:
                print(f"⚠️ [{title}] 检测到相对运动禁词 `{w}`，建议改用屏幕绝对坐标系")
                warnings += 1

        for sw in FORBIDDEN_SAFETY_WORDS:
            if sw in prompt_block or sw in outer_header:
                print(f"❌ [{title}] 触发双端内容安全红线词 `{sw}`，请按安全转译法则替换")
                errors += 1

        for bad_silent in find_forbidden_silent_screen(prompt_block):
            print(f"❌ [{title}] 命中禁用无声屏幕标记 `{bad_silent}`，剧情承载型屏幕信息必须配置 `【信息音频】`")
            errors += 1

        prompt_no_quotes = re.sub(r"“[^”]*”", "", prompt_block)
        for dw in FORBIDDEN_DRAFT_LEFTOVERS:
            if dw in prompt_no_quotes:
                print(f"❌ [{title}] 检测到子代理思考草稿残留词 `{dw}`，请清理干净")
                errors += 1

        # 统计本段局部视觉特效条数（只打印透明提示，不强行硬加、不卡死）
        fx_lines = re.findall(r"【锚定特效与碰撞】：([^\n]+)", prompt_block)
        fx_count = sum(
            1 for fx in fx_lines if fx.strip() and fx.strip() != "无特效与碰撞"
        )
        if fx_count == 0:
            print(
                f"ℹ️ [{title}] 本段局部视觉特效为 0 处（写实/留白段完全正常，严禁为凑数硬加）"
            )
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
        if m_ep_hdr:
            ep_segs, ep_shots, ep_secs = m_ep_hdr.groups()
            if ep_segs and int(ep_segs) != len(seg_durs):
                print(f"❌ 顶行标题段数({ep_segs}) != 实际({len(seg_durs)})")
                errors += 1
            if int(ep_shots) != total_shots_actual or abs(float(ep_secs) - total_ep) > 0.05:
                print(
                    f"❌ 顶行标题汇总({ep_shots}镜/{ep_secs}秒) != 实际({total_shots_actual}镜/{total_ep}秒)"
                )
                errors += 1
        print(
            f"\n整集时长分布: 共 {len(seg_durs)} 段, 合计 {int(total_ep) if total_ep.is_integer() else total_ep}秒 ({dist})"
        )
    print(f"质检汇总: {errors} 个错误, {warnings} 个警告")
    return 1 if errors > 0 else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="分镜硬质检脚本（支持独立工作区自动推断）")
    parser.add_argument("storyboard", type=Path, help="分镜文件路径（如 03_分镜成品/第01集.md）")
    parser.add_argument("--workspace", type=Path, default=None, help="可选：显式指定剧目工作区根目录")
    args = parser.parse_args()
    sys.exit(validate_file(args.storyboard, args.workspace))
