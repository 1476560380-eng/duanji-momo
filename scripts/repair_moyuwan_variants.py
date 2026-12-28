#!/usr/bin/env python3
"""
墨鱼丸换装别名吞并修复（repair_moyuwan_variants v3 · 支持热桥免重启 + 分片存储 + 双形态同段拆分）
问题：同集里「角色名·形态」换装先出场时，墨鱼丸自动提取会把后面出现的常服「角色名」当成换装卡的别名吞掉，
     导致异界/常服段落错绑到换装参考图上；双形态同段时本名卡也会漏挂且换装卡多挂了本名 aliases。
修复：按分镜外框「人物：」逐段判定，绝不删除任何资产卡、图片、视频或提示词，仅修复 refs 引用挂载与错加 aliases：
     - 纯本名段（仅含「角色名」不含「角色名·形态」）：将错吞的 ref 迁回已有本名卡（或拆出独立本名卡）；
     - 双形态同段（同段含「角色名」且含「角色名·形态」）：换装卡保留该段但清理误挂的本名 alias，同时为本名卡补齐该段 ref；
     - 纯换装段：原封不动留在换装卡中。
用法：python3 scripts/repair_moyuwan_variants.py --workspace <项目目录> [--apply]
      不加 --apply 只体检不写入；--apply 优先走墨鱼丸热桥 POST /assets/repair-variants（出片中也可零中断生效），
      若当前运行中的墨鱼丸尚未加载新接口，则在 0 在跑任务时自动备份后原子写入并通知主窗重载。
退出码：0 = 无问题或已修复；1 = 发现问题未修复（未加 --apply 或因在跑任务熔断）。
"""
import argparse
import glob
import json
import os
import re
import shutil
import sys
import time
import urllib.error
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
    for blk in re.split(r"\r?\n(?=##\s+第\d+集)", text):
        m = re.match(r"##\s+第\d+集\s*·\s*第0?(\d+)段", blk)
        if not m:
            continue
        pm = re.search(r"^人物[：:](.+)$", blk, re.M)
        out[int(m.group(1))] = {x.strip() for x in re.split(r"[，,]", pm.group(1)) if x.strip()} if pm else set()
    return out


def load_sharded_field(drama_dir, proj, field, prefix):
    """加载字段，兼容内联数组与 project-parts 分片存储；返回 (items, part_specs)。"""
    pfields = (proj.get("_projectStorage") or {}).get("fields") or {}
    parts = (pfields.get(field) or {}).get("parts") or []
    parts_dir = os.path.join(drama_dir, "project-parts")
    if parts:
        items = []
        part_specs = []
        for pn in parts:
            fp = os.path.join(parts_dir, pn)
            if not os.path.exists(fp):
                continue
            raw = json.load(open(fp, encoding="utf-8"))
            is_list = isinstance(raw, list)
            arr = raw if is_list else raw.get(field, [])
            part_specs.append({"path": fp, "is_list": is_list, "raw": raw, "arr": arr})
            items.extend(arr)
        return items, part_specs
    inline = proj.get(field)
    if isinstance(inline, list) and inline:
        return inline, []
    found = sorted(glob.glob(os.path.join(parts_dir, f"{prefix}-*.json")), key=os.path.getmtime)
    if found:
        fp = found[-1]
        raw = json.load(open(fp, encoding="utf-8"))
        is_list = isinstance(raw, list)
        arr = raw if is_list else raw.get(field, [])
        return arr, [{"path": fp, "is_list": is_list, "raw": raw, "arr": arr}]
    return [], []


