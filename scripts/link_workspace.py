#!/usr/bin/env python3
"""
大觉工作流 v3.1.0 · 多项目软链修复 & 一键开新剧脚本（link_workspace.py）

用途：
1. 换一台新电脑后，把旧剧目目录拷过来，1 秒把里面所有指向旧电脑路径的死软链重绑到当前母库；
2. 开一本新书时，1 秒在指定目录建好标准目录结构、软链全部母库规范与脚本，并复制项目本地画风/口味模板。

用法：
  # 换电脑重绑现有剧目软链（不会覆盖你的 01/02/03/04/05 正文、画风包、口味库、总账本）
  python3 scripts/link_workspace.py --workspace "/path/to/他们叫我创世神"

  # 一键初始化全新剧目工作区
  python3 scripts/link_workspace.py --workspace "/path/to/新剧目录" --init
"""
import argparse
import os
import shutil
import sys

ENGINE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

SYMLINK_ITEMS = [
    "scripts",
    "director_skill",
    "sync_to_moyuwan.mjs",
    "rules_and_guides/auto_relay_protocol.md",
    "rules_and_guides/beat_cards.md",
    "rules_and_guides/benchmark_reverse_engineering_sop.md",
    "rules_and_guides/moyuwan_io_contract.md",
    "rules_and_guides/multi_agent_workflow.md",
    "rules_and_guides/script_adaptation_guide.md",
    "rules_and_guides/segment_splitter_v63.md",
    "rules_and_guides/storyboard_and_script_guide.md",
]

LOCAL_TEMPLATE_FILES = [
    "rules_and_guides/project_style_and_rules.md",
    "rules_and_guides/taste_script.md",
    "rules_and_guides/taste_storyboard.md",
    "context_and_assets/assets_and_progress.md",
    "context_and_assets/assets_and_progress.json",
]

STANDARD_DIRS = [
    "01_原著小说",
    "02_拆段大纲",
    "03_分镜成品",
    "04_资产与参考图/01_核心主场景",
    "04_资产与参考图/02_角色与实体",
    "04_资产与参考图/03_换装形态",
    "04_资产与参考图/04_核心载具",
    "05_审片复盘",
    "context_and_assets",
    "rules_and_guides",
]


def ensure_symlink(src: str, dst: str):
    if not os.path.exists(src):
        print(f"  ⚠️ 跳过（母库无此文件）: {src}")
        return
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.islink(dst):
        os.unlink(dst)
    elif os.path.exists(dst):
        print(f"  ℹ️ 保留已有本地实体文件（未覆盖）: {dst}")
        return
    os.symlink(src, dst)
    print(f"  🔗 {os.path.relpath(dst, os.path.dirname(dst) if False else dst)} -> {src}")


def main():
    ap = argparse.ArgumentParser(description="重绑剧目工作区到当前大觉母库，或一键初始化新剧目录")
    ap.add_argument("--workspace", required=True, help="目标剧目工作区绝对或相对路径")
    ap.add_argument("--init", action="store_true", help="新建剧目时同步补齐标准目录与本地画风/口味/账本模板")
    args = ap.parse_args()

    ws = os.path.abspath(os.path.expanduser(args.workspace))
    if os.path.realpath(ws) == os.path.realpath(ENGINE_ROOT):
        print("❌ 目标工作区不能是母库自身目录，请指定独立剧目目录。", file=sys.stderr)
        sys.exit(1)

    os.makedirs(ws, exist_ok=True)
    print(f"引擎母库: {ENGINE_ROOT}")
    print(f"剧目目录: {ws}\n")

    if args.init:
        for d in STANDARD_DIRS:
            os.makedirs(os.path.join(ws, d), exist_ok=True)
        for rel in LOCAL_TEMPLATE_FILES:
            src = os.path.join(ENGINE_ROOT, rel)
            dst = os.path.join(ws, rel)
            if os.path.exists(src) and not os.path.exists(dst):
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)
                print(f"  📄 已复制本地模板: {rel}")

    for rel in SYMLINK_ITEMS:
        src = os.path.join(ENGINE_ROOT, rel)
        dst = os.path.join(ws, rel)
        if not os.path.exists(src):
            print(f"  ⚠️ 母库缺少: {rel}")
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.islink(dst):
            os.unlink(dst)
        elif os.path.exists(dst):
            print(f"  ℹ️ 保留已有实体文件/目录（不覆盖）: {rel}")
            continue
        os.symlink(src, dst)
        print(f"  🔗 已绑定: {rel} -> {src}")

    print("\n✅ 工作区软链同步完成！建议下一步运行：")
    print(f'   python3 "{os.path.join(ENGINE_ROOT, "scripts", "project_doctor.py")}" --workspace "{ws}"')


if __name__ == "__main__":
    main()
