#!/usr/bin/env python3
"""
零原文污染的章节行号定位工具：
仅扫描 01_原著小说/ 下的小说文件，输出各章起止行号与行数，供总控精准切片派活。

用法：
  python3 scripts/locate_chapters.py                  # 列出前 20 章概览
  python3 scripts/locate_chapters.py --chapter 1      # 查询第 1 章起止行号与行数
  python3 scripts/locate_chapters.py --range 1 10     # 查询第 1~10 章
  python3 scripts/locate_chapters.py --all            # 列出全部章节
"""

import argparse
import re
import sys
from pathlib import Path

CHAPTER_RE = re.compile(r"^第\s*([零〇一二两三四五六七八九十百千\d]+)\s*章(?:[\s：:·\-]*(.*))?$")

_CN_NUM = {"零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
_CN_UNIT = {"十": 10, "百": 100, "千": 1000}


def parse_chapter_num(raw: str) -> int:
    s = raw.strip()
    if s.isdigit():
        return int(s)
    total = 0
    cur = 0
    for ch in s:
        if ch in _CN_NUM:
            cur = _CN_NUM[ch]
        elif ch in _CN_UNIT:
            unit = _CN_UNIT[ch]
            total += (cur if cur > 0 else 1) * unit
            cur = 0
    return total + cur


def find_default_novel(repo_root: Path) -> Path:
    novel_dir = repo_root / "01_原著小说"
    candidates = []
    if novel_dir.exists():
        candidates = sorted(
            p
            for p in novel_dir.iterdir()
            if p.is_file()
            and p.suffix.lower() in {".txt", ".md"}
            and p.name.lower() != "readme.md"
            and not p.name.startswith(".")
        )
    if not candidates and repo_root.exists():
        # 兼容部分独立项目根目录直接放置 .txt 合稿的情况
        candidates = sorted(
            p
            for p in repo_root.iterdir()
            if p.is_file() and p.suffix.lower() == ".txt" and not p.name.startswith(".")
        )
    if not candidates:
        raise FileNotFoundError(f"{novel_dir} 及工作区根目录均未找到 .txt / .md 原著文件")
    return candidates[0]


def scan_chapters(novel_path: Path):
    try:
        text = novel_path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        text = novel_path.read_text(encoding="gb18030", errors="replace")
    lines = text.splitlines()
    total_lines = len(lines)
    chapters = []
    for idx, ln in enumerate(lines, start=1):
        m = CHAPTER_RE.match(ln.strip())
        if m:
            chapters.append(
                {
                    "num": parse_chapter_num(m.group(1)),
                    "title": m.group(0).strip(),
                    "start": idx,
                }
            )
    for i, ch in enumerate(chapters):
        ch["end"] = chapters[i + 1]["start"] - 1 if i + 1 < len(chapters) else total_lines
        ch["lines"] = ch["end"] - ch["start"] + 1
    return chapters, total_lines


def main() -> int:
    parser = argparse.ArgumentParser(description="零原文污染定位原著章节行号")
    parser.add_argument("novel", nargs="?", help="原著文件路径（可选，默认自动匹配 01_原著小说/）")
    parser.add_argument("--workspace", type=Path, default=None, help="目标剧目工作区根目录")
    parser.add_argument("--chapter", type=int, help="查询指定章节号")
    parser.add_argument("--range", nargs=2, type=int, metavar=("START", "END"), help="查询章节号区间")
    parser.add_argument("--all", action="store_true", help="列出全部章节")
    args = parser.parse_args()

    repo_root = args.workspace.resolve() if args.workspace else Path(__file__).resolve().parent.parent
    novel_path = Path(args.novel) if args.novel else find_default_novel(repo_root)
    chapters, total_lines = scan_chapters(novel_path)

    print(f"原著文件: {novel_path.name}（共 {total_lines} 行，识别到 {len(chapters)} 章）")
    if args.chapter is not None:
        selected = [c for c in chapters if c["num"] == args.chapter]
    elif args.range is not None:
        s, e = args.range
        selected = [c for c in chapters if s <= c["num"] <= e]
    elif args.all:
        selected = chapters
    else:
        selected = chapters[:20]

    if not selected:
        print("未匹配到符合条件的章节。")
        return 1

    for c in selected:
        hint = "（偏短 <130 行，建议酌情并下一章）" if c["lines"] < 130 else ""
        print(f"第{c['num']:03d}章 | L{c['start']}–L{c['end']} ({c['lines']}行) | {c['title']}{hint}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
