#!/usr/bin/env python3
"""
总控 AI 交棒监听器（wait_gate）
用法：python3 scripts/wait_gate.py --workspace "/path/to/项目目录" [--timeout 21600]
- 每 3 秒写一次心跳 05_审片复盘/controller_heartbeat.json（审片台据此显示「🟢 总控 AI 在线接棒中」）
- 发现 gate_queue.json 中 status=pending 的导演拍板事件 → 标记 picked → 打印事件 JSON 并退出 0
- 超时无事件退出 2（总控可重新挂起监听）
"""
import argparse
import json
import os
import sys
import time


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workspace", required=True)
    ap.add_argument("--timeout", type=int, default=21600)
    args = ap.parse_args()
    review_dir = os.path.join(os.path.realpath(args.workspace), "05_审片复盘")
    os.makedirs(review_dir, exist_ok=True)
    hb_path = os.path.join(review_dir, "controller_heartbeat.json")
    q_path = os.path.join(review_dir, "gate_queue.json")
    deadline = time.time() + args.timeout

    try:
        while time.time() < deadline:
            with open(hb_path, "w", encoding="utf-8") as f:
                json.dump({"ts": int(time.time() * 1000), "pid": os.getpid()}, f)
            try:
                with open(q_path, encoding="utf-8") as f:
                    q = json.load(f)
            except Exception:
                q = {"events": []}
            events = q.get("events") or []
            pending = [e for e in events if e.get("status") == "pending"]
            if pending:
                evt = pending[0]
                evt["status"] = "picked"
                evt["pickedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
                with open(q_path, "w", encoding="utf-8") as f:
                    json.dump(q, f, ensure_ascii=False, indent=2)
                print(json.dumps(evt, ensure_ascii=False, indent=2))
                return 0
            time.sleep(3)
        print("TIMEOUT: 期间无导演拍板事件")
        return 2
    finally:
        try:
            os.remove(hb_path)
        except Exception:
            pass


if __name__ == "__main__":
    sys.exit(main())
