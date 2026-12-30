# 大觉工作流 × 导演审片台 × 墨鱼丸工作台 — 新机迁移与 AI 全链路对接手册

> **版本基线**：`wanzheng-chengguo v3.0.0`（`duanji-momo v3.3.0` + `Review Studio v3.0.0` + `moyuwanwww v1.3.0`）  
> **适用对象**：  
> 1. **人类导演**：换一台全新 macOS 电脑，10 分钟从零还原整套工业化短剧/漫剧生产环境；  
> 2. **AI 代理（Antigravity / Codex / Claude 等）**：接手本工作流后，精确掌握 **8 个工站** 的文件真相源、CLI 命令、HTTP 接口契约、门禁闭环与交接协议，做到换电脑、换窗口、换剧目零断层直接开工。

---

## 一、 全系统拓扑与三大仓库分工

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                           人类导演 / AI 总控主窗口                           │
└───────────────┬───────────────────────────────────────┬────────────────────┘
                │                                       │
                ▼                                       ▼
┌────────────────────────────────────┐   ┌───────────────────────────────────┐
│  1. 大觉工作流母库 (duanji-momo)    │   │  2. 导演审片台 (Review Studio)    │
│  github.com/.../duanji-momo v3.3.0 │   │  http://127.0.0.1:3890 (v3.0.0)   │
│  · rules_and_guides/ 规范与画风模板 │   │  · ①一审/②分镜/③二审+0积分补拍拼接 │
│  · director_skill/ 导演分镜内核     │   │  · ④视频生成全栈(node:sqlite+零崩溃)│
│  · scripts/ 五重门禁+发版预检门禁   │   │  · 独立并发1~20+切排队+插队+3安全锁│
│  · sync_to_moyuwan.mjs 同步引擎    │   │  · 即梦CLI/Updream实时余量+账号隔离│
│  · tools/moyuwan_plugins/ 6插件守护 │   │  · 桌面APFS零空间总汇夹+_旧版备份  │
└───────────────┬────────────────────┘   └─────────────────┬─────────────────┘
                │ 软链接挂载 (link_workspace.py)           │ HTTP + 增量SSE + 密钥代理桥
                ▼                                          ▼
┌────────────────────────────────────┐   ┌───────────────────────────────────┐
│  剧目独立工作区 (<剧目目录>)        │   │  3. 墨鱼丸工作台 (moyuwanwww v1.3) │
│  · 01_原著小说/   02_拆段大纲/      │══▶│  ~/Desktop/墨鱼丸工作台.app        │
│  · 03_分镜成品/   04_资产与参考图/  │   │  · 分片防OOM存储 (project-parts/) │
│  · 05_审片复盘/   context_and_assets│   │  · 热桥+POST /providers/proxy-http│
│  · rules_and_guides/ (本地画风/口味)│   │  · 6大插件：丝滑总线/UI双层/换装/  │
│  · scripts_local/ (可选剧目专属门禁)│   │    坏片补拍/5×5宫格选集/寻母版接力 │
└────────────────────────────────────┘   └─────────────────┬─────────────────┘
                                                           │ APFS 0空间克隆 / 硬链导出
                                                           ▼
                                         ┌───────────────────────────────────┐
                                         │ ~/Desktop/<剧名>_视频原件总汇/     │
                                         │ 2-1.mp4, 7-1.mp4 ... + _旧版备份/ │
                                         └───────────────────────────────────┘
```

### 三大 GitHub 仓库定位
| 仓库 | 地址 | 当前版本 / 分支 | 职责 |
| :--- | :--- | :--- | :--- |
| **大觉工作流母库** | `https://github.com/1476560380-eng/duanji-momo.git` | `main` · `v3.3.0` | 上游编剧/分镜规范、5 重 CLI 门禁、审片台 v3.0.0（含 ④视频生成全栈与桌面总汇）、6 大插件部署与发版预检门禁 |
| **墨鱼丸桌面源码** | `https://github.com/1476560380-eng/moyuwanwww.git` | `main` · `v1.3.0` | 墨鱼丸 Electron 定制层（热桥、`/providers/proxy-http` 密钥代理桥、分片存储、6 大注入插件） |
| **完整成果合集库** | `https://github.com/1476560380-eng/wanzheng-chengguo-1.0.git` | `main` · `v3.0.0`（保留 `v1.0.0`/`v2.0.0` 可回滚） | 一键快照整合版：同库包含干净的 `duanji-momo/` + `moyuwanwww/` + 本迁移手册 |

