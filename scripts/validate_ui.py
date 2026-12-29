#!/usr/bin/env python3
"""
通用 UI 资产位点、三档显隐分级与台词原字对齐校验脚本（离线只读，不修改母库与软件）。

检查 5 道闸门：
1. [ERROR] HEADER_UI_LEAK：提示词顶部（【镜头脚本序列】之前，含【核心道具与专属特效设定】）严禁出现任何 UI· / UI- 资产名；
2. [ERROR] OUTER_GHOST_UI / SHOT_UNDECLARED_UI / SHOT_MULTI_UI_CONFLICT：
   - 外框 `道具：` 的 UI 集合必须与【镜头脚本序列】内实际出现的 UI 集合完全一致；
   - 同一镜头严禁同时调用多张不同 UI 卡；
3. [WARN]  AMBIENT_UI_IN_SHOT / INFO_AUDIO_MISSING_UI：
   - 挥散/消散/关屏/纯背景人潮远景镜里不应挂清晰 UI 资产名；
   - 带信息音频（系统/界面音轨）且本段绑定了 UI 的镜头若未写 UI·（非瞳孔倒影镜），标出提醒复核；
   - 注：纯画面展示、人物不读（visual_only，无对白或角色聊别的事）合法放行，不误杀！
4. [WARN]  UI_TEXT_NUMBER_CONFLICT / UI_TEXT_SUMMARY_GAP：
   - 比对 `04_资产与参考图/出卡结果.md` 中该卡的 `界面文字` 与本段信息音频台词（含中文数字→阿拉伯数字归一化），抓出数字错配与过度总结。
5. [ERROR] UI 资产库名实贴合、纯单框与防子串撞名硬闸门（当项目尚无 UI 卡时自动 0 卡放行）。

用法：
  python3 scripts/validate_ui.py 03_分镜成品/第01集.md
  python3 scripts/validate_ui.py 03_分镜成品/第01集.md --workspace /path/to/drama
  python3 scripts/validate_ui.py --all --workspace /path/to/drama
  python3 scripts/validate_ui.py --self-test
"""

from __future__ import annotations

import argparse
import glob
import os
import re
import sys
from collections import defaultdict

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_FALLBACK_WORKSPACE = os.path.dirname(SCRIPT_DIR)
UI_TOKEN_RE = re.compile(r"UI(?:母版\d+)?[·\-][^\s`'\"：:；;，,。！!？?（(）)\[\]【】<>《》]+")

# 中文数字简易归一化（面向常见台词数值：百分之五十、二十四小时、十年、一年、一百、一千、十倍、零点二等）
CN_DIGIT = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}


def resolve_workspace(explicit_ws: str | None, files: list[str]) -> str:
    """稳健推断剧目工作区（兼容软链接调用：优先 --workspace > 输入文件上级 > cwd > 脚本上级）。"""
    if explicit_ws:
        return os.path.abspath(os.path.expanduser(explicit_ws))
    for fp in files or []:
        cand = os.path.abspath(os.path.expanduser(fp))
        if os.path.exists(cand):
            parent = os.path.dirname(cand)
            if os.path.basename(parent) == "03_分镜成品":
                return os.path.dirname(parent)
            if os.path.isdir(os.path.join(parent, "04_资产与参考图")):
                return parent
    cwd = os.getcwd()
    if os.path.isdir(os.path.join(cwd, "03_分镜成品")) or os.path.isdir(os.path.join(cwd, "04_资产与参考图")):
        return os.path.abspath(cwd)
    return DEFAULT_FALLBACK_WORKSPACE


def cn_to_int(s: str):
    if not s:
        return None
    if s.isdigit():
        return int(s)
    total = 0
    unit_map = {"十": 10, "百": 100, "千": 1000, "万": 10000}
    cur = 0
    for ch in s:
        if ch in CN_DIGIT:
            cur = CN_DIGIT[ch]
        elif ch in unit_map:
            u = unit_map[ch]
            if cur == 0:
                cur = 1
            total += cur * u
            cur = 0
        else:
            return None
    return total + cur


