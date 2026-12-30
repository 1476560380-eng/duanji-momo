# 版本更新记录（CHANGELOG）

## v3.3.0（2026-12-31）— 完整成果 3.0：审片台 v3.0.0 ④视频生成全栈引擎 × 墨鱼丸 v1.3.0 密钥代理桥与 6 大插件 × 桌面 APFS 原件总汇
- **🎬 审片台 `④ 视频生成` 独立全栈引擎（[tools/video_studio/](tools/video_studio/) 8 大核心模块，零第三方 npm 依赖）**：
  - 基于 Node.js 原生内置 `node:sqlite`（需 Node ≥ 22.5）实现毫秒级按集查询与草稿/版本/队列/优先级/通道并发持久化（[sqlite_store.mjs](tools/video_studio/sqlite_store.mjs)）；
  - 1:1 对齐并增强墨鱼丸分镜交互：就地改词、台词/前缀省略、右侧实时九宫格分镜图、`@` 引用资产/音色、蓝绿启用/红未启用可视化、全品类穿戴物防叠穿自动剥离、二审改词热同步与「二审最新」校验标记（[prompt_assembler.mjs](tools/video_studio/prompt_assembler.mjs) / [video_gen_service.mjs](tools/video_studio/video_gen_service.mjs) / [video_gen_ui.html](tools/video_studio/video_gen_ui.html)）。
- **🛡️ 永久零崩溃性能引擎（根治 Chrome `RESULT_CODE_KILLED_BAD_MESSAGE`）**：
  - 剥离 SSE 巨型 `payload/remoteToken` + 280ms 突发合并 + 增量 delta 帧（单帧体积由 `3,564 KB` 降至 `1.02 KB`）+ 25s 心跳与 65s 断线自愈；
  - 缩略图金字塔（`?w=64/240/640`）+ `thumb-cache` 自动回收 + `ffmpeg` 0 解码器视频封面 + 切章/关弹窗主动释放媒体解码器 + 跨 Tab 轻量休眠 + 按需激活 `contenteditable` + CSS 微缩头像 + 任务弹窗 25 条/页分页（Chrome 12 章连切 + 500 模拟任务压测 0 崩溃，峰值 RGBA 显存从 `7,371 MB` 降至 `16.3 MB`）。
- **🔐 墨鱼丸本机加密密钥代理桥 & 多账号防串号隔离（[adapter_runner.mjs](tools/video_studio/adapter_runner.mjs) + 墨鱼丸 `v1.3.0` `POST /providers/proxy-http`）**：
  - 审片台无需导出或读取明文 API Key，直接经墨鱼丸本机桥安全转发多账号通道请求；严格按通道 ID 隔离账号密钥（彻底杜绝停用 `Up视频` 切 `Up视频2` 后误扣旧账号），自动将已停用旧通道平滑迁新；
  - 即梦 CLI 每日刷新余额 & 官方实价 `node quote` 联动（改镜头秒数即时更新报价、消灭假预估）+ Updream 多账号实时余额（含冻结积分）60 秒静默刷新与出片即刷。
- **🚦 每通道独立并发 + 灵活切排队 + 优先插队 + 3 道安全锁（[queue_worker.mjs](tools/video_studio/queue_worker.mjs)）**：
  - 支持每通道独立设定 1～20 并发且永久记住、独立错峰发车（`Up视频2` 与 `即梦 CLI` 并行互不卡顿）、429 自动等位接力；
  - 任务列表支持单条 / 勾选 / 按章 / 全剧未发车灵活切通道与优先插队，内置 3 道安全锁（SQL 硬锁只动未发车、内存级 `<0.15ms` 校验模型时长上限、插队自动保护尾帧依赖链）；正在生成/排队/失败卡片左栏色条实时高亮；顶栏「本剧生成设置」持久化（`⌘R` 不丢）+「套用到本章 / 套用到全剧未生成」。
- **🗂️ 桌面 APFS 零空间视频原件总汇夹（[unified_export.mjs](tools/video_studio/unified_export.mjs)）**：
  - 以 macOS APFS 原生写时复制克隆（`cp -c`）+ 原子改名统一归拢多源成片为 `<章>-<段>.mp4`（0 额外硬盘空间、0 内存常驻、绝不动源目录）；新出片自动追加且绝不静默覆写旧片（保护剪映工程），顶栏「🔄 同步总汇」一键手动更新且覆写前旧版自动归入 `_旧版备份/`。
- **🧩 墨鱼丸 v1.3.0 客户端 6 大外挂 & 跨机发版门禁（[tools/moyuwan_plugins/](tools/moyuwan_plugins/) / [scripts/release_preflight.sh](scripts/release_preflight.sh) / [tools/video_studio/tests/](tools/video_studio/tests/)）**：
  - 同步墨鱼丸全新 3 大插件：`perf-smooth.js`（丝滑性能总线）、`chapter-grid-picker.js`（上下章翻页 + 5×5 宫格选集窗）、`smart-template-relay.js`（智能寻母版秒垫 + UM01~UM05 自动补建 + 先母后子去重接力），升级 `install_all_plugins.sh`、`deploy_moyuwan_overlay.sh`、`install_review_server_daemon.sh`（Node ≥ 22.5 校验）及 `resolveMediaBin` 跨机 `ffmpeg/ffprobe` 回退；
  - 内置 4 套可移植回归盲测/压测套件与 `scripts/release_preflight.sh` 洁净室发版预检门禁。

