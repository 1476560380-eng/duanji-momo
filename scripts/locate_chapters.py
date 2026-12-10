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

CHAPTER_RE = re.compile(r"^第\s*(\d+)\s*章(?:\s+(.*))?$")


def find_default_novel(repo_root: Path) -> Path:
    novel_dir = repo_root / "01_原著小说"
    if not novel_dir.exists():
        raise FileNotFoundError(f"找不到目录: {novel_dir}")
    candidates = sorted(
        p
        for p in novel_dir.iterdir()
        if p.is_file()
        and p.suffix.lower() in {".txt", ".md"}
        and p.name.lower() != "readme.md"
        and not p.name.startswith(".")
    )
    if not candidates:
        raise FileNotFoundError(f"{novel_dir} 中未找到 .txt / .md 原著文件")
    return candidates[0]


def scan_chapters(novel_path: Path):
    lines = novel_path.read_text(encoding="utf-8").splitlines()
    total_lines = len(lines)
    chapters = []
    for idx, ln in enumerate(lines, start=1):
        m = CHAPTER_RE.match(ln.strip())
        if m:
            chapters.append(
                {
                    "num": int(m.group(1)),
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
    parser.add_argument("--chapter", type=int, help="查询指定章节号")
    parser.add_argument("--range", nargs=2, type=int, metavar=("START", "END"), help="查询章节号区间")
    parser.add_argument("--all", action="store_true", help="列出全部章节")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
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
