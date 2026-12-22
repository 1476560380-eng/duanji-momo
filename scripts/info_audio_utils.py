#!/usr/bin/env python3
"""Shared helpers for parsing and validating `【信息音频】` screen-info audio metadata."""

from __future__ import annotations

import re
from typing import Dict, List, Optional

INFO_AUDIO_LINE_RE = re.compile(r"^【信息音频(?:】\s*[：:]|[：:])\s*([^】\n]+?)】?\s*$")
NON_PHYSICAL_INFO_VOICES = ("系统男音", "系统信息音轨", "界面信息音轨")
INFO_AUDIO_MAX_CHARS = 80

FORBIDDEN_SILENT_SCREEN_PHRASES = (
    "仅屏幕显示",
    "仅显示，无人朗读",
    "仅显示,无人朗读",
    "仅显示无人朗读",
    "无人朗读",
)
FORBIDDEN_AUDIENCE_PLACEHOLDERS = ("指定人物", "某人", "相关角色")


def match_info_audio_line(line: str) -> Optional[str]:
    """Return metadata payload if `line` is a `【信息音频】` metadata line, else None."""
    m = INFO_AUDIO_LINE_RE.match(line.strip())
    return m.group(1).strip() if m else None


def parse_info_audio_meta(payload: str) -> Dict[str, str]:
    """Parse semicolon-delimited `【信息音频】` payload into normalized keys."""
    fields: Dict[str, str] = {}
    parts = [p.strip() for p in re.split(r"[;；]", payload) if p.strip()]
    for idx, part in enumerate(parts):
        if "：" in part or ":" in part:
            k, v = re.split(r"[：:]", part, maxsplit=1)
            key = k.strip()
            val = v.strip()
            if key in ("层级", "音频层级"):
                fields["layer"] = val
            elif key in ("发声主体", "声源"):
                fields["speaker"] = val
            elif key in ("可闻范围", "可闻", "范围"):
                fields["scope"] = val
            elif key in ("同步状态", "同步"):
                fields["sync"] = val
        elif idx == 0 and part in ("剧内", "观众层"):
            fields["layer"] = part
    return fields


def validate_info_audio_meta(payload: str, context_label: str) -> List[str]:
    """Validate `【信息音频】` metadata fields and knowledge-boundary rules."""
    errors: List[str] = []
    meta = parse_info_audio_meta(payload)
    layer = meta.get("layer", "")
    speaker = meta.get("speaker", "")
    scope = meta.get("scope", "")
    sync = meta.get("sync", "")

    if layer not in ("剧内", "观众层"):
        errors.append(f"❌ [{context_label}] `【信息音频】` 必须明确标注层级为 `剧内` 或 `观众层` -> {payload}")
    if not speaker:
        errors.append(f"❌ [{context_label}] `【信息音频】` 缺少 `发声主体：` -> {payload}")
    if not scope:
        errors.append(f"❌ [{context_label}] `【信息音频】` 缺少 `可闻范围：` -> {payload}")
    if not sync:
        errors.append(f"❌ [{context_label}] `【信息音频】` 缺少 `同步状态：` -> {payload}")

    if layer == "观众层" and scope and scope != "仅观众":
        errors.append(
            f"❌ [{context_label}] `观众层` 信息音的 `可闻范围` 必须严格写为 `仅观众`（当前：`{scope}`）"
        )

    for bad in FORBIDDEN_AUDIENCE_PLACEHOLDERS:
        if bad in speaker or bad in scope:
            errors.append(
                f"❌ [{context_label}] `【信息音频】` 禁用不可执行占位词 `{bad}`，必须写具体姓名/群体/全场/仅观众/原稿未明确"
            )
    return errors


def find_forbidden_silent_screen(text: str) -> List[str]:
    """Return any forbidden 'screen-only without audio' phrases present in `text`."""
    return [phrase for phrase in FORBIDDEN_SILENT_SCREEN_PHRASES if phrase in text]


def format_info_audio_badge(payload: str) -> str:
    """Format a compact reviewer badge for dialogue sheets and skeletons."""
    meta = parse_info_audio_meta(payload)
    layer = meta.get("layer", "?")
    scope = meta.get("scope", "?")
    return f"[信息音:{layer}·{scope}]"