## v3.2.0（2026-12-29）— 审片台 v2.5.0 × 墨鱼丸 v1.2.0 全链路大升级与跨机冷启动加固版
- **🩹 本地 0 积分局部补拍与无缝拼接引擎（[tools/retake_engine.mjs](tools/retake_engine.mjs) / [tools/review_ui/retake_panel.js](tools/review_ui/retake_panel.js) / [tools/review_server.mjs](tools/review_server.mjs)）**：新增 9 条 `/api/retakes/*` 接口与 `/api/moyuwan/marked-videos` 联动；支持 `ffmpeg` 本地自动检测真实切镜点（兼容 Apple Silicon 与 Intel Mac）、4.0s 硬下限磁吸、镜头级精准资产裁剪、`apad/atrim` 0ms 音画锁帧拼回 `v2`（永久保留 `v1` 可 1 秒回退），独立账本 `05_审片复盘/retakes.json` 绝不污染正式分镜。
- **🩵 模式 2 整集总检全直落 + 青标 `⚡AI已修` 1 秒回滚 + 3 档引擎切换（[tools/review_ui/director_chat_panel.js](tools/review_ui/director_chat_panel.js) / [tools/review_ui/app.js](tools/review_ui/app.js) / [tools/review_server.mjs](tools/review_server.mjs)）**：新增 `dcEngineBar`（自动 / ⚡智谱 `glm-5.4` 快修 / 🧠 CLI 慢车道）、时间线手调镜头秒数（`durationOverrides`）、整集总检徽标、SSE 实时推送、防旧态覆盖守卫、墨鱼丸 `docId` 重建后孤儿批注自动重绑、以及总检钩子 `scripts_local/` → 主库 `scripts/` 自动回退。
- **🛡️ 5 重通用确定性门禁沉淀母库（[scripts/validate_ui.py](scripts/validate_ui.py) / [scripts/validate_ai_pitfalls.py](scripts/validate_ai_pitfalls.py) / [scripts/repair_moyuwan_variants.py](scripts/repair_moyuwan_variants.py)）**：将 UI 单框/位点/原字校验与通用 AI 防雷/卡文一致校验正式沉淀至母库 `scripts/`（修复软链路径推断、支持空剧目 0 卡放行与项目级 `rules_and_guides/ai_pitfalls_rules.json` 扩展）；升级 `repair_moyuwan_variants.py` v3 适配热桥 `/assets/repair-variants` 与分片存储。
- **🧩 墨鱼丸插件、守护进程与跨机一键部署套件（[tools/moyuwan_plugins/](tools/moyuwan_plugins/) / [MIGRATION_AND_AI_HANDOFF_GUIDE.md](MIGRATION_AND_AI_HANDOFF_GUIDE.md) / [scripts/link_workspace.py](scripts/link_workspace.py)）**：收齐 `ui-template-tab.js`、`variant-outfit-tab.js`、`video-review-assist.js` 三大插件及 `install_all_plugins.sh`（自动校核 CSP）；新增通用 `sync_videos.py` + `install_video_sync_daemon.sh`、安全覆写脚本 `deploy_moyuwan_overlay.sh`、`pipeline.config.example.json`、`skills/conversation-handoff/`；清零全库 `/Users/zhishu` 残留路径、恢复干净空白模板并强化 `link_workspace.py --init`（自动生成 `AGENTS.md` 与 `pipeline.config.json`）。

## v3.1.2（2026-12-25）— 审片台 v2.4.13-comedy（智谱整集标重点＋交叉审查＋搞笑标签＋高光热力条＋Gemini 全局 FIFO 生图队列）
- **🔥 重点镜头智谱梳理与交叉审查（[tools/review_server.mjs](tools/review_server.mjs) / [tools/review_ui/app.js](tools/review_ui/app.js) / [styles.css](tools/review_ui/styles.css) / [index.html](tools/review_ui/index.html) / [director_chat_panel.js](tools/review_ui/director_chat_panel.js)）**：新增 `POST /api/highlights/analyze`，智谱自动通读整集拎出最值钱的 15%～25% 核心镜头并交叉审查硬伤（本地永久缓存不重复扣费）；支持 **⚔️ 打戏 / 🔥 高燃 / 😂 搞笑 / ⭐ 名场面** 四类标签、全集高光分布热力条（1 秒看穿冷场）、分类筛选、跨段速跳、监视器顶部 `☆` 手标以及“只给重点镜生图”省额度模式。
- **🍌 Gemini 1K/2K 全局 FIFO 后台排队生图通道**：支持切镜 / 切段 / 切剧连续提交生图任务，不覆盖草稿、不撞 API 限流。