---

## 二、 新 Mac 10 分钟冷启动 Checklist（人类导演操作表）

> 按顺序勾选执行；全套脚本零第三方 npm/pip 工程依赖（Python 全标准库，Node 全内置模块含 `node:sqlite`）。

### Step 1：安装基础系统工具（macOS）
- [ ] 安装 Homebrew、**Node.js（≥ 22.5，推荐 Node 24 LTS，支持内置 `node:sqlite`）**、Python（≥ 3.9）、FFmpeg：
  ```bash
  brew install node python3 ffmpeg
  ```
- [ ] 安装审片台「▶ 快播」配音引擎：
  ```bash
  pip3 install --user edge-tts
  # 确认可在 ~/.local/bin/edge-tts 或 PATH 中找到
  which edge-tts || ls -la ~/.local/bin/edge-tts
  ```
- [ ] （可选）如需在审片台内使用「AI 生画面 / Gemini 连镜」，安装并登录 `gemini-api` CLI（确保位于 `PATH` 或通过 `GEMINI_API_BIN` 指定）。
- [ ] 安装并登录 Antigravity IDE（或其他支持 MCP/Skills 的主控代理）。

### Step 2：拉取代码库
- [ ] **方式 A（推荐，直接拉整合快照）**：
  ```bash
  mkdir -p ~/Downloads/大觉工作流
  git clone https://github.com/1476560380-eng/wanzheng-chengguo-1.0.git ~/Downloads/大觉工作流/完整成果
  # 后续母库路径为 ~/Downloads/大觉工作流/完整成果/duanji-momo
  ```
- [ ] **方式 B（分库克隆，便于日常单独 `git pull` 升级）**：
  ```bash
  mkdir -p ~/Downloads/大觉工作流
  git clone https://github.com/1476560380-eng/duanji-momo.git ~/Downloads/大觉工作流/duanji-momo
  git clone https://github.com/1476560380-eng/moyuwanwww.git ~/Downloads/大觉工作流/moyuwanwww
  ```

### Step 3：部署官方墨鱼丸工作台并安全覆写定制层
> **重要安全红线**：GitHub 里的 `moyuwanwww` 仓库为了遵守大小限制，**不包含**官方客户端内置的 `resources/cli/`（~129MB 即梦/豆包引擎）、`resources/tools/`（~88MB）、`node_modules/` 与你的 `data/` 剧目数据。**绝不可直接覆盖整目录！**

- [ ] 先将官方完整版 `墨鱼丸工作台.app` 放到 `~/Desktop/墨鱼丸工作台.app`（或 `/Applications/墨鱼丸工作台.app`）。
- [ ] 确保墨鱼丸已完全退出（`Cmd+Q`），执行一键安全覆写脚本（自动备份旧版 + 严格保留 `resources/`、`node_modules/`、`data/` + 跑完 `node --check`）：
  ```bash
  bash ~/Downloads/大觉工作流/duanji-momo/tools/moyuwan_plugins/deploy_moyuwan_overlay.sh \
    ~/Downloads/大觉工作流/moyuwanwww \
    ~/Desktop/墨鱼丸工作台.app
  ```
- [ ] *(若官方客户端未来整包升级把 3 个前端插件冲掉了，只需补跑一行恢复)*：
  ```bash
  bash ~/Downloads/大觉工作流/duanji-momo/tools/moyuwan_plugins/install_all_plugins.sh
  ```

### Step 4：填入本地 API 密钥（绝不入库）
- [ ] 进入 `duanji-momo` 目录，复制模板并填入密钥：
  ```bash
  cd ~/Downloads/大觉工作流/duanji-momo
  cp tools/.zhipu_config.example.json tools/.zhipu_config.json
  # 填入智谱 API Key（驱动讨论区 glm-5.3、秒改快车道 glm-5.4、草图 cogview-3-flash）

  # 可选：FrameThrower 影视参考图库
  cp tools/.framethrower_config.example.json tools/.framethrower_config.json
  ```
