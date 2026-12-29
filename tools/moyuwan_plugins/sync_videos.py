#!/usr/bin/env python3
"""Sync completed videos from 墨鱼丸工作台 to ~/Desktop/墨鱼丸视频导出 using S01E01_v1.mp4 naming.

自动探测墨鱼丸工作台路径（MOYUWAN_APP_PATH -> ~/Desktop -> /Applications -> ~/Applications），
兼容分片存储（project-parts/jobs-*.json），零个人路径硬编码。
"""

from __future__ import annotations

import glob
import json
import os
import re
import shutil
import sys
from collections import defaultdict
from datetime import datetime


def resolve_app_data_dir() -> str:
    env_data = os.environ.get("MOYUWAN_DATA_DIR", "").strip()
    if env_data and os.path.isdir(env_data):
        return os.path.abspath(os.path.expanduser(env_data))

    candidates = []
    env_app = os.environ.get("MOYUWAN_APP_PATH", "").strip()
    if env_app:
        candidates.append(os.path.expanduser(env_app))
    candidates.extend([
        os.path.expanduser("~/Desktop/墨鱼丸工作台.app"),
        "/Applications/墨鱼丸工作台.app",
        os.path.expanduser("~/Applications/墨鱼丸工作台.app"),
    ])
    for app in candidates:
        data_dir = os.path.join(app, "Contents", "Resources", "app", "data")
        if os.path.isdir(data_dir):
            return data_dir
    return os.path.expanduser("~/Desktop/墨鱼丸工作台.app/Contents/Resources/app/data")


APP_DATA_DIR = resolve_app_data_dir()
EXPORT_ROOT = os.path.expanduser(os.environ.get("MOYUWAN_VIDEO_EXPORT_DIR", "~/Desktop/墨鱼丸视频导出"))


def sanitize_filename(name: str) -> str:
    """Replace characters that are unsafe in macOS filenames."""
    cleaned = re.sub(r'[/:*?"<>|\\]+', "_", name).strip()
    return cleaned or "未命名剧目"


def parse_episode_code(task_name: str) -> str:
    """Parse '第1章 · 视频01 · 第01段' into 'S01E01'."""
    ch_match = re.search(r"第\s*(\d+)\s*章", task_name)
    ep_match = re.search(r"视频\s*(\d+)", task_name)
    if not ep_match:
        ep_match = re.search(r"第\s*(\d+)\s*段", task_name)

    if ch_match and ep_match:
        return f"S{int(ch_match.group(1)):02d}E{int(ep_match.group(1)):02d}"
    if ep_match:
        return f"S01E{int(ep_match.group(1)):02d}"
    return sanitize_filename(task_name)


def load_dramas() -> dict[str, str]:
    """Return mapping of active drama_id -> drama_name."""
    lib_path = os.path.join(APP_DATA_DIR, "drama-library.json")
    if not os.path.exists(lib_path):
        return {}
    with open(lib_path, "r", encoding="utf-8") as f:
        lib = json.load(f)
    deleted = set(lib.get("deletedIds") or [])
    dramas = {}
    for d in lib.get("dramas") or []:
        did = d.get("id")
        if did and did not in deleted:
            dramas[did] = d.get("name") or did
    return dramas


def collect_drama_videos(drama_id: str) -> dict[str, list[tuple[str, str]]]:
    """Collect completed video jobs for a drama, grouped by episode code."""
    parts_dir = os.path.join(APP_DATA_DIR, "dramas", drama_id, "project-parts")
    if not os.path.isdir(parts_dir):
        return {}

    seen_mp4s: dict[str, tuple[str, str]] = {}
    prefix = f"{drama_id}--"

    for part_path in sorted(glob.glob(os.path.join(parts_dir, "jobs-*.json"))):
        try:
            with open(part_path, "r", encoding="utf-8") as f:
                jobs = json.load(f)
        except Exception:
            continue

        if not isinstance(jobs, list):
            continue

        for job in jobs:
            if not isinstance(job, dict):
                continue
            if job.get("kind") != "video" or job.get("status") != "completed":
                continue

            results = job.get("result") or []
            if not isinstance(results, list):
                continue

            task_name = str(job.get("name") or "")
            code = parse_episode_code(task_name)
            sort_ts = str(
                job.get("completedAt")
                or job.get("startedAt")
                or job.get("createdAt")
                or ""
            )

            for res in results:
                if not isinstance(res, dict):
                    continue
                mp4_id = str(res.get("id") or "")
                if not mp4_id.endswith(".mp4") or not mp4_id.startswith(prefix):
                    continue
                if mp4_id not in seen_mp4s:
                    seen_mp4s[mp4_id] = (code, sort_ts)

    grouped: dict[str, list[tuple[str, str]]] = defaultdict(list)
    for mp4_id, (code, sort_ts) in seen_mp4s.items():
        grouped[code].append((sort_ts, mp4_id))

    for code in grouped:
        grouped[code].sort(key=lambda item: (item[0], item[1]))

    return grouped


def link_or_copy(src: str, dst: str) -> str:
    """Create a hard link (or copy across filesystems) if dst is missing or outdated."""
    src_stat = os.stat(src)
    if os.path.exists(dst):
        dst_stat = os.stat(dst)
        if src_stat.st_ino == dst_stat.st_ino and src_stat.st_dev == dst_stat.st_dev:
            return "skipped"
        os.remove(dst)

    try:
        os.link(src, dst)
        return "linked"
    except OSError:
        shutil.copy2(src, dst)
        return "copied"


def sync_all() -> dict[str, int]:
    """Sync all active dramas' completed videos to EXPORT_ROOT."""
    dramas = load_dramas()
    media_dir = os.path.join(APP_DATA_DIR, "media")
    stats = {"linked": 0, "copied": 0, "skipped": 0, "missing": 0}

    for drama_id, drama_name in dramas.items():
        grouped = collect_drama_videos(drama_id)
        if not grouped:
            continue

        drama_export_dir = os.path.join(EXPORT_ROOT, sanitize_filename(drama_name))
        os.makedirs(drama_export_dir, exist_ok=True)

        for code, items in sorted(grouped.items()):
            for version_idx, (_, mp4_id) in enumerate(items, start=1):
                src = os.path.join(media_dir, mp4_id)
                if not os.path.exists(src):
                    stats["missing"] += 1
                    continue
                dst_name = f"{code}_v{version_idx}.mp4"
                dst = os.path.join(drama_export_dir, dst_name)
                result = link_or_copy(src, dst)
                stats[result] += 1

    return stats


if __name__ == "__main__":
    result = sync_all()
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{now}] Sync done ({APP_DATA_DIR} -> {EXPORT_ROOT}): {result}")
    sys.exit(0)