## v3.1.1（2026-12-25）— 跨电脑 100% 可移植加固版（零硬编码 ＋ 内置自动接力 ＋ 全景装机手册）
- **解除全部 8 处本机 `/Users/zhishu` 硬编码**：[sync_to_moyuwan.mjs](sync_to_moyuwan.mjs)、[tools/moyuwan_adapter.mjs](tools/moyuwan_adapter.mjs)、[tools/review_server.mjs](tools/review_server.mjs)、[scripts/project_doctor.py](scripts/project_doctor.py)、[scripts/repair_moyuwan_variants.py](scripts/repair_moyuwan_variants.py)、[一键同步到墨鱼丸.command](一键同步到墨鱼丸.command) 全面改为自动探测 `MOYUWAN_APP_PATH` / `~/Desktop` / `/Applications`；[tools/review_server.mjs](tools/review_server.mjs) 与 [tools/adaptation_engine.mjs](tools/adaptation_engine.mjs) 改为动态探测 `gemini-api` / `gemini`。
- **内置自动切窗接力与多项目重绑脚本**：新增 [scripts/create_handoff_conversation.sh](scripts/create_handoff_conversation.sh)（不再依赖本机全局 `~/.gemini/config/skills/`）与 [scripts/link_workspace.py](scripts/link_workspace.py)（换电脑 1 秒修复剧目软链或一键开新剧）。
- **审片台派单升级与配置模板补齐**：[tools/novel_studio.mjs](tools/novel_studio.mjs) 与 [tools/review_server.mjs](tools/review_server.mjs) 内部派单指令全面升级对齐 `v3.1.0` 三路并行流程；同步提交 `tools/review_ui/director_chat_panel.js` & `index.html` 的 `glm-5.3`/`glm-5.4` UI 对齐更新；新增 [tools/.zhipu_config.example.json](tools/.zhipu_config.example.json) 与 [tools/.framethrower_config.example.json](tools/.framethrower_config.example.json) 模板，并重写全景 [README.md](README.md) 与新电脑 5 分钟迁移装机手册。

## v3.1.0（2026-12-25）— 三路并行高速生产流水线 ＋ 5 项切缝硬契约 ＋ 单元化换窗防衰减
- **编排架构升级（[multi_agent_workflow.md](rules_and_guides/multi_agent_workflow.md)）**：将常规单集（`≥ 7 段`）由单棒顺序生成升级为 **Wave 1（剧本＋V6.3切段＋死锁 SSOT 白名单）→ 总控签发切缝硬契约 → Wave 2 三路盲跑并行（A 路前半段分镜 ＋ B 路后半段分镜 ＋ C 路增量 3D CG 资产卡）→ Wave 3 合并四脚本校验 ＋ 切缝 2 镜人工复核 ＋ 零重启 Live Bridge 推墨鱼丸**；经《创世神》第 03 集全量盲测实证单集墙钟由 ~20 分钟降至 **~11–12 分钟（提速 ~42%）**，零修补原始合稿一枪通过全套 4 脚本 0 Error 0 Warning、资产名与音色 0 漂移。
- **同场景极限压测落地「5 项切缝硬契约 ＋ 切缝 2 镜人工兜底」**：A/B 压测实证裸奔拆分即便通过 `validate_storyboard.py` 仍会在同场景连续动作处发生 180° 越轴镜像翻转、桌面小道具蒸发与信息音轨音色漂移；新版明确规定“分镜最多拆 2 路、优先天然大换场切缝、同场景必锁 5 项硬契约（分钟级时钟 / 景别避撞 / 左右空间轴线 / 桌面关键小物件坐标 / 末镜起手姿势），合并后总控强制 5 秒复查切缝 2 镜”。
- **长剧防上下文满溢机制固化**：主窗口严禁读入百 KB 分镜正文、所有重型子代理完卷即销毁；每 3–5 集（1 个单元）依托磁盘 4 大账本与 `.handoff/LATEST.md` 开新干净窗口，替代反复 `/compact` 压缩防设定与口味失忆。

## v2.4.12（2026-12-25）— 审片台轻量讨论区 + 一键体检 + 5.3/5.4 双模型快/慢车道分流
- **右侧轻量讨论区（[director_chat_panel.js](tools/review_ui/director_chat_panel.js) / [director_chat_panel.css](tools/review_ui/director_chat_panel.css) / [review_server.mjs](tools/review_server.mjs)）**：默认进入「💬 讨论」模式（防语音说即发误触改稿），直连智谱 API（`glm-5.3` 流式秒回 + `glm-5.3-flash/5.4` 兜底），自动注入上一集回顾、本集大纲、本段分镜/时长/语速/特效与面板焦点，并内置防串戏大纲匹配与禁画外字幕/花字/BGM 红线；拍板落盘后自动插「已落盘」分割线防旧上下文污染。
- **🔍 一键体检（查卡顿/逻辑/转场）**：讨论区顶部新增一键检测按钮，结合上下文排查剧情断层、单镜动作过密卡顿风险与转场穿帮，严守不篡改原故事逻辑与不强行挑刺原则。
- **本轮待办单 + ⚡ 秒改/删镜快车道（`glm-5.4`）**：整理修改单支持单条 `✕` 叉掉、点坐标跳镜复核、快/慢车道标签一键互切与硬规则双层兜底；单镜/相邻 2 镜微调及单镜无台词删镜走 `glm-5.4` 快车道（只看目标镜 + 上下各 1 镜，5 秒出原生原/新版对比弹窗并自动修顺相邻镜连戏）；拆镜/插镜/插删段/带台词删镜/新资产自动走 CLI 并精准透传 `shotIntent` 与 `episodeAction`。