- [ ] 完整环境变量速查（均可覆盖配置文件，按需设置）：
  | 变量名 | 默认值 / 探测规则 | 用途 |
  | :--- | :--- | :--- |
  | `MOYUWAN_APP_PATH` | 自动探测 `~/Desktop` → `/Applications` → `~/Applications` | 指定墨鱼丸 `.app` 路径 |
  | `REVIEW_PORT` | `3890` | 导演审片台监听端口 |
  | `REVIEW_WORKSPACE` | 当前注册工作区 | 启动审片台时默认聚焦剧目 |
  | `ZHIPU_API_KEY` / `ZHIPU_DISCUSS_API_KEY` | 读 `tools/.zhipu_config.json` | 智谱快修与讨论区密钥 |
  | `FRAMETHROWER_API_KEY` | 读 `tools/.framethrower_config.json` | 影视剧照参考图库 |
  | `GEMINI_API_BIN` / `GEMINI_CLI_BIN` | 自动探测 `PATH` | Gemini 生图 / 扒词 CLI |
  | `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` / `ANTIGRAVITY_PROJECT_ID` | 自动握手写入 `tools/.agy_connection.json` | 审片台直连 Antigravity 慢车道 |

### Step 5：安装常驻守护进程 & 跨窗交接技能
- [ ] 安装 **审片台 3890 开机自启守护**（崩溃 3 秒自动拉起）：
  ```bash
  bash ~/Downloads/大觉工作流/duanji-momo/tools/moyuwan_plugins/install_review_server_daemon.sh
  ```
- [ ] 安装 **墨鱼丸成片自动导出守护**（每 30 秒自动硬链导出为 `~/Desktop/墨鱼丸视频导出/<剧名>/S01E01_v1.mp4`）：
  ```bash
  bash ~/Downloads/大觉工作流/duanji-momo/tools/moyuwan_plugins/install_video_sync_daemon.sh
  ```
- [ ] 安装 **跨窗交接技能 `conversation-handoff`** 到本机 Antigravity 全局技能目录：
  ```bash
  mkdir -p ~/.gemini/config/skills
  cp -R ~/Downloads/大觉工作流/duanji-momo/skills/conversation-handoff ~/.gemini/config/skills/
  ```
- [ ] *(可选)* 若希望在审片台「创作工坊 → 方法论库」里深度展开 8 张大师编剧索引卡，可另行从开源仓库 `jtydhr88/screenwriting-skills` 安装对应 8 个技能到 `~/.agents/skills/`（不影响主流程）。

### Step 6：迁移旧剧目 或 一键开新剧 & 全链路验通
- [ ] **迁移旧剧目**（把旧电脑的剧目文件夹如 `他们叫我创世神/` 拷到新电脑后，1 秒重绑全部 11 条软链，不覆写你的任何成品与画风包）：
  ```bash
  python3 ~/Downloads/大觉工作流/duanji-momo/scripts/link_workspace.py \
    --workspace ~/Downloads/他们叫我创世神
  ```
- [ ] **一键开新剧**（自动建好标准目录、复制干净空白模板、生成 `AGENTS.md` 与 `pipeline.config.json`）：
  ```bash
  python3 ~/Downloads/大觉工作流/duanji-momo/scripts/link_workspace.py \
    --workspace ~/Downloads/我的新剧 \
    --init
  ```
- [ ] 打开墨鱼丸工作台.app + 打开浏览器访问 `http://127.0.0.1:3890`，运行 **9 项联通体检**，看到全绿（退出码 0）即冷启动完成：
  ```bash
  python3 ~/Downloads/大觉工作流/duanji-momo/scripts/project_doctor.py \
    --workspace ~/Downloads/我的新剧
  ```

---

## 三、 给 AI 看的 8 站全链路对接执行手册

> **AI 代理必读**：无论你是总控窗口还是被审片台拉起的执行窗口，严格按以下 8 站协议对接文件、脚本与 API，严禁自创格式或跳过门禁。

### 第 0 站：开窗装载与真相源铁律
1. 打开任何剧目工作区 `<WS>` 时，按顺序读取：
   - `<WS>/AGENTS.md` 与 `<WS>/pipeline.config.json`
   - `<WS>/.handoff/LATEST.md`（若存在，以此为最高优先级续接断点）
   - `<WS>/context_and_assets/assets_and_progress.md`（资产库与固定音色唯一真相源）
   - `<WS>/rules_and_guides/project_style_and_rules.md`（本项目锁定画风与双轨出卡规范）
   - `<WS>/rules_and_guides/taste_script.md` & `taste_storyboard.md`（导演永久品味红线）