def normalize_text(text: str) -> str:
    t = text or ""

    def repl_pct(m):
        v = cn_to_int(m.group(1))
        return f"{v}%" if v is not None else m.group(0)

    t = re.sub(r"百分之([零一二两三四五六七八九十百]+)", repl_pct, t)

    def repl_ver(m):
        a = CN_DIGIT.get(m.group(1), m.group(1))
        b = CN_DIGIT.get(m.group(2), m.group(2))
        return f"{a}.{b}"

    t = re.sub(r"([零一二三四五六七八九])点([零一二三四五六七八九])", repl_ver, t)

    def repl_num_unit(m):
        v = cn_to_int(m.group(1))
        return f"{v}{m.group(2)}" if v is not None else m.group(0)

    t = re.sub(
        r"([零一二两三四五六七八九十百千万]+)(年|小时|天|日|倍|人|名|个|点|次|币|层|米|秒|卷|分|万)",
        repl_num_unit,
        t,
    )
    t = t.replace("UI-", "UI·").replace("×", "").replace(" ", "")
    return t


def load_ui_cards(cards_path: str) -> dict:
    cards = {}
    if not cards_path or not os.path.exists(cards_path):
        return cards
    txt = open(cards_path, encoding="utf8").read()
    for blk in re.split(r"(?=^###\s+)", txt, flags=re.M):
        m = re.match(r"^###\s+(U\d+|UM\d+)\s*·\s*(.+?)\s*$", blk, flags=re.M)
        if not m:
            continue
        uid, uname = m.group(1).strip(), m.group(2).strip()
        ui_txt = re.search(r"界面文字[：:]\s*(.+)", blk)
        prompt_m = re.search(r"```(?:text)?\s*\r?\n([\s\S]*?)\r?\n```", blk)
        cards[uname] = {
            "id": uid,
            "name": uname,
            "ui_text": ui_txt.group(1).strip() if ui_txt else "",
            "prompt": prompt_m.group(1).strip() if prompt_m else "",
        }
    return cards


def validate_ui_card_library(known_cards: dict):
    """Gate 5 [ERROR]: 资产库本身的名实贴合、纯单框与防子串撞名硬闸门"""
    errors = []
    names = list(known_cards.keys())
    # 5A: 子串包含冲突（防墨鱼丸 @ 补全认错卡）
    for i, a in enumerate(names):
        for j, b in enumerate(names):
            if i != j and a in b:
                errors.append(
                    f"[UI_NAME_SUBSTRING_COLLISION] UI 资产名子串撞名：「{a}」包含于「{b}」，会导致 @ 补全误匹配"
                )
    for uname, info in known_cards.items():
        uid = info["id"]
        ui_text = info.get("ui_text", "")
        prompt = info.get("prompt", "")

        # 5B: 严禁双槽/双屏正向提示词
        pos_prompt = re.split(r"--no\b", prompt, maxsplit=1, flags=re.I)[0]
        pos_prompt = re.sub(
            r"\b(?:no|zero|without)\s+(?:dual|split|two|stacked|upper|lower|horizontal\s+divider)[^,.\n)]*",
            "",
            pos_prompt,
            flags=re.I,
        )
        pos_prompt = re.sub(r"严禁[^，。\n）)]*", "", pos_prompt)
        dual_hits = re.findall(
            r"(?:two\s+(?:cleanly\s+)?(?:stacked|separate|distinct)\s+(?:box|panel|slot|card)|dual\s+(?:box|panel|slot|screen|row)|upper\s+(?:box|section|panel|row|half)|lower\s+(?:box|section|panel|row|half)|上下双槽|上下分栏|上下两栏|双屏拼接)",
            pos_prompt,
            flags=re.I,
        )
        if dual_hits:
            errors.append(
                f"[UI_DUAL_BOX_PROMPT] {uid} {uname}: 提示词仍含双槽/双屏描述 {dual_hits}，必须改为纯单框"
            )

        # 5C: 复合名「A与B / A和B」名实贴合校验（拆卡后严禁留前半段老名字）
        if uid.startswith("U") and not uid.startswith("UM") and ui_text:
            body = re.sub(r"^UI[·\-]", "", uname)
            body = re.sub(r"(?:框|面板|光幕|热帖|弹窗|屏|页|幕|公告页|警报框|提示框|鉴定框|对话框)$", "", body)
            parts = [p for p in re.split(r"[与和及]", body) if len(p) >= 2]
            if len(parts) >= 2:
                norm_text = normalize_text(ui_text)
                for p in parts:
                    p_clean = re.sub(r"(?:论坛|官网|系统|热帖|萌新|攻略|消息|界面|文字|警报|提示|使命)", "", p) or p
                    bigrams = {p_clean[k : k + 2] for k in range(len(p_clean) - 1)} if len(p_clean) >= 2 else {p_clean}
                    has_hit = any(bg in norm_text for bg in bigrams) or any(
                        len(p) >= 2 and p[k : k + 2] in norm_text for k in range(len(p) - 1)
                    )
                    if not has_hit:
                        errors.append(
                            f"[UI_NAME_COMPOUND_MISMATCH] {uid} {uname}: 名称分段「{p}」与卡面文字「{ui_text}」无重合，疑似拆卡遗留拼接老名，请改名贴合实际内容"
                        )
    return errors