## v3.0.0（2026-12-24）— 新三段式全栈替代升级（上游剧作 ＋ V6.3 拆段计时 ＋ 下游电影导演内核 ＋ 双向定秒）
- **上游① 全面替换（[script_adaptation_guide.md](rules_and_guides/script_adaptation_guide.md)）**：彻底废除旧版“机械每 2 章 = 1 集”与“死卡 4–7 段 / 120–185 秒”；全量替换为新《剧本》弹性章节锁死契约（第 1 集 1–5 章、第 2 集起按剧情精彩度与情绪闭环弹性切 1–3 章或半章 ＋ 水章折叠）、黄金前 10 秒事件压缩与顺向空间并置、断头台三式、无情脱水 6 法则、角色认知时空墙、独白戏剧博弈外化、对话 5 铁律、动作三元因果链、3D 大片五维视觉细节与 1500–5000 字正文空间。
- **上游② 独立新增（[segment_splitter_v63.md](rules_and_guides/segment_splitter_v63.md)）**：全量引入 V6.3 事件状态机纯拆分计时规范（冷启动重算、冻结原文零改写、台词语义归属优先/后向收束与前向触发分离、事件与情绪沉降尾、发声/界面启动不分离、问答完整表演链、多人运动独立渲染、屏幕乱码剥离测试与知情隔离、反向重装箱），主力区间升级适配即梦 2.5 为 `17～30 秒`。
- **下游全面替换（[director_skill/SKILL.md](director_skill/SKILL.md) / [storyboard_and_script_guide.md](rules_and_guides/storyboard_and_script_guide.md)）**：全量替换写入新《视频提示词》30 年电影导演内核（第一核心能力表演设计 > 第二核心能力镜头语言、完整 17 条铁律、电影叙事 5 大增强手法、格斗编排、运镜提示词库、音色去情绪化 8 规则），并与 `008` 按单镜内容双向定秒、`【信息音频】` 独立成行、墨鱼丸外框 6 行及项目激活画风包 5 段前缀深度融合。
- **总控与脚本对齐（[multi_agent_workflow.md](rules_and_guides/multi_agent_workflow.md) / [validate_script.py](scripts/validate_script.py)）**：架构升级为 4 大步全栈闭环，`validate_script.py` 解除旧 `4–7 段 / 250–720 字` 过时上限；100% 保留原有 **MJ `--profile j43anr6` / GPT 双轨出卡标准**与墨鱼丸热同步交付层。

## v2.5.1（2026-12-24）
- **融合 008 三段式升级版核心规范（[director_skill/SKILL.md](director_skill/SKILL.md) / [multi_agent_workflow.md](rules_and_guides/multi_agent_workflow.md) / [validate_storyboard.py](scripts/validate_storyboard.py)）**：
  - **按单镜内容双向定秒铁律 & 双向哨兵**：在原有防太快吞字（`>6.0字/秒`）基础上，新增防太慢注水发呆校验（无对白特写/瞬间动作 `1.0–1.8s` 超 `2.2s` 报警，1–5 字短句超 `2.4s`、6–11 字超 `3.2s`、12–16 字超 `3.8s` 报警，含慢语速/停顿词 `+0.6s` 与大场面奇观合理豁免），经 `004`/`007`/`008` 三稿回归验证 0 误杀、精准抓注水；
  - **适配即梦 2.5 30 秒上限**：单段弹性主力放宽至 `17–30 秒`，不再硬压 25 秒；
  - **三大 AI 防翻车硬规写入母库**：镜头正文零模糊代词、零外貌服装描写（全交参考图控）、固定音色去情绪化，以及 `【信息音频】` 必须独立成行防被配音念出；
  - **旧版完整备份**：升级前旧版规则与脚本已完整备份至 `/Users/zhishu/Downloads/大觉工作流/backups/duanji-momo_v2.5_pre008_2026-12-24/`，随时可无损回滚。

