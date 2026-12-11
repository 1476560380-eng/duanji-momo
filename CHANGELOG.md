# 版本更新记录（CHANGELOG）

## v2.1.1（2026-12-12）
- **标杆拉片 SOP 与出卡防串位/高精致服饰规则升级**：
  - 新增 `rules_and_guides/benchmark_reverse_engineering_sop.md`：固化开新题材或瓶颈调优时的“三级启动判断 + 四步拉片逆向拆解与双层规则写回 SOP”及模板 A/B 一键投喂指令。
  - 将 `rules_and_guides/project_style_and_rules.md` 与 `rules_and_guides/script_adaptation_guide.md` 的资产建卡规则从“三刀切”升级为**「专卡防串位」**（凡承担交互/台词/动作的临时配角/NPC 必建 `C` 卡、高频手持与关键交互物件必建 `P` 卡，仅固定场景大件融景与纯背景无特写小摆件免卡）。
  - 在 `rules_and_guides/project_style_and_rules.md` 第四节新增**「全员服饰高精致度、严禁过于朴素」**铁律（靠风格流派与配色体系拉开角色区分，严禁靠廉价/朴素装做反差）。

## v2.1.0（2026-12-11）
- **上下半场彻底解耦流水线（v2.1）升级**：
  - 新增 `rules_and_guides/script_adaptation_guide.md` 与 `scripts/locate_chapters.py`、`scripts/validate_script.py`：引入 Stage 0（5 集单元统筹）、Stage 1（分集剧本撰写）、Stage 1.5（导演盲审真剧本）上半场剧作工坊；在写分镜前一次性定死大纲、台词与断头台咬合，取消下半场二次审台词打断。
  - 下半场 `director_skill/SKILL.md` 与 `rules_and_guides/multi_agent_workflow.md` 升级为 `15～45` 秒三档弹性时长（单主场景高潮可达 `36～45s`，跨场景维持 `20～32s`）、总控锁死交接点后前后半集并行、以及 `Stage 2.5` 前置脚本扫描（0 Error / 0 Warning 直通跳过）。
  - 新增 `scripts/validate_asset_cards.py` 出卡硬质检（白名单对齐、场景交互支点、`≤ 1000` 字符防呆与角色零特效常态拦截）；升级 `scripts/validate_storyboard.py`、`scripts/extract_dialogue_sheet.py` 与 `sync_to_moyuwan.mjs`（忽略 `_` 临时分片、兼容全半角无对白标定）。
  - 完善 `context_and_assets/assets_and_progress.md` / `.json` 空白模板，新增 `近 3 集高光技法与套路避重摘要` 与 `45 秒` 规则清单字段。

## v2.0.1（2026-12-08）
- **场景出卡防呆与墨鱼丸保图同步升级**：
  - `rules_and_guides/project_style_and_rules.md` 第四节补全场景卡 3 条通用防呆规则（交互大件必现/手持小件隔离、少而宏大高频建筑词＋独立材质与光影句、`sunken`/`dock`/`front+back wall` 空间词禁用与 `≤ 1000` 字符红线）及角色卡高颜值防撞脸规范。
  - `sync_to_moyuwan.mjs` 将跳过条件从 `a.locked || a.images.length > 0` 调整为仅 `a.locked`，实现**保留墨鱼丸已有历史图片的同时，同步更新未锁定资产的提示词与中文简述**。

## v2.0.0（2026-12-08）
- **多画风通用母版独立发布（零旧作残留）**：
  - 从生产实战母版完整剥离具体小说章节、分镜成品、资产出卡图与进度账本，重置为空白新书模板。
  - **画风与特效解耦**：将 `director_skill/SKILL.md` 中硬编码的《双城之战》3D 画风与“禁 2D”限制抽离为槽位引用；在 `rules_and_guides/project_style_and_rules.md` 内置 **预设 A（Fortiche 3D＋多元局部 2D 叠画）**、**预设 B（高精 2D 日漫）**、**预设 C（新中式国风仙侠/水墨）** 及 **自定义 D**，实现基底画风、负面提示词与配套特效库三者联动切换。
  - **完整继承 v1.5.15 全部生产与质检能力**：多智能体四阶段用完即弃流水线（2～3 段/批防卡死）、Stage 2.5 纯台词盲读关、Stage 3 `extract_dialogue_sheet.py` 30 秒纯台词审校单、全片 0 旁白与禁靠屏幕乱码传信息铁律、`validate_storyboard.py` 非阻塞语速哨兵与每段特效计数透明打印、以及墨鱼丸一键开关门双入库。