def resolve_ui_name(raw_token: str, known_cards: dict) -> str:
    nu = raw_token.replace("UI-", "UI·").strip()
    if known_cards:
        best = max((c for c in known_cards if nu.startswith(c)), key=len, default=None)
        if best:
            return best
    cleaned = re.sub(r"(?:的|内|上|中|里|旁|边|前|后|表面|边框|底栏|上栏|下栏|热评区|正文|画面).*$", "", nu)
    return cleaned or nu


def extract_num_unit_pairs(text: str) -> set:
    nt = normalize_text(text)
    return set(re.findall(r"\d+(?:\.\d+)?(?:%|年|小时|天|倍|人|名|个|点|次|币|层)", nt))


def extract_content_bigrams(text: str) -> set:
    nt = normalize_text(text)
    nt = re.sub(r"[，。！？、；：“”‘’\"'（）()【】\[\]《》·\|\-～~…：:]+", "", nt)
    nt = re.sub(r"(?:系统信息音轨|界面信息音轨|提示|警告|已|的|了|且|与|及|哦|呀|吧)", "", nt)
    return {nt[i : i + 2] for i in range(len(nt) - 1)} if len(nt) >= 2 else set()


def validate_episode_text(ep_label: str, text: str, known_cards: dict):
    errors = []
    warnings = []
    stats = {"segments": 0, "ui_segments": 0, "ui_shots": 0, "visual_only_shots": 0, "sync_dialogue_shots": 0}

    segs = re.split(r"(?=^##\s+)", text, flags=re.M)
    for seg in segs[1:]:
        stats["segments"] += 1
        seg_title = seg.splitlines()[0].strip()

        m_prop = re.search(r"^道具[：:]\s*(.+)$", seg, flags=re.M)
        outer_uis = []
        if m_prop:
            outer_uis = list(dict.fromkeys(resolve_ui_name(x, known_cards) for x in UI_TOKEN_RE.findall(m_prop.group(1))))

        m_cb = re.search(r"```(?:text)?\s*\r?\n([\s\S]*?)\r?\n```", seg)
        if not m_cb:
            continue
        cb = m_cb.group(1)
        if "【镜头脚本序列】" not in cb:
            continue
        prompt_head, shots_part = cb.split("【镜头脚本序列】", 1)
        shots_raw = re.split(r"【负面提示】", shots_part)[0]

        # Gate 1 [ERROR]: 顶部清零红线
        head_uis = list(dict.fromkeys(resolve_ui_name(x, known_cards) for x in UI_TOKEN_RE.findall(prompt_head)))
        if head_uis:
            errors.append(
                f"[HEADER_UI_LEAK] {ep_label} | {seg_title}: 顶部（【镜头脚本序列】之前）严禁出现 UI 资产名: {head_uis}"
            )

        shot_uis_map = defaultdict(list)
        seg_ia_lines = []
        for sb in re.split(r"(?=^\[镜头\d+\])", shots_raw, flags=re.M):
            ms = re.match(r"^\[镜头(\d+)\]\s*([^\n]+)", sb)
            if not ms:
                continue
            snum = int(ms.group(1))
            shead = ms.group(2).strip()
            has_ia = "【信息音频】" in sb
            md = re.search(r"【台词】[：:]\s*(.+)", sb)
            dial_raw = md.group(1).strip() if md else ""
            dial_spoken = re.sub(r"（[^）]*）", "", dial_raw).strip()
            is_ia_speaker = any(k in dial_raw for k in ["信息音轨", "系统音", "提示音轨", "界面音"])
            is_screen_ia = has_ia and is_ia_speaker
            if is_screen_ia:
                seg_ia_lines.append((snum, dial_spoken))

            action_m = re.search(r"【极速动势与拆招与肢体表演】[：:]\s*(.+)", sb)
            action_txt = action_m.group(1) if action_m else sb

            found_uis = list(dict.fromkeys(resolve_ui_name(x, known_cards) for x in UI_TOKEN_RE.findall(sb)))
            if len(found_uis) > 1:
                errors.append(
                    f"[SHOT_MULTI_UI_CONFLICT] {ep_label} | {seg_title} [镜头{snum}]: 同一镜头严禁同时调用多张不同 UI 卡 {found_uis}，请拆为独立镜头"
                )
            for u in found_uis:
                shot_uis_map[u].append(snum)
                stats["ui_shots"] += 1
                if is_screen_ia:
                    stats["sync_dialogue_shots"] += 1
                else:
                    stats["visual_only_shots"] += 1

                # Gate 3A [WARN]: 挥散/关屏退场或纯背景人潮远景误挂 UI
                is_vanishing = bool(
                    re.search(r"(?:挥手散幕|挥散|应声化作[^。]*消散|关掉[^。]*光幕|划掉[^。]*光幕)", action_txt)
                    or re.search(r"挥散面板", sb)
                )
                is_crowd_far_only = bool(
                    re.search(r"(?:高位广角全景|广角大远景)", shead)
                    and not is_screen_ia
                    and any(k in action_txt for k in ["百人", "人潮", "对峙"])
                )
                if is_vanishing:
                    warnings.append(
                        f"[AMBIENT_UI_IN_SHOT] {ep_label} | {seg_title} [镜头{snum}]: 挥散/关屏退场镜不建议挂 {u}（改为纯视觉光尘/光幕轮廓，防模型把大字糊屏）"
                    )
                elif is_crowd_far_only:
                    warnings.append(
                        f"[AMBIENT_UI_IN_SHOT] {ep_label} | {seg_title} [镜头{snum}]: 无信息音频的大远景/人潮全景镜挂了 {u}，建议改为纯光幕轮廓防大字贴脸"
                    )

            # Gate 3B [WARN]: 念了信息音频但该镜没挂 UI（瞳孔/瞳仁倒影镜豁免）
            if is_screen_ia and outer_uis and not found_uis:
                is_reflection = (
                    any(k in action_txt for k in ["瞳孔", "瞳仁", "镜片"])
                    and any(k in action_txt for k in ["倒影", "倒映", "反光", "掠过"])
                ) or ("眼部特写" in action_txt)
                if not is_reflection:
                    warnings.append(
                        f"[INFO_AUDIO_MISSING_UI] {ep_label} | {seg_title} [镜头{snum}]: 本镜有信息音频（{dial_spoken[:32]}）且本段绑定了 {outer_uis}，但该镜正文未写 UI 资产名"
                    )

        if outer_uis or shot_uis_map:
            stats["ui_segments"] += 1

        # Gate 2 [ERROR]: 外框与镜内集合一致
        outer_set = set(outer_uis)
        shot_set = set(shot_uis_map.keys())
        for u in sorted(outer_set - shot_set):
            errors.append(
                f"[OUTER_GHOST_UI] {ep_label} | {seg_title}: 外框 `道具：` 挂了 {u}，但【镜头脚本序列】内 0 次出现（幽灵挂载）"
            )
        for u in sorted(shot_set - outer_set):
            errors.append(
                f"[SHOT_UNDECLARED_UI] {ep_label} | {seg_title}: [镜头{shot_uis_map[u]}] 写了 {u}，但外框 `道具：` 漏挂"
            )

        # Gate 4 [WARN]: 卡面文字 vs 信息音频原字比对
        if len(outer_uis) == 1 and seg_ia_lines and outer_uis[0] in known_cards:
            u = outer_uis[0]
            card_text = known_cards[u]["ui_text"]
            if card_text:
                joined_ia = " ".join(line for _, line in seg_ia_lines)
                card_nums = extract_num_unit_pairs(card_text)
                ia_nums = extract_num_unit_pairs(joined_ia)
                card_by_unit = defaultdict(set)
                ia_by_unit = defaultdict(set)
                for tok in card_nums:
                    m = re.match(r"(\d+(?:\.\d+)?)(.+)", tok)
                    if m:
                        card_by_unit[m.group(2)].add(m.group(1))
                for tok in ia_nums:
                    m = re.match(r"(\d+(?:\.\d+)?)(.+)", tok)
                    if m:
                        ia_by_unit[m.group(2)].add(m.group(1))
                for unit, ivals in ia_by_unit.items():
                    if unit in card_by_unit and not (ivals & card_by_unit[unit]):
                        warnings.append(
                            f"[UI_TEXT_NUMBER_CONFLICT] {ep_label} | {seg_title} | {u}: 卡面数值 {sorted(card_by_unit[unit])}{unit} 与台词数值 {sorted(ivals)}{unit} 冲突！"
                        )

                ia_bg = extract_content_bigrams(joined_ia)
                card_bg = extract_content_bigrams(card_text)
                if len(ia_bg) >= 6:
                    overlap = len(ia_bg & card_bg) / len(ia_bg)
                    if overlap < 0.30:
                        warnings.append(
                            f"[UI_TEXT_SUMMARY_GAP] {ep_label} | {seg_title} | {u}: 卡面文字「{card_text}」与台词原字重合度偏低（{overlap:.0%}），请复核是否被简单总结或跨段拼卡"
                        )

    return errors, warnings, stats