## v2.4.9（2026-12-23）
- **▶ 审片式快播（[quick_screening.js](tools/review_ui/quick_screening.js)）**：AI 改完的剧本重写 / 插新段 / 多镜联动 / 单镜微调，一键变成可听可看的动态预演——逐拍字幕卡（段落·人物·动作·台词）＋多角色 edge-tts 配音＋按剧本段时长收紧动作拍＋可点跳节拍时间轴＋倍速＋A/B 方案一键切换；看完直接「✅ 用这版」拍板或「↩ 退回」。大改方案首次打开自动进入快播；「② 剧本分镜」新增「▶ 快播本集」整集预演。
- **墨鱼丸换装别名吞并修复（[repair_moyuwan_variants.py](scripts/repair_moyuwan_variants.py)）**：换装先出场时常服角色被吞成别名的问题，可体检并一键拆分迁移 refs、灌入出卡提示词；project_doctor 新增 ⑥ 本地分镜与墨鱼丸逐段一致校验。

## v2.4.8（2026-12-23）
- **生产节奏定案：一条龙 + 错峰流水线（[multi_agent_workflow.md](rules_and_guides/multi_agent_workflow.md) 第六节）**：只保留「每 5 集拍板单元大纲」与「分镜层看片改稿」两个人工节点；单集剧本写完不停顿，直接剧本→分镜→质检→双轨资产卡→同步墨鱼丸；第 2 集起剧本与上一集分镜错峰并行（每环节仍单棒顺写）；大改自动复核三端接口；审片修改自动沉淀品味库；总控每 2～3 集换窗接力。
- **审片台一键交棒（[review_server.mjs](tools/review_server.mjs) / [wait_gate.py](scripts/wait_gate.py)）**：导演点「✅ 没问题，拍板 · 继续下一步」或「点此定稿」→ 写入 `05_审片复盘/gate_queue.json` → 当前总控对话直接接力（总控不在线时自动兜底新开 AI 对话）；拍板卡显示「🟢 总控 AI 在线接棒中」。
- **交付自检（[project_doctor.py](scripts/project_doctor.py)）**：8 项联通体检（剧库 / 热同步绑定 / 僵尸绑定 / 身份证一致 / 热桥 / 审片台在线 / 注册一致 / 原著大纲可读），全绿才允许汇报完成。
- 修复：单元大纲卡清洗 `**`、反引号与行号噪声；按端口清理残留旧版后台进程。

## v2.4.7（2026-12-23）
- **Stage 0 单元大纲拍板卡**：融入「📖 小说原著 · 原著总览」，展示每集章号 / 主基调 / 一句话爽点 / 前 10 秒 / 集尾断头台，支持提意见修订与拍板，单集剧本须按顺序接力、防连点重复派单。
- **0 分镜纯剧本直审**：单集剧本落盘即出现在「② 剧本分镜」并复用 A/B/C 三视图；纯剧本集自动避开剪辑/对照/交付页；未绑定墨鱼丸的新工作区默认隔离到本地工作区防串剧。
- **SSE 实时热刷新（`/api/events`）**：监听 02/03/04/01 目录，落盘 0.8 秒推送前端无感刷新（忽略 `_` 开头自动索引防回环）。

## v2.4.6（2026-12-23）
- **新增第 0 步「📖 小说原著」总控专房（[novel_studio.mjs](tools/novel_studio.mjs) / [novel_studio.js](tools/review_ui/novel_studio.js) / [novel_studio.css](tools/review_ui/novel_studio.css) / [adaptation_engine.mjs](tools/adaptation_engine.mjs) / [review_server.mjs](tools/review_server.mjs)）**：
  - 底部主线栏最左侧（`媒体弹药库` 左侧）补齐第 0 步 **`📖 小说原著`** 入口，打通「`📖 小说原著` → `📁 媒体弹药库` → `① 创作·一审` → `② 剧本分镜` → `③ 精审·二审对照`」全链路，兼容影院深灰与墨鱼丸简白双主题；
  - **零配置自动发现 + 555 章合稿秒开引擎**：同时兼容 `01_原著小说/` 与项目根目录 `.txt` 合稿，内存缓存解码正文，后端毫秒级建立全书章节目录、自动解析 `02_拆段大纲/*.md` 给已编章节打 `✅ 第01集 / 第02集` 标牌并联动顶栏剧集；
  - **复刻 `② 剧本分镜` 的 3 大导演视图**：
    1. **`🗺️ 原著总览`**：一句话主线、核心爽点机制、**`🔒 世界观硬设定铁律 & 🪝 跨集伏笔账本`**（支持手动新增/点击切换已收未收，并自动注入 AI 审片切片防数值与设定穿帮）、章节改编脉络与下集预读、以及带定妆立绘的**原著核心人物档案框**；
    2. **`📖 原著正文`**：左栏支持 `本集章 / 下集预读 / ⭐已标 / 全书` 筛选 + 勾选章节直发 Antigravity Pro 生成下一集大纲；主区支持粘性**角色视角高亮**与段落悬浮 4 动作（**`⭐ 必保` / `✂️ 可略` / `💡 备注` / `📌 引用给AI`**）；
    3. **`⚖️ 原著×剧本对照`**：顶部折叠「改编取舍速报条」+ **`⭐ 导演必保自动核对清单`**，左右双栏并排核对本集原著原文与分集大纲剧本；
  - **🔍 全书毫秒级关键词检索**与 **`✨ AI 补全情报卡` / `＋ 导入小说`** 一键直连。

