# 大觉工作流 v3.0.0 总控调度与上下游解耦架构规范（上游热插拔 × 墨鱼丸硬契约锁死版）

> **核心全局架构（上下游彻底解耦）**：
> - **上游可变创作区（Step 1 大纲 → Step 2A 剧本 → Step 2B 拆段 → Step 3 导演分镜）**：负责把小说/原稿变成剧本和分镜。**允许随时切换、升级、热插拔不同的创作 Skill**（当前默认引擎为 v3.0.0：弹性切章 3D 剧作 ＋ V6.3 事件状态机纯拆段 ＋ 电影导演 17 条铁律与双向定秒）。
> - **中间标准接口契约（只读锁死 · 严禁损伤）**：[`rules_and_guides/moyuwan_io_contract.md`](moyuwan_io_contract.md) 定义下游墨鱼丸消费的两大标准端口（① 分镜格式端口；② 资产图与出卡端口），由独立脚本 **`scripts/validate_moyuwan_contract.py`** 与 **`scripts/validate_asset_cards.py`** 守门。
> - **下游稳定执行区（Step 4 资产出卡 & 墨鱼丸同步）**：**100% 锁定保护**原汁原味的 **MJ `--profile j43anr6` / GPT 双轨资产出卡标准** 与 **墨鱼丸 / 审片台无缝同步交付层**（`sync_to_moyuwan.mjs`、`moyuwan_adapter.mjs`）。无论上游如何切换小说/剧本/分镜 Skill，**绝不损伤下游接入端口**。

```text
【上游：内容创作与视听转译区（可自由切换/魔改 Skill）】
  Step 1 分集大纲 ─▶ Step 2A 改编剧本 ─▶ Step 2B V6.3 拆段 ─▶ Step 3 导演分镜 Skill
                                                                     │
   ══════════════════════════════════════════════════════════════════▼══════════════════════════════════════════════════════════════════
   【中间保护层：墨鱼丸接出 / 接入硬契约（rules_and_guides/moyuwan_io_contract.md · 只读锁死）】
     ① 分镜接口校验：python3 scripts/validate_moyuwan_contract.py（外框6行/纯资产名/段标题/首代码块/逐镜锚点）
     ② 资产图接口校验：python3 scripts/validate_asset_cards.py（双轨出卡结果.md + 账本白名单一致）
   ══════════════════════════════════════════════════════════════════▼══════════════════════════════════════════════════════════════════
                                                                     │
【下游：墨鱼丸工作台 + 导演审片台（稳定生产消费端）】
  sync_to_moyuwan.mjs（热桥 Staging 候选轨 + 任务熔断）─▶ project_doctor.py 全绿 ✅ ─▶ 出片
```

---

## 一、 核心设计原则

1. **总控零长篇写稿、专注调度与硬质检**：主会话仅用 `scripts/locate_chapters.py --workspace <项目目录>` 定位章节行号、派发用完即弃的空白子代理、维护账本与品味库、实跑确定性校验脚本（`validate_script.py` / `validate_storyboard.py` / `check_continuity.py` / `validate_asset_cards.py` / `project_doctor.py`）与墨鱼丸同步。
2. **严格上下文隔离（上下游绝不串味）**：
   - **上游剧作与拆段（禁读 `director_skill/SKILL.md`）**：不写运镜/画质/负面提示词，只专注剧情闭环、高潮钩子、台词血肉、物理因果与 V6.3 事件拆段；
   - **下游视听导演（禁读原著小说）**：100% 忠实磁盘最新版已拆段剧本的台词与【信息音频】，全部算力投入表演设计、运镜调度、17 条铁律与双向定秒；
   - **资产出卡与画风解耦**：每个项目由独立本地文件 `rules_and_guides/project_style_and_rules.md` 锁定画风前缀与 MJ/GPT 双轨出卡标准，互不污染。
3. **极简双人工节点（前台分镜单一入口）**：
   - **★ 人工关卡 ①**：每 5 集拍板一次 **Step 1 单元分集大纲**（可在对话或审片台「📖 小说原著」一键拍板）；
   - **★ 人工关卡 ②**：第 1 集一条龙跑完（剧本 → V6.3 拆段 → 3D 导演分镜 → 资产出卡 → 推入审片台与墨鱼丸）后，在分镜/审片台看片定调；第 2 集起错峰流水线高速推进。
4. **子代理用完即弃 ＋ 5 分钟看门狗 ＋ 满批换窗**：所有子代理落盘后销毁，仅靠磁盘文件接力；派发重型子代理必挂 `schedule` 看门狗；每 2～3 集或 1 个 5 集单元归档 `.handoff/LATEST.md` 换新窗防注意力衰减。

---

## 二、 v3.0.0 新三段式全栈流水线（4 大步闭环）

