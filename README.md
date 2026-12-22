# AI 漫剧 / 短剧分镜导演系统 —— 多画风通用母版（v2.3.0）

本仓库为**「零旧作残留、多画风可切换」**的 AI 漫剧/短剧分镜生产通用母版，已将导演时序铁律、多智能体双轨流水线（`manual` 手动审片台极速直通＋防偷懒质量锚点＋`active_marks.json` 双向对接＋L1/L2/L3 三级回查；`auto` 完整保留全套 AI 盲审与熔断）、声画并行原子读秒、AI 空间防崩坏铁律、多工作区本地硬质检脚本与墨鱼丸一键同步全部封装完毕，可直接用于任意题材与任意画风（3D CG / 纯 2D 日漫 / 新中式国风仙侠 / 自定义画风）的长篇小说改编。

## 一、 目录结构

```text
.
├── README.md                                          # 本说明与开新书启动指南
├── 01_原著小说/                                        # 【把新小说放这里】支持 .txt / .md 原文文件
├── 02_拆段大纲/                                        # Stage 0 分集大纲、Stage 1.5 定稿剧本 & 台词审校单
├── 03_分镜成品/                                        # 每集多镜分镜提示词定稿
├── 04_资产与参考图/                                    # 四类资产参考图与出卡结果目录
├── director_skill/
│   └── SKILL.md                                       # 核心分镜导演规范（已与画风解耦）
├── rules_and_guides/
│   ├── project_style_and_rules.md                     # 【画风预设包中心】3D / 2D日漫 / 国风仙侠 / 自定义
│   ├── multi_agent_workflow.md                        # 多智能体上下半场解耦调度与防回归规范（v2.2）
│   ├── script_adaptation_guide.md                     # 【上半场】小说改 AI 漫剧剧本规范（v2.2）
│   ├── storyboard_and_script_guide.md                 # 【下半场】分镜提示词撰写与导演拍法指南（v2.2）
│   ├── auto_relay_protocol.md                         # 人工/自动双模式调度与防漂移自动审核口令协议
│   └── benchmark_reverse_engineering_sop.md           # 【前置/迭代】标杆拉片逆向拆解与规则迭代 SOP
├── scripts/
│   ├── locate_chapters.py                             # 零原文污染章节行号定位
│   ├── validate_script.py                             # 上半场剧本硬质检（字数/交接因果卡/盲听代词/禁词）
│   ├── validate_storyboard.py                         # 下半场分镜硬质检（秒数/镜内时钟/外框人物/语速/盲听）
│   ├── check_continuity.py                            # 跨集连贯性硬核验（跨集时钟/台词1:1对齐/账本总秒数）
│   ├── validate_asset_cards.py                        # 出卡硬质检（白名单/零特效/跨角色名污染/交互支点）
│   ├── extract_dialogue_sheet.py                      # 一键抽提纯台词审校单与 --skeleton 骨架
│   ├── extract_asset_brief.py                         # 一键抽提本集资产交互规格简报
│   └── normalize_headings.mjs                         # 墨鱼丸标题与正文清洗模块
├── context_and_assets/
│   ├── assets_and_progress.md                         # 空白新书资产库与剧情断点账本
│   └── assets_and_progress.json                       # 空白新书结构化进度配置
├── sync_to_moyuwan.mjs                                # 墨鱼丸分镜与素材卡双入库同步脚本
├── 一键同步到墨鱼丸.command                            # Mac 双击一键开关门同步入口
├── VERSION                                            # 当前母版版本号（2.2.4）
└── CHANGELOG.md                                       # 版本更新记录
```

## 二、 开新书 3 步启动

1. **选定/定制画风包**：打开 `rules_and_guides/project_style_and_rules.md`，在【当前激活画风包】选择 `预设 A（双城 3D＋局部 2D 叠画）`、`预设 B（高精 2D 日漫）`、`预设 C（新中式国风仙侠）` 或填写 `自定义 D`（基底画风、负面提示词与配套特效工具箱会自动联动）。
2. **放入原著小说**：将新小说的 `.txt` 或 `.md` 文件放入 `01_原著小说/`，并在 `context_and_assets/assets_and_progress.md` / `.json` 填入书名。
3. **指派总控开工**：对 AI 总控下达指令：
   > “你是本项目的总控指挥官（零原文污染、只做调度与质检，遵循 v2.2 因果闭环＋半自动卡点流水线）。请按顺序读取 `README.md`、`rules_and_guides/multi_agent_workflow.md`、`rules_and_guides/script_adaptation_guide.md`、`rules_and_guides/project_style_and_rules.md`、`rules_and_guides/auto_relay_protocol.md`、`context_and_assets/assets_and_progress.md`，用 `scripts/locate_chapters.py` 查看章节行号并按当前进度断点继续推进（若新开 5 集单元先跑 Stage 0）。”