## v2.4.5（2026-12-23）
- **默认「✨直说」无焦点自由口述模式 ＋ AI 先亮判断书再落盘（[director_chat_panel.js](tools/review_ui/director_chat_panel.js) / [review_server.mjs](tools/review_server.mjs) / [app.js](tools/review_ui/app.js)）**：
  - 聊天栏默认停在 **`✨直说`**（无需先选镜、无需跟播焦点，看完直接说人话）；原 `整集 / 整段 / 选镜 / 划段` 缩为紧凑单排备选锁，仅在导演想手动强锁时使用；
  - 审片包永久常驻「本集全段鸟瞰目录与首尾锚点」，且在 `✨直说` 模式下自动按口述里的段号/人物/场景关键词抓取跨段完整分镜切片，实现真正跨段自由口述；
  - 升级 AI 协议为 **3 步自主裁决**：① 根据口述自主定位目标段/镜并决定层级（单镜微调 / `shotOps` 段内增删拆改 / `insertSegment` 插新段，两条路都成立自动出 A/B 双版 PK）；② 自动前瞻后顾检查前后镜与相邻段衔接（无需导演提醒）；③ 强制先在气泡与对比弹窗第一条亮出 **`🤖 我的自动判断（判断书）`**（自动定位、采用策略、理由、前后衔接自检），拍板时自动按 AI 定位的 `targetSegNum` 跨段精准落盘；
  - **4 轮实机沙箱盲测闭环修复（[review_server.mjs](tools/review_server.mjs) / [moyuwan_adapter.mjs](tools/moyuwan_adapter.mjs)）**：升级跨段口述匹配为滑动 2/3 字词组打分引擎、修复 [moyuwan_adapter.mjs](tools/moyuwan_adapter.mjs) 分镜时长正则兼容中文 `秒`（彻底修复写 `3.6秒` 被吞镜的历史隐患）、修复跨段拍板幂等防连点锁、修复插/删段后大纲全集规模行重算。

## v2.4.4（2026-12-23）
- **右侧导演聊天框全层级 4 钮重构 + 防呆自动复位（[director_chat_panel.js](tools/review_ui/director_chat_panel.js) / [director_chat_panel.css](tools/review_ui/director_chat_panel.css)）**：
  - 顶部主排统一精简为从大到小 4 个层级按钮：**`🎬 整集` ｜ `📦 整段` ｜ `🎯 选镜` ｜ `✂️ 划段`**（单行不换行，原「🖼️ 封面」收纳进 `🎬 整集` 下拉末尾）；
  - **`🎬 整集` 动态位置下拉**：默认安全停在 `🌐 整集审校（不插段）`，紧随最常用的 `➕ 插在第01段前（加楔子 / 新开头）`、任意 `插在第0X段后`、`追加集尾`、`🗑️ 删除当前段（第0X段）` 与 `🖼️ 生成封面`；
  - **`🎯 选镜` 动态意图条**：紧凑 4 钮 **`✏️ 改/拆` ｜ `+前插` ｜ `+后插` ｜ `🗑️ 删`**，多选多镜时自动隐藏模糊的前/后插按钮，且**每次发送后自动复位回 `✏️ 改/拆`**，彻底防误删/误插；确认胶囊随意图自动变色（紫=插段 / 绿=增镜 / 红=删除）。
- **聊天框直拖参考影片（`.mp4/.mov/.webm`）＋ 口述零表单（[director_chat_panel.js](tools/review_ui/director_chat_panel.js) / [review_server.mjs](tools/review_server.mjs)）**：
  - 支持直接从桌面拖入参考影片或点击 `📎` 选文件（内置 50MB 防卡保护），后端 `POST /api/upload/reference` 自动通过 `ffprobe/ffmpeg` 提取时长与封面首帧，聊天框挂成 1 行极简视频小卡（点击可弹出预览播放器），审片包直传本地影片路径供 AI 通过 `read_file` 真实观片提取运镜与剪辑节奏。
- **两层对称底层编辑引擎与四色对比验收（[review_server.mjs](tools/review_server.mjs) / [app.js](tools/review_ui/app.js)）**：
  - **段内统一原子镜操作 `POST /api/apply-shot-ops`**：统一支持单轮组合 `insert`（前插/后插）、`delete`（删镜）、`split`（拆镜）、`update`（改镜），基于精确 `oldNo → newNo` 映射表一次性同步重排 `03_分镜成品`、段头总时长/计算器与 5 处草稿索引（分镜图/哈希/时长覆盖/锁定镜/批注），确保未改好镜头绝不串图；
  - **整集插段/删段引擎 `POST /api/insert-segment` & `POST /api/delete-segment`**：自动继承全集画风头与负面提示，双轨同步写入并自动顺延 `02_拆段大纲`（大纲表＋分集剧本＋人物出场段号＋全集规模）与 `03_分镜成品`，自动检测墨鱼丸云端绑定并给出温和提示；
  - 对比弹窗与气泡新增完整四色 Diff 验收视图（🟣 插新段 ｜ 🟢 +新增镜 ｜ 🔴 -删镜/删段 ｜ 🟡 ✂️拆镜 ｜ 🔵 ~改镜）并支持一键幂等拍板落盘。

