#!/usr/bin/env python3
"""
零原文污染的章节行号定位与全书检索工具：
扫描 01_原著小说/ 下的小说文件，支持按章定位、全书目录鸟瞰、跨全书关键词检索与定向抽读。

用法：
  python3 scripts/locate_chapters.py                              # 列出前 20 章概览
  python3 scripts/locate_chapters.py --chapter 1                  # 查询第 1 章起止行号与行数
  python3 scripts/locate_chapters.py --range 1 10                 # 查询第 1~10 章
  python3 scripts/locate_chapters.py --all                        # 列出全部章节
  python3 scripts/locate_chapters.py --toc                        # 紧凑列出全书章节标题（适合 500+ 章总览）
  python3 scripts/locate_chapters.py --search "守墓人|芬里尔|终局"  # 跨全书检索关键词并显示命中章号与上下文片段
  python3 scripts/locate_chapters.py --extract 120 121            # 定向抽读指定章节正文（自动限制最大行数防上下文爆炸）
"""

import argparse
import re
import sys
from pathlib import Path

CHAPTER_RE = re.compile(r"^第\s*([零〇一二两三四五六七八九十百千\d]+)\s*章(?:[\s：:·\-]*(.*))?$")
EXCLUDE_NOVEL_RE = re.compile(r"(?:原著情报卡|全书宏观图谱|全书图谱|宏观图谱|审片|复盘|大纲|分镜|提示词)")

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
        candidates = [
            p
            for p in novel_dir.iterdir()
            if p.is_file()
            and p.suffix.lower() in {".txt", ".md"}
            and p.name.lower() != "readme.md"
            and not p.name.startswith(".")
            and not p.name.startswith("_")
            and not EXCLUDE_NOVEL_RE.search(p.name)
        ]
        # 优先 .txt，其次按文件体积降序（避免误命中短文档）
        candidates.sort(key=lambda p: (0 if p.suffix.lower() == ".txt" else 1, -p.stat().st_size, p.name))
    if not candidates and repo_root.exists():
        # 兼容部分独立项目根目录直接放置 .txt 合稿的情况
        candidates = sorted(
            (
                p
                for p in repo_root.iterdir()
                if p.is_file()
                and p.suffix.lower() == ".txt"
                and not p.name.startswith(".")
                and not p.name.startswith("_")
                and not EXCLUDE_NOVEL_RE.search(p.name)
            ),
            key=lambda p: (-p.stat().st_size, p.name),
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
    return chapters, lines


def find_chapter_for_line(chapters, line_no: int):
    lo, hi = 0, len(chapters) - 1
    ans = None
    while lo <= hi:
        mid = (lo + hi) // 2
        ch = chapters[mid]
        if ch["start"] <= line_no <= ch["end"]:
            return ch
        if line_no < ch["start"]:
            hi = mid - 1
        else:
            ans = ch
            lo = mid + 1
    return ans


def run_search(chapters, lines, query: str, max_hits: int = 30, per_chapter: int = 2):
    terms = [t.strip() for t in re.split(r"[|,，\s]+", query.strip()) if t.strip()]
    if not terms:
        print("检索关键词为空。")
        return 1
    pattern = re.compile("|".join(re.escape(t) for t in terms), re.IGNORECASE)

    # 先扫章节标题命中
    title_hits = [c for c in chapters if pattern.search(c["title"])]
    if title_hits:
        print(f"=== 章节标题命中（共 {len(title_hits)} 章，展示前 {min(len(title_hits), max_hits)} 章）===")
        for c in title_hits[:max_hits]:
            print(f"  第{c['num']:03d}章 | L{c['start']}–L{c['end']} | {c['title']}")

    # 再扫正文命中（按章分布抽样，避免前几章刷屏，自动跨全书覆盖）
    chapter_matches = {}
    total_line_hits = 0
    for idx, ln in enumerate(lines, start=1):
        if not ln.strip():
            continue
        if pattern.search(ln):
            total_line_hits += 1
            ch = find_chapter_for_line(chapters, idx)
            cnum = ch["num"] if ch else 0
            ctitle = ch["title"] if ch else "序/未分章"
            bucket = chapter_matches.setdefault(cnum, {"title": ctitle, "hits": []})
            if len(bucket["hits"]) < per_chapter:
                snippet = ln.strip()
                if len(snippet) > 120:
                    m = pattern.search(snippet)
                    pos = m.start() if m else 0
                    s = max(0, pos - 40)
                    snippet = ("…" if s > 0 else "") + snippet[s : s + 120] + ("…" if s + 120 < len(snippet) else "")
                bucket["hits"].append((idx, snippet))

    matched_ch_nums = sorted(chapter_matches.keys())
    print(f"\n=== 全书正文命中：共 {total_line_hits} 处，分布于 {len(matched_ch_nums)} 个章节 ===")
    if not matched_ch_nums:
        return 0

    # 如果命中章节超过 max_hits，按全书均匀抽样，确保前/中/后期都能看到！
    if len(matched_ch_nums) > max_hits:
        step = (len(matched_ch_nums) - 1) / max(1, max_hits - 1)
        picked = [matched_ch_nums[round(i * step)] for i in range(max_hits)]
        picked = sorted(set(picked))
        print(f"（命中章节较多，已按全书跨度均匀抽样展示 {len(picked)} 章，防前几章刷屏）")
    else:
        picked = matched_ch_nums

    for cnum in picked:
        info = chapter_matches[cnum]
        print(f"- 第{cnum:03d}章【{info['title']}】")
        for lno, snip in info["hits"]:
            print(f"    L{lno}: {snip}")
    return 0


def run_extract(chapters, lines, start_ch: int, end_ch: int, max_lines: int = 240):
    selected = [c for c in chapters if start_ch <= c["num"] <= end_ch]
    if not selected:
        print(f"未找到第 {start_ch}~{end_ch} 章。")
        return 1
    printed = 0
    for c in selected:
        print(f"\n==================== {c['title']} (L{c['start']}–L{c['end']}, {c['lines']}行) ====================")
        for lno in range(c["start"], c["end"] + 1):
            if printed >= max_lines:
                print(f"\n…（已达 --max-lines {max_lines} 上限，如需续读请缩小章节范围或提高 --max-lines）")
                return 0
            ln = lines[lno - 1]
            if ln.strip():
                print(f"L{lno}: {ln}")
                printed += 1
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="零原文污染定位原著章节行号与跨全书检索")
    parser.add_argument("novel", nargs="?", help="原著文件路径（可选，默认自动匹配 01_原著小说/）")
    parser.add_argument("--workspace", type=Path, default=None, help="目标剧目工作区根目录")
    parser.add_argument("--chapter", type=int, help="查询指定章节号")
    parser.add_argument("--range", nargs=2, type=int, metavar=("START", "END"), help="查询章节号区间")
    parser.add_argument("--all", action="store_true", help="列出全部章节（含起止行号）")
    parser.add_argument("--toc", action="store_true", help="紧凑列出全书章节标题目录（适合 500+ 章总览）")
    parser.add_argument("--search", type=str, help="跨全书关键词检索（支持 | 或逗号分隔多词，自动跨全书均匀抽样防前几章刷屏）")
    parser.add_argument("--max-hits", type=int, default=30, help="检索展示的最大章节数（默认 30）")
    parser.add_argument("--extract", nargs="+", type=int, metavar="CH", help="定向抽读 1 个或一段章节正文，如 --extract 120 或 --extract 120 121")
    parser.add_argument("--max-lines", type=int, default=240, help="--extract 最大输出非空行数（默认 240）")
    args = parser.parse_args()

    repo_root = args.workspace.resolve() if args.workspace else Path(__file__).resolve().parent.parent
    novel_path = Path(args.novel) if args.novel else find_default_novel(repo_root)
    chapters, lines = scan_chapters(novel_path)
    total_lines = len(lines)

    print(f"原著文件: {novel_path.name}（共 {total_lines} 行，识别到 {len(chapters)} 章）")

    if args.search:
        return run_search(chapters, lines, args.search, max_hits=args.max_hits)

    if args.extract:
        s = args.extract[0]
        e = args.extract[1] if len(args.extract) >= 2 else s
        return run_extract(chapters, lines, s, e, max_lines=args.max_lines)

    if args.toc:
        for i in range(0, len(chapters), 50):
            chunk = chapters[i : i + 50]
            print(f"\n--- 第 {chunk[0]['num']}～{chunk[-1]['num']} 章 ---")
            for c in chunk:
                print(f"{c['num']:03d}. {c['title']} ({c['lines']}行)")
        return 0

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