def try_live_bridge_repair(drama_id, workspace_dir):
    br_path = os.path.join(APP_DATA, ".runtime-bridge.json")
    if not os.path.exists(br_path):
        return None
    try:
        br = json.load(open(br_path, encoding="utf-8"))
        port = br.get("port")
        token = br.get("token")
        if not port or not token:
            return None
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/assets/repair-variants",
            data=json.dumps({"dramaId": drama_id, "workspaceDir": workspace_dir}).encode("utf-8"),
            headers={"x-bridge-token": token, "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", required=True)
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()
    root = os.path.realpath(args.workspace)
    meta = json.load(open(os.path.join(root, "drama.meta.json"), encoding="utf-8"))
    drama_id = meta.get("moyuwanDramaId")
    drama_dir = os.path.join(APP_DATA, "dramas", drama_id)
    proj_file = os.path.join(drama_dir, "project.json")
    proj = json.load(open(proj_file, encoding="utf-8"))

    assets, asset_parts = load_sharded_field(drama_dir, proj, "assets", "assets")
    docs, _ = load_sharded_field(drama_dir, proj, "documents", "documents")
    doc_name_by_id = {d.get("id"): d.get("name", "") for d in docs}
    asset_by_name = {a.get("name"): a for a in assets if a.get("type") == "character" and a.get("name")}
    cards = load_cards(os.path.join(root, "04_资产与参考图", "出卡结果.md"))

    doc_people = {}
    for d in docs:
        sf = os.path.join(root, "03_分镜成品", d.get("name", ""))
        if os.path.exists(sf):
            doc_people[d["id"]] = seg_people(sf)

    fixes = []
    dup_voices = []
    for a in assets:
        nm = a.get("name") or ""
        if "·" not in nm or a.get("type") != "character":
            continue
        base = nm.split("·", 1)[0].strip()
        if not base:
            continue
        existing_base = asset_by_name.get(base)
        # 检查重复音色：若换装变体卡绑定了与本名卡相同的 voice.id 或 voice.url，生视频会拉出两份重复音色
        if (
            existing_base
            and isinstance(a.get("voice"), dict)
            and isinstance(existing_base.get("voice"), dict)
            and (
                (a["voice"].get("id") and a["voice"].get("id") == existing_base["voice"].get("id"))
                or (a["voice"].get("url") and a["voice"].get("url") == existing_base["voice"].get("url"))
            )
        ):
            dup_voices.append((a, base))
        base_vids = {r.get("videoId") for r in (existing_base.get("refs") or [])} if existing_base else set()
        move = []
        dual = []
        for r in a.get("refs") or []:
            people = doc_people.get(r.get("docId"), {}).get(int(r.get("number") or 0), set())
            if base in people and nm not in people:
                move.append(r)
            elif base in people and nm in people:
                has_bad_alias = isinstance(r.get("aliases"), list) and base in r["aliases"]
                missing_in_base = r.get("videoId") not in base_vids
                if has_bad_alias or missing_in_base:
                    dual.append(r)
        if move or dual:
            fixes.append((a, base, move, dual, existing_base))

    if not fixes and not dup_voices:
        print("✅ 未发现换装别名吞并、双形态错绑或重复音色问题")
        return 0
    for a, base in dup_voices:
        print(f"❌ 重复音色：「{a['name']}」绑定了与本名卡「{base}」相同的音频（{a['voice'].get('id')}），需清除变体重复音色")

    for a, base, move, dual, existing_base in fixes:
        if move:
            seg_desc = [f"{doc_name_by_id.get(r.get('docId'), r.get('docId'))}#第{int(r.get('number') or 0):02d}段" for r in move]
            mode_str = "迁回已有本名卡" if existing_base else f"拆出新卡（出卡结果{'有' if base in cards else '无'}对应卡）"
            print(f"❌ 「{base}」被吞进换装卡「{a['name']}」共 {len(move)} 段（{mode_str}）：{seg_desc}")
        if dual:
            seg_desc = [f"{doc_name_by_id.get(r.get('docId'), r.get('docId'))}#第{int(r.get('number') or 0):02d}段" for r in dual]
            print(f"❌ 双形态同段「{a['name']} + {base}」需拆清别名并补挂本名卡共 {len(dual)} 段：{seg_desc}")
    if not args.apply:
        return 1

    # 优先走墨鱼丸热桥（仅当没有重复音色需离线清理时；有重复音色则统一走安全原子写入）
    if fixes and not dup_voices:
        live_res = try_live_bridge_repair(drama_id, root)
        if live_res and live_res.get("ok"):
            print(
                f"✅ 已通过墨鱼丸热桥免重启修复：迁移纯本名段 {live_res.get('movedCount', 0)} 段，"
                f"拆分双形态同段 {live_res.get('dualFixedCount', 0)} 段"
            )
            return 0

    # 热桥旧版本或离线时走离线原子写入：先检查在跑任务熔断
    jobs, _ = load_sharded_field(drama_dir, proj, "jobs", "jobs")
    active_jobs = [
        j for j in jobs
        if str(j.get("status", "")).lower() in ("running", "queued", "pending", "submitting", "processing")
    ]
    if active_jobs:
        print(f"⛔ 该剧当前有 {len(active_jobs)} 个进行中/排队中任务，已安全熔断，等出片完成后再执行 --apply")
        return 1

    ts = time.strftime("%Y%m%d-%H%M%S")
    if asset_parts:
        bak_dir = os.path.join(drama_dir, f"project-parts-repair-backup-{ts}")
        os.makedirs(bak_dir, exist_ok=True)
        for sp in asset_parts:
            shutil.copy2(sp["path"], os.path.join(bak_dir, os.path.basename(sp["path"])))
        bak_info = bak_dir
    else:
        bak_info = f"{proj_file}.bak-repair-{ts}"
        shutil.copy2(proj_file, bak_info)

    for a, base in dup_voices:
        a.pop("voice", None)
        print(f"✅ 已清除「{a['name']}」的重复音色（仅保留本名卡「{base}」唯一音色）")

    for a, base, move, dual, existing_base in fixes:
        if existing_base is None:
            card = cards.get(base, {})
            desc, prompt = card.get("desc", ""), ""
            if card.get("isMj"):
                seed = card["codes"][0] if card["codes"] else ""
                desc = f"[MJ ① 待抽参考图 · 已跳过GPT] {desc}" + (f"\n\n【MJ 抽卡提示词】\n{seed}" if seed else "")
            elif card.get("codes"):
                prompt = card["codes"][0]
            existing_base = {
                "id": str(uuid.uuid4()),
                "code": "",
                "name": base,
                "type": "character",
                "description": desc,
                "aliases": [],
                "refs": [],
                "prompt": prompt,
                "images": [],
                "referenceImages": [],
                "locked": False,
                "needsReference": bool(card.get("isMj")),
            }
            if asset_parts:
                for sp in asset_parts:
                    if a in sp["arr"]:
                        sp["arr"].insert(sp["arr"].index(a) + 1, existing_base)
                        break
            else:
                assets.insert(assets.index(a) + 1, existing_base)
            asset_by_name[base] = existing_base

        cur_refs = existing_base.get("refs") or []
        cur_ids = {r.get("videoId") for r in cur_refs}

        if move:
            move_ids = {r.get("videoId") for r in move}
            a["refs"] = [r for r in (a.get("refs") or []) if r.get("videoId") not in move_ids]
            if isinstance(a.get("aliases"), list) and base in a["aliases"]:
                a["aliases"] = [x for x in a["aliases"] if x != base]
            added = 0
            for r in move:
                if r.get("videoId") not in cur_ids:
                    clean_r = {k: v for k, v in r.items() if k != "aliases"}
                    cur_refs.append(clean_r)
                    cur_ids.add(r.get("videoId"))
                    added += 1
            print(f"✅ 已将 {len(move)} 段纯本名错吞引用从「{a['name']}」迁回「{base}」（新增 {added} 段）")

        if dual:
            dual_added = 0
            for r in dual:
                if isinstance(r.get("aliases"), list) and base in r["aliases"]:
                    next_al = [x for x in r["aliases"] if x != base]
                    if next_al:
                        r["aliases"] = next_al
                    else:
                        r.pop("aliases", None)
                if r.get("videoId") not in cur_ids:
                    clean_r = {k: v for k, v in r.items() if k != "aliases"}
                    cur_refs.append(clean_r)
                    cur_ids.add(r.get("videoId"))
                    dual_added += 1
            print(f"✅ 已拆分 {len(dual)} 段双形态同段「{a['name']} + {base}」（清理误挂别名并补挂本名卡 {dual_added} 段）")

        existing_base["refs"] = cur_refs

    if asset_parts:
        for sp in asset_parts:
            out_obj = sp["arr"] if sp["is_list"] else {**sp["raw"], "assets": sp["arr"]}
            tmp = sp["path"] + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(out_obj, f, ensure_ascii=False, indent=2)
            os.replace(tmp, sp["path"])
    else:
        proj["assets"] = assets
        tmp = proj_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(proj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, proj_file)
    print(f"已备份原文件：{bak_info}")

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