2. **总控轻调度原则**：主窗口禁止直接读入多集 150KB+ 分镜全文或亲自手写整集长稿；拆段/分镜/出卡等重活全部派发一次性空白子代理，完卷即停。

---

### 第 1 站：原著拆解 → 5 集单元大纲 → 剧本 ＋ V6.3 拆段（Wave 1）
- **输入**：`01_原著小说/*.txt` + 进度账本。
- **核心工具与规范**：
  - 毫秒级章节定位：`python3 scripts/locate_chapters.py --workspace "<WS>"`
  - 剧本改编铁律：`rules_and_guides/script_adaptation_guide.md`
  - V6.3 事件状态机拆段（主力段长 `17–30s`）：`rules_and_guides/segment_splitter_v63.md`
- **产物**：
  - 单元大纲：`02_拆段大纲/第XX-XX集_单元大纲.md`（每跨入新 5 集单元**必须停下等导演拍板**）
  - 分集剧本：`02_拆段大纲/第XX集_分集剧本.md`
  - 台词审校单：`02_拆段大纲/第XX集_台词审校单.md`（由 `scripts/extract_dialogue_sheet.py` 抽提）
  - 锁死本集 **SSOT 资产与固定音色白名单**（含新增场景/角色/换装形态 `角色·形态`/实体道具/单框 UI 卡 `UI·名称`）。
- **门禁**：
  ```bash
  python3 scripts/validate_script.py "<WS>/02_拆段大纲/第XX集_分集剧本.md" --workspace "<WS>"
  ```

---

### 第 2 站：三路并行分镜 ＋ MJ/GPT 双轨资产出卡（Wave 2）
- 常规集（≥ 7 段）采用 **A + B + C 三路并行**：
  - **A 路（前半分镜）** & **B 路（后半分镜）**：遵循 `director_skill/SKILL.md` + `rules_and_guides/storyboard_and_script_guide.md` + `rules_and_guides/moyuwan_io_contract.md`；优先在天然大换场切缝，同场景必签 5 项切缝硬契约。
  - **C 路（增量双轨出卡）**：追加写入 `04_资产与参考图/出卡结果.md`，严格遵守：
    - 角色/换装形态（`角色·形态`）：独立单角色卡，换装时在分镜外框与镜内正文统一用全称，严禁混写本名，严禁在提示词里写悬空未出卡服装词；
    - UI 资产（`UM` 母版 + `U` 单框实例）：**纯单框、0 双槽拼接、0 子串撞名**，卡面原字必须与本段 `【信息音频】` 台词精确对齐，严禁在分镜顶部 `【核心道具与专属特效设定】` 泄露 `UI·` 资产名；
    - 穿戴防叠戴：已将面具/眼镜/铠甲烤进换装卡时，无摘戴/手持动作严禁在外框 `道具：` 叠挂空穿戴 P 卡；
    - 单音色绑定：换装变体卡不重复绑音色，由基础角色统一持有。
- **资产卡门禁**：
  ```bash
  python3 scripts/validate_asset_cards.py "<WS>/04_资产与参考图/出卡结果.md" --workspace "<WS>"
  ```

---

### 第 3 站：五重确定性 CLI 硬门禁（Wave 3 · 全 0 Error 放行）
合并分镜写入 `03_分镜成品/第XX集.md`，**总控人工 5 秒复查切缝前后 2 镜**，然后**必须全部实跑通过以下 5 项门禁**：