## v2.4.3（2026-12-23）
- **深度精审反偷懒协议 + 15~45s 弹性顺延 + 真正的一镜拆多镜安全落盘（[review_server.mjs](tools/review_server.mjs) / [taste_storyboard.md](rules_and_guides/taste_storyboard.md) / [app.js](tools/review_ui/app.js)）**：
  - 彻底移除诱发偷懒的“极速/提速”暗示词，升级为「质量绝对优先于速度」反偷懒深审声明；强制回写 `contextAudit`（前镜尾帧、后镜首帧、服化道/眼镜/光影状态举证）与 `pacingBudget`（物理动作耗时账单＋`[0.0-1.2s]` 分秒卡点），并新增服务端静默防偷懒质检（`qualityWarnings`：敷衍过短、净语速 `>4.5字/秒`、单镜 `>4.8s`、双版雷同）；
  - 恢复并严格对齐 `15～45s` 单段弹性顺延规范（严禁克扣同段其他正常镜头呼吸留白）；新增 `POST /api/split-shot` 支持一镜拆多镜幂等安全落盘，自动顺延后续镜号、同步迁移 5 处草稿索引（分镜图/哈希/时长覆盖/锁定镜/同段历史与待办批注）并自动重算段头总时长、总镜数、`【时长核算计算器】` 与全集表头；
  - 时间线新增 **「🎬 AI节奏终审」**（按戏剧重音与悬疑留白终审收整或超 45s 气口切段，绝不机械平均）；对比弹窗新增 **「🎧 邻镜连播」**（串播 `前1镜 → 改后/拆镜 → 后1镜`）。
- **按需 A/B 双版 PK（质量零稀释）（[director_chat_panel.js](tools/review_ui/director_chat_panel.js) / [app.js](tools/review_ui/app.js) / [review_server.mjs](tools/review_server.mjs)）**：
  - 导演聊天框新增默认关闭的 **`🔀 出2版PK`** 开关（发送后自动复位，支持口述自动识别，节奏终审默认开启）；双版独立质检＋防雷同检查；对比弹窗支持 **方案 A / 方案 B 切换、`⚖️ A/B并排PK` 同屏直面对比、动态锁版拍板**，气泡列表防误点强制选版后再落盘。
- **「② 剧本分镜」重构为导演先审剧本专房 + 专属角色档案框（[moyuwan_adapter.mjs](tools/moyuwan_adapter.mjs) / [script_adaptation_guide.md](rules_and_guides/script_adaptation_guide.md) / [index.html](tools/review_ui/index.html) / [styles.css](tools/review_ui/styles.css) / [app.js](tools/review_ui/app.js)）**：
  - 顶部精简为 4 格主视图：**`📋 全集总览`（大纲主线＋钩子＋7段节拍直跳＋人物任务卡）｜ `📖 剧本`（支持 `全集通读 / 仅本段` 卡片流＋角色视角高亮）｜ `⚖️ 剧本×分镜` ｜ `🎞️ 仅分镜卡`**，并新增 **`🟡 剧本审定中 / 🟢 剧本已定稿`** 闸门及非引号剧情改写后的 `⚠️ 剧本已改·待核对分镜` 黄标提醒；
  - 点击任意角色高光胶囊，立即在上方展开**精简版专属角色档案框**（自动挂角色资产立绘＋外貌气质＋干什么/关系＋本集做了哪些事＋结局状态＋跳看戏份、`[仅看TA的段]`、`[↗ 弹窗看]`）；
  - 同步修复 [workspace_context.mjs](tools/workspace_context.mjs) 同路径工作区重复显示、修复 `.sb-full-seg-card` 纵向 flex 压缩无法滚动、修复 `scriptPatch` 落盘接口路径拼写，并在审片包切片注入本集人物动机防 OOC。

## v2.3.3（2026-12-22）
- **FrameThrower 电影/动画/广告摄影参考库集成（[framethrower_client.mjs](tools/framethrower_client.mjs) / [framethrower_drawer.js](tools/review_ui/framethrower_drawer.js)）**：
  - 审片台与对话共用本地省分缓存引擎，单次检索默认拉满 24 张免费缩略图并永久落盘至 `05_审片复盘/refs/framethrower/`（重复查看 0 积分、不受 1 小时签名过期影响）；代码级禁用 `full`/`large` 原图下载，仅支持按需手动提取 `Depth` 深度图（2 分）与动画 5 帧连镜（5 分，MP4 按需加点）；
  - 参考库抽屉改为**左侧不遮挡滑出**，支持原生拖拽参考卡片直接进入右侧导演聊天窗或已发出的气泡上追加绑定。
