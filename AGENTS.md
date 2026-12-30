# 大觉工作流 v3.3.0（完整成果 3.0）— AI 总控入口指南（AGENTS.md）

当你作为 Antigravity 总控打开本母库或任何挂载本母库的剧目工作区时，必须严格遵守以下入口规范：

1. **先读总纲、对接手册与账本（绝不盲写）**：
   - **新机迁移与 AI 全链路 8 站对接手册**：`MIGRATION_AND_AI_HANDOFF_GUIDE.md`（首次接手或换电脑必读）
   - 编排总纲：`rules_and_guides/multi_agent_workflow.md`（三路并行 ＋ 5 项切缝硬契约 ＋ 2+3 零压缩自动切窗接力）
   - 项目进度与固定音色账本：`context_and_assets/assets_and_progress.md` / `.json`
   - 项目本地画风包与口味库：`rules_and_guides/project_style_and_rules.md`、`rules_and_guides/taste_script.md`、`rules_and_guides/taste_storyboard.md`
   - 若存在 `.handoff/LATEST.md`，优先按交接文档接棒。

2. **绝对红线**：
   - **总控轻调度**：主窗口严禁读入 150KB+ 分镜全文或亲自吐长稿；重活全部派发一次性空白子代理（完卷即销毁，派发后绝不中途 `send_message` 打断，必挂看门狗）。
   - **三路并行 ＋ 切缝硬契约**：常规集（`≥ 7 段`）Wave 1 剧本＋V6.3＋SSOT 白名单锁死后，优先选天然大换场切缝（同场景必签 5 项硬契约），Wave 2 同时并行跑 A（前半分镜）＋ B（后半分镜＋资产汇总）＋ C（本集增量 MJ `--profile j43anr6` / GPT 双轨资产卡），Wave 3 合并过 5 重门禁（`validate_storyboard.py` / `validate_moyuwan_contract.py` / `validate_ui.py` / `validate_ai_pitfalls.py` / `check_continuity.py`，0 Error）后**总控必须人工 5 秒复查切缝 2 镜**。
   - **下游锁死保护**：严禁修改 `rules_and_guides/moyuwan_io_contract.md` 与双轨出卡规范；常规交付一律走 `node sync_to_moyuwan.mjs --workspace "<项目目录>" --staging` 零重启热桥推送，绝不反复重启墨鱼丸；涉及换装变体时跑 `repair_moyuwan_variants.py --apply`。
   - **审片台模式 2 总检协议**：执行 `*_post_audit.md` 总检时，必须按「上报运行态 → 提取 `origSnapshot` 落盘 → 过 5 重门禁 → 同步墨鱼丸取最新 `docId` → 回写带 `autoApplied: true` 与 `origSnapshot` 的青标批注」闭环执行。
   - **交付必过体检**：任何同步/建项后必实跑 `python3 scripts/project_doctor.py --workspace "<项目目录>"` 全绿（退出码 0）才允许汇报完成；发版或修改 `tools/video_studio/` 后必跑 `bash scripts/release_preflight.sh` 全绿。
   - **④ 视频生成队列保活红线**：重启审片台 `3890` 前，必须先确认无 `submitting` 活跃提交任务（或先暂停队列等在途提交落定再重启），绝不中断已扣费的在途视频生成任务。
   - **2+3 零压缩自动切窗**：起手窗（5 集大纲 ＋ 前 2 集）→ 收尾窗（后 3 集）自动调用仓库内置 `bash scripts/create_handoff_conversation.sh` 开新干净窗接棒；跨入新单元写出新 5 集大纲后必须停下等导演拍板。