```bash
# 1. 分镜硬质检（双向定秒哨兵、语速<=6.0字/秒、整数秒、17条铁律、换装卡文一致）
python3 "<WS>/scripts/validate_storyboard.py" "<WS>/03_分镜成品/第XX集.md" --workspace "<WS>"

# 2. 墨鱼丸下游契约（外壳6行、纯资产名、括号规范）
python3 "<WS>/scripts/validate_moyuwan_contract.py" "<WS>/03_分镜成品/第XX集.md" --workspace "<WS>"

# 3. UI 位点、单框与台词原字对齐（若项目有 scripts_local/validate_ui.py 优先跑本地版，否则跑通用 scripts/validate_ui.py）
python3 "<WS>/scripts/validate_ui.py" "<WS>/03_分镜成品/第XX集.md" --workspace "<WS>"

# 4. AI 防雷与穿戴/换装卡文一致（支持项目级 <WS>/rules_and_guides/ai_pitfalls_rules.json 扩展）
python3 "<WS>/scripts/validate_ai_pitfalls.py" "<WS>/03_分镜成品/第XX集.md" --workspace "<WS>"

# 5. 跨集连贯性（相邻 3 集时间轴、台词零丢失、固定音色稳定）
python3 "<WS>/scripts/check_continuity.py" --workspace "<WS>" <上一集号> <下一集号>
```
- **反向同步与账本更新**：
  - 如改过分镜台词，必跑 `python3 "<WS>/scripts/sync_storyboard_to_script.py" ...` 保持分集剧本与台词审校单一致；
  - 同步更新 `context_and_assets/assets_and_progress.md` / `.json`。

---

### 第 4 站：墨鱼丸热桥同步、变体修复与 9 项体检
1. **同步前检查（防冲掉在跑视频任务）**：
   ```bash
   node "<WS>/sync_to_moyuwan.mjs" --workspace "<WS>" --preflight
   ```
2. **热桥推送（首选免重启 Staging 轨）**：
   ```bash
   node "<WS>/sync_to_moyuwan.mjs" --workspace "<WS>" --staging
   ```
   - 墨鱼丸桌面端打开时，自动走 `.runtime-bridge.json` 热桥推入 Staging 候选轨；导演在墨鱼丸右侧勾选局部合入（`review-studio-shell.js` 自动保留已生成的 `videoId` 与出图成果）。
   - 墨鱼丸桌面端关闭时，自动回退磁盘原子落盘（带备份）。
3. **换装变体与单音色修复（v3）**：
   ```bash
   python3 "<WS>/scripts/repair_moyuwan_variants.py" --workspace "<WS>" --apply
   ```
   - 自动走热桥 `POST /assets/repair-variants`（或离线分片落盘），拆分双形态别名、清除变体重复音色。
4. **9 项联通终检（退出码 0 才算交付成功）**：
   ```bash
   python3 "<WS>/scripts/project_doctor.py" --workspace "<WS>"
   ```
5. **墨鱼丸内 3 大插件日常协作**：
   - `ui-template-tab.js`：UI 专区（隐藏实体道具页中的 UI 杂项，按 `UM` 母版 → `U` 单框实例批量锁框出图）；
   - `variant-outfit-tab.js`：换装专区（按基础角色锁脸垫图出换装卡，自动去重音色 + 防穿戴叠挂）；
   - `video-review-assist.js`：坏片巡检与「🩹 本章补拍」抽屉，一键联动审片台补拍引擎。

---

### 第 5 站：审片台双车道精审 & 模式 2 整集总检回滚协议
审片台运行在 `http://127.0.0.1:3890`，支持 **3 档对话引擎**（自动 / ⚡智谱 `glm-5.4` 3~8s 秒修 / 🧠 CLI 慢车道重活）。

当导演在审片台点击 **「✅ 整集改后总检（CLI 门禁 + 自动落实 & 青标可回滚）」** 时，审片台会先实跑本集全部 CLI 门禁并写入 `<WS>/05_审片复盘/<剧名>_第XX集_post_audit.md`，然后唤醒 AI。AI 必须严格执行以下 **5 步闭环**：

1. **开始前上报运行态**：
   ```bash
   curl -sS -X POST "http://127.0.0.1:3890/api/ai-status/<dramaId>?ws=<urlEncodedWsId>" \
     -H "Content-Type: application/json" \
     -d '{"state":"running","stage":"正在执行 第XX集 整集总检并自动落实（CLI门禁 + 青标可回滚）…"}'
   ```
2. **读取总检包** `<WS>/05_审片复盘/*_第XX集_post_audit.md`，区分两类改动：
   - `auditKind: "fix"`（🔴 必改硬伤）：清零全部 CLI Error/Warning、按「时间线手调镜头秒数 (`durationOverrides`)」收紧/对齐动作与段落总整数秒、修语速 > 6.0 字/秒、修连戏断层与品味库/UI 红线；
   - `auditKind: "upgrade"`（✨ 可选升级）：克制精选 0~5 处真正拔高视听/喜剧张力的微调，严禁篡改导演金句意图。
