#!/usr/bin/env python3
"""
墨鱼丸换装别名吞并修复（repair_moyuwan_variants）
问题：同集里「角色名·形态」换装先出场时，墨鱼丸自动提取会把后面出现的常服「角色名」当成换装卡的别名吞掉，
     导致异界/常服段落错绑到换装参考图上。
修复：按分镜外框「人物：」逐段判定，拆出独立常服卡，迁移对应段 refs，并灌入 出卡结果.md 中该卡提示词。
用法：python3 scripts/repair_moyuwan_variants.py --workspace <项目目录> [--apply]
      不加 --apply 只体检不写入；写入前自动备份并检测在跑任务，写入后通知墨鱼丸主窗重载。
退出码：0 = 无问题或已修复；1 = 发现问题未修复（未加 --apply）。
"""
import argparse
import glob
import json
import os
import re
import shutil
import sys
import time
import urllib.request
import uuid

def _resolve_moyuwan_data():
    env_p = os.environ.get("MOYUWAN_APP_PATH", "").strip()
    candidates = []
    if env_p:
        if env_p.endswith(".app"):
            candidates.append(os.path.join(env_p, "Contents", "Resources", "app", "data"))
        elif env_p.endswith("/data"):
            candidates.append(env_p)
        else:
            candidates.append(os.path.join(env_p, "data"))
    home = os.path.expanduser("~")
    candidates.extend([
        os.path.join(home, "Desktop", "墨鱼丸工作台.app", "Contents", "Resources", "app", "data"),
        "/Applications/墨鱼丸工作台.app/Contents/Resources/app/data",
        os.path.join(home, "Applications", "墨鱼丸工作台.app", "Contents", "Resources", "app", "data"),
    ])
    for c in candidates:
        if os.path.exists(c):
            return c
    return candidates[0]


APP_DATA = _resolve_moyuwan_data()


def load_cards(card_file):
    cards = {}
    if not os.path.exists(card_file):
        return cards
    text = open(card_file, encoding="utf-8").read()
    for blk in re.split(r"(?=^###\s+)", text, flags=re.M):
        h = re.match(r"^###\s+(?:[^·\n]+?\s*·\s*)?(.+?)\s*$", blk, re.M)
        if not h:
            continue
        name = re.sub(r"\s*[\[【][^\]】]*[\]】]", "", h.group(1)).strip()
        is_mj = bool(re.search(r"(生成模式|生成引擎)\s*[：:]\s*(MJ|MG)", blk) or re.search(r"####\s*①\s*(MJ|MG)", blk))
        desc_m = re.search(r"^[-*]?\s*中文简述[：:]\s*(.+)$", blk, re.M)
        codes = re.findall(r"```(?:text)?\s*\n([\s\S]*?)\n```", blk)
        cards[name] = {"isMj": is_mj, "desc": desc_m.group(1).strip() if desc_m else "", "codes": codes}
    return cards


