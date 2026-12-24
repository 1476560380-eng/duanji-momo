# 大觉工作流 v3.1.0 总控调度与上下游解耦架构规范（三路并行高速版 × 切缝硬契约 × 墨鱼丸接口锁死）

> **核心全局架构（上下游彻底解耦）**：
> - **上游可变创作区（Step 1 大纲 → Step 2 剧本与 V6.3 拆段 → Step 3 三路并行导演分镜与增量出卡）**：负责把小说/原稿变成剧本、分镜和新增资产卡。**允许随时切换、升级、热插拔不同的创作 Skill**（当前默认引擎为 v3.1.0：弹性切章 3D 剧作 ＋ V6.3 事件状态机纯拆段 ＋ 电影导演 17 条铁律与双向定秒 ＋ 三路并行与切缝硬契约）。
> - **中间标准接口契约（只读锁死 · 严禁损伤）**：[`rules_and_guides/moyuwan_io_contract.md`](moyuwan_io_contract.md) 定义下游墨鱼丸消费的两大标准端口（① 分镜格式端口；② 资产图与出卡端口），由独立脚本 **`scripts/validate_moyuwan_contract.py`** 与 **`scripts/validate_asset_cards.py`** 守门。
> - **下游稳定执行区（资产出卡落盘 & 墨鱼丸零重启热桥同步）**：**100% 锁定保护**原汁原味的 **MJ `--profile j43anr6` / GPT 双轨资产出卡标准** 与 **墨鱼丸 / 审片台无缝同步交付层**（`sync_to_moyuwan.mjs --staging`、`moyuwan_adapter.mjs`）。无论上游如何切换小说/剧本/分镜 Skill，**绝不损伤下游接入端口**。

```text
【上游：内容创作与视听转译区（可自由切换/魔改 Skill）】
  Step 1 单元大纲 ─▶ Wave 1 剧本＋V6.3拆段＋SSOT白名单
                             │
                    [总控签发切缝硬契约]
                    ┌────────┼────────┐
                    ▼        ▼        ▼
            Wave 2 A路     Wave 2 B路  Wave 2 C路（并行）
          (前半段分镜)   (后半段分镜)  (本集增量资产卡)
                    └────────┼────────┘
                             ▼
                Wave 3 合并 ＋ 切缝2镜人工兜底
                             │
   ══════════════════════════▼══════════════════════════
   【中间保护层：墨鱼丸接出 / 接入硬契约（只读锁死）】
     ① 分镜接口校验：validate_moyuwan_contract.py + validate_storyboard.py + check_continuity.py
     ② 资产图接口校验：validate_asset_cards.py（双轨出卡结果.md + 账本白名单一致）
   ══════════════════════════▼══════════════════════════
                             │
【下游：墨鱼丸工作台 + 导演审片台（零重启稳定消费端）】
  sync_to_moyuwan.mjs --staging（热桥候选轨 + 任务熔断）─▶ project_doctor.py 全绿 ✅
```

---

## 一、 核心设计原则

1. **总控零长篇写稿、专注调度与硬质检**：主会话严禁读入 150KB+ 分镜全文或亲自吐长稿，仅用 `scripts/locate_chapters.py --workspace <项目目录>` 定位章节行号、派发用完即弃的空白子代理、签发切缝契约、维护账本与品味库、实跑确定性校验脚本（`validate_script.py` / `validate_storyboard.py` / `validate_moyuwan_contract.py` / `check_continuity.py` / `validate_asset_cards.py` / `project_doctor.py`）与零重启墨鱼丸热桥同步。
2. **严格上下文隔离（上下游绝不串味）**：
   - **上游剧作与拆段（禁读 `director_skill/SKILL.md`）**：不写运镜/画质/负面提示词，只专注剧情闭环、高潮钩子、台词血肉、物理因果、V6.3 事件拆段与**第三节 SSOT 唯一纯资产白名单＋固定音色表**；
   - **下游视听导演（禁读原著小说）**：100% 忠实磁盘最新版已拆段剧本的台词与【信息音频】，全部算力投入表演设计、运镜调度、17 条铁律与双向定秒；
   - **资产出卡与画风解耦**：每个项目由独立本地文件 `rules_and_guides/project_style_and_rules.md` 锁定画风前缀与 MJ/GPT 双轨出卡标准，互不污染。
3. **极简双人工节点（前台分镜单一入口）**：
   - **★ 人工关卡 ①**：每 5 集拍板一次 **Step 1 单元分集大纲**（可在对话或审片台「📖 小说原著」一键拍板）；
   - **★ 人工关卡 ②**：每集一条龙通过热桥推入墨鱼丸 Staging 与审片台后，在分镜/审片台看片微调或拍板；常规生产绝不反复重启墨鱼丸。
