# 大觉漫剧 / 短剧工业化导演工作流 —— 通用母库（v3.3.0 · 完整成果 3.0）

> **核心定位**：一套面向 AI 漫剧 / 3D CG 漫剧 / 真人写实短剧的**端到端自动化工业生产引擎**。  
> 覆盖 **原著拆解 → 5 集单元大纲 → 改编剧本＋V6.3 事件拆段 → 三路并行电影级分镜＋双轨资产/UI/换装出卡 → 5 重确定性脚本质检 → 导演审片台 v3.0.0（①一审/②分镜/③二审/④全功能零崩溃视频生成引擎＋独立并发切排队＋多账号密钥代理桥＋桌面 APFS 零空间原件总汇）→ 墨鱼丸 v1.3.0 热桥免重启同步与 6 大专区外挂插件 → 2+3 零压缩自动切窗接力** 全链路。  
> 📖 **换电脑冷启动 & AI 端到端全链路对接手册**：请直接阅读 **[MIGRATION_AND_AI_HANDOFF_GUIDE.md](MIGRATION_AND_AI_HANDOFF_GUIDE.md)**。

---

## 一、 全系统 5 大组件全景图（谁调用谁）

```text
  [导演（你）]
     ├── Antigravity 总控主窗口（总调度台 · 每 2–3 集自动切新窗，永不压缩）
     │      ├── Wave 1：剧本改编 ＋ V6.3 事件拆段 ＋ 死锁 SSOT 唯一资产/音色白名单
     │      ├── Wave 2（三路并行）：A路前半段分镜 ＋ B路后半段分镜 ＋ C路增量资产卡
     │      ├── Wave 3：合并 → 4 个本地校验脚本（0 Error）＋ 人工 5 秒核切缝 2 镜
     │      ├── 交付：sync_to_moyuwan.mjs --staging 走热桥免重启推墨鱼丸 Staging
     │      └── 接力：scripts/create_handoff_conversation.sh 自动开新干净窗接棒
     │
     ├── 导演审片台（本地 3890 端口 · v3.0.0 · tools/review_server.mjs + tools/review_ui/ + tools/video_studio/）
     │      ├── ①一审 / ②分镜 / ③二审（3档引擎：自动/智谱 glm-5.4/CLI · 模式2青标回滚 · 本地0积分局部补拍拼接 · Gemini FIFO出图 · edge-tts快播）
     │      └── ④视频生成全栈引擎（内置 node:sqlite · 增量SSE零崩溃 · 每通道独立并发1~20 · 灵活切排队/优先插队/3道安全锁 · 即梦CLI/Updream实时积分与多账号隔离 · 桌面APFS零空间总汇夹+_旧版备份）
     │
     └── 墨鱼丸工作台（独立桌面端 · moyuwanwww v1.3.0）
            ├── 本地事务热桥（.runtime-bridge.json + POST /providers/proxy-http 加密密钥零泄密代理桥）
            └── 6大增强插件：丝滑性能总线 / UI双层 / 换装双层 / 坏片补拍 / 5×5宫格选集窗 / 智能寻母版先母后子接力
```

---

## 二、 仓库全模块与脚本清单

### 1. 上游创作与编排规范（可热插拔）
| 文件 | 作用 |
| :--- | :--- |
| [rules_and_guides/multi_agent_workflow.md](rules_and_guides/multi_agent_workflow.md) | **`v3.1.0` 总控编排总纲**：Wave 1→2→3 三路并行架构、5 项切缝硬契约、2+3 零压缩自动切窗协议 |
| [rules_and_guides/script_adaptation_guide.md](rules_and_guides/script_adaptation_guide.md) | **上游① 剧作引擎**：弹性切章、黄金前 10 秒、断头台 15s→5s 同帧咬合、脱水 6 法则、认知时空墙 |
| [rules_and_guides/segment_splitter_v63.md](rules_and_guides/segment_splitter_v63.md) | **上游② V6.3 事件状态机拆段**：冷启动重算、17–30s 装箱、语义归属、沉降尾、屏幕乱码剥离与 `【信息音频】` 隔离 |
| [director_skill/SKILL.md](director_skill/SKILL.md) | **上游③ 电影导演分镜内核**：表演优先、17 条铁律、008 按单镜内容双向定秒、音色去情绪化 8 规则 |
| [rules_and_guides/storyboard_and_script_guide.md](rules_and_guides/storyboard_and_script_guide.md) | 运镜提示词库、电影叙事 5 大增强手法、打斗三级碰撞与动作物理剥离四步法 |
| [rules_and_guides/auto_relay_protocol.md](rules_and_guides/auto_relay_protocol.md) | 无人值守全自动接力协议（含熔断、盲审口令与换窗交接） |
| [rules_and_guides/moyuwan_io_contract.md](rules_and_guides/moyuwan_io_contract.md) | **中间只读接口契约（锁死）**：墨鱼丸分镜外壳 6 行与资产出卡标准接口，严禁损伤 |
| [rules_and_guides/project_style_and_rules.md](rules_and_guides/project_style_and_rules.md) | **项目本地画风包模板**：5 段式固定画风前缀 ＋ **MJ `--profile j43anr6` / GPT 双轨出卡标准**（每部剧本地独立定制，不污染母库） |
| [rules_and_guides/taste_script.md](rules_and_guides/taste_script.md) / [taste_storyboard.md](rules_and_guides/taste_storyboard.md) | 项目本地编剧与导演品味库（永久沉淀修改偏好，跨窗不失忆） |

