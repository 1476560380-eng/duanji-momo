# AI 漫剧 / 短剧分镜导演系统 —— 多画风通用母版（v2.0.0）

本仓库为**「零旧作残留、多画风可切换」**的 AI 漫剧/短剧分镜生产通用母版，已将导演时序铁律、多智能体隔离流水线、台词盲读与审校单、防偷懒质检与墨鱼丸一键同步全部封装完毕，可直接克隆用于任意题材与任意画风（3D CG / 纯 2D 日漫 / 新中式国风仙侠 / 自定义画风）的长篇小说改编。

## 一、 目录结构

```text
.
├── README.md                                          # 本说明与开新书启动指南
├── 01_原著小说/                                        # 【把新小说放这里】支持 .txt / .md 原文文件
├── 02_拆段大纲/                                        # Stage 1 拆段规划 & Stage 3 纯台词审校单
├── 03_分镜成品/                                        # 每集多镜分镜提示词定稿
├── 04_资产与参考图/                                    # 四类资产参考图与出卡结果目录
├── director_skill/
│   └── SKILL.md                                       # 核心分镜导演规范（已与画风解耦）
├── rules_and_guides/
│   ├── project_style_and_rules.md                     # 【画风预设包中心】3D / 2D日漫 / 国风仙侠 / 自定义
│   ├── multi_agent_workflow.md                        # 多智能体总控调度与上下文隔离规范
│   └── storyboard_and_script_guide.md                 # 分镜提示词撰写与剧本拆分实操指南
├── scripts/
│   ├── validate_storyboard.py                         # 硬质检（秒数/外框/红线词/语速哨兵/特效计数）
│   ├── extract_dialogue_sheet.py                      # 一键抽提 30 秒纯台词审校单
│   ├── extract_asset_brief.py                         # 一键抽提本集资产交互规格简报
│   └── normalize_headings.mjs                         # 墨鱼丸标题与正文清洗模块
├── context_and_assets/
│   ├── assets_and_progress.md                         # 空白新书资产库与剧情断点账本
│   └── assets_and_progress.json                       # 空白新书结构化进度配置
├── sync_to_moyuwan.mjs                                # 墨鱼丸分镜与素材卡双入库同步脚本
├── 一键同步到墨鱼丸.command                            # Mac 双击一键开关门同步入口
├── VERSION                                            # 当前母版版本号（2.0.0）
└── CHANGELOG.md                                       # 版本更新记录
```

## 二、 开新书 3 步启动

1. **选定/定制画风包**：打开 `rules_and_guides/project_style_and_rules.md`，在【当前激活画风包】选择 `预设 A（双城 3D＋局部 2D 叠画）`、`预设 B（高精 2D 日漫）`、`预设 C（新中式国风仙侠）` 或填写 `自定义 D`（基底画风、负面提示词与配套特效工具箱会自动联动）。
2. **放入原著小说**：将新小说的 `.txt` 或 `.md` 文件放入 `01_原著小说/`，并在 `context_and_assets/assets_and_progress.md` / `.json` 填入书名。
3. **指派总控开工**：对 AI 总控下达指令：
   > “你是本项目的总控指挥官（零原文污染、只做调度与质检）。请按顺序读取 `README.md`、`rules_and_guides/multi_agent_workflow.md`、`rules_and_guides/project_style_and_rules.md`、`director_skill/SKILL.md`、`context_and_assets/assets_and_progress.md`，然后定位第 1 章行号并启动 Stage 1。”