def run_self_test() -> int:
    print("🧪 运行 validate_ui.py 合成压力测试（7 类边界用例）...")
    mock_cards = {
        "UI·官网首帖痛觉规则框": {
            "id": "U99",
            "name": "UI·官网首帖痛觉规则框",
            "ui_text": "《封印之地 0.1》官网｜痛觉50%，过载强制掉线，无法开小号｜十次归零，锁号24小时",
        },
        "UI·死亡扣除灵魂寿命警报框": {
            "id": "U14",
            "name": "UI·死亡扣除灵魂寿命警报框",
            "ui_text": "死亡惩罚｜灵魂寿命 -1年｜当前剩余：9年",
        },
    }

    cases = [
        (
            "用例1：标准台词同步镜 + 瞳孔倒影承接镜（应 0E/0W 通过）",
            """## 第99集 · 第01段（10秒）
道具：UI·官网首帖痛觉规则框
```text
【核心道具与专属特效设定】
- 实体道具无，光幕随规则播报自然悬浮。
【镜头脚本序列】：
[镜头1] 5.0s | 过肩阅览规则 | 近景 / 缓推
【极速动势与拆招与肢体表演】：过肩居中半透明空中悬浮呈现 UI·官网首帖痛觉规则框，清晰显现原字“痛觉50%，过载强制掉线，无法开小号”。
【信息音频】：观众层；发声主体：界面信息音轨
【台词】：界面信息音轨：“痛觉百分之五十，过载强制掉线且无法开小号。”（语速：平稳）
[镜头2] 5.0s | 瞳孔倒影收尾 | 特写 / 固定
【极速动势与拆招与肢体表演】：切至眼部特写，冷白文字倒影在漆黑瞳孔中飞速掠过。
【信息音频】：观众层；发声主体：界面信息音轨
【台词】：界面信息音轨：“十次归零，锁号二十四小时哦～”（语速：平稳）
【负面提示】无
```""",
            0,
            0,
            None,
        ),
        (
            "用例2：只显示画面、人物不读（visual_only 无对白镜，应 0E/0W 合法放行）",
            """## 第99集 · 第02段（6秒）
道具：UI·官网首帖痛觉规则框
```text
【核心道具与专属特效设定】
- 无特殊特效。
【镜头脚本序列】：
[镜头1] 6.0s | 屏幕微距特写 | 微距特写 / 固定
【极速动势与拆招与肢体表演】：镜头微距定焦过肩居中悬浮的 UI·官网首帖痛觉规则框，文字清晰锐利。
【台词】：无对白
【负面提示】无
```""",
            0,
            0,
            None,
        ),
        (
            "用例3：顶部泄漏 UI 资产名（应触发 HEADER_UI_LEAK Error）",
            """## 第99集 · 第03段（6秒）
道具：UI·官网首帖痛觉规则框
```text
【核心道具与专属特效设定】
- UI·官网首帖痛觉规则框（半透明悬浮）
【镜头脚本序列】：
[镜头1] 6.0s | 过肩阅览 | 近景 / 缓推
【极速动势与拆招与肢体表演】：过肩居中悬浮 UI·官网首帖痛觉规则框。
【台词】：无对白
【负面提示】无
```""",
            1,
            None,
            "HEADER_UI_LEAK",
        ),
        (
            "用例4：幽灵挂载（外框挂了但镜内 0 次出现，应触发 OUTER_GHOST_UI Error）",
            """## 第99集 · 第04段（6秒）
道具：UI·官网首帖痛觉规则框
```text
【核心道具与专属特效设定】
- 无
【镜头脚本序列】：
[镜头1] 6.0s | 空镜 | 中景 / 固定
【极速动势与拆招与肢体表演】：广场上玩家自由聊天。
【台词】：无对白
【负面提示】无
```""",
            1,
            None,
            "OUTER_GHOST_UI",
        ),
        (
            "用例5：挥手消散退场镜误挂 UI（应触发 AMBIENT_UI_IN_SHOT Warning）",
            """## 第99集 · 第05段（6秒）
道具：UI·官网首帖痛觉规则框
```text
【核心道具与专属特效设定】
- 无
【镜头脚本序列】：
[镜头1] 6.0s | 挥手散幕 | 中景 / 拉远
【极速动势与拆招与肢体表演】：主角洒脱挥手，眼前 UI·官网首帖痛觉规则框应声化作漫天光点粒子消散。
【台词】：无对白
【负面提示】无
```""",
            0,
            1,
            "AMBIENT_UI_IN_SHOT",
        ),
        (
            "用例6：跨段数值冲突（卡面 -1年/9年 vs 台词 扣除十年，应触发 UI_TEXT_NUMBER_CONFLICT Warning）",
            """## 第99集 · 第06段（6秒）
道具：UI·死亡扣除灵魂寿命警报框
```text
【核心道具与专属特效设定】
- 无
【镜头脚本序列】：
[镜头1] 6.0s | 阵亡扣寿 | 近景 / 固定
【极速动势与拆招与肢体表演】：半空悬浮 UI·死亡扣除灵魂寿命警报框。
【信息音频】：剧内；发声主体：系统信息音轨
【台词】：系统信息音轨：“检测到玩家阵亡，扣除灵魂寿命十年！”（语速：平稳）
【负面提示】无
```""",
            0,
            1,
            "UI_TEXT_NUMBER_CONFLICT",
        ),
        (
            "用例7：念了信息音频但该镜漏写 UI·（应触发 INFO_AUDIO_MISSING_UI Warning）",
            """## 第99集 · 第07段（10秒）
道具：UI·官网首帖痛觉规则框
```text
【核心道具与专属特效设定】
- 无
【镜头脚本序列】：
[镜头1] 5.0s | 过肩弹出 | 近景 / 固定
【极速动势与拆招与肢体表演】：眼前弹出半透明冷白光幕。
【信息音频】：观众层；发声主体：界面信息音轨
【台词】：界面信息音轨：“痛觉百分之五十，过载强制掉线且无法开小号。”（语速：平稳）
[镜头2] 5.0s | 特写显示 | 特写 / 固定
【极速动势与拆招与肢体表演】：居中悬浮 UI·官网首帖痛觉规则框。
【台词】：无对白
【负面提示】无
```""",
            0,
            1,
            "INFO_AUDIO_MISSING_UI",
        ),
    ]

    failed = 0
    for name, md, exp_e, exp_w, exp_tag in cases:
        errs, warns, _ = validate_episode_text("self_test", md, mock_cards)
        ok_e = len(errs) == exp_e
        ok_w = True if exp_w is None else (len(warns) >= exp_w if exp_w > 0 else len(warns) == 0)
        ok_tag = True if not exp_tag else any(exp_tag in m for m in errs + warns)
        status = "✅ PASS" if (ok_e and ok_w and ok_tag) else "❌ FAIL"
        print(f"  {status} | {name} (E={len(errs)}, W={len(warns)})")
        if status.startswith("❌"):
            failed += 1
            print("    errors:", errs)
            print("    warnings:", warns)
    print(f"合成压力测试汇总：{len(cases) - failed}/{len(cases)} 通过")
    return 1 if failed else 0