```text
═══════════════════════════════════════════════════════════
【上游①：剧作工坊】（只读 script_adaptation_guide.md，禁读 SKILL.md）
═══════════════════════════════════════════════════════════

Step 1：5 集单元分集大纲（arc_planner，每 5 集新开空白子代理）
   ├─ 只读：原著切片（locate_chapters.py 定位）+ 全书宏观图谱.md + assets_and_progress.md + script_adaptation_guide.md + taste_script.md
   ├─ 做：按剧情精彩度与情绪闭环弹性分集（第 1 集 1～5 章，第 2 集起 1～3 章/支持半章切，严禁机械按 2 章硬切）；置顶《单元四维锁死表》；写前 10 秒黄金开场与 15s→5s 断头台同帧咬合
   ├─ 产：02_拆段大纲/第XX-XX集_分集大纲.md
   └─ ★ 人工关卡 ①：导演拍板 5 集怎么切

Step 2：单集改编正式剧本 ＋ V6.3 纯拆分计时（script_writer，默认 1 棒合并直出提速）
   ├─ 只读：本集锁定章节切片 + 已拍板大纲 + 上一集《台词审校单.md》/《分集剧本.md》+ 上一集《交接因果卡》+ assets_and_progress.md + script_adaptation_guide.md + segment_splitter_v63.md + taste_script.md + project_style_and_rules.md
   ├─ 做：先按 script_adaptation_guide.md 写足高潮前置、无情脱水 6 法则、认知时空墙、对话 5 铁律、动作三元因果链、3D 大片五维视觉细节（1500～5000 字），随即按 segment_splitter_v63.md 完成 V6.3 语义归属/沉降尾/信息音频可听化/17～30 秒弹性装箱（不死卡 4–7 段），附抖音精选 4 标准 + 物理因果自检 + 《本集交接因果卡》
   ├─ 产：02_拆段大纲/第XX集_分集剧本.md
   └─ 闸门：python3 scripts/validate_script.py 02_拆段大纲/第XX集_分集剧本.md（0 Error 放行；仅超长复杂集按需拆 2A/2B）

═══════════════════════════════════════════════════════════
【上游③：3D 电影导演分镜 ＋ 双向定秒质检】（可热插拔 Skill · 禁读原著小说）
═══════════════════════════════════════════════════════════

Step 3：多镜分镜提示词落地（storyboard_drafter，默认全集 1 棒顺写到底提速）
   ├─ 只读：磁盘最新版 02_拆段大纲/第XX集_分集剧本.md + rules_and_guides/moyuwan_io_contract.md（锁死外壳）+ director_skill/SKILL.md + storyboard_and_script_guide.md + project_style_and_rules.md + taste_storyboard.md + assets_and_progress.md + 上一集末段锚点
   ├─ 做：先读懂情感意图与表演设计 → 再写运镜与 17 条铁律（零模糊代词/零外貌描写/绝对坐标系/角力锁死/反打背景绑定/物理剥离/空间清算/发声分轨克制/音色去情绪化）；严格执行 008 按单镜内容双向定秒（1.0–1.8s 短动作特写、1.4–3.6s 阶梯台词、≤4.8s 极少长镜、净语速 ≤6.0 字/秒、【信息音频】独立成行）；原字复用项目 5 段画风前缀，外壳严格遵守 moyuwan_io_contract.md
   ├─ 产：03_分镜成品/第XX集.md
   └─ 硬闸门（1 秒本地三脚本，0 Error 才放行）：
        python3 scripts/validate_moyuwan_contract.py 03_分镜成品/第XX集.md（下游墨鱼丸接口硬守门 · 换任何 Skill 必过）
        ＋ python3 scripts/validate_storyboard.py 03_分镜成品/第XX集.md（大觉 3.0 双向定秒与导演质量哨兵）
        ＋ python3 scripts/check_continuity.py --workspace <项目目录> [集号]

═══════════════════════════════════════════════════════════
【下游接口与交付层：资产图出卡 & 墨鱼丸同步（只读锁死保护区）】
═══════════════════════════════════════════════════════════

Step 4：抽提收口 ＋ MJ/GPT 双轨出卡 ＋ 推入审片台与墨鱼丸
   ├─ 抽提：extract_dialogue_sheet.py 生成台词审校单；extract_asset_brief.py 生成 _asset_brief_epXX.md；更新 assets_and_progress.md/.json
   ├─ 出卡（asset_card_artist）：严格按 project_style_and_rules.md 第三节（全量一键直出 ＋ MG --profile j43anr6 双轨标准）输出 04_资产与参考图/出卡结果.md → validate_asset_cards.py 0 Error
   ├─ 交付：sync_to_moyuwan.mjs --workspace <项目目录> 免重启推入墨鱼丸 Staging 候选轨 → 实跑 project_doctor.py 全绿 ✅
   └─ ★ 人工关卡 ②（第 1 集）：导演在审片台/墨鱼丸看片定调；改稿走分镜单一入口（L1 调镜 / L2 改词自动 sync_storyboard_to_script.py 反向同步剧本 / L3 replaceSegments 多段重排）
```

---

## 三、 交付自检红线（全项目通用）

凡执行过「新建项目 / 清空重置 / 绑定剧目 / 同步墨鱼丸 / 重启服务」，汇报前必实跑 `python3 scripts/project_doctor.py --workspace <项目目录>`，退出码 0 才允许汇报完成；需要导演拍板时后台挂起 `python3 scripts/wait_gate.py --workspace <项目目录>`。

---

## 四、 上游 Skill 热插拔切换守则（不损伤墨鱼丸铁律）

1. **允许自由替换/迭代的上游文件**：`script_adaptation_guide.md`（小说→剧本）、`segment_splitter_v63.md`（剧本拆段）、`director_skill/SKILL.md` 与 `storyboard_and_script_guide.md`（分镜导演方法论）。
2. **严禁被上游切换波及的锁死保护区**：`rules_and_guides/moyuwan_io_contract.md`、`rules_and_guides/project_style_and_rules.md`、`scripts/validate_moyuwan_contract.py`、`scripts/validate_asset_cards.py`、`sync_to_moyuwan.mjs`、`tools/moyuwan_adapter.mjs`。
3. **切换验证底线**：无论上游更换为哪套新分镜 Skill，落盘后必须先实跑 `python3 scripts/validate_moyuwan_contract.py 03_分镜成品/第XX集.md --assets 04_资产与参考图/出卡结果.md`（0 Error），确保下游墨鱼丸接入端口零损伤。
