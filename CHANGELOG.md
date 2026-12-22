# 版本更新记录（CHANGELOG）

## v2.2.4（2026-12-17）
- **吸纳动作流畅度与物理防穿模三大核心内功（[SKILL.md](director_skill/SKILL.md)）**：
  - 新增**动笔前导演内部推演**（无声意图校验、隐性转身与越位补全、打斗力量弧线，仅内部推演不占正文字数）；
  - 新增**动作物理剥离四步法**（禁用“化作/变成”，锁定实体原貌与能量脱离飞行轨迹，防武器/肢体变形）；
  - 新增**空间清算防穿模铁律**（救场挡刀先写物理清场过程再落位，防角色与武器叠模穿模）。

## v2.2.3（2026-12-17）
- **Stage 2.5 分镜意境透视与修改边界固化**：
  - 升级 [extract_dialogue_sheet.py](scripts/extract_dialogue_sheet.py) `--skeleton` 模式：在不增加额外行数的情况下保留每镜运镜/景别短标签（`短标题｜运镜`），让总控快速体检可直接看清景别与运镜是否贴戏；
  - 升级 [multi_agent_workflow.md](rules_and_guides/multi_agent_workflow.md) 与 [auto_relay_protocol.md](rules_and_guides/auto_relay_protocol.md) Stage 2.5 体检规则：新增主高潮段完整分镜块抽检（对照剧本《本集主基调》/《必保硬节拍》防图文割裂站桩），并锁死“台词无误只局部补镜头细节；改词必先改剧本再同步分镜”的修改边界。

## v2.2.2（2026-12-17）
- **轻量化补强切段因果边界与独立渲染防呆（吸纳 `2.5` 核心防穿帮规则）**：
  - **Stage 1 / 1.5（[script_adaptation_guide.md](rules_and_guides/script_adaptation_guide.md)）**：新增集内「源头切段防穿帮四铁律」（发声/界面启动不分离、常规动作与第一结果/沉降尾同段闭合、多人运动不丢主体），并合入 Stage 1.5 段间过桥 3 问核查；
  - **Stage 2（[SKILL.md](director_skill/SKILL.md) / [storyboard_and_script_guide.md](rules_and_guides/storyboard_and_script_guide.md)）**：将“末镜必须停在动作惯性半空”修正为“常规段优先收完第一结果与沉降尾再切，仅刻意悬念钩子或显式跨段同动作承接才停在动作惯性”，并补齐多人运动独立渲染防丢人要求；
  - **Stage 2.5（[multi_agent_workflow.md](rules_and_guides/multi_agent_workflow.md) / [auto_relay_protocol.md](rules_and_guides/auto_relay_protocol.md)）**：6 维只读体检第 4 维增加“遮住上段单看本段”独立核查（防多人丢同伴/丢方向及发声/界面/普通动作硬切）。

## v2.2.1（2026-12-17）
- **融入「关键屏幕信息【信息音频】强制可听化与知情范围隔离」机制（防 AI 屏幕文字乱码兜底）**：
  - **规则协同更新（`project_style_and_rules.md` / `script_adaptation_guide.md` / `director_skill/SKILL.md` / `storyboard_and_script_guide.md` / `multi_agent_workflow.md` / `auto_relay_protocol.md`）**：
    - 在保持「0 叙事旁白、0 画外 OS」前提下，为命中「屏幕乱码剥离测试」的剧情承载型屏幕信息（系统光幕、天榜、任务警告、关键私信、设备读数等）开放受控 `【信息音频】` 兜底音轨；
    - 强制区分 `剧内`（明确具体可闻范围）与 `观众层`（`可闻范围：仅观众`，严禁现场角色代读或触发剧内角色听觉因果）；
    - 规定信息音频文字单条/单镜硬上限 `80 字`，按 `3.5～4.5 字/秒` 实算时长并与并行动作/微反应取 `max` 计时。
  - **脚本与同步全链路适配**：
    - 升级 [validate_script.py](scripts/validate_script.py)（识别 `【信息音频：...】` 元数据、拦截“仅显示无人朗读”与占位词、强制校验 `观众层->仅观众` 与 `80 字` 屏幕信息硬上限、放行信息音轨发声主体）；
    - 升级 [validate_storyboard.py](scripts/validate_storyboard.py)（支持 `【信息音频】：...` 镜头校验、按 `5.0 字/秒` 语速上限复核信息音清晰度、拦截“仅显示无人朗读”与占位词、识别 `系统信息音轨`/`界面信息音轨` 为无实体音轨）；
    - 升级 [check_continuity.py](scripts/check_continuity.py)（除台词 1:1 对齐外，同步核验剧本 `【信息音频】` 条目在分镜中未遗漏）；
    - 升级 [extract_dialogue_sheet.py](scripts/extract_dialogue_sheet.py)（在审校单与 `--skeleton` 中透出 `[信息音：...]` 层级与可闻范围标签）；
    - 升级 [sync_to_moyuwan.mjs](sync_to_moyuwan.mjs)（入库墨鱼丸时自动剥离纯制作层 `【信息音频】：...` 元数据行，只保留干净 `【台词】：发声主体：“正文”` 提示词送入视频生成）。