def main():
    parser = argparse.ArgumentParser(description="通用 UI 资产位点与台词原字对齐校验脚本")
    parser.add_argument("files", nargs="*", help="待校验分镜 .md 文件路径")
    parser.add_argument("--workspace", default=None, help="项目根目录（省略时自动从分镜路径或当前目录推断）")
    parser.add_argument("--cards", default=None, help="出卡结果.md 路径")
    parser.add_argument("--all", action="store_true", help="扫描 03_分镜成品/ 下全部集数")
    parser.add_argument("--self-test", action="store_true", help="运行合成边界压力测试")
    args = parser.parse_args()

    if args.self_test:
        sys.exit(run_self_test())

    ws = resolve_workspace(args.workspace, args.files)
    cards_path = args.cards or os.path.join(ws, "04_资产与参考图", "出卡结果.md")
    known_cards = load_ui_cards(cards_path)

    targets = list(args.files)
    if args.all:
        targets = sorted(glob.glob(os.path.join(ws, "03_分镜成品", "第*.md")))
    if not targets:
        print("请指定分镜文件或传入 --all / --self-test", file=sys.stderr)
        sys.exit(2)

    total_e, total_w = 0, 0
    lib_errs = validate_ui_card_library(known_cards)
    if lib_errs:
        total_e += len(lib_errs)
        print(f"❌ UI 资产库名实与单框硬检失败（{len(lib_errs)} 个错误）：")
        for e in lib_errs:
            print("   ❌", e)
    else:
        print(f"✅ UI 资产库名实与单框硬检通过（{len(known_cards)} 张 UI 卡，0 撞名 / 0 双槽 / 0 拼接假名）")

    for fp in targets:
        if os.path.isabs(fp) or os.path.exists(fp):
            full = os.path.abspath(fp)
        else:
            full = os.path.join(ws, fp)
        txt = open(full, encoding="utf8").read()
        errs, warns, st = validate_episode_text(os.path.basename(full), txt, known_cards)
        total_e += len(errs)
        total_w += len(warns)
        icon = "❌" if errs else ("⚠️" if warns else "✅")
        print(
            f"{icon} {os.path.basename(full)}: {st['segments']}段 (UI段:{st['ui_segments']}, UI镜:{st['ui_shots']} [台词同步:{st['sync_dialogue_shots']} / 纯画面:{st['visual_only_shots']}]) | E={len(errs)} W={len(warns)}"
        )
        for e in errs:
            print("   ❌", e)
        for w in warns:
            print("   ⚠️", w)

    print(f"\nUI 位点与原字校验总计: {total_e} 个错误, {total_w} 个警告")
    sys.exit(1 if total_e > 0 else 0)


if __name__ == "__main__":
    main()