def seg_people(sb_file):
    """返回 {段号: set(人物名)}"""
    out = {}
    text = open(sb_file, encoding="utf-8").read()
    for blk in re.split(r"\n(?=##\s+第\d+集)", text):
        m = re.match(r"##\s+第\d+集\s*·\s*第0?(\d+)段", blk)
        if not m:
            continue
        pm = re.search(r"^人物：(.+)$", blk, re.M)
        out[int(m.group(1))] = {x.strip() for x in re.split(r"[，,]", pm.group(1))} if pm else set()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", required=True)
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()
    root = os.path.realpath(args.workspace)
    meta = json.load(open(os.path.join(root, "drama.meta.json"), encoding="utf-8"))
    drama_id = meta.get("moyuwanDramaId")
    proj_file = os.path.join(APP_DATA, "dramas", drama_id, "project.json")
    proj = json.load(open(proj_file, encoding="utf-8"))
    assets = proj.get("assets") or []
    names = {a.get("name") for a in assets}
    cards = load_cards(os.path.join(root, "04_资产与参考图", "出卡结果.md"))

    # docId -> 分镜文件
    dparts = sorted(glob.glob(os.path.join(APP_DATA, "dramas", drama_id, "project-parts", "documents-*.json")), key=os.path.getmtime)
    docs = json.load(open(dparts[-1], encoding="utf-8")) if dparts else []
    docs = docs if isinstance(docs, list) else docs.get("documents", [])
    doc_people = {}
    for d in docs:
        sf = os.path.join(root, "03_分镜成品", d.get("name", ""))
        if os.path.exists(sf):
            doc_people[d["id"]] = seg_people(sf)

    fixes = []
    for a in assets:
        nm = a.get("name") or ""
        if "·" not in nm or a.get("type") != "character":
            continue
        base = nm.split("·", 1)[0]
        if base in names:
            continue
        move = []
        for r in a.get("refs") or []:
            people = doc_people.get(r.get("docId"), {}).get(int(r.get("number") or 0), set())
            if base in people and nm not in people:
                move.append(r)
        if move:
            fixes.append((a, base, move))

    if not fixes:
        print("✅ 未发现换装别名吞并问题")
        return 0
    for a, base, move in fixes:
        print(f"❌ 「{base}」被吞进换装卡「{a['name']}」：段 {[r.get('number') for r in move]}（出卡结果{'有' if base in cards else '无'}对应卡）")
    if not args.apply:
        return 1

    # 在跑任务熔断
    jobs_running = False
    for jp in glob.glob(os.path.join(APP_DATA, "dramas", drama_id, "project-parts", "jobs-*.json")):
        try:
            jobs = json.load(open(jp, encoding="utf-8"))
            jobs = jobs if isinstance(jobs, list) else jobs.get("jobs", [])
            if any(str(j.get("status", "")).lower() in ("running", "queued", "pending", "submitting", "processing") for j in jobs):
                jobs_running = True
        except Exception:
            pass
    if jobs_running:
        print("⛔ 该剧有在跑任务，已熔断，稍后再修")
        return 1

    bak = f"{proj_file}.bak-repair-{time.strftime('%Y%m%d-%H%M%S')}"
    shutil.copy2(proj_file, bak)
    for a, base, move in fixes:
        move_ids = {r.get("videoId") for r in move}
        a["refs"] = [r for r in a["refs"] if r.get("videoId") not in move_ids]
        card = cards.get(base, {})
        desc, prompt = card.get("desc", ""), ""
        if card.get("isMj"):
            seed = card["codes"][0] if card.get("codes") else ""
            desc = f"[MJ ① 待抽参考图 · 已跳过GPT] {desc}" + (f"\n\n【MJ 抽卡提示词】\n{seed}" if seed else "")
        elif card.get("codes"):
            prompt = card["codes"][0]
        new = {
            "id": str(uuid.uuid4()),
            "code": "",
            "name": base,
            "type": "character",
            "description": desc,
            "aliases": [],
            "refs": [{**r, "aliases": [base]} for r in move],
            "prompt": prompt,
            "images": [],
            "referenceImages": [],
            "locked": False,
            "needsReference": bool(card.get("isMj")),
        }
        idx = assets.index(a)
        assets.insert(idx + 1, new)
        print(f"✅ 已拆出独立角色卡「{base}」，迁移段 {[r.get('number') for r in move]}")
    proj["assets"] = assets
    tmp = proj_file + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(proj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, proj_file)
    print(f"已备份原文件：{bak}")

    # 通知墨鱼丸主窗从磁盘重载
    try:
        br = json.load(open(os.path.join(APP_DATA, ".runtime-bridge.json")))
        req = urllib.request.Request(
            f"http://127.0.0.1:{br['port']}/window/focus-main",
            data=json.dumps({"dramaId": drama_id, "reloadMain": True}).encode(),
            headers={"x-bridge-token": br["token"], "Content-Type": "application/json"},
            method="POST",
        )
        urllib.request.urlopen(req, timeout=4).read()
        print("已通知墨鱼丸主窗重载")
    except Exception as e:
        print(f"⚠️ 未能通知墨鱼丸重载（{e}），请按 Cmd+R 刷新")
    return 0


if __name__ == "__main__":
    sys.exit(main())