### 2. 确定性校验与自动化脚本（`scripts/` · 纯标准库零 pip 依赖）
| 脚本 | 用途 |
| :--- | :--- |
| `scripts/validate_script.py` | 校验剧本 V6.3 段长、台词字数、信息音频格式与违规词 |
| `scripts/validate_storyboard.py` | 校验 `008` 双向定秒哨兵（防吞字 & 防发呆）、17 条铁律、前缀与计算器 |
| `scripts/validate_moyuwan_contract.py` | 守门下游墨鱼丸接入契约（外壳 6 行、纯资产名、资产卡结构） |
| `scripts/validate_asset_cards.py` | 校验 MJ/GPT 双轨出卡提示词长度、画风禁词、白名单一致性 |
| `scripts/check_continuity.py` | 跨集连贯性校验（时间轴、台词零丢失、角色音色稳定） |
| `scripts/extract_dialogue_sheet.py` | 从分镜抽提纯台词审校单（支持 `--skeleton` 景别骨架） |
| `scripts/extract_asset_brief.py` | 抽提批次新增资产简报 |
| `scripts/locate_chapters.py` | 毫秒级定位长篇原著章节精确行号（兼容 UTF-8 / GB18030） |
| `scripts/project_doctor.py` | 9 项联通体检（剧库 / 热桥 / 审片台 / 本地与墨鱼丸逐段一致），全绿才可交付 |
| `scripts/wait_gate.py` | 审片台在线接棒监听器（让审片台显示 `🟢 总控 AI 在线接棒中`） |
| `scripts/repair_moyuwan_variants.py` | 检测并修复墨鱼丸换装别名吞并常服角色问题 |
| `scripts/sync_storyboard_to_script.py` | 分镜改词后反向同步回剧本 |
| `scripts/create_handoff_conversation.sh` | **内置自动切窗接力脚本**：通过 Antigravity `ConversationService/CreateConversation` 创建/点火新干净窗口 |
| `scripts/link_workspace.py` | **换电脑软链重绑 & 一键开新剧脚本**（自动修复全部 11 条软链接） |
| `scripts/release_preflight.sh` | **洁净室发版预检门禁**：一键跑完 Node≥22.5 + 全量语法 + 路由闭环 + 隐私密钥扫描 + 3 套 20 项盲测 + 墨鱼丸校验 |

### 3. 审片台 `④ 视频生成` 核心模块（`tools/video_studio/` · 纯 Node 内置零 npm 依赖）
| 文件 | 职责 |
| :--- | :--- |
| `tools/video_studio/sqlite_store.mjs` | 基于 Node 原生 `node:sqlite` 的草稿、版本、任务队列、优先级、通道独立并发配置与标记导出持久化 |
| `tools/video_studio/prompt_assembler.mjs` | 分镜提示词解析、镜头秒数双向推导、全品类穿戴防叠穿自动剥离与资产绑定分析 |
| `tools/video_studio/adapter_runner.mjs` | 全通道统一运行器（即梦 CLI 原生驱动 / 墨鱼丸 `/providers/proxy-http` 零泄密密钥桥 / 多账号防串号隔离 / 实时余额与官方询价 / 跨机 `ffmpeg` 探测） |
| `tools/video_studio/queue_worker.mjs` | 每通道独立并发调度器（1～20 永久记忆）、独立错峰、429 自动等位、尾帧依赖链唤醒与 `caffeinate` 防休眠 |
| `tools/video_studio/video_gen_service.mjs` | 按集秒查、二审同源热同步、批量设参、整集红绿灯总检、标记定稿与桌面总汇编排 |
| `tools/video_studio/unified_export.mjs` | 桌面 APFS 零空间克隆（`cp -c`）原件总汇引擎：`<章>-<段>.mp4` 统一命名、新出片自动追加不覆写旧片、手动同步旧版自动进 `_旧版备份/` |
| `tools/video_studio/videogen_router.mjs` | 33 条 `/api/videogen/*` 生产路由、增量 SSE（1 KB/帧）推送、缩略图金字塔与媒体流服务 |
| `tools/video_studio/video_gen_ui.html` | 零崩溃前端工作台（按需激活编辑器、左栏状态高亮、任务弹窗分页、通道分流与一键总汇同步） |
| `tools/video_studio/tests/` | 4 套可移植回归测试（积分/时长 8/8、并发/切排队/安全锁 6/6、APFS 桌面总汇 6/6、Chrome 零崩溃压测） |