4. **子代理用完即弃 ＋ 看门狗 ＋ 单元化换窗防衰减**：
   - 所有子代理完卷即销毁，**派发后严禁中途发 `send_message` 打断重型思考**，必挂 `schedule` 看门狗防静默卡死；
   - **每 3–5 集（1 个单元）** 依托硬盘 4 大账本（`assets_and_progress.md/.json`、口味库、单元大纲、上集交接因果卡）＋ `.handoff/LATEST.md` 主动开全新干净窗口接力，**严禁靠多次 `/compact` 硬撑跑几十集**。

---

## 二、 v3.1.0 三路并行高速流水线（Wave 1 → Wave 2 → Wave 3 闭环）

```text
═══════════════════════════════════════════════════════════
【阶段 0：单元大纲】（每 5 集执行一次，禁读 SKILL.md）
═══════════════════════════════════════════════════════════

Step 1：5 集单元分集大纲（arc_planner，每 5 集新开空白子代理）
   ├─ 只读：原著切片（locate_chapters.py 定位）+ 全书宏观图谱.md + assets_and_progress.md + script_adaptation_guide.md + taste_script.md
   ├─ 做：按剧情精彩度与情绪闭环弹性分集（第 1 集 1～5 章，第 2 集起 1～3 章/支持半章切，严禁机械按 2 章硬切）；置顶《单元四维锁死表》；写前 10 秒黄金开场与 15s→5s 断头台同帧咬合
   ├─ 产：02_拆段大纲/第XX-XX集_分集大纲.md
   └─ ★ 人工关卡 ①：导演拍板 5 集怎么切

═══════════════════════════════════════════════════════════
【Wave 1：剧作 ＋ V6.3 拆段 ＋ SSOT 白名单锁死】（~3.5 分钟，单棒直出）
═══════════════════════════════════════════════════════════

Step 2：单集改编正式剧本 ＋ V6.3 纯拆分计时（script_writer，禁读 SKILL.md）
   ├─ 只读：本集锁定章节切片 + 已拍板大纲 + 上一集《分集剧本.md》交接因果卡 + assets_and_progress.md + script_adaptation_guide.md + segment_splitter_v63.md + taste_script.md + project_style_and_rules.md
   ├─ 做：按 script_adaptation_guide.md 写足高潮前置、脱水 6 法则、认知时空墙、对话 5 铁律、物理三元因果链、3D 五维视觉细节（1500～5000 字），随即按 segment_splitter_v63.md 完成 V6.3 语义归属/沉降尾/信息音频可听化/17～30 秒弹性装箱；
   ├─ 必锁 SSOT：第三节必须逐字锁死本集全部复用/新增的【场景 / 角色 / 道具标准名（顺序编号）】＋【全剧去情绪化固定音色表】，作为 Wave 2 三路并行的唯一命名法典
   ├─ 产：02_拆段大纲/第XX集_分集剧本.md
   └─ 闸门：python3 scripts/validate_script.py 02_拆段大纲/第XX集_分集剧本.md（0 Error 0 Warning 放行）

═══════════════════════════════════════════════════════════
【Wave 2：三路盲跑并行】（~6–7 分钟，较单棒提速 ~42%）
  ※ 常规集（≥ 7 段）默认三路并行；短集（≤ 6 段）可单棒直出
═══════════════════════════════════════════════════════════

总控派发前 30 秒签发【SSOT 白名单 ＋ 切缝硬契约】（详见第五节），随后同回合同时启动 3 个完全独立空白子代理：
   ├─ A 路（Half-1 导演，禁读原著与 B/C 文件）：
   │    写第 01 段～第 mid 段 → 临时 _part1_第XX集.md → 自跑 validate_storyboard.py（0 Error 0 Warning）
   ├─ B 路（Half-2 导演，禁读原著与 A/C 文件）：
   │    写第 mid+1 段～末段 ＋ 末尾五类新增资产汇总 → 临时 _part2_第XX集.md → 自跑 validate_storyboard.py（0 Error 0 Warning）
   └─ C 路（增量资产出卡师，禁读 A/B 文件，~2.5 分钟率先完工）：
        仅据剧本第三节新增白名单，严格按 project_style_and_rules.md（MJ --profile j43anr6 + GPT 双轨）输出本集新增资产卡 → 临时 _epXX_cards.md → 过画风与格式校验（0 Error 0 Warning）

═══════════════════════════════════════════════════════════
【Wave 3：合并收口 ＋ 四脚本硬闸门 ＋ 切缝人工兜底 ＋ 零重启热桥交付】（~30 秒）
═══════════════════════════════════════════════════════════

   ├─ 1. 合并入库：拼接 _part1 + _part2 → 03_分镜成品/第XX集.md；追加 _epXX_cards.md → 04_资产与参考图/出卡结果.md；销毁临时文件与子代理
   ├─ 2. 抽提更新：extract_dialogue_sheet.py 生成台词审校单；更新 assets_and_progress.md/.json
   ├─ 3. 四脚本硬闸门（0 Error 0 Warning 才放行）：
   │      validate_moyuwan_contract.py ＋ validate_storyboard.py ＋ check_continuity.py ＋ validate_asset_cards.py
   ├─ 4. 强制 5 秒人工切缝复查：总控肉眼直查 Seg mid 末镜与 Seg mid+1 首镜（防脚本查不出的 180° 越轴/小道具瞬移/景别撞车）
   └─ 5. 零重启热桥交付：sync_to_moyuwan.mjs --workspace <项目目录> --staging 推入墨鱼丸候选轨 → project_doctor.py 全绿 ✅ → 挂起 wait_gate.py
```

