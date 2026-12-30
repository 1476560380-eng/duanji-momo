#!/usr/bin/env python3
"""
项目联通体检（project_doctor）
用法：python3 scripts/project_doctor.py --workspace "/path/to/项目目录"
任何「新建项目 / 绑定剧目 / 同步墨鱼丸 / 重启审片台」之后必须实跑，全部 ✅ 才允许向导演汇报“已完成”。
退出码：0 = 全部通过；1 = 存在 ❌ 阻断项。
"""
import argparse
import json
import os
import sys
import urllib.parse
import urllib.request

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
LIBRARY = os.path.join(APP_DATA, "drama-library.json")
MAP_FILE = os.path.join(APP_DATA, "multi-project-map.json")
BRIDGE_FILE = os.path.join(APP_DATA, ".runtime-bridge.json")
REVIEW_PORT = int(os.environ.get("REVIEW_PORT", "3890"))

results = []


def check(name, ok, detail, fix=""):
    results.append((name, ok, detail, fix))


def load_json(p, default=None):
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def http_json(url, timeout=2):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except Exception:
        return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", required=True)
    args = ap.parse_args()
    root = os.path.realpath(args.workspace)

    # ① 项目身份证
    meta = load_json(os.path.join(root, "drama.meta.json"), {}) or {}
    drama_id = meta.get("moyuwanDramaId") or ""
    ws_id = meta.get("workspaceId") or os.path.basename(root)
    check("① 项目身份证 drama.meta.json", bool(drama_id),
          f"workspaceId={ws_id} · moyuwanDramaId={drama_id or '（空）'}",
          "用墨鱼丸热桥 POST /dramas/bind-workspace 绑定剧目")

    # ② 墨鱼丸剧库
    lib = load_json(LIBRARY, {}) or {}
    dramas = {d.get("id"): d.get("name") for d in lib.get("dramas", [])}
    check("② 墨鱼丸剧库里存在该剧", drama_id in dramas,
          f"剧名={dramas.get(drama_id, '（未找到）')} · 当前激活={dramas.get(lib.get('activeId'), lib.get('activeId'))}",
          "用热桥 POST /dramas/create 建剧，或在墨鱼丸「我的剧库」新建后再绑定")

    # ③ 热同步绑定
    mp = load_json(MAP_FILE, {}) or {}
    bindings = mp.get("bindings", {}) or {}
    b = bindings.get(drama_id) or {}
    bdir = os.path.realpath(b.get("workspaceDir", "")) if b.get("workspaceDir") else ""
    check("③ 墨鱼丸热同步绑定到本项目目录", bool(bdir) and bdir == root and os.path.isdir(bdir),
          f"绑定目录={bdir or '（无）'}", "热桥 POST /dramas/bind-workspace")
    stale = [k for k, v in bindings.items() if v.get("workspaceDir") and not os.path.isdir(v["workspaceDir"])]
    check("③+ 无指向已删除目录的僵尸绑定", not stale, f"僵尸绑定={stale or '无'}",
          "热桥 POST /dramas/bind-workspace 传空 workspaceDir 解绑")

    # ④ 墨鱼丸热桥在线
    br = load_json(BRIDGE_FILE, {}) or {}
    check("④ 墨鱼丸本地热桥在线", bool(br.get("pid")) and pid_alive(br.get("pid")),
          f"pid={br.get('pid')} · port={br.get('port')}", "打开/重启墨鱼丸工作台")

    # ⑤ 审片台后台在线 + 已注册本项目且绑定一致
    ws_list = http_json(f"http://127.0.0.1:{REVIEW_PORT}/api/workspaces")
    check("⑤ 审片台后台在线", ws_list is not None, f"http://127.0.0.1:{REVIEW_PORT}",
          "在墨鱼丸点「导演审片台」自动拉起，或运行 一键打开审片台.command")
    if ws_list:
        hit = next((w for w in ws_list.get("workspaces", []) if os.path.realpath(w.get("root", "")) == root), None)
        check("⑤+ 审片台已注册本项目且剧目一致",
              bool(hit) and hit.get("moyuwanDramaId") == drama_id,
              f"wsId={hit.get('id') if hit else '（未注册）'} · 绑定剧={hit.get('moyuwanDramaId') if hit else '-'}",
              "POST /api/workspaces 注册，或修正 drama.meta.json")
        if hit:
            q = urllib.parse.quote(hit["id"])
            nv = http_json(f"http://127.0.0.1:{REVIEW_PORT}/api/novel/overview?ws={q}", timeout=8)
            check("⑤++ 审片台能读到本项目原著/大纲", bool(nv and nv.get("ok") and nv.get("totalChapters")),
                  f"原著章数={nv.get('totalChapters') if nv else '-'} · 单元大纲={len(nv.get('unitOutlines') or []) if nv else '-'}",
                  "检查 01_原著小说/ 与 02_拆段大纲/")

    # ⑥ 本地分镜与墨鱼丸视频提示词逐段一致（防边写边改时热同步只合入中间版本）
    import glob
    import re
    sb_dir = os.path.join(root, "03_分镜成品")
    sb_files = sorted(f for f in glob.glob(os.path.join(sb_dir, "*.md")) if not os.path.basename(f).startswith("_"))
    if sb_files and drama_id:
        ddir = os.path.join(APP_DATA, "dramas", drama_id, "project-parts")
        pjson = load_json(os.path.join(APP_DATA, "dramas", drama_id, "project.json"), {})
        pfields = (pjson.get("_projectStorage") or {}).get("fields") or {}
        def load_sharded(field, prefix):
            parts = (pfields.get(field) or {}).get("parts") or []
            if parts:
                out = []
                for pn in parts:
                    arr = load_json(os.path.join(ddir, pn), [])
                    out.extend(arr if isinstance(arr, list) else arr.get(field, []))
                return out
            found = sorted(glob.glob(os.path.join(ddir, f"{prefix}-*.json")), key=os.path.getmtime)
            arr = load_json(found[-1], []) if found else []
            return arr if isinstance(arr, list) else arr.get(field, [])
        videos = load_sharded("videos", "videos")
        docs = load_sharded("documents", "documents")
        doc_id_by_name = {d.get("name"): d.get("id") for d in docs}
        strip = lambda s: re.sub(r"^[ \t]*【信息音频(?:】\s*[：:]|[：:])[^\n]+\r?\n", "", s, flags=re.M).strip()
        strip_live = lambda s: re.sub(r"^\s*##\s+第\d+集[^\n]*\n+", "", strip(s)).strip()
        mismatched, missing = [], []
        for sf in sb_files:
            name = os.path.basename(sf)
            did = doc_id_by_name.get(name)
            if not did:
                missing.append(name)
                continue
            src = open(sf, encoding="utf-8").read()
            blocks = re.findall(r"##\s+第\d+集\s*·\s*第0?(\d+)段.*?```text\s*\n(.*?)\n```", src, re.S)
            local = {int(n): strip(b) for n, b in blocks if "全局核心要求" in b}
            live = {int(v.get("number") or 0): strip_live(v.get("content") or "") for v in videos if v.get("docId") == did}
            for n, txt in local.items():
                if live.get(n) != txt:
                    mismatched.append(f"{name}#第{n:02d}段")
        check("⑥ 本地分镜已完整同步进墨鱼丸（逐段一致）", not missing and not mismatched,
              f"未导入={missing or '无'} · 内容不一致={mismatched[:6] or '无'}",
              "touch 对应分镜文件触发热同步重扫，或在墨鱼丸「双开与更新」合入候选版本")

    # ⑦ v3.0 视频生成引擎环境与墨鱼丸密钥桥体检
    import shutil, subprocess
    node_bin = shutil.which("node") or "/opt/homebrew/bin/node"
    node_ok, node_ver = False, "未安装"
    if node_bin and os.path.exists(node_bin):
        try:
            node_ver = subprocess.check_output([node_bin, "-v"], text=True, timeout=3).strip()
            parts = [int(x) for x in node_ver.lstrip("v").split(".")[:2]]
            node_ok = (parts[0] > 22) or (parts[0] == 22 and parts[1] >= 5)
        except Exception:
            pass
    check("⑦ Node.js >= 22.5（支持内置 node:sqlite）", node_ok,
          f"当前={node_ver} ({node_bin})", "运行 brew install node 升级到 Node 22.5+ / 24 LTS")

    if ws_list:
        hit = next((w for w in ws_list.get("workspaces", []) if os.path.realpath(w.get("root", "")) == root), None)
        if hit:
            q = urllib.parse.quote(hit["id"])
            vg_st = http_json(f"http://127.0.0.1:{REVIEW_PORT}/api/videogen/unified-export/status?ws={q}", timeout=5)
            check("⑦+ 审片台 ④视频生成 & 桌面总汇接口就绪", bool(vg_st and vg_st.get("ok")),
                  f"桌面总汇={vg_st.get('folderName') if vg_st else '-'} ({vg_st.get('fileCount', 0) if vg_st else 0} 段)",
                  "重启审片台 3890 检查 tools/video_studio/ 是否完整")

    failed = [r for r in results if not r[1]]
    print(f"\n🩺 项目联通体检：{root}\n")
    for name, ok, detail, fix in results:
        print(f"{'✅' if ok else '❌'} {name}  —  {detail}")
        if not ok and fix:
            print(f"     ↳ 修复：{fix}")
    print(f"\n结论：{'全部通过，可向导演汇报完成' if not failed else f'{len(failed)} 项未通过，禁止汇报完成'}\n")
    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    main()