3. **落盘前留底 `origSnapshot`**：为每个待改镜头提取改前快照（含 `title/duration/camera/action/dialogue` 等），直接写入正式分镜 `03_分镜成品/第XX集.md`，反向同步 `第XX集_分集剧本.md` 与 `第XX集_台词审校单.md`。
4. **跑通 5 项 CLI 门禁（0 Error）+ 同步墨鱼丸 + 获取同步后最新 `docId`**：
   - ⚠️ **关键避坑**：同步墨鱼丸后该集 `docId` 可能会重建，**务必用同步后墨鱼丸中最新的 `docId` 拼接 `segKey`（`<newDocId>:01` .. `<newDocId>:NN`）**，避免孤儿批注！
5. **回写青标可回滚批注并标记完成**：
   - 按 `post_audit.md` 第五节协议 `POST http://127.0.0.1:3890/api/ai-response/<dramaId>?ws=<urlEncodedWsId>`，每条 `newAnnotations` **必带 `"autoApplied": true`、`"auditKind": "fix"|"upgrade"` 与改前 `"origSnapshot"`**；
   - 时间轴即刻亮起 **🩵 青色 `⚡AI已修`**，导演不满意哪镜可 1 秒一键回滚原版。

---

### 第 6 站：墨鱼丸坏片巡检 → 本地 0 积分局部补拍无缝拼接
当墨鱼丸已生成成片但局部某 2~4 秒有穿帮（多手、穿模、脸崩、口型错）时，**绝不整段重抽烧积分**：
1. 导演在墨鱼丸（`video-review-assist.js`）或审片台补拍面板（`retake_panel.js`）标记坏片时间段。
2. 后端 `tools/retake_engine.mjs`（9 条 `/api/retakes/*` 接口）全自动执行：
   - `probeVideo` + `detectSceneCuts`：本地 `ffmpeg` 0 积分检测真实切镜点，强制 **4.0s 硬下限 + 磁吸切镜点**；
   - 镜头级精准裁剪资产（只带该时间窗出场角色/换装/UI，过滤画外音）；
   - 补拍成片回来后调用 `spliceRetakeVideo`：本地 `ffmpeg` 15ms 微淡入淡出 + `apad/atrim` 0ms 音画锁帧无损拼回 `v2`，**永久保留 `v1` 原片可 1 秒回退**；
   - 独立补拍账本存于 `<WS>/05_审片复盘/retakes.json`（按 `dramaId` 隔离，绝不污染正式分镜）。
3. 后台守护 `sync_videos.py` 每 30 秒自动把最新成片硬链到 `~/Desktop/墨鱼丸视频导出/<剧名>/S01E01_v1.mp4` 供剪映直接拉轨。

---

### 第 7 站：2+3 零压缩自动切窗交接
为防止长对话上下文衰减，采用 **2+3 节拍**：
- **起手窗**：写 5 集单元大纲（等导演拍板）→ 完成前 2 集 → 写 `<WS>/.handoff/LATEST.md` → 自动换新窗；
- **收尾窗**：读 `.handoff/LATEST.md` → 完成剩余 3 集 → 写下一单元 5 集大纲 → 停下等导演拍板。
- **自动开新窗命令**：
  ```bash
  bash "<WS>/scripts/create_handoff_conversation.sh" --workspace "<WS>"
  ```

---

## 四、 10 秒故障速查表