## v2.2.0（2026-12-12）
- **通用母版重磅升级（因果闭环＋台词盲听主谓宾＋单棒顺写＋禁止拆东墙补西墙＋三脚本硬闸门＋允许道具实字）**：
  - **架构与工作流防回归升级（`multi_agent_workflow.md` / `script_adaptation_guide.md` / `auto_relay_protocol.md`）**：
    - 新增通用版 [auto_relay_protocol.md](rules_and_guides/auto_relay_protocol.md)（人工/自动双模式切换、单窗口配额接力与防漂移自动审核口令）；
    - Stage 0 新增置顶 **《单元四维锁死表》**（独立时钟轴、一句话空间拓扑图防一卡两用、道具伤势生命周期、情绪与观察者轮换）；
    - Stage 1 确立分集剧本为台词唯一真相源，放宽自然口语为 `6～20 字`（纯台词推荐 `380～650 字`），第 1 集起强制落盘结构化 **《本集交接因果卡》**；
    - Stage 1.5 废除《假设清单》放行权，确立**两遍盲审法**与 **「台词盲听可读原则」**（严禁无主语/无动词的“名词清单式电报句”与双代词/模糊指代歧义），改稿先标“0 修改锁定段”仅做局部外科 `edit_file`；
    - Stage 2 废除多棒并行盲写，改为**默认单棒顺写**（≥7 段仅允许抽 `--skeleton` 顺序接力）；Stage 2.5 强制代码硬闸门并确立 **「严禁拆东墙补西墙」**（加词加时直接顺延段总时长并同步账本，绝不挤压其他正常镜头）。
  - **画风、特效与线索道具规范升级（`project_style_and_rules.md` / `storyboard_and_script_guide.md` / `director_skill/SKILL.md`）**：
    - 放开剧情内部线索道具自然显示清晰精炼的中文与数字文字（日记、旧信、账页、名片、卷宗、门牌、终端屏幕等），仅保留禁画外附加字幕、平台水印与弹幕漂浮 UI 红线；
    - 确立局部特效「按单集主基调定调 · 选最合适 · 不为加而加」与角色换装变体名「严禁夹带其他角色名」防串脸铁律。
  - **质检与同步脚本全面升级**：
    - 新增跨集连贯性核验脚本 [check_continuity.py](scripts/check_continuity.py)（全量核验跨集时钟单调不倒流、台词 1:1 严格对齐剧本与账本总秒数一致）；
    - 升级 [validate_script.py](scripts/validate_script.py)（第 1 集起强制校验《本集交接因果卡》＋盲听双代词/模糊指代预警）、[validate_storyboard.py](scripts/validate_storyboard.py)（新增外框未出镜人物反查、镜内时钟与段首锚点一致性 Error 硬拦截、台词盲听扫描、引号内草稿词豁免、演播室短切软上限 32s）、[validate_asset_cards.py](scripts/validate_asset_cards.py)（拦截变体名跨角色污染）、[extract_dialogue_sheet.py](scripts/extract_dialogue_sheet.py)（新增 `--skeleton` 剥壳骨架抽提）及 [sync_to_moyuwan.mjs](sync_to_moyuwan.mjs)（精准段数校验与容错清洗）。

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