### 3. 导演审片台与墨鱼丸同步层
| 文件 | 用途 |
| :--- | :--- |
| `sync_to_moyuwan.mjs` / `一键同步到墨鱼丸.command` | 优先走热桥 `--staging` 免重启推入墨鱼丸候选轨；支持 `--preflight` 在跑视频任务熔断保护 |
| `tools/review_server.mjs` / `一键打开审片台.command` | 本地 3890 端口审片台后端（集成智谱 `glm-5.3`/`glm-5.4`/`cogview-3-flash`、Antigravity 直发、FrameThrower、FFmpeg 切片、edge-tts 快播） |
| `tools/review_ui/*` | 审片台前端全套（小说原著专房、剧本分镜对照、精审二审对照、快播预演、右侧讨论区） |
| `tools/moyuwan_adapter.mjs` | 墨鱼丸数据目录 100% 只读适配层（自动探测 `MOYUWAN_APP_PATH` / `~/Desktop` / `/Applications`） |
| `tools/methodology_kb/01~12` | 12 份剧作与分镜大师方法论速查库 |

---

## 三、 新电脑 5 分钟一键迁移装机手册（macOS）

换一台全新 Mac 时，只需按下面 **5 步** 即可 100% 复现完整流水线：

### 第 1 步：克隆大觉母库 ＋ 部署墨鱼丸客户端（均已同步到默认 `main` 分支）
```bash
# 1. 拉取大觉工作流母库（规则 + 脚本 + 审片台）
git clone https://github.com/1476560380-eng/duanji-momo.git ~/Downloads/大觉工作流/duanji-momo

# 2. 部署墨鱼丸工作台.app：
#    - 最省事：直接拷贝现有的 墨鱼丸工作台.app 到新电脑 ~/Desktop/ 或 /Applications/，
#      再进其 Contents/Resources/app 执行 git pull origin main 更新到最新 v1.1.41；
#    - 或先装墨鱼丸外壳 .app，再用 github.com/1476560380-eng/moyuwanwww.git（main 分支）
#      替换 Contents/Resources/app 后执行 npm install。
```
> 墨鱼丸 `墨鱼丸工作台.app` 放在 **`~/Desktop/墨鱼丸工作台.app`** 或 **`/Applications/墨鱼丸工作台.app`** 均可自动识别（若放在其他路径，设置环境变量 `export MOYUWAN_APP_PATH="/你的路径/墨鱼丸工作台.app"` 即可）。

### 第 2 步：安装系统命令行依赖（零 npm/pip 项目依赖，只需装 4 个工具）
```bash
# 基础环境（如未安装）
brew install node python3 ffmpeg

# 审片台「▶ 快播」多角色配音预演必需
pip3 install edge-tts

# 可选：若要在审片台内点“AI 生画面 / Gemini 连镜”按钮，安装并登录 gemini-api CLI
```

### 第 3 步：填入本地 API 密钥（严禁提交到 GitHub）
```bash
cd ~/Downloads/大觉工作流/duanji-momo

# 1. 智谱 API 配置（驱动审片台 glm-5.3 讨论区、glm-5.4 秒改快车道、cogview-3-flash 草图）
cp tools/.zhipu_config.example.json tools/.zhipu_config.json
# 编辑 tools/.zhipu_config.json，把 YOUR_ZHIPU_API_KEY_HERE 替换为你的智谱 API Key

# 2. 可选：FrameThrower 影视参考图库配置
cp tools/.framethrower_config.example.json tools/.framethrower_config.json
```
*(也支持直接用环境变量 `ZHIPU_API_KEY` / `ZHIPU_DISCUSS_API_KEY` 覆盖。)*

