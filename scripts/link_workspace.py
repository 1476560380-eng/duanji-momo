#!/usr/bin/env python3
"""
大觉工作流 v3.3.0 · 多项目软链修复 & 一键开新剧脚本（link_workspace.py）

用途：
1. 换一台新电脑后，把旧剧目目录拷过来，1 秒把里面所有指向旧电脑路径的死软链重绑到当前母库；
2. 开一本新书时，1 秒在指定目录建好标准目录结构、软链全部母库规范与脚本，并复制项目本地画风/口味/账本/配置模板与入口 AGENTS.md。

用法：
  # 换电脑重绑现有剧目软链（不会覆盖你的 01/02/03/04/05 正文、画风包、口味库、总账本）
  python3 scripts/link_workspace.py --workspace "/path/to/我的剧目工作区"

  # 一键初始化全新剧目工作区
  python3 scripts/link_workspace.py --workspace "/path/to/新剧目录" --init
"""
import argparse
import json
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

        # 补齐项目级 pipeline.config.json（仅缺失时生成，不覆盖已有配置）
        cfg_dst = os.path.join(ws, "pipeline.config.json")
        cfg_tpl = os.path.join(ENGINE_ROOT, "pipeline.config.example.json")
        if not os.path.exists(cfg_dst) and os.path.exists(cfg_tpl):
            try:
                cfg = json.load(open(cfg_tpl, encoding="utf-8"))
                ws_name = os.path.basename(ws.rstrip(os.sep)) or "新剧目"
                cfg["projectName"] = ws_name
                cfg["projectDir"] = ws
                cfg["engineRoot"] = ENGINE_ROOT
                if isinstance(cfg.get("module3_moyuwan_delivery"), dict):
                    cfg["module3_moyuwan_delivery"]["moyuwanDramaName"] = ws_name
                    cfg["module3_moyuwan_delivery"]["wsId"] = ws_name
                with open(cfg_dst, "w", encoding="utf-8") as f:
                    json.dump(cfg, f, ensure_ascii=False, indent=2)
                    f.write("\n")
                print("  📄 已生成项目配置: pipeline.config.json")
            except Exception as exc:
                print(f"  ⚠️ 生成 pipeline.config.json 失败: {exc}")

        # 补齐项目级 AGENTS.md（仅缺失时生成，不覆盖已有自定义入口）
        agents_dst = os.path.join(ws, "AGENTS.md")
        if not os.path.exists(agents_dst):
            ws_name = os.path.basename(ws.rstrip(os.sep)) or "新剧目"
            agents_txt = f"""# 《{ws_name}》— AI 总控入口指南（AGENTS.md）

本目录通过软链接挂载大觉工作流母库（`{ENGINE_ROOT}`）。每次开启新会话必须先读：

1. **总纲与交接**：
   - 编排总纲：`rules_and_guides/multi_agent_workflow.md`
   - 端到端对接手册：`{ENGINE_ROOT}/MIGRATION_AND_AI_HANDOFF_GUIDE.md`
   - 跨窗交接（若存在）：`.handoff/LATEST.md`
2. **本项目本地真相源（不被母库覆盖）**：
   - 总账本：`context_and_assets/assets_and_progress.md` / `.json`
   - 画风与出卡规范：`rules_and_guides/project_style_and_rules.md`
   - 导演与编剧品味库：`rules_and_guides/taste_script.md`、`rules_and_guides/taste_storyboard.md`
   - 流水线配置：`pipeline.config.json`
3. **强制质检闭环（全部 0 Error 才可推送墨鱼丸）**：
   - `python3 scripts/validate_storyboard.py 03_分镜成品/第XX集.md --workspace "{ws}"`
   - `python3 scripts/validate_moyuwan_contract.py 03_分镜成品/第XX集.md --workspace "{ws}"`
   - `python3 scripts/validate_ui.py 03_分镜成品/第XX集.md --workspace "{ws}"`
   - `python3 scripts/validate_ai_pitfalls.py 03_分镜成品/第XX集.md --workspace "{ws}"`
   - `python3 scripts/check_continuity.py --workspace "{ws}" <起集> <止集>`
   - `node sync_to_moyuwan.mjs --workspace "{ws}" --staging`
   - `python3 scripts/project_doctor.py --workspace "{ws}"`
"""
            with open(agents_dst, "w", encoding="utf-8") as f:
                f.write(agents_txt)
            print("  📄 已生成项目入口: AGENTS.md")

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
