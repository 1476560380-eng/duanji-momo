---
name: conversation-handoff
description: >-
  Hand off a long or milestone-complete conversation to a fresh, clean
  conversation in the same Antigravity project via a structured `.handoff/`
  document and `ConversationService/CreateConversation`, and pick up an existing
  `.handoff/LATEST.md` in a new conversation. Use when the user asks to wrap up
  the current window, hand off progress to a new conversation, avoid context
  crowding ("整理交接", "换个新对话继续", "开个新窗口接力", "handoff"), or
  resume from a handoff file ("按交接文档继续", "接手项目").
---

# Conversation Handoff & Relay

Use this skill to cleanly relay work from a crowded or milestone-complete
conversation into a brand-new, noise-free conversation in the same project,
without losing decisions, constraints, or file pointers.

## Mode 1: Outgoing Handoff (Wrap Up & Open Next Conversation)

Follow these steps in order whenever the user asks to hand off the current
conversation:

### 1. Check Active Tasks & Live Processes
- Inspect active background tasks (`manage_task` -> `list`) and direct
  subagents (`manage_subagents` -> `list`).
- Live background tasks, subagents, and timers are bound to the current
  conversation and **cannot** migrate to a new conversation.
  - If any are still running, warn the user before finishing or wait for them
    to settle if they are about to complete.
  - For independent OS processes that will keep running (e.g. dev servers),
    record their command, PID, port, log path, and stop/restart command in the
    handoff document so the next conversation can inspect or manage them.

### 2. Write the Handoff Document to `.handoff/`
Read [handoff-template.md](./references/handoff-template.md) and distill the
current conversation into high-signal, verified facts (no fluff, no discarded
dead-end chatter except explicitly noting *rejected* approaches so the next
conversation does not repeat them).

Write the exact same handoff content to **two** paths in the current workspace:
1. `.handoff/LATEST.md` — always the canonical latest entry point for the next
   conversation.
2. `.handoff/history/<YYYYMMDD-HHMM>-<stage-slug>.md` — immutable archive copy
   so multi-stage projects preserve full handoff history.

Ensure every file path, symbol, command, and status cited in the handoff matches
what is actually on disk.

### 3. Create the Next Conversation (Idle by Default, `pro` Model by Default)
Run the helper script [create-handoff-conversation.sh](./scripts/create-handoff-conversation.sh):

```bash
bash ~/.gemini/config/skills/conversation-handoff/scripts/create-handoff-conversation.sh \
  --title "[接力] <简短阶段名或任务名>" \
  --model "pro"
```

Rules for flags:
- `--model`: Default to `"pro"`. Override only if the user specifies another
  model tier (`"flash"`, `"flash_lite"`) or exact model ID.
- `--prompt`: **Omit by default** so the new conversation is created **empty and
  idle**, letting the user review `.handoff/LATEST.md` and switch over manually.
  Pass `--prompt "请先阅读 .handoff/LATEST.md，确认关键约束后继续执行「下一步」第 1 项。"`
  **only** when the user explicitly asks the new conversation to start running
  immediately (e.g. "直接开跑", "自动开始").
- `--tags`: Defaults to `handoff`; optionally pass comma-separated tags (e.g.
  `--tags "handoff,phase2"`).
- **Sandbox note**: `ConversationService` runs locally on
  `http://$ANTIGRAVITY_LS_ADDRESS`. If the terminal sandbox blocks the request
  (connection refused, `"Port ... not allowed for HTTP"`, or HTTP 403), rerun
  only that command outside the sandbox (which may prompt the user for
  approval).

### 4. Return a Clean Handoff Receipt
Reply concisely with:
1. Clickable `file://` links to `.handoff/LATEST.md` and the archived snapshot
   under `.handoff/history/`.
2. The new conversation's **title**, **conversation ID**, **model**, and
   **state** (empty & idle vs. running).
3. Any warning about running background tasks/subagents or external OS
   processes.
4. When created idle (the default), include a ready-to-copy 1-line starter
   prompt for the user to paste into the new conversation:

```text
请先阅读 .handoff/LATEST.md，确认关键约束与当前状态后，继续执行「下一步」第 1 项。
```

---

## Mode 2: Incoming Pickup (Resume in the New Conversation)

When the user starts a conversation asking to pick up a handoff (e.g.
"按交接文档继续", "阅读 `.handoff/LATEST.md` 并继续", "接手项目"):

1. Read `.handoff/LATEST.md` in the active workspace first.
2. Read the files listed as must-read in its **关键文件索引** section. If the
   handoff mentions external running processes or git state, quickly verify
   their current live status.
3. If any file on disk conflicts with `.handoff/LATEST.md`, flag the discrepancy
   briefly before making changes.
4. Otherwise, confirm understanding in 3–5 concise bullet points (current stage,
   hard constraints, immediate first action) and proceed directly with Step 1
   from **下一步首条可执行指令**.