| 现象 | 原因 | 10 秒解决命令 / 处理 |
| :--- | :--- | :--- |
| 打开 `http://127.0.0.1:3890` 无响应 | 审片台守护未装或崩溃 | `bash ~/Downloads/大觉工作流/duanji-momo/tools/moyuwan_plugins/install_review_server_daemon.sh` |
| 墨鱼丸插件消失（换装/UI/补拍入口不见） | 官方墨鱼丸整包更新覆盖了 `dist/` | `bash ~/Downloads/大觉工作流/duanji-momo/tools/moyuwan_plugins/install_all_plugins.sh` 后重启墨鱼丸 |
| 补拍抽屉缩略图裂图 | `dist/index.html` 的 CSP 丢了 `127.0.0.1:3890` | 重跑 `install_all_plugins.sh`（自动补齐 `img-src ... http://127.0.0.1:3890;`） |
| 审片台「▶ 快播」报找不到 `edge-tts` | LaunchAgent `PATH` 未包含 `~/.local/bin` | `pip3 install --user edge-tts` 后重跑 `install_review_server_daemon.sh` |
| 换电脑后跑脚本报找不到 `scripts/validate_*.py` | 旧剧目软链接仍指向上一台电脑路径 | `python3 ~/Downloads/大觉工作流/duanji-momo/scripts/link_workspace.py --workspace "<剧目目录>"` |
| `sync_to_moyuwan.mjs --staging` 提示热桥离线 | 墨鱼丸未打开或未激活当前剧目 | 打开墨鱼丸再重试；或去 `--staging` 走磁盘原子落盘（关闭墨鱼丸状态最安全） |
| 审片台总检找不到 `validate_ui.py` | 新剧目没有 `scripts_local/` | v3.2.0 起审片台已自动回退到母库 `scripts/validate_ui.py` & `validate_ai_pitfalls.py` |
| 墨鱼丸视频导出文件夹没有新成片 | 视频同步守护未装或路径不对 | `bash ~/Downloads/大觉工作流/duanji-momo/tools/moyuwan_plugins/install_video_sync_daemon.sh` |
| 审片台智谱快车道报错 401/未配置 | 缺少 `tools/.zhipu_config.json` | 复制 `.zhipu_config.example.json` 填入真实 Key，或设 `ZHIPU_API_KEY` |
| 补拍切片报 `ffmpeg` 未找到 | Intel Mac 或未装 ffmpeg | `brew install ffmpeg`（`retake_engine.mjs` 与 `video_studio` 已自动探测 `/opt/homebrew/bin`、`/usr/local/bin` 与墨鱼丸内置 `resources/tools/`） |
| 启动 `3890` 报 `Cannot find module 'node:sqlite'` | Node.js 版本低于 22.5 | `brew install node` 升级到 Node 22.5+ / 24 LTS 后重跑 `install_review_server_daemon.sh` |
| 换用新通道（如 `Up视频2`）提示请重启墨鱼丸 | 墨鱼丸运行的是旧版未激活 `/providers/proxy-http` | 退出并重新打开一次墨鱼丸工作台（确保已用 `deploy_moyuwan_overlay.sh` 覆写到 v1.3.0） |
| 桌面总汇夹想更新已重绘的旧段视频 | 自动同步为保护剪映工程不静默覆写旧片 | 在审片台顶栏点一次 `🔄 同步总汇`（覆写前旧片自动归入 `_旧版备份/`，绝不丢片） |

---

## 五、 3.0 新增核心模块速查（审片台 v3.0.0 × 墨鱼丸 v1.3.0）

1. **④ 视频生成全栈工作台（`tools/video_studio/`）**：
   - 本地 `05_审片复盘/video_studio/video_studio.sqlite` 独立存储每部剧的草稿、版本、队列、优先级与通道独立并发上限（每通道 1～20 永久记忆），零串剧、零第三方 npm 依赖；
   - 审片台经墨鱼丸 `POST /providers/proxy-http` 本地密钥代理桥直通所有服务商通道，严格按通道 ID 隔离多账号密钥（绝不把旧账号密钥套到新账号上）；
   - 重启 `3890` 守护前务必确认无 `submitting` 在途提交任务，避免中断扣费请求。
2. **桌面 APFS 零空间视频原件总汇（`unified_export.mjs`）**：
   - 自动汇总全剧成片至 `~/Desktop/<剧名>_视频原件总汇/`，采用 `<章>-<段>.mp4` 原件命名与 macOS APFS `cp -c` 写时复制克隆（0 额外硬盘空间、0 内存常驻、绝不动原文件夹）；
   - 全新出片 1ms 自动追加（绝不静默覆写已有文件保护剪映工程），点顶栏 `🔄 同步总汇` 可增量更新旧段并将被替换旧片移入 `_旧版备份/`。
3. **洁净室发版预检门禁（`scripts/release_preflight.sh`）**：
   - 任何时候修改核心代码或准备推送 GitHub 前，运行：
     ```bash
     bash scripts/release_preflight.sh --moyuwan /path/to/moyuwanwww
     ```
   - 自动串联执行：Node ≥ 22.5 检查 → 全量 JS/MJS 语法 → 33 条 API 路由与零外部依赖核查 → 隐私/密钥/个人路径扫描 → 20 项回归盲测 → `moyuwanwww` 13 文件完整性与代理桥校验。