### 第 4 步：迁移旧剧目 或 一键开新剧（1 秒自动修复软链接）
```bash
# 情况 A：把旧电脑的剧目文件夹（如《他们叫我创世神》）拷过来后，1 秒重绑全部 11 条软链接：
python3 ~/Downloads/大觉工作流/duanji-momo/scripts/link_workspace.py \
  --workspace "/你的路径/他们叫我创世神"

# 情况 B：开一本全新剧目，一键建目录 + 软链母库 + 复制本地画风/口味/账本模板：
python3 ~/Downloads/大觉工作流/duanji-momo/scripts/link_workspace.py \
  --workspace "/你的路径/新剧名称" --init
```

### 第 5 步：启动服务 ＋ Antigravity 开跑第一句话
```bash
# 1. 打开墨鱼丸工作台.app（自动开启本地事务热桥）
# 2. 双击或运行审片台启动器（3890 端口）
open ~/Downloads/大觉工作流/duanji-momo/一键打开审片台.command

# 3. 跑一次项目联通体检，确认全部 ✅
python3 ~/Downloads/大觉工作流/duanji-momo/scripts/project_doctor.py \
  --workspace "/你的路径/他们叫我创世神"
```

在 **Antigravity** 中打开项目工作区后，直接发下面对应的一句话即可启动整套流水线：
- **接手旧剧（如把《创世神》拷到新电脑继续跑）**：
  ```text
  请先阅读 .handoff/LATEST.md 与 rules_and_guides/multi_agent_workflow.md，先跑一次 project_doctor.py 体检，确认全部正常后按 v3.1.1 三路并行 + 2+3 自动切窗接力继续推进。
  ```
- **开一本全新小说/剧本**：
  ```text
  请阅读 AGENTS.md 与 rules_and_guides/multi_agent_workflow.md，我要开新剧《剧名》（原著放在 01_原著小说/），画风用【8K 3D CG / 真人写实 / 2.5D韩漫】，先帮我绑定墨鱼丸并出第 01-05 集单元分集大纲等我拍板。
  ```
> **提示（审片台直连 Antigravity）**：如重开审片台后右上角提示直连断开，在任意 Antigravity 对话里说一句「把当前 Antigravity 端口同步给审片台」，或通过审片台界面触发同步即可恢复一键直发。

---

## 四、 日常生产核心工作法（v3.1.0+ 黄金节奏）

1. **三路并行单集高速生产（~11–12 分钟/集）**：
   - **Wave 1（~3.5 min）**：编剧单棒直出剧本 ＋ V6.3 拆段 ＋ 锁死第三节 SSOT 白名单；
   - **Wave 2（~6–7 min）**：总控选缝（优先大换场；同场景必签 5 项切缝硬契约）后同时派发 **A（前半分镜）＋ B（后半分镜＋新增汇总）＋ C（本集增量资产卡）**；
   - **Wave 3（~30 sec）**：合并 → 4 脚本 0 Error 0 Warning → **总控人工 5 秒专查切缝 2 镜** → `sync_to_moyuwan.mjs --staging` 免重启推送。
2. **2+3 零压缩自动切窗接力（长剧 50–100 集不失忆）**：
   - 每 5 集统筹写 1 份单元大纲，拆成 **起手窗（5 集大纲 ＋ 前 2 集）** → 自动调 `scripts/create_handoff_conversation.sh --prompt` 切到 **收尾窗（后 3 集）** → 单元完结自动开下一单元起手窗写新大纲并停下等导演拍板。
   - 跨窗记忆 100% 依靠硬盘 4 大账本（`assets_and_progress.md/.json`、口味库、单元大纲、上集交接因果卡）＋ `.handoff/LATEST.md`，每窗仅占 ~35–45k tokens，彻底告别反复 `/compact` 失忆。

---

## 五、 常见环境变量速查

| 变量名 | 默认值 / 探测顺序 | 说明 |
| :--- | :--- | :--- |
| `MOYUWAN_APP_PATH` | `~/Desktop/墨鱼丸工作台.app` → `/Applications/墨鱼丸工作台.app` | 指定墨鱼丸 `.app` 自定义安装路径 |
| `REVIEW_PORT` | `3890` | 导演审片台 HTTP 端口 |
| `ZHIPU_API_KEY` / `ZHIPU_DISCUSS_API_KEY` | 优先读 `tools/.zhipu_config.json` | 智谱生图与讨论/秒改 API Key |
| `GEMINI_API_BIN` / `GEMINI_CLI_BIN` | `~/.local/bin/gemini-api` / `~/.npm-global/bin/gemini` / `PATH` | 审片台可选 Gemini 连镜生图与看片 CLI |
| `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` | Antigravity 终端自动注入 | 自动切窗接力（`scripts/create_handoff_conversation.sh`）与审片台直发必需 |
