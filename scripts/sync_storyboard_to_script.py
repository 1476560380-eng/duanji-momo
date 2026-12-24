#!/usr/bin/env python3
"""分镜 → 内部剧本 & 台词审校单 0.5 秒反向同步脚本（方案 C · 分镜唯一真相源）：
当导演在审片台分镜层直接修改台词或段内镜头（L2）时，自动以 `03_分镜成品/第XX集.md` 为真相源：
1. 将改动段的最新台词与时长反向回写至 `02_拆段大纲/第XX集_分集剧本.md`（保留剧本动作描写与元数据结构）；
2. 自动更新 `## 一、 逐段节拍表` 时长/镜数与顶部 `全集规模` 汇总；
3. 自动刷新 `02_拆段大纲/第XX集_台词审校单.md`，确保 `check_continuity.py` 1:1 零报错。

用法：
  python3 scripts/sync_storyboard_to_script.py 03_分镜成品/第01集.md --workspace /path/to/剧目
  python3 scripts/sync_storyboard_to_script.py 03_分镜成品/第01集.md --workspace /path/to/剧目 --seg 1
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple


SEG_SB_RE = re.compile(r"^##\s+第(\d+)集\s*·\s*第0*(\d+)段（(\d+(?:\.\d+)?)秒）\s*$", re.MULTILINE)
SHOT_COUNT_RE = re.compile(r"^\[镜头\s*\d+\]\s*\d+(?:\.\d+)?\s*(?:s|秒)", re.MULTILINE | re.IGNORECASE)
SB_DLG_RE = re.compile(r"【台词】：\s*([^\n]+)")
SPEAKER_QUOTE_RE = re.compile(r"^([^（(：:\n]+?)\s*[：:]\s*[“「\"](.+?)[”」\"]")
SCRIPT_DLG_RE = re.compile(r"^([^\s（(：:\n]+)(\s*（[^）]*）)?([：:]\s*)([「“])([^」”]+)([」”])(.*)$")
SILENT_SET = {"无", "无对白", "（无对白）", "(无对白)"}


def infer_workspace(sb_path: Path, workspace: Optional[Path]) -> Path:
    if workspace is not None:
        return workspace.resolve()
    for parent in sb_path.resolve().parents:
        if (parent / "context_and_assets" / "assets_and_progress.json").exists() or (parent / "02_拆段大纲").exists():
            return parent
    return Path(__file__).resolve().parent.parent


def parse_storyboard_segments(sb_text: str) -> Dict[int, dict]:
    parts = re.split(r"(?=\n##\s+第\d+集\s*·\s*第\d+段)", "\n" + sb_text.lstrip("\n"))
    out: Dict[int, dict] = {}
    for blk in parts:
        m = SEG_SB_RE.search(blk)
        if not m:
            continue
        seg_num = int(m.group(2))
        dur = float(m.group(3))
        shots = SHOT_COUNT_RE.findall(blk)
        dlgs: List[Tuple[str, str]] = []
        for dm in SB_DLG_RE.finditer(blk):
            raw = dm.group(1).strip()
            if not raw or raw in SILENT_SET or "无对白" in raw:
                continue
            sm = SPEAKER_QUOTE_RE.match(raw)
            if sm:
                spk = sm.group(1).strip()
                body = sm.group(2).strip()
                dlgs.append((spk, body))
        out[seg_num] = {
            "seg_num": seg_num,
            "duration": int(dur) if dur.is_integer() else dur,
            "shot_count": len(shots),
            "dialogues": dlgs,
        }
    return out


def sync_script_text(sc_text: str, sb_segs: Dict[int, dict], target_seg: Optional[int] = None) -> Tuple[str, int]:
    updated_lines = 0
    pad2 = lambda n: f"{n:02d}"

    # 1. Update section I beat table durations/shot counts if present
    for seg_num, info in sb_segs.items():
        if target_seg is not None and seg_num != target_seg:
            continue
        row_re = re.compile(
            rf"^(\|\s*第0*{seg_num}段\s*\|\s*)\d+(?:\.\d+)?秒(\s*\|\s*)[^|]*(\|)",
            re.MULTILINE,
        )
        sc_text = row_re.sub(
            rf"\g<1>{info['duration']}秒\g<2>{info['shot_count']}镜 \g<3>",
            sc_text,
            count=1,
        )

    # 2. Update section IV segment headings & dialogue lines
    sec4_m = re.search(r"(^##\s+四、[^\n]*\n)([\s\S]*?)(?=\n##\s+五、|\Z)", sc_text, re.MULTILINE)
    if sec4_m:
        sec4_head = sec4_m.group(1)
        sec4_body = sec4_m.group(2)
        seg_chunks = re.split(r"(?=^###\s+第\s*\d+\s*段)", sec4_body, flags=re.MULTILINE)
        new_chunks: List[str] = []
        for chunk in seg_chunks:
            hm = re.match(r"^(###\s+第\s*0*(\d+)\s*段[^\n]*)", chunk)
            if not hm:
                new_chunks.append(chunk)
                continue
            s_num = int(hm.group(2))
            if (target_seg is not None and s_num != target_seg) or s_num not in sb_segs:
                new_chunks.append(chunk)
                continue

            info = sb_segs[s_num]
            # Update duration in heading `(XX秒)`
            chunk = re.sub(
                r"^(###\s+第\s*0*\d+\s*段[^\n]*?[（(])\d+(?:\.\d+)?秒([）)])",
                rf"\g<1>{info['duration']}秒\g<2>",
                chunk,
                count=1,
            )

            lines = chunk.splitlines(keepends=True)
            dlg_line_indices: List[int] = []
            for idx, ln in enumerate(lines):
                stripped = ln.strip()
                if SCRIPT_DLG_RE.match(stripped) and not stripped.startswith(("【", ">", "-", "|")):
                    dlg_line_indices.append(idx)

            sb_dlgs = info["dialogues"]
            if len(dlg_line_indices) == len(sb_dlgs) and sb_dlgs:
                for idx, (sb_spk, sb_body) in zip(dlg_line_indices, sb_dlgs):
                    raw_ln = lines[idx]
                    eol = "\n" if raw_ln.endswith("\n") else ""
                    m_d = SCRIPT_DLG_RE.match(raw_ln.strip())
                    if not m_d:
                        continue
                    old_spk, tone_part, colon_part, q_open, old_body, q_close, tail = m_d.groups()
                    tone_part = tone_part or ""
                    next_spk = old_spk if old_spk.split("·", 1)[0] == sb_spk.split("·", 1)[0] else sb_spk
                    if old_body != sb_body or next_spk != old_spk:
                        lines[idx] = f"{next_spk}{tone_part}{colon_part}{q_open}{sb_body}{q_close}{tail}{eol}"
                        updated_lines += 1
            elif sb_dlgs and dlg_line_indices:
                # Group consecutive lines/shots by base speaker into runs for exact run-level sync
                def group_runs(items):
                    runs = []
                    for item in items:
                        base = item[0].split("·", 1)[0]
                        if runs and runs[-1][0] == base:
                            runs[-1][1].append(item)
                        else:
                            runs.append((base, [item]))
                    return runs

                sc_items = []
                for idx in dlg_line_indices:
                    m_d = SCRIPT_DLG_RE.match(lines[idx].strip())
                    if m_d:
                        sc_items.append((m_d.group(1), idx, m_d))
                sc_runs = group_runs(sc_items)
                sb_runs = group_runs(sb_dlgs)
                if len(sc_runs) == len(sb_runs) and all(a[0] == b[0] for a, b in zip(sc_runs, sb_runs)):
                    for (_, sc_grp), (_, sb_grp) in zip(sc_runs, sb_runs):
                        if len(sc_grp) == len(sb_grp):
                            for (_, idx, m_d), (_, sb_body) in zip(sc_grp, sb_grp):
                                raw_ln = lines[idx]
                                eol = "\n" if raw_ln.endswith("\n") else ""
                                old_spk, tone_part, colon_part, q_open, old_body, q_close, tail = m_d.groups()
                                if old_body != sb_body:
                                    lines[idx] = f"{old_spk}{tone_part or ''}{colon_part}{q_open}{sb_body}{q_close}{tail}{eol}"
                                    updated_lines += 1
                        elif len(sc_grp) == 1:
                            _, idx, m_d = sc_grp[0]
                            joined_body = "".join(b for _, b in sb_grp)
                            raw_ln = lines[idx]
                            eol = "\n" if raw_ln.endswith("\n") else ""
                            old_spk, tone_part, colon_part, q_open, old_body, q_close, tail = m_d.groups()
                            if old_body != joined_body:
                                lines[idx] = f"{old_spk}{tone_part or ''}{colon_part}{q_open}{joined_body}{q_close}{tail}{eol}"
                                updated_lines += 1

            new_chunks.append("".join(lines))

        new_sec4 = sec4_head + "".join(new_chunks)
        sc_text = sc_text[: sec4_m.start()] + new_sec4 + sc_text[sec4_m.end() :]

    # 3. Update total duration in summary line if present
    total_sec = sum(info["duration"] for info in sb_segs.values())
    total_sec_str = str(int(total_sec)) if float(total_sec).is_integer() else f"{total_sec:.1f}"
    sc_text = re.sub(
        r"(>\s*\*\*全集规模\*\*[：:]\s*全集\s*)\d+(\s*段\s*·\s*(?:预估)?总时长\s*)\d+(?:\.\d+)?(\s*秒)",
        rf"\g<1>{len(sb_segs)}\g<2>{total_sec_str}\g<3>",
        sc_text,
        count=1,
    )
    return sc_text, updated_lines


def main() -> int:
    parser = argparse.ArgumentParser(description="分镜 → 剧本 & 台词审校单 0.5 秒反向同步脚本")
    parser.add_argument("storyboard", type=Path, help="分镜文件路径（如 03_分镜成品/第01集.md）")
    parser.add_argument("--workspace", type=Path, default=None, help="剧目工作区根目录")
    parser.add_argument("--seg", type=int, default=None, help="仅同步指定段号（可选）")
    parser.add_argument("--json", action="store_true", help="输出 JSON 格式结果")
    args = parser.parse_args()

    sb_path = args.storyboard.resolve()
    if not sb_path.exists():
        msg = f"找不到分镜文件: {sb_path}"
        if args.json:
            print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False))
        else:
            print(f"❌ {msg}")
        return 1

    ws_root = infer_workspace(sb_path, args.workspace)
    sb_text = sb_path.read_text(encoding="utf-8")
    sb_segs = parse_storyboard_segments(sb_text)

    ep_m = re.search(r"第\s*0*(\d+)\s*集", sb_path.name)
    ep_str = f"{int(ep_m.group(1)):02d}" if ep_m else "01"
    script_dir = ws_root / "02_拆段大纲"
    script_path = script_dir / f"第{ep_str}集_分集剧本.md"

    script_synced = False
    updated_lines = 0
    if script_path.exists():
        old_sc = script_path.read_text(encoding="utf-8")
        new_sc, updated_lines = sync_script_text(old_sc, sb_segs, args.seg)
        if new_sc != old_sc:
            script_path.write_text(new_sc, encoding="utf-8")
        script_synced = True

    # Refresh dialogue sheet deterministically
    sheet_refreshed = False
    extractor = Path(__file__).resolve().parent / "extract_dialogue_sheet.py"
    sheet_path = script_dir / f"第{ep_str}集_台词审校单.md"
    if extractor.exists() and script_dir.exists():
        try:
            proc = subprocess.run(
                [sys.executable, str(extractor), str(sb_path), "-o", str(sheet_path)],
                capture_output=True,
                text=True,
                timeout=8,
            )
            sheet_refreshed = proc.returncode == 0
        except Exception:
            sheet_refreshed = False

    result = {
        "ok": True,
        "workspace": str(ws_root),
        "storyboard": str(sb_path),
        "scriptFile": str(script_path) if script_path.exists() else None,
        "scriptSynced": script_synced,
        "updatedDialogueLines": updated_lines,
        "dialogueSheetRefreshed": sheet_refreshed,
        "segmentCount": len(sb_segs),
    }
    if args.json:
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(
            f"✅ 反向同步完成: 共 {len(sb_segs)} 段 | 剧本同步={script_synced}（更新台词 {updated_lines} 句）| 台词审校单刷新={sheet_refreshed}"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