---

## 三、 交付自检红线（全项目通用）

凡执行过「新建项目 / 清空重置 / 绑定剧目 / 同步墨鱼丸 / 重启服务」，汇报前必实跑 `python3 scripts/project_doctor.py --workspace <项目目录>`，退出码 0 才允许汇报完成；需要导演拍板时后台挂起 `python3 scripts/wait_gate.py --workspace <项目目录>`。常规分集同步一律走 `--staging` 热桥，**绝不反复关闭重启墨鱼丸**。

---

## 四、 上游 Skill 热插拔切换守则（不损伤墨鱼丸铁律）

1. **允许自由替换/迭代的上游文件**：`script_adaptation_guide.md`（小说→剧本）、`segment_splitter_v63.md`（剧本拆段）、`director_skill/SKILL.md` 与 `storyboard_and_script_guide.md`（分镜导演方法论）。
2. **严禁被上游切换波及的锁死保护区**：`rules_and_guides/moyuwan_io_contract.md`、`rules_and_guides/project_style_and_rules.md`、`scripts/validate_moyuwan_contract.py`、`scripts/validate_asset_cards.py`、`sync_to_moyuwan.mjs`、`tools/moyuwan_adapter.mjs`。
3. **切换验证底线**：无论上游更换为哪套新分镜 Skill，落盘后必须先实跑 `python3 scripts/validate_moyuwan_contract.py 03_分镜成品/第XX集.md --assets 04_资产与参考图/出卡结果.md`（0 Error），确保下游墨鱼丸接入端口零损伤。

---

## 五、 三路并行切缝硬契约与防翻车铁律（经盲测与同场景极限压测验证）

1. **分镜最多拆 2 路，严禁拆 3～4 路**：A/B 两路并行已可将 Wave 2 耗时砍半且情绪起伏完整；拆过碎会导致切缝翻倍、情绪割裂、上下文重复读取开销陡增。
2. **SSOT 白名单一字不差（防命名与音色漂移）**：剧本第三节写完即锁死本集全部复用/新增资产标准名、非建库日常物品禁入表头 `道具：` 栏清单，以及全剧去情绪化固定音色表（含 `系统/界面信息音轨` 统一音色）；A/B/C 三路拿同一份死名单，严禁自造别名。
3. **选缝优先原则（绝不机械按“一半”硬切）**：在接近中点的段边界中，**优先挑选天然大换场 / 换时段切缝**（如 A 路末段结束在室外/他处，B 路首段切入另一场景/时段，天然零动作与轴线依赖）。
4. **同场景切缝 5 项硬契约（被迫在同场景连续动作处切缝时必签）**：
   A/B 盲测压测证实，无契约裸奔拆分虽能骗过 `validate_storyboard.py`，但会在切缝处出现 180° 镜像越轴、桌面小物件凭空消失、动作倒带与信息音轨音色漂移。同场景切缝必须在 A 路末镜与 B 路首镜 Brief 中同时锁死：
   - **① 分钟级连续时钟**：精确到分钟（同分秒连戏或明确顺延分钟，绝不写模糊“傍晚/上午”）；
   - **② 景别强制避撞**：明确指定 A 末镜景别（如 `中近景`）与 B 首镜切换景别（如 `特写` 或 `全景`），严禁撞车；
   - **③ 180° 空间轴线与人物/光源左右坐标**：写死主人物位于画面左/右、屏幕或主光源从哪侧打来；
   - **④ 桌面/手边关键小物件坐标**：写死杯子/武器/键盘等非建库连续物件在画面中的固定方位；
   - **⑤ 末镜起手姿势与首镜承接动作**：写死 A 末镜定格动作与 B 首镜续接动势，杜绝动作倒带。
5. **合并后 5 秒切缝 2 镜人工复核**：自动化脚本无法判断空间镜像越轴与小物件消失，Wave 3 合并后总控**必须肉眼直查 `Seg mid` 末镜与 `Seg mid+1` 首镜正文**，确认零越轴、零瞬移、零景别撞车后再推墨鱼丸。