- **审片台右侧栏重构为「导演聊天改稿窗」（[director_chat_panel.js](tools/review_ui/director_chat_panel.js)）**：
  - 彻底收起旧版 20+ 表单控件（默认折叠兼容），改为「锁范围（整段 / 多镜 / I-O-Q 划段 / 封面）→ 语音口述（自动暂停播片+跟镜+可选说完即发）→ 拖图原地展开 1 行智能胶囊摘要（自动预选角色/借鉴维度/双保护锁）→ 发送并在时间线自动吸上 `📌` 挂牌」。
- **免复制直发 Antigravity 与 3 层自适应防穿帮硬锁（[review_server.mjs](tools/review_server.mjs) / [app.js](tools/review_ui/app.js)）**：
  - `⚡ 直发 AI` 直连本地 `ConversationService/CreateConversation`，实现「1 集 1 个干净 `pro` 满血专窗（自动归档旧轮次）+ 工作区 5 件套路径地图（L1/L2/L3 按需溯源）+ 前序轮次防打转交接 + `?ws=` 多工作区回写修复」；
  - 新增**导演创意优先的 3 层自适应连戏硬锁**：审片包自动挂载上一段尾镜（入口锚点）与下一段首镜（出口锚点）；AI 回写强制附带 `continuityCheck` 与 `neighborPatch`（不以防穿帮为由拒绝导演大改，而是顺应导演新意一并给出邻段过渡补丁）；支持多镜联动对比（`multiShotChanges`）、整组拍板落盘 + 邻段自动标 `⚠️` + 拍板后 1 秒本地 `validate_storyboard.py` 质检。

## v2.3.0（2026-12-22）
- **双轨调度架构升级（[multi_agent_workflow.md](rules_and_guides/multi_agent_workflow.md) / [auto_relay_protocol.md](rules_and_guides/auto_relay_protocol.md)）**：
  - **`manual`（默认手动审片台极速直通模式）**：跳过 Stage 1.5 与 Stage 2.5 独立 AI 复审子代理（提速 50%+），剧本直接落正式文件名交由用户在审片台「① 创作」试听顺词并锁定，分镜单棒直出后交由审片台「②/③ 精审」验收并一键推墨鱼丸 Staging；保留单遍写作三大防偷懒质量锚点（`《本集交接因果卡》`、`**【本段节奏设计原因】**`、`【时长核算计算器】`）与 1 秒本地脚本硬校验；
  - **`auto`（无人值守全自动严审模式）**：100% 完整保留 v2.2 全套 AI 盲审关卡、满窗同步换窗与 3 次返工熔断；
  - **审片台 `active_marks.json` 双向对接 + L1/L2/L3 三级分镜改稿回查**：纯视听改只动对应镜头（L1）；动台词必反向同步剧本（L2）；动核心剧情/伏笔/昼夜必定向回查原著切片与跨集三端接口并预警（L3）；明确“第 1 集单跑定调 → 第 2 集起按批顺接 → 满批换新窗防变笨”。
- **编剧与拆段读秒算法融合升级（[script_adaptation_guide.md](rules_and_guides/script_adaptation_guide.md) / [SKILL.md](director_skill/SKILL.md) / [storyboard_and_script_guide.md](rules_and_guides/storyboard_and_script_guide.md)）**：
  - 剧本层补齐**独白/设定双人博弈外化**、**物理三元因果链（来源→轨迹→终态）**、**V6.3 台词语义归属（先判后向收束，再判前向触发）**与**问答拆镜保回答者完整表演链**；
  - 读秒层分层解耦：整段容量引入**声画并行原子公式 `Σ max(语言时长, 并行画面时长) + 明确硬停顿`**与段级情绪三档语速（悲壮 3.0–3.7 / 常规 3.7–4.2 / 激烈 4.2–5.0 字/秒），单镜仍严守 `≤ 4.8s` 防漂移红线；
  - 镜头与防崩坏层补齐**反打背景强制绑定**、**物理隔离带首句锁定**、**双人角力因果锁死（Force Binding）**、**跨段/邻镜防跳切与动作三段继承**、**背景循环动作防假死**、**情绪分轨发声克制与生理反应防错位**、**微观动作秒数标尺（0.3–1.5s）与画风解耦打斗三级碰撞**。
- **多工作区本地硬校验脚本全面升级**：
  - [check_continuity.py](scripts/check_continuity.py)、[validate_storyboard.py](scripts/validate_storyboard.py)、[validate_asset_cards.py](scripts/validate_asset_cards.py)、[locate_chapters.py](scripts/locate_chapters.py) 全部支持 `--workspace`（及自动向上推断工作区根目录）；
  - [validate_storyboard.py](scripts/validate_storyboard.py) 新增防偷懒锚点存在性硬校验（漏写 `【时长核算计算器】` 或 `【本段节奏设计原因】` 报 Error，敷衍 <25 字报 Warning）；
  - [locate_chapters.py](scripts/locate_chapters.py) 兼容中文/阿拉伯数字章节号、有无空格冒号、GB18030 编码及项目根目录合稿自动定位。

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
